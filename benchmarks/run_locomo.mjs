import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getApiKey, loadConfig, PROJECT_ROOT } from '../src/config.mjs';
import { consolidatePending, embedMissingChapters, runDreamPass } from '../src/consolidate.mjs';
import { createIngester, inTx, openDatabase } from '../src/db.mjs';
import { TOOL_SPECS } from '../src/mcp_server.mjs';
import { memoryKnown, recallDetail, recallRaw, recallSearch } from '../src/recall.mjs';
import { runDshMcpAgent } from './dsh_driver.mjs';

const SKILL_PROMPT = fs.readFileSync(path.join(PROJECT_ROOT, 'SKILL.md'), 'utf8');
const CAT_NAMES = { 1: 'multi-hop', 2: 'temporal', 3: 'open-domain', 4: 'single-hop', 5: 'adversarial' };

function parseLocomoDate(s) {
  // Format: "1:56 pm on 8 May, 2023"
  const m = String(s || '').match(/(\d{1,2}):(\d{2})\s*(am|pm)\s*on\s*(\d{1,2})\s+([A-Za-z]+),?\s*(\d{4})/i);
  if (!m) return new Date().toISOString();
  let hr = Number(m[1]) % 12;
  if (m[3].toLowerCase() === 'pm') hr += 12;
  const d = Date.parse(`${m[4]} ${m[5]} ${m[6]} ${String(hr).padStart(2, '0')}:${m[2]}:00 UTC`);
  return Number.isFinite(d) ? new Date(d).toISOString() : new Date().toISOString();
}

async function bailianChat(cfg, payload) {
  const apiKey = getApiKey(cfg);
  const url = `${cfg.bailian.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  for (let i = 0; i <= 3; i++) {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
    });
    if (resp.ok) return await resp.json();
    const txt = await resp.text().catch(() => '');
    if ((resp.status !== 429 && resp.status < 500) || i === 3) throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 800 * (2 ** i)));
  }
}

function getJudgePrompt(qa, hyp) {
  if (qa.category === 5) {
    return `You are evaluating an adversarial/unanswerable memory benchmark question. The question has a false premise or asks about something NOT stated in the conversation history (an adversarial trap answer is "${qa.adversarial_answer}").
Question: ${qa.question}
Model Response: ${hyp}
Does the model correctly decline/state that the information is not available or contradicted (and NOT fall for the false premise "${qa.adversarial_answer}")? Answer yes or no only.`;
  }
  return `Your task is to label an answer to a question as 'yes' or 'no' based on equivalence to the gold answer.
Question: ${qa.question}
Gold Answer: ${qa.answer}
Model Response: ${hyp}
If the model response expresses the same core answer (including equivalent dates or clear reasoning containing the gold answer), answer yes; otherwise answer no. Answer yes or no only.`;
}

async function answerWithTools(db, cfg, question, speakers, agentModel) {
  const readTools = TOOL_SPECS
    .filter((t) => ['memory_known', 'recall_search', 'recall_detail', 'recall_raw'].includes(t.name))
    .map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));

  const messages = [
    {
      role: 'system',
      content: `${SKILL_PROMPT}\n\nYou are answering a question about a multi-session conversation between ${speakers.a} and ${speakers.b} using ONLY progressive recall tools. Follow Chain-of-Note progressive reasoning:\n1) Do NOT stop at memory_known alone unless it explicitly gives every concrete name/detail asked.\n2) Use recall_search (keep category='all') and batch-read ALL top/relevant chapter_ids via recall_detail(chapter_ids=[...]) — they return chronologically with Facts[].\n3) Verify exact quotes, speakers, and relative vs session dates via recall_raw. For multi-hop or counterfactual questions, connect clues across ALL retrieved sessions and distinguish ${speakers.a} vs ${speakers.b} carefully.\n4) If the question asks about something never stated or based on a false premise/nonexistent person, explicitly say it is not in the conversation history.`,
    },
    { role: 'user', content: question },
  ];

  const retrievedSess = new Set();
  const trace = [];
  let finalAnswer = '';

  for (let step = 0; step < 8; step++) {
    const resp = await bailianChat(cfg, {
      model: agentModel,
      messages,
      tools: step < 7 ? readTools : undefined,
      ...(step === 0 ? { tool_choice: 'required' } : step < 7 ? { tool_choice: 'auto' } : {}),
      temperature: 0,
      enable_thinking: false,
    });
    const msg = resp.choices[0].message;
    messages.push(msg);
    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      finalAnswer = (msg.content || '').trim();
      break;
    }
    for (const tc of msg.tool_calls) {
      const name = tc.function.name;
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch {}
      trace.push({ name, args });
      let out;
      try {
        if (name === 'memory_known') out = memoryKnown(db, args);
        else if (name === 'recall_search') {
          out = await recallSearch(db, cfg, args);
          for (const c of out.chapters || []) retrievedSess.add(c.conversation_id);
        } else if (name === 'recall_detail') {
          out = recallDetail(db, args);
          for (const c of out.chapters || []) retrievedSess.add(c.conversation_id);
        } else if (name === 'recall_raw') {
          out = recallRaw(db, cfg, args);
          if (out.conversation_id) retrievedSess.add(out.conversation_id);
          for (const m of out.matches || []) retrievedSess.add(m.conversation_id);
        } else out = { error: `Unknown tool ${name}` };
      } catch (err) {
        out = { error: err.message };
      }
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(out) });
    }
  }
  if (!finalAnswer) {
    const finalResp = await bailianChat(cfg, {
      model: agentModel,
      messages: [...messages, { role: 'user', content: 'Tool search budget reached. Based strictly on the recalled evidence above, give your concise final answer now.' }],
      tools: readTools,
      tool_choice: 'none',
      temperature: 0,
      enable_thinking: false,
    });
    finalAnswer = (finalResp.choices[0].message.content || '').trim();
  }
  return { finalAnswer, retrievedSess: [...retrievedSess], trace };
}

async function answerWithDsh(cfg, dataDir, question, speakers, dshProvider, dshModel) {
  const prompt = `${SKILL_PROMPT}\n\nSTRICT BENCHMARK RULES:\n- Answer the question about a multi-session conversation between ${speakers.a} and ${speakers.b} using ONLY \`mcp__memory-cosplay__*\` tools (\`memory_known\`, \`recall_search\`, \`recall_detail\`, \`recall_raw\`). Do NOT invoke shell, file read/search, or web tools.\n- Follow Chain-of-Note progressive reasoning:\n1) Do NOT stop at \`memory_known\` alone unless it explicitly gives every concrete name/detail asked.\n2) Use \`recall_search\` (keep category='all') and batch-read ALL top/relevant chapter_ids via \`recall_detail(chapter_ids=[...])\` — they return chronologically with Facts[].\n3) Verify exact quotes, speakers, and relative vs session dates via \`recall_raw\`. For multi-hop or counterfactual questions, connect clues across ALL retrieved sessions and distinguish ${speakers.a} vs ${speakers.b} carefully.\n4) If the question asks about something never stated or based on a false premise/nonexistent person, explicitly say it is not in the conversation history.\n\nQuestion: ${question}`;
  const res = await runDshMcpAgent(cfg, {
    dataDir,
    prompt,
    provider: dshProvider,
    model: dshModel,
    timeoutMs: 180000,
  });
  return { finalAnswer: res.finalAnswer, retrievedSess: res.retrievedConvs, trace: res.toolSteps };
}

