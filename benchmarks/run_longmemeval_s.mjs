import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getApiKey, loadConfig, PROJECT_ROOT } from '../src/config.mjs';
import { consolidatePending, embedMissingChapters, runDreamPass } from '../src/consolidate.mjs';
import { createIngester, inTx, openDatabase } from '../src/db.mjs';
import { TOOL_SPECS } from '../src/mcp_server.mjs';
import { memoryKnown, recallDetail, recallRaw, recallSearch } from '../src/recall.mjs';
import { runDshMcpAgent } from './dsh_driver.mjs';

const DEFAULT_DATA_PATH = process.env.LONGMEMEVAL_S_PATH || path.join(PROJECT_ROOT, 'benchmarks', 'longmemeval_s_cleaned.json');
const SKILL_PROMPT = fs.readFileSync(path.join(PROJECT_ROOT, 'SKILL.md'), 'utf8');

function parseLongMemDate(s) {
  const m = String(s || '').match(/(\d{4})\/(\d{2})\/(\d{2})\s*\([^)]*\)\s*(\d{2}):(\d{2})/);
  if (!m) return new Date().toISOString();
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00.000Z`;
}

function getOfficialJudgePrompt(task, question, answer, response, abstention) {
  if (abstention) {
    return `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${question}\n\nExplanation: ${answer}\n\nModel Response: ${response}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`;
  }
  if (['single-session-user', 'single-session-assistant', 'multi-session'].includes(task)) {
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  }
  if (task === 'temporal-reasoning') {
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  }
  if (task === 'knowledge-update') {
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  }
  if (task === 'single-session-preference') {
    return `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${question}\n\nRubric: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  }
  throw new Error(`Unknown task: ${task}`);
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

function selectStratified(data, perBucket = 2) {
  const buckets = {
    'single-session-user': [],
    'single-session-assistant': [],
    'single-session-preference': [],
    'multi-session': [],
    'temporal-reasoning': [],
    'knowledge-update': [],
    'abstention': [],
  };
  for (const item of data) {
    const b = String(item.question_id).endsWith('_abs') ? 'abstention' : item.question_type;
    if (buckets[b] && buckets[b].length < perBucket) buckets[b].push(item);
  }
  return Object.values(buckets).flat();
}