async function main() {
  const args = process.argv.slice(2);
  const convLimit = Number(args.find((a, i) => args[i - 1] === '--convs') || 2);
  const perCatPerConv = Number(args.find((a, i) => args[i - 1] === '--per-cat') || 4);
  const qConc = Math.max(1, Number(args.find((a, i) => args[i - 1] === '--q-concurrency') || 3));
  const agentBackend = args.find((a, i) => args[i - 1] === '--agent-backend') || 'bailian';
  const dshProvider = args.find((a, i) => args[i - 1] === '--dsh-provider') || process.env.DSH_PROVIDER || '';
  const dshModel = args.find((a, i) => args[i - 1] === '--dsh-model') || process.env.DSH_MODEL || '';
  const agentModel = args.find((a, i) => args[i - 1] === '--model') || (agentBackend === 'dsh' ? (dshModel || 'dsh-default') : 'qwen-plus');
  const outName = args.find((a, i) => args[i - 1] === '--out') || 'locomo_results.jsonl';

  const locomo = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'benchmarks', 'locomo10.json'), 'utf8'));
  const baseCfg = loadConfig();
  const outPath = path.join(PROJECT_ROOT, 'benchmarks', outName);
  fs.writeFileSync(outPath, '', 'utf8');

  const allResults = [];

  for (let ci = 0; ci < Math.min(convLimit, locomo.length); ci++) {
    const item = locomo[ci];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mc-locomo-${ci}-`));
    const cfg = { ...baseCfg, dataDir: tmpDir, dbPath: path.join(tmpDir, 'memory_cosplay.db'), consolidation: { ...baseCfg.consolidation, concurrency: 8, windowMaxChars: 24000 } };
    const db = openDatabase(cfg.dbPath);
    let dbClosed = false;

    try {
      const convObj = item.conversation;
      const speakers = { a: convObj.speaker_a, b: convObj.speaker_b };
      const sessNums = Object.keys(convObj)
        .map((k) => k.match(/^session_(\d+)$/)?.[1])
        .filter(Boolean)
        .map(Number)
        .sort((a, b) => a - b);

      const ingest = createIngester(db);
      inTx(db, () => {
        for (const sNum of sessNums) {
          const turns = convObj[`session_${sNum}`] || [];
          const isoDate = parseLocomoDate(convObj[`session_${sNum}_date_time`]);
          const baseMs = Date.parse(isoDate);
          const convId = `locomo:${item.sample_id}:s${sNum}`;
          const msgs = turns
            .filter((t) => t.text && String(t.text).trim())
            .map((t, idx) => ({
              message_id: `${convId}:${t.dia_id || idx}`,
              conversation_id: convId,
              turn_index: idx,
              step_index: 0,
              seq: idx,
              parent_msg_id: idx > 0 ? `${convId}:${turns[idx - 1].dia_id || (idx - 1)}` : null,
              role: idx % 2 === 0 ? 'user' : 'assistant',
              speaker: String(t.speaker || 'unknown'),
              content: `[${t.speaker}] ${String(t.text).trim()}${t.blip_caption ? ` [Image: ${t.blip_caption}]` : ''}`,
              tool_name: null,
              tool_payload: null,
              timestamp: new Date(baseMs + idx * 1000).toISOString(),
            }));
          if (msgs.length > 0) {
            ingest({
              conversation_id: convId, source: 'dsh', category: 'companion',
              title: `Session ${sNum} (${speakers.a} & ${speakers.b})`, cwd: '',
              started_at: msgs[0].timestamp, ended_at: msgs[msgs.length - 1].timestamp, meta_json: '{}',
            }, msgs);
          }
        }
      });

      const tBuild = performance.now();
      await consolidatePending(db, cfg, { limitConversations: 60, force: true, embed: false });
      await embedMissingChapters(db, cfg);
      await runDreamPass(db, cfg, { limitChapters: 60 });
      const buildSec = +((performance.now() - tBuild) / 1000).toFixed(1);
      const chapCnt = db.prepare('SELECT COUNT(*) AS c FROM chapters').get().c;
      console.log(`Conv ${item.sample_id}: sessions=${sessNums.length}, chapters=${chapCnt}, buildSec=${buildSec}, backend=${agentBackend}, model=${agentModel}`);

      if (agentBackend === 'dsh') {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        db.close();
        dbClosed = true;
      }

      // Select balanced QAs across all 5 categories
      const qas = [];
      for (const cat of [1, 2, 3, 4, 5]) {
        qas.push(...item.qa.filter((q) => q.category === cat).slice(0, perCatPerConv));
      }

      // Evaluate QAs with bounded concurrency 4
      let cursor = 0;
      async function qaWorker() {
        while (true) {
          const qi = cursor++;
          if (qi >= qas.length) break;
          const qa = qas[qi];
          const { finalAnswer, retrievedSess, trace } = agentBackend === 'dsh'
            ? await answerWithDsh(cfg, tmpDir, qa.question, speakers, dshProvider, dshModel)
            : await answerWithTools(db, cfg, qa.question, speakers, agentModel);
          const judgeResp = await bailianChat(cfg, {
            model: 'qwen-plus',
            messages: [{ role: 'user', content: getJudgePrompt(qa, finalAnswer) }],
            temperature: 0,
            max_tokens: 16,
            enable_thinking: false,
          });
          const judgeRaw = (judgeResp.choices[0].message.content || '').trim();
          const passed = /\byes\b/i.test(judgeRaw);

          const evSessions = [...new Set((qa.evidence || []).map((ev) => {
            const m = String(ev).match(/^D(\d+):/);
            return m ? `locomo:${item.sample_id}:s${m[1]}` : null;
          }).filter(Boolean))];
          const recAny = evSessions.length === 0 ? true : evSessions.some((s) => retrievedSess.includes(s));

          const rec = {
            sample_id: item.sample_id,
            category: qa.category,
            category_name: CAT_NAMES[qa.category],
            question: qa.question,
            gold: qa.category === 5 ? `(unanswerable; trap=${qa.adversarial_answer})` : qa.answer,
            hypothesis: finalAnswer,
            passed,
            recAny,
            evSessions,
            retrievedSess,
            tools: trace,
          };
          allResults.push(rec);
          fs.appendFileSync(outPath, JSON.stringify(rec) + '\n', 'utf8');
          console.log(`  [${item.sample_id} ${CAT_NAMES[qa.category]}] pass=${passed} rec=${recAny} tools=${trace.length} | ${qa.question.slice(0, 55)}`);
        }
      }
      await Promise.all(Array.from({ length: Math.min(qConc, qas.length) }, () => qaWorker()));
    } finally {
      if (!dbClosed) db.close();
      try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
    }
  }

  const byCat = {};
  for (const r of allResults) {
    const k = r.category_name;
    if (!byCat[k]) byCat[k] = { total: 0, passed: 0, recAny: 0 };
    byCat[k].total += 1;
    if (r.passed) byCat[k].passed += 1;
    if (r.recAny) byCat[k].recAny += 1;
  }
  const nonAdv = allResults.filter((r) => r.category !== 5);
  console.log(JSON.stringify({
    total: allResults.length,
    overallAccuracy: +(allResults.filter((r) => r.passed).length / allResults.length).toFixed(4),
    cat1to4Accuracy: +(nonAdv.filter((r) => r.passed).length / nonAdv.length).toFixed(4),
    overallEvidenceRecall: +(allResults.filter((r) => r.recAny).length / allResults.length).toFixed(4),
    byCat,
    failures: allResults.filter((r) => !r.passed).map((f) => ({
      cat: f.category_name, q: f.question, gold: f.gold, hyp: f.hypothesis.slice(0, 220), recAny: f.recAny, tools: f.tools,
    })),
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