async function evalOneQuestion(entry, baseCfg, agentModel = 'qwen-plus', judgeModel = 'qwen-plus', agentOpts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-lme-'));
  const cfg = {
    ...baseCfg,
    dataDir: tmpDir,
    dbPath: path.join(tmpDir, 'memory_cosplay.db'),
    consolidation: { ...baseCfg.consolidation, concurrency: 10, windowMaxChars: 24000 },
  };
  const db = openDatabase(cfg.dbPath);
  let dbClosed = false;

  try {
    const tIng = performance.now();
    // 1. Ingest all haystack sessions into L4
    const ingest = createIngester(db);
    const seenSids = new Set();
    inTx(db, () => {
      entry.haystack_sessions.forEach((sess, idx) => {
        const sid = String(entry.haystack_session_ids[idx]);
        if (seenSids.has(sid)) return;
        seenSids.add(sid);
        const isoDate = parseLongMemDate(entry.haystack_dates[idx]);
        const baseMs = Date.parse(isoDate);
        const msgs = sess
          .filter((t) => t.content && String(t.content).trim())
          .map((t, turnIdx) => ({
            message_id: `lme:${sid}:${turnIdx}`,
            conversation_id: sid,
            turn_index: Math.floor(turnIdx / 2),
            step_index: 0,
            seq: turnIdx,
            parent_msg_id: turnIdx > 0 ? `lme:${sid}:${turnIdx - 1}` : null,
            role: t.role === 'user' ? 'user' : 'assistant',
            speaker: t.role,
            content: String(t.content).trim(),
            tool_name: null,
            tool_payload: null,
            timestamp: new Date(baseMs + turnIdx * 1000).toISOString(),
          }));
        if (msgs.length > 0) {
          ingest({
            conversation_id: sid,
            source: 'dsh',
            category: 'companion',
            title: `Session ${sid}`,
            cwd: '',
            started_at: msgs[0].timestamp,
            ended_at: msgs[msgs.length - 1].timestamp,
            meta_json: '{}',
          }, msgs);
        }
      });
    });

    const tCons = performance.now();
    // 2. Consolidate all sessions into L2/L3 chapters + embed + Dreaming L1
    await consolidatePending(db, cfg, { limitConversations: 100, force: true, embed: false });
    const consSec = +((performance.now() - tCons) / 1000).toFixed(1);
    const tEmb = performance.now();
    await embedMissingChapters(db, cfg);
    const embSec = +((performance.now() - tEmb) / 1000).toFixed(1);
    const tDream = performance.now();
    await runDreamPass(db, cfg, { limitChapters: 40 });
    const dreamSec = +((performance.now() - tDream) / 1000).toFixed(1);

    const chaptersCount = db.prepare('SELECT COUNT(*) AS c FROM chapters').get().c;
    let retrievedConvs = new Set();
    let traceTools = [];
    let finalAnswer = '';
    let dshUsage = null;

    if (agentOpts.backend === 'dsh') {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.close();
      dbClosed = true;
      const dshPrompt = `${SKILL_PROMPT}\n\nSTRICT BENCHMARK RULES:\n- Answer the user's question using ONLY the \`mcp__memory-cosplay__*\` tools (\`memory_known\`, \`recall_search\`, \`recall_detail\`, \`recall_raw\`). Do NOT invoke shell, file read/search, or web tools.\n- Current Date: ${entry.question_date}\n- Follow Chain-of-Note progressive reasoning:\n1) Call \`recall_search\` (keep category='all' unless sure; also check \`memory_known\`).\n2) For counting, ordering, comparison, or status updates, batch-read ALL candidate chapter_ids via \`recall_detail(chapter_ids=[...])\` — chapters return chronologically (oldest -> newest) with Facts[].\n3) Verify exact wording, dates, numbers, and speakers via \`recall_raw\` before concluding. Even when \`superseded_by\` is null or a later remark is casual/brief/retrospective, ALWAYS treat the LATEST-dated explicit user statement as updated ground truth.\n4) For date-difference questions ("days passed between X and Y"), count standard calendar date difference (date2 - date1). State clearly if an asked item/event never occurred after verifying with \`recall_search\` + \`recall_raw\`.\n\nUser Question: ${entry.question}`;
      const dshRes = await runDshMcpAgent(cfg, {
        dataDir: tmpDir,
        prompt: dshPrompt,
        provider: agentOpts.dshProvider || '',
        model: agentOpts.dshModel || '',
        timeoutMs: 180000,
      });
      finalAnswer = dshRes.finalAnswer;
      retrievedConvs = new Set(dshRes.retrievedConvs);
      traceTools = dshRes.toolSteps;
      dshUsage = dshRes.usage;
    } else {
    // 3. Real Agentic Progressive Recall loop (no direct haystack in context!)
    const readTools = TOOL_SPECS
      .filter((t) => ['memory_known', 'recall_search', 'recall_detail', 'recall_raw'].includes(t.name))
      .map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));

    const messages = [
      {
        role: 'system',
        content: `${SKILL_PROMPT}\n\nYou are answering a user's question using ONLY progressive recall tools over past chat history. Current Date: ${entry.question_date}. Follow Chain-of-Note progressive reasoning:\n1) Call recall_search (keep category='all' unless sure; also check memory_known).\n2) For counting, ordering, comparison, or status updates, batch-read ALL candidate chapter_ids via recall_detail(chapter_ids=[...]) — chapters return chronologically (oldest -> newest) with Facts[].\n3) Verify exact wording, dates, numbers, and speakers via recall_raw before concluding. For knowledge updates, even if a newer session's user remark is brief or phrased casually/retrospectively, ALWAYS treat the LATEST-dated explicit user statement as the updated ground truth over conflicting earlier sessions.\n4) For date-difference questions ("days passed between X and Y"), count standard calendar date difference (date2 - date1). Only after verifying with recall_search + recall_raw, state clearly if an asked item/event never occurred.`,
      },
      { role: 'user', content: entry.question },
    ];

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
        traceTools.push({ name, args });

        let out;
        try {
          if (name === 'memory_known') out = memoryKnown(db, args);
          else if (name === 'recall_search') {
            out = await recallSearch(db, cfg, args);
            for (const c of out.chapters || []) retrievedConvs.add(c.conversation_id);
          } else if (name === 'recall_detail') {
            out = recallDetail(db, args);
            for (const c of out.chapters || []) retrievedConvs.add(c.conversation_id);
          } else if (name === 'recall_raw') {
            out = recallRaw(db, cfg, args);
            if (out.conversation_id) retrievedConvs.add(out.conversation_id);
            for (const m of out.matches || []) retrievedConvs.add(m.conversation_id);
          } else out = { error: `Unknown tool ${name}` };
        } catch (err) {
          out = { error: err.message };
        }

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(out),
        });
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
    }

    // 4. Official LongMemEval binary judge
    const isAbs = String(entry.question_id).endsWith('_abs');
    const judgePrompt = getOfficialJudgePrompt(entry.question_type, entry.question, entry.answer, finalAnswer, isAbs);
    const judgeResp = await bailianChat(cfg, {
      model: judgeModel,
      messages: [{ role: 'user', content: judgePrompt }],
      temperature: 0,
      max_tokens: 16,
      enable_thinking: false,
    });
    const judgeText = (judgeResp.choices[0].message.content || '').trim();
    const passed = /\byes\b/i.test(judgeText);

    const answerSids = entry.answer_session_ids || [];
    const anyHit = answerSids.length === 0 ? true : answerSids.some((s) => retrievedConvs.has(s));
    const allHit = answerSids.length === 0 ? true : answerSids.every((s) => retrievedConvs.has(s));

    return {
      question_id: entry.question_id,
      bucket: isAbs ? 'abstention' : entry.question_type,
      question: entry.question,
      gold_answer: entry.answer,
      hypothesis: finalAnswer,
      passed,
      judge_raw: judgeText,
      session_recall_any: anyHit,
      session_recall_all: allHit,
      answer_sessions: answerSids,
      retrieved_sessions: [...retrievedConvs],
      tool_steps: traceTools,
      ...(dshUsage ? { dsh_usage: dshUsage } : {}),
      haystack_count: seenSids.size,
      chapters_count: chaptersCount,
      timing: { consSec, embSec, dreamSec },
    };
  } finally {
    if (!dbClosed) db.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
}

async function main() {
  const args = process.argv.slice(2);
  const perBucket = Number(args.find((a, i) => args[i - 1] === '--per-bucket') || 2);
  const maxQ = Number(args.find((a, i) => args[i - 1] === '--limit') || 0);
  const qConc = Math.max(1, Number(args.find((a, i) => args[i - 1] === '--q-concurrency') || 3));
  const agentBackend = args.find((a, i) => args[i - 1] === '--agent-backend') || 'bailian';
  const dshProvider = args.find((a, i) => args[i - 1] === '--dsh-provider') || process.env.DSH_PROVIDER || '';
  const dshModel = args.find((a, i) => args[i - 1] === '--dsh-model') || process.env.DSH_MODEL || '';
  const agentModel = args.find((a, i) => args[i - 1] === '--model') || (agentBackend === 'dsh' ? (dshModel || 'dsh-default') : 'qwen-plus');
  const dataPath = args.find((a, i) => args[i - 1] === '--data') || DEFAULT_DATA_PATH;
  const outName = args.find((a, i) => args[i - 1] === '--out') || 'longmemeval_s_results.jsonl';
  const qidFilter = args.find((a, i) => args[i - 1] === '--qids');
  const qidSet = qidFilter ? new Set(qidFilter.split(',').map((s) => s.trim()).filter(Boolean)) : null;
  const resume = args.includes('--resume');

  const baseCfg = loadConfig();
  const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
  const rawSample = qidSet ? data.filter((item) => qidSet.has(item.question_id)) : selectStratified(data, perBucket);
  const fullSample = maxQ > 0 ? rawSample.slice(0, maxQ) : rawSample;
  const outPath = path.join(PROJECT_ROOT, 'benchmarks', outName);

  const existingById = new Map();
  if (resume && fs.existsSync(outPath)) {
    for (const line of fs.readFileSync(outPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
      try { const row = JSON.parse(line); existingById.set(row.question_id, row); } catch {}
    }
  } else {
    fs.writeFileSync(outPath, '', 'utf8');
  }

  const sample = fullSample.filter((item) => !existingById.has(item.question_id));
  console.log(`Running LongMemEval benchmark: ${sample.length} to run (${existingById.size} resumed, ${perBucket}/bucket), backend=${agentBackend}, qConc=${qConc}, agentModel=${agentModel}, data=${path.basename(dataPath)}`);

  const runResults = new Array(sample.length);
  let cursor = 0;
  let done = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= sample.length) break;
      const entry = sample[idx];
      const t0 = performance.now();
      const res = await evalOneQuestion(entry, baseCfg, agentModel, 'qwen-plus', { backend: agentBackend, dshProvider, dshModel });
      res.elapsedSec = +((performance.now() - t0) / 1000).toFixed(1);
      runResults[idx] = res;
      done += 1;
      fs.appendFileSync(outPath, JSON.stringify(res) + '\n', 'utf8');
      console.log(`[${done}/${sample.length}] ${res.bucket} | pass=${res.passed} | recAny=${res.session_recall_any} | tools=${res.tool_steps.length} | ${res.elapsedSec}s | ${res.question.slice(0, 60)}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(qConc, Math.max(1, sample.length)) }, () => worker()));
  const results = fullSample.map((it) => existingById.get(it.question_id) || runResults.find((r) => r?.question_id === it.question_id)).filter(Boolean);

  const byBucket = {};
  for (const r of results) {
    if (!byBucket[r.bucket]) byBucket[r.bucket] = { total: 0, passed: 0, recAny: 0, recAll: 0 };
    byBucket[r.bucket].total += 1;
    if (r.passed) byBucket[r.bucket].passed += 1;
    if (r.session_recall_any) byBucket[r.bucket].recAny += 1;
    if (r.session_recall_all) byBucket[r.bucket].recAll += 1;
  }

  const summary = {
    total: results.length,
    overallAccuracy: +(results.filter((r) => r.passed).length / results.length).toFixed(4),
    overallSessionRecallAny: +(results.filter((r) => r.session_recall_any).length / results.length).toFixed(4),
    overallSessionRecallAll: +(results.filter((r) => r.session_recall_all).length / results.length).toFixed(4),
    byBucket,
    failures: results.filter((r) => !r.passed).map((r) => ({
      question_id: r.question_id,
      bucket: r.bucket,
      question: r.question,
      gold: r.gold_answer,
      hyp: r.hypothesis.slice(0, 260),
      recAny: r.session_recall_any,
      recAll: r.session_recall_all,
      tools: r.tool_steps,
    })),
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
