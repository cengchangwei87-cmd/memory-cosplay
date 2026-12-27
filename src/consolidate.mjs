import { chatCompletionJson, dotUnit, embedTexts, float32ToBlob, isBailianConfigured } from './bailian.mjs';
import { getWatermark, inTx, nextPrefixedId, setWatermark } from './db.mjs';

const L1_CATEGORIES = new Set(['preference', 'identity', 'project_state', 'relationship']);
const L1_SCOPES = new Set(['global', 'companion', 'engineering']);
const L1_CAT_ALIASES = { habit: 'preference', hobby: 'preference', trait: 'preference', profile: 'identity', bio: 'identity', project: 'project_state', status: 'project_state', task: 'project_state', engineering: 'project_state', family: 'relationship', friend: 'relationship' };
const META_TOPIC_NOISE = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'was', 'were', 'are', 'have', 'had', 'has', 'about', 'user', 'assistant', 'session', 'chapter', 'chat', 'talk', '话', '对话', '记忆', '用户', '助手', '记录', '总结', '问题', '情况', '内容', '进行', '相关', '一个', '一些', '什么', '怎么', '后来', '目前', '已经']);

function normalizeL1Meta(rawCat, rawScope) {
  let catStr = String(rawCat || 'preference').trim().toLowerCase();
  let scopeStr = String(rawScope || '').trim().toLowerCase();
  if (catStr.includes('/')) {
    const [cPart, sPart] = catStr.split('/').map((s) => s.trim());
    catStr = cPart;
    if ((!scopeStr || scopeStr === 'global') && L1_SCOPES.has(sPart)) scopeStr = sPart;
  }
  const category = L1_CATEGORIES.has(catStr) ? catStr : (L1_CAT_ALIASES[catStr] || 'preference');
  const scope = L1_SCOPES.has(scopeStr) ? scopeStr : 'global';
  return { category, scope };
}

function topicTokens(ch) {
  const txt = `${ch.title || ''} ${ch.keywords || ''} ${ch.brief || ''}`;
  const out = new Set();
  for (const w of txt.toLowerCase().match(/[a-z0-9]{3,}/g) || []) {
    if (!META_TOPIC_NOISE.has(w)) out.add(w);
  }
  for (const seg of txt.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    const chars = [...seg];
    for (let i = 0; i <= chars.length - 2; i++) {
      const bg = chars.slice(i, i + 2).join('');
      if (!META_TOPIC_NOISE.has(bg)) out.add(bg);
    }
  }
  return out;
}

/** Reject cross-topic, equal-time/cyclic, or cross-category false supersedes (e.g., companion vs engineering). */
export function canSupersedeChapter(oldCh, newCh) {
  if (!oldCh || !newCh || oldCh.chapter_id === newCh.chapter_id) return false;
  const oldAt = String(oldCh.start_at || '');
  const newAt = String(newCh.start_at || '');
  if (oldAt > newAt) return false;
  if (oldAt === newAt) {
    if (oldCh.conversation_id !== newCh.conversation_id) return false;
    if (Number(oldCh.start_seq) >= Number(newCh.start_seq)) return false;
  }
  if (newCh.superseded_by === oldCh.chapter_id) return false;
  if (oldCh.category !== newCh.category && oldCh.category !== 'general' && newCh.category !== 'general') return false;
  if (oldCh.persona && newCh.persona && oldCh.persona !== newCh.persona) return false;

  const sameConv = oldCh.conversation_id === newCh.conversation_id;
  let sim = null;
  if (oldCh.embedding && newCh.embedding) {
    const vOld = new Float32Array(oldCh.embedding.buffer, oldCh.embedding.byteOffset, oldCh.embedding.byteLength / 4);
    const vNew = new Float32Array(newCh.embedding.buffer, newCh.embedding.byteOffset, newCh.embedding.byteLength / 4);
    sim = dotUnit(vOld, vNew);
    if (sim < (sameConv ? 0.45 : 0.60)) return false;
  }

  // Always verify lexical topic continuity when embeddings are absent or similarity is below high-confidence threshold
  if (sim === null || sim < (sameConv ? 0.65 : 0.72)) {
    const oldTok = topicTokens(oldCh);
    const newTok = topicTokens(newCh);
    let shared = 0;
    for (const t of oldTok) if (newTok.has(t)) { shared += 1; break; }
    if (shared === 0) return false;
  }
  return true;
}

function isPredominantlyChinese(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjk === 0) return false;
  const latinWords = (s.match(/[A-Za-z0-9_]+/g) || []).length;
  return cjk >= 12 || cjk * 2 >= latinWords;
}

const PROMPT_ZH = `你是记忆整理器。任务是把对话原话整理为历史章节（客观记录“发生过什么”），严格返回 JSON。
规则：
1. 必须使用中文整理，但严禁跨语言翻译对话中的英文专有名词、人名、地名、学位/专业、活动名、文件名、代码标识符、具体数字与相对时间表达。
2. 只依据给出的原话，禁止脑补未说出的动机或事实；必须原样保留决定与后续纠正。
3. 特别注意保留用户顺带提及的个人背景与具体事实（学历/专业/职业/物品/次数/地点/偏好/事件变化等），即使当轮主话题是咨询其它建议，也必须把这些个人事实原词写进 keywords、facts 和 detail。
4. 篇幅分配原则：优先完整保留【用户】说过的每一条个人事实、次数、数量、日期与状态变化；对【助手】给出的长篇清单/菜单/酒店/工具建议只用一句话概括要点，绝不能为了复述助手建议而省略用户的顺带陈述。
5. 必须使用提供的真实 message_id 作为边界，绝不能编造或修改 message_id。
6. 若存在 open_chapter 且本段开头仍在延续同一话题，用 continue_open_chapter 续写；否则填 null。
7. 凝聚与工作接续规则：约 25 条以内的常规连续问答/追问通常合并为 1 章（仅在话题彻底切换时拆为 2 章），严禁把每两三句对话拆成零碎微章节。如果是工作/工程/编程/写作交付类任务，必须在 facts、detail 和 open_threads 中准确记下工作目录与文件名、改了什么/产出了什么、已验证命令及通过/失败结果；当任务尚未完结或随时需要下一轮接着做时，open_threads 务必写清“目标/文件; 已完成进度; 下一步待办或卡点”（已彻底收尾完成才留空）。
8. facts 按实际信息密度提取本段全部关键原子事实（不强凑、也不要为了卡数量而丢弃用户顺带提到的事实；含说话人、项目/文件名、关键决策、数量、日期与状态变化），detail 用客观第三人称按“背景 → 关键过程/个人事实 → 结论/修正”撰写。

返回严格 JSON：
{
  "continue_open_chapter": null | {
    "end_message_id": "消息ID",
    "detail_append": "补充到原章节detail末尾的新进展",
    "facts_append": ["[说话人] 新增原子事实"],
    "keywords_append": ["新关键词"],
    "open_threads": "更新后的未完结事项（可为空）"
  },
  "new_chapters": [
    {
      "start_message_id": "起始消息ID",
      "end_message_id": "结束消息ID",
      "category": "companion" | "engineering" | "general",
      "title": "简短定位标题",
      "brief": "不超过80字的一句话概要",
      "keywords": ["关键词1", "关键词2"],
      "facts": ["[用户] 具体事实、次数、日期或状态更新"],
      "detail": "不超过800字的详细经过",
      "open_threads": "未完结事项（可为空）"
    }
  ]
}`;

const PROMPT_EN = `You are a memory consolidator. Turn raw conversation messages into factual episodic chapters (recording what happened and what each speaker stated). Return strict JSON.
Rules:
1. Write all fields (title, brief, keywords, facts, detail, open_threads) strictly in English. Preserve exact names, places, brands, degrees, counts, durations, files, code symbols, and relative time phrases (e.g., "last Saturday", "3 weeks ago", "last month") verbatim.
2. Rely ONLY on the provided messages. Never invent motives or facts, and accurately reflect any decisions or later corrections.
3. Capture incidental personal facts & updates mentioned in passing by any speaker (e.g., education, job loss/change, relocation, items to pick up/return, trips and exact durations, counts like "tried four restaurants", pre-approved amounts, favorite styles/hobbies, hotel/tool preferences) even when the turn focuses on another topic; put those exact terms in keywords, facts, and detail.
4. Budget rule: Prioritize 100% of USER facts, counts, numbers, dates, purchases, and state updates over lengthy assistant advice. Summarize assistant lists/recipes/recommendations concisely in 1 short phrase instead of enumerating brands/items, so NO casual user detail is ever omitted.
5. Attribute facts clearly to speakers when speaker names appear in the text (e.g., [Jon], [Gina], [Caroline]). Use only real message_id boundaries from the transcript; never fabricate or alter IDs.
6. Cohesion & handoff rule: Merge continuous Q&A, follow-ups, and related sub-topics within a session window (~<=25 messages) into 1 cohesive chapter (split into 2 only on a major unrelated topic pivot); never fragment a short conversation into tiny micro-chapters. For work/engineering tasks, record exact repo/file paths, edited components, verification outcomes, blockers, and concrete next steps in open_threads ("Goal/files; done so far; next steps/blockers", empty only if completely finished).
7. If open_chapter is provided and the window starts by continuing that topic, use continue_open_chapter; otherwise set it to null. Extract all distinct standalone atomic assertions in facts[] proportional to the information density (never drop casual user facts just to hit a fixed count cap).

Return strict JSON:
{
  "continue_open_chapter": null | {
    "end_message_id": "message ID",
    "detail_append": "new developments appended to existing chapter detail",
    "facts_append": ["[Speaker] standalone atomic fact"],
    "keywords_append": ["new keyword"],
    "open_threads": "updated open threads (or empty string)"
  },
  "new_chapters": [
    {
      "start_message_id": "start message ID",
      "end_message_id": "end message ID",
      "category": "companion" | "engineering" | "general",
      "title": "concise English title",
      "brief": "one-sentence summary under 25 words",
      "keywords": ["keyword1", "keyword2"],
      "facts": ["[Speaker] standalone atomic fact with exact item, number, place, or date"],
      "detail": "factual narrative under 250 words covering background, incidental personal facts, key events, and updates",
      "open_threads": "open threads (or empty string)"
    }
  ]
}`;

function buildWindows(msgs, maxChars = 20000, maxSingle = 4000) {
  const wins = [];
  let cur = [], chars = 0;
  for (const m of msgs) {
    const body = m.content.length > maxSingle ? `${m.content.slice(0, maxSingle)}\n[...长文本已截断，完整原文见L4...]` : m.content;
    const line = `[${m.message_id} | ${m.timestamp} | ${m.role}] ${body}`;
    // Keep user+assistant pair together unless window is significantly over budget
    const canSplit = m.role === 'user' || chars > maxChars * 1.25;
    if (cur.length > 0 && canSplit && chars + line.length > maxChars) {
      wins.push(cur); cur = []; chars = 0;
    }
    cur.push({ ...m, promptLine: line });
    chars += line.length + 1;
  }
  if (cur.length > 0) wins.push(cur);
  return wins;
}

export async function consolidateConversation(db, cfg, convId, opts = {}) {
  const conv = db.prepare('SELECT * FROM conversations WHERE conversation_id = ?').get(convId);
  if (!conv) throw new Error(`Conversation not found: ${convId}`);

  const wmKey = `consolidate:${convId}`;
  const wm = getWatermark(db, wmKey);
  const lastSeq = wm ? Number(wm.cursor_value) : -1;
  const roleSql = (opts.includeTools ?? cfg?.consolidation?.defaultIncludeTools) ? '' : "AND role IN ('user', 'assistant')";

  const newMsgs = db.prepare(`SELECT message_id, seq, role, content, timestamp FROM raw_messages WHERE conversation_id = ? AND seq > ? ${roleSql} ORDER BY seq ASC`).all(convId, lastSeq);
  if (newMsgs.length === 0) return { conversation_id: convId, status: 'up_to_date', new_messages: 0, chapters_created: 0, chapters_updated: 0 };

  const minMsgs = cfg?.consolidation?.minNewMessages ?? 12;
  const idleMs = (cfg?.consolidation?.idleMinutes ?? 30) * 60000;
  const isIdle = Date.now() - Date.parse(newMsgs[newMsgs.length - 1].timestamp) >= idleMs;
  if (!opts.force && newMsgs.length < minMsgs && !isIdle) {
    return { conversation_id: convId, status: 'deferred', reason: `only ${newMsgs.length} new messages (< ${minMsgs})`, chapters_created: 0, chapters_updated: 0 };
  }

  const wins = buildWindows(newMsgs, cfg?.consolidation?.windowMaxChars || 20000, cfg?.consolidation?.maxSingleMsgChars || 4000);
  if (opts.dryRun) return { conversation_id: convId, status: 'dry_run', new_messages: newMsgs.length, windows: wins.length };

  let openChapterId = wm?.open_chapter_id || null;
  let created = 0, updated = 0;

  for (const win of wins) {
    const openCh = openChapterId ? db.prepare('SELECT * FROM chapters WHERE chapter_id = ?').get(openChapterId) : null;
    const useZh = isPredominantlyChinese(win.map((m) => m.content).join('\n'));
    const sysPrompt = useZh ? PROMPT_ZH : PROMPT_EN;
    const header = useZh
      ? `会话ID: ${conv.conversation_id} | 来源: ${conv.source} | 默认分类: ${conv.category} | 标题: ${conv.title || '(无)'}${conv.cwd ? ` | 工作目录: ${conv.cwd}` : ''}`
      : `Conversation ID: ${conv.conversation_id} | Source: ${conv.source} | Category: ${conv.category} | Title: ${conv.title || '(none)'}${conv.cwd ? ` | CWD: ${conv.cwd}` : ''}`;
    const openTxt = useZh
      ? (openCh ? `\n当前未完结章节 (open_chapter):\n- chapter_id: ${openCh.chapter_id}\n- title: ${openCh.title}\n- brief: ${openCh.brief}\n- end_message_id: ${openCh.end_msg_id}` : '\n当前无未完结章节 (open_chapter = null)')
      : (openCh ? `\nOpen chapter (open_chapter):\n- chapter_id: ${openCh.chapter_id}\n- title: ${openCh.title}\n- brief: ${openCh.brief}\n- end_message_id: ${openCh.end_msg_id}` : '\nNo open chapter (open_chapter = null)');
    const turnLabel = useZh ? '待整理原话（按时间顺序）：' : 'Conversation turns (chronological order):';
    let res;
    try {
      res = await chatCompletionJson(cfg, [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: `${header}${openTxt}\n\n${turnLabel}\n${win.map((m) => m.promptLine).join('\n')}` },
      ]);
    } catch (err) {
      // Content-filter 400 (e.g. data_inspection_failed) on one window must not abort an entire multi-session run:
      // preserve a pointer chapter so L4 recall_raw remains reachable and advance the watermark cleanly.
      if (err?.status === 400 && /data_inspection_failed|inappropriate/i.test(err.message)) {
        res = {
          continue_open_chapter: null,
          new_chapters: [{
            start_message_id: win[0].message_id,
            end_message_id: win[win.length - 1].message_id,
            category: conv.category,
            title: conv.title || `对话片段 (${win[0].timestamp.slice(0, 10)})`,
            brief: '该片段触发远端模型内容安全过滤未自动摘要，可通过 recall_raw 查看原话。',
            keywords: [],
            detail: '远端整理模型返回内容安全过滤（data_inspection_failed），保留原话锚点供 recall_raw 按需读取。',
            open_threads: '',
          }],
        };
      } else {
        throw err;
      }
    }

    const idxMap = new Map(win.map((m, idx) => [m.message_id, { ...m, idx }]));
    let cursorIdx = -1;

    inTx(db, () => {
      const now = new Date().toISOString();
      if (res.continue_open_chapter && openCh) {
        const cont = res.continue_open_chapter;
        const eHit = idxMap.get(cont.end_message_id);
        if (eHit) {
          const appendDetail = String(cont.detail_append || '').trim();
          const appendFacts = Array.isArray(cont.facts_append) ? cont.facts_append.map((f) => String(f || '').trim()).filter(Boolean) : [];
          const factTxt = appendFacts.length ? `\nFacts:\n${appendFacts.map((f) => `- ${f}`).join('\n')}` : '';
          const merged = `${openCh.detail}\n${appendDetail}${factTxt}`.trim();
          const appendKw = (Array.isArray(cont.keywords_append) ? cont.keywords_append : []).map((k) => String(k || '').trim()).filter(Boolean);
          const threads = cont.open_threads !== undefined ? String(cont.open_threads) : openCh.open_threads;
          if (merged.length <= 4000) {
            const kw = [openCh.keywords, ...appendKw].filter(Boolean).join(' ').trim();
            db.prepare('UPDATE chapters SET end_seq = ?, end_msg_id = ?, end_at = ?, detail = ?, keywords = ?, open_threads = ?, updated_at = ? WHERE chapter_id = ?')
              .run(eHit.seq, eHit.message_id, eHit.timestamp, merged, kw, threads, now, openCh.chapter_id);
            updated += 1;
            openChapterId = threads.trim() ? openCh.chapter_id : null;
          } else {
            // Roll over to a continuation chapter instead of silently truncating the newest appended facts.
            db.prepare("UPDATE chapters SET open_threads = '', updated_at = ? WHERE chapter_id = ?")
              .run(now, openCh.chapter_id);
            const chapterId = nextPrefixedId(db, 'chapters', 'C', 4);
            const contTitle = `${openCh.title}（续）`.slice(0, 120);
            const contBrief = `承接 ${openCh.chapter_id}：${appendDetail || appendFacts[0] || openCh.brief}`.replace(/\s+/g, ' ').slice(0, 160);
            const contKw = (appendKw.length ? appendKw.join(' ') : openCh.keywords).trim();
            const contFactBlock = appendFacts.length ? `Facts:\n${appendFacts.map((f) => `- ${f}`).join('\n')}\n\n` : '';
            const contDetail = `${contFactBlock}${appendDetail || contBrief}`.trim();
            db.prepare(`
              INSERT INTO chapters(
                chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id,
                start_at, end_at, title, brief, keywords, detail, open_threads, status, model, created_at, updated_at
              ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
            `).run(chapterId, conv.conversation_id, conv.source, openCh.category || conv.category, conv.persona || '', win[0].seq, eHit.seq, win[0].message_id, eHit.message_id, win[0].timestamp, eHit.timestamp, contTitle, contBrief, contKw, contDetail, threads, cfg?.bailian?.consolidationModel || 'qwen-flash', now, now);
            created += 1;
            openChapterId = threads.trim() ? chapterId : null;
          }
          cursorIdx = Math.max(cursorIdx, eHit.idx);
        }
      }

      const list = Array.isArray(res.new_chapters) ? res.new_chapters : [];
      for (const ch of list) {
        const nextIdx = Math.min(cursorIdx + 1, win.length - 1);
        let sHit = idxMap.get(ch.start_message_id);
        let eHit = idxMap.get(ch.end_message_id);
        // Skip entries where BOTH boundaries are hallucinated unless nothing else exists
        if (!sHit && !eHit && list.length > 1) continue;
        if (!sHit) sHit = { ...win[nextIdx], idx: nextIdx };
        if (!eHit) eHit = { ...win[Math.max(sHit.idx, win.length - 1)], idx: Math.max(sHit.idx, win.length - 1) };
        if (sHit.seq > eHit.seq) [sHit, eHit] = [eHit, sHit];

        const chapterId = nextPrefixedId(db, 'chapters', 'C', 4);
        const category = ['companion', 'engineering', 'general'].includes(ch.category) ? ch.category : conv.category;
        const title = String(ch.title || `${conv.title || conv.conversation_id} 片段`).slice(0, 120);
        const brief = String(ch.brief || title).slice(0, 160);
        const keywords = Array.isArray(ch.keywords) ? ch.keywords.map((k) => String(k).trim()).filter(Boolean).join(' ') : String(ch.keywords || '');
        const facts = Array.isArray(ch.facts) ? ch.facts.map((f) => String(f || '').trim()).filter(Boolean) : [];
        const baseDetail = String(ch.detail || brief).trim();
        const factBlock = facts.length ? `Facts:\n${facts.map((f) => `- ${f}`).join('\n')}\n\n` : '';
        const detail = `${factBlock}${baseDetail}`.trim();
        const threads = String(ch.open_threads || '');

        db.prepare(`
          INSERT INTO chapters(
            chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id,
            start_at, end_at, title, brief, keywords, detail, open_threads, status, model, created_at, updated_at
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
        `).run(chapterId, conv.conversation_id, conv.source, category, conv.persona || '', sHit.seq, eHit.seq, sHit.message_id, eHit.message_id, sHit.timestamp, eHit.timestamp, title, brief, keywords, detail, threads, cfg?.bailian?.consolidationModel || 'qwen-flash', now, now);

        created += 1;
        cursorIdx = Math.max(cursorIdx, eHit.idx);
        openChapterId = threads.trim() ? chapterId : null;
      }

      // Advance watermark through last covered message (or whole window if model explicitly omitted chapters)
      const advanceSeq = cursorIdx >= 0 ? win[cursorIdx].seq : win[win.length - 1].seq;
      setWatermark(db, wmKey, advanceSeq, openChapterId);
    });
  }

  if (isBailianConfigured(cfg) && opts.embed !== false) await embedMissingChapters(db, cfg, { conversationId: convId });
  return { conversation_id: convId, status: 'consolidated', new_messages: newMsgs.length, windows: wins.length, chapters_created: created, chapters_updated: updated };
}

export async function consolidatePending(db, cfg, opts = {}) {
  if (opts.conversationId) {
    return { processed: 1, results: [await consolidateConversation(db, cfg, opts.conversationId, { ...opts, force: true })] };
  }
  const limit = Math.max(1, Math.min(200, Number(opts.limitConversations) || 5));
  const conds = [];
  const filterParams = [];
  if (opts.source) { conds.push('c.source = ?'); filterParams.push(String(opts.source).trim()); }
  if (opts.category && opts.category !== 'all') { conds.push('c.category = ?'); filterParams.push(String(opts.category).trim()); }
  if (opts.persona) { conds.push("(c.persona = ? OR c.persona = '')"); filterParams.push(String(opts.persona).trim()); }
  const whereExtra = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  // Single SQL query finds conversations that actually have unconsolidated messages
  const pendingAll = db.prepare(`
    SELECT c.conversation_id, c.started_at, c.ended_at
    FROM conversations c
    JOIN raw_messages r ON r.conversation_id = c.conversation_id
    LEFT JOIN sync_watermarks w ON w.target_key = 'consolidate:' || c.conversation_id
    ${whereExtra}
    GROUP BY c.conversation_id
    HAVING MAX(r.seq) > COALESCE(CAST(w.cursor_value AS INTEGER), -1)
    ORDER BY c.ended_at DESC
  `).all(...filterParams);
  const pending = pendingAll.slice(0, limit);
  // Process selected batch chronologically so chapter IDs flow forward in time
  pending.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));

  const concurrency = Math.max(1, Math.min(12, cfg?.consolidation?.concurrency || 3));
  const results = [];
  let consolidated = 0;

  for (let i = 0; i < pending.length && consolidated < limit; i += concurrency) {
    const batch = pending.slice(i, Math.min(i + concurrency, pending.length));
    const batchRes = await Promise.all(batch.map(async (c) => {
      try {
        return await consolidateConversation(db, cfg, c.conversation_id, opts);
      } catch (err) {
        return { conversation_id: c.conversation_id, status: 'error', error: err.message || String(err) };
      }
    }));
    for (const r of batchRes) {
      if (r.status !== 'up_to_date') results.push(r);
      if (r.status === 'consolidated' || r.status === 'dry_run') consolidated += 1;
    }
  }
  return { processed: results.length, remaining_pending: Math.max(0, pendingAll.length - consolidated), results };
}

export async function embedMissingChapters(db, cfg, opts = {}) {
  if (!isBailianConfigured(cfg)) return { skipped: true, reason: 'Bailian API key not configured', embedded: 0 };
  const model = cfg?.bailian?.embeddingModel || 'text-embedding-v4';
  const embedTag = `${model}#ctx2`;
  const rows = db.prepare(`
    SELECT chapter_id, category, conversation_id, start_at, title, brief, keywords, detail FROM chapters
    WHERE status = 'active' AND (embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?)
      ${opts.conversationId ? 'AND conversation_id = ?' : ''}
  `).all(...(opts.conversationId ? [embedTag, opts.conversationId] : [embedTag]));

  if (rows.length === 0) return { embedded: 0, model: embedTag };
  // Anthropic Contextual Retrieval + Fact-Augmented Embedding: include date, metadata, brief, keywords, and detail/facts
  const texts = rows.map((r) => `[${r.start_at.slice(0, 10)} | ${r.category} | ${r.conversation_id}]\n${r.title}\n${r.brief}\n${r.keywords}\n${String(r.detail || '').slice(0, 1000)}`.trim());
  const vecs = new Array(rows.length).fill(null);
  const bSize = Math.max(1, Math.min(10, cfg?.bailian?.embeddingBatchSize || 10));
  for (let i = 0; i < texts.length; i += bSize) {
    const chunk = texts.slice(i, i + bSize);
    try {
      const part = await embedTexts(cfg, chunk);
      for (let j = 0; j < part.length; j++) vecs[i + j] = part[j];
    } catch (err) {
      if (err?.status === 400) {
        for (let j = 0; j < chunk.length; j++) {
          try { vecs[i + j] = (await embedTexts(cfg, [chunk[j]]))[0]; } catch { /* skip single flagged text */ }
        }
      } else {
        throw err;
      }
    }
  }
  const now = new Date().toISOString();
  let embedded = 0;
  inTx(db, () => {
    const upd = db.prepare('UPDATE chapters SET embedding = ?, embedding_model = ?, updated_at = ? WHERE chapter_id = ?');
    for (let i = 0; i < rows.length; i++) {
      if (!vecs[i]) continue;
      upd.run(float32ToBlob(vecs[i]), embedTag, now, rows[i].chapter_id);
      embedded += 1;
    }
  });
  return { embedded, model: embedTag };
}

export function memoryUpdateKnown(db, args = {}) {
  const action = String(args.action || '').trim();
  if (!['upsert_candidate', 'promote', 'revise', 'mark_outdated'].includes(action)) throw new Error(`Invalid action: ${action}`);

  const evIn = Array.isArray(args.evidence_chapter_ids) ? args.evidence_chapter_ids.map((x) => String(x).trim()).filter(Boolean) : [];
  if (action !== 'mark_outdated' && evIn.length === 0) throw new Error('evidence_chapter_ids is required');
  for (const cid of evIn) if (!db.prepare('SELECT 1 FROM chapters WHERE chapter_id = ?').get(cid)) throw new Error(`Chapter not found: ${cid}`);

  const now = new Date().toISOString();
  if (action === 'mark_outdated') {
    const targetId = String(args.memory_id || '').trim();
    const target = db.prepare('SELECT persona, scope FROM long_term_memories WHERE memory_id = ?').get(targetId);
    if (!target) return { memory_id: targetId, updated: false, status: 'outdated' };
    const reqPersona = args.persona ? String(args.persona).trim() : '';
    // When caller specifies persona (normal assistant usage), prevent marking another persona's non-global memory outdated.
    // Omitting persona preserves global maintenance / Dreaming admin behavior intentionally.
    if (reqPersona && target.scope !== 'global' && target.persona && target.persona !== reqPersona) {
      throw new Error(`Persona mismatch: memory ${targetId} (${target.persona}) does not match caller persona (${reqPersona})`);
    }
    const info = db.prepare("UPDATE long_term_memories SET status = 'outdated', updated_at = ? WHERE memory_id = ?").run(now, targetId);
    return { memory_id: targetId, updated: info.changes > 0, status: 'outdated' };
  }

  const existing = args.memory_id ? db.prepare('SELECT * FROM long_term_memories WHERE memory_id = ?').get(String(args.memory_id).trim()) : null;
  if (args.memory_id && !existing) throw new Error(`Memory not found: ${args.memory_id}`);
  const normMeta = existing
    ? { category: existing.category, scope: existing.scope }
    : normalizeL1Meta(args.category, args.scope);
  const targetPersona = existing ? (existing.persona || '') : String(args.persona || '').trim();
  if (targetPersona && normMeta.scope !== 'global') {
    const getChPersona = db.prepare('SELECT persona FROM chapters WHERE chapter_id = ?');
    for (const cid of evIn) {
      const cp = getChPersona.get(cid)?.persona || '';
      if (cp && cp !== targetPersona) {
        throw new Error(`Persona mismatch: chapter ${cid} (${cp}) does not match memory persona (${targetPersona})`);
      }
    }
  }
  const mergedEv = [...new Set([...(existing ? JSON.parse(existing.evidence_chapters || '[]') : []), ...evIn])];

  if (action === 'upsert_candidate') {
    const summary = String(args.summary || '').trim();
    if (!summary) throw new Error('summary is required');
    if (existing) {
      db.prepare('UPDATE long_term_memories SET summary = ?, evidence_chapters = ?, evidence_count = ?, updated_at = ? WHERE memory_id = ?')
        .run(summary, JSON.stringify(mergedEv), mergedEv.length, now, existing.memory_id);
      return { memory_id: existing.memory_id, status: existing.status, evidence_count: mergedEv.length };
    }
    const id = nextPrefixedId(db, 'long_term_memories', 'L', 4);
    const norm = normMeta;
    const persona = targetPersona;
    db.prepare("INSERT INTO long_term_memories(memory_id, category, scope, persona, summary, status, evidence_chapters, evidence_count, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?)")
      .run(id, norm.category, norm.scope, persona, summary, JSON.stringify(mergedEv), mergedEv.length, now, now);
    return { memory_id: id, category: norm.category, scope: norm.scope, persona, status: 'candidate', evidence_count: mergedEv.length };
  }

  if (action === 'promote') {
    if (!existing) throw new Error('memory_id is required for promote');
    const distinctConvs = db.prepare(`SELECT COUNT(DISTINCT conversation_id) AS dc FROM chapters WHERE chapter_id IN (${mergedEv.map(() => '?').join(',')})`).get(...mergedEv).dc;
    if ((mergedEv.length < 2 || distinctConvs < 2) && !args.explicit_user_confirmed) {
      return { memory_id: existing.memory_id, promoted: false, status: existing.status, evidence_count: mergedEv.length, distinct_conversations: distinctConvs, reason: '单次或同会话经历不直接升格；需至少 2 个不同会话的章节支撑或 explicit_user_confirmed=true。' };
    }
    const summary = args.summary ? String(args.summary).trim() : existing.summary;
    db.prepare("UPDATE long_term_memories SET status = 'active', summary = ?, evidence_chapters = ?, evidence_count = ?, updated_at = ? WHERE memory_id = ?")
      .run(summary, JSON.stringify(mergedEv), mergedEv.length, now, existing.memory_id);
    return { memory_id: existing.memory_id, promoted: true, status: 'active', evidence_count: mergedEv.length, distinct_conversations: distinctConvs };
  }

  // revise
  const summary = String(args.summary || '').trim();
  if (!existing || !summary) throw new Error('memory_id and summary are required for revise');
  return inTx(db, () => {
    const newId = nextPrefixedId(db, 'long_term_memories', 'L', 4);
    db.prepare("INSERT INTO long_term_memories(memory_id, category, scope, persona, summary, status, evidence_chapters, evidence_count, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)")
      .run(newId, existing.category, existing.scope, existing.persona || '', summary, JSON.stringify(mergedEv), mergedEv.length, now, now);
    db.prepare("UPDATE long_term_memories SET status = 'outdated', superseded_by = ?, updated_at = ? WHERE memory_id = ?").run(newId, now, existing.memory_id);
    return { memory_id: newId, superseded: existing.memory_id, status: 'active', evidence_count: mergedEv.length };
  });
}

const DREAM_PROMPT_ZH = `你是记忆综合整理器（Dreaming）。任务是按时间顺序阅读新生成的历史章节，对比当前已有长期认识与先前章节，提炼、印证、修正或作废长期认识，并标注同主题章节的更新接替关系，严格返回 JSON。

必须遵守：
1. 严格区分“一次性事件/单次统计（留在章节）”与“长期稳定认识（L1）”：不要把某天的一次性工作计数或审计结果（如“待审批归零、批准918条”）直接升格或写入长期认识，只提炼可跨会话复用的偏好、身份特征、规则与持续工程事实。
2. 必须严格以章节日期（start_at/end_at）判断先后：只有日期更晚的章节才能 revise 较早章节的长期认识，或写入 supersede_chapters。
3. 保留具体核心特征与实体词（身份、嗜好、地点、具体喜欢的事物），不要把明确细节抽象成空洞套话。
4. 严格限定 reinforce 范围：只有当新章节**明确体现、重申或应用了同一条具体原则/事实**时才写入 reinforce；严禁把毫不相干的工程清理或闲聊章节硬挂到已有长期认识上。至少 2 章真正支撑才在 reinforce 中设 promote: true。
5. 严格限定 supersede_chapters 范围：**仅当新旧两章明确讲述同一具体人物、项目、指标或计划，且较晚章节明确推翻或更新了较早章节的状态**（如某人搬家去向变化、个人最好成绩刷新、预批额度变更、方案改版）时才建立关联；严禁把不同主题或不同领域（如 companion 与 engineering）的章节互相标记替代！
6. category 只能严格取四个枚举值之一：preference、identity、project_state、relationship（禁止输出斜杠拼接形式）；summary 语言应与章节一致；只能引用真实出现的 chapter_id 和 memory_id。

返回严格 JSON：
{
  "new_candidates": [
    { "category": "preference|identity|project_state|relationship", "scope": "global|companion|engineering", "summary": "简洁明确的认识陈述", "evidence_chapter_ids": ["C0001"] }
  ],
  "reinforce": [
    { "memory_id": "L0001", "summary": "可选微调后的更准确陈述（不改可省略）", "evidence_chapter_ids": ["C0002"], "promote": false }
  ],
  "revise": [
    { "memory_id": "L0001", "summary": "修正后的新认识", "evidence_chapter_ids": ["C0003"] }
  ],
  "mark_outdated": [
    { "memory_id": "L0002" }
  ],
  "supersede_chapters": [
    { "older_chapter_id": "C0001", "newer_chapter_id": "C0002" }
  ]
}`;

const DREAM_PROMPT_EN = `You are the memory synthesizer (Dreaming). Review newly consolidated historical chapters in chronological order alongside existing long-term memories and earlier chapters. Extract, reinforce, revise, or retire durable memories, AND link superseded episodic chapters. Return strict JSON.

Rules:
1. Distinguish episodic one-time events (keep in chapters) from durable knowledge (preferences, hobbies, identity/origin, relationships, ongoing project states).
2. Strictly respect chapter dates (start_at/end_at): ONLY later-dated chapters may revise earlier memories OR supersede earlier chapters in supersede_chapters.
3. Preserve concrete entity details & speaker names in L1 summaries (e.g., "Caroline is a transgender woman originally from Sweden", "Melanie prioritizes self-care via running, reading, playing violin, and pottery") — never over-generalize away concrete facts.
4. Strictly scope reinforce: only reinforce an existing memory when a new chapter genuinely reaffirms or applies that specific belief/trait. Set promote: true only when >= 2 distinct relevant chapters support it.
5. Strictly scope supersede_chapters: ONLY link older_chapter_id -> newer_chapter_id when BOTH chapters address the EXACT SAME person/object/metric/plan and the newer chapter explicitly replaces or updates that earlier fact (e.g., friend moved from city to suburbs, pre-approved mortgage changed from $350,000 to $400,000, charity 5K PB improved). NEVER link topically unrelated sessions or cross companion <-> engineering categories.
6. category MUST be strictly one of "preference", "identity", "project_state", "relationship" (no slashes). Reference ONLY real chapter_id and memory_id strings listed below.

Return strict JSON:
{
  "new_candidates": [
    { "category": "preference|identity|project_state|relationship", "scope": "global|companion|engineering", "summary": "concise factual English statement", "evidence_chapter_ids": ["C0001"] }
  ],
  "reinforce": [
    { "memory_id": "L0001", "summary": "optional refined summary", "evidence_chapter_ids": ["C0002"], "promote": false }
  ],
  "revise": [
    { "memory_id": "L0001", "summary": "updated summary", "evidence_chapter_ids": ["C0003"] }
  ],
  "mark_outdated": [
    { "memory_id": "L0002" }
  ],
  "supersede_chapters": [
    { "older_chapter_id": "C0001", "newer_chapter_id": "C0002" }
  ]
}`;

/**
 * Dreaming pass: synthesize & revise Layer 1 long_term_memories and link superseded chapters incrementally.
 */
export async function runDreamPass(db, cfg, opts = {}) {
  if (!isBailianConfigured(cfg)) return { skipped: true, reason: 'Bailian API key not configured' };

  const personaFilter = opts.persona ? String(opts.persona).trim() : null;
  const wmKey = personaFilter ? `dream:last_chapter_rowid:${personaFilter}` : 'dream:last_chapter_rowid';
  const wm = getWatermark(db, wmKey);
  const lastRowid = opts.fromScratch ? 0 : (wm ? Number(wm.cursor_value) : 0);
  const limit = Math.max(1, Math.min(40, Number(opts.limitChapters) || 20));
  const pCond = personaFilter ? "AND (persona = ? OR persona = '')" : '';
  const pArgs = personaFilter ? [personaFilter] : [];

  const newChapters = db.prepare(`
    SELECT rowid, chapter_id, conversation_id, category, persona, start_at, end_at, title, brief, detail, open_threads
    FROM chapters
    WHERE status = 'active' AND rowid > ? ${pCond}
    ORDER BY rowid ASC
    LIMIT ?
  `).all(lastRowid, ...pArgs, limit);

  if (newChapters.length === 0) return { status: 'up_to_date', chapters_reviewed: 0, created: 0, reinforced: 0, promoted: 0, revised: 0, outdated: 0, chapters_superseded: 0 };
  const maxReviewedRowid = newChapters[newChapters.length - 1].rowid;
  // Present batch to Dreaming strictly in chronological order so later events supersede earlier ones
  newChapters.sort((a, b) => String(a.start_at).localeCompare(String(b.start_at)) || (a.rowid - b.rowid));

  const existingMemories = db.prepare(`
    SELECT memory_id, category, scope, persona, summary, status, evidence_chapters, evidence_count
    FROM long_term_memories
    WHERE status IN ('active', 'candidate') ${pCond}
    ORDER BY updated_at DESC
    LIMIT 60
  `).all(...pArgs);

  const priorChapters = lastRowid > 0
    ? db.prepare(`SELECT chapter_id, start_at, title, brief FROM chapters WHERE status = 'active' AND rowid <= ? ${pCond} ORDER BY start_at DESC LIMIT 20`).all(lastRowid, ...pArgs)
    : [];

  const useZhDream = isPredominantlyChinese(newChapters.map((c) => `${c.title}\n${c.brief}\n${c.detail}`).join('\n'));
  const memText = existingMemories.length === 0
    ? (useZhDream ? '(暂无已有长期认识)' : '(none yet)')
    : existingMemories.map((m) => `[${m.memory_id} | ${m.status} | ${m.category}/${m.scope} | evidence=${m.evidence_chapters}] ${m.summary}`).join('\n');

  const priorText = priorChapters.length === 0
    ? ''
    : (useZhDream ? '\n\n早期已归档章节目录（供识别知识更新并写入 supersede_chapters）:\n' : '\n\nEarlier chapters already reviewed (for linking updates in supersede_chapters):\n')
      + priorChapters.map((p) => `(${p.chapter_id} @ ${p.start_at.slice(0, 10)}) ${p.title}: ${p.brief}`).join('\n');

  const formatDreamBatch = (batch) => batch.map((c) => (useZhDream
    ? `[${c.chapter_id} | conv=${c.conversation_id} | ${c.category} | ${c.start_at.slice(0, 10)}]\n标题: ${c.title}\n概要: ${c.brief}\n细节: ${c.detail.slice(0, 900)}`
    : `[${c.chapter_id} | conv=${c.conversation_id} | ${c.category} | ${c.start_at.slice(0, 10)}]\nTitle: ${c.title}\nBrief: ${c.brief}\nDetail: ${c.detail.slice(0, 900)}`
  )).join('\n---\n');

  const emptyDreamPayload = () => ({ new_candidates: [], reinforce: [], revise: [], mark_outdated: [], supersede_chapters: [] });
  const mergeDreamPayload = (a, b) => ({
    new_candidates: [...(Array.isArray(a.new_candidates) ? a.new_candidates : []), ...(Array.isArray(b.new_candidates) ? b.new_candidates : [])],
    reinforce: [...(Array.isArray(a.reinforce) ? a.reinforce : []), ...(Array.isArray(b.reinforce) ? b.reinforce : [])],
    revise: [...(Array.isArray(a.revise) ? a.revise : []), ...(Array.isArray(b.revise) ? b.revise : [])],
    mark_outdated: [...(Array.isArray(a.mark_outdated) ? a.mark_outdated : []), ...(Array.isArray(b.mark_outdated) ? b.mark_outdated : [])],
    supersede_chapters: [...(Array.isArray(a.supersede_chapters) ? a.supersede_chapters : []), ...(Array.isArray(b.supersede_chapters) ? b.supersede_chapters : [])],
  });

  const skippedContentFilter = [];
  const callDreamBatch = async (batch) => {
    const chapText = formatDreamBatch(batch);
    try {
      return await chatCompletionJson(cfg, [
        { role: 'system', content: useZhDream ? DREAM_PROMPT_ZH : DREAM_PROMPT_EN },
        { role: 'user', content: useZhDream ? `当前已有长期认识:\n${memText}${priorText}\n\n待综合的新历史章节:\n${chapText}` : `Existing long-term memories:\n${memText}${priorText}\n\nNew historical chapters to review:\n${chapText}` },
      ]);
    } catch (err) {
      if (err?.status === 400 && /data_inspection_failed|inappropriate/i.test(err.message)) {
        if (batch.length === 1) {
          skippedContentFilter.push(batch[0].chapter_id);
          return emptyDreamPayload();
        }
        const mid = Math.ceil(batch.length / 2);
        const left = await callDreamBatch(batch.slice(0, mid));
        const right = await callDreamBatch(batch.slice(mid));
        return mergeDreamPayload(left, right);
      }
      throw err;
    }
  };

  const res = await callDreamBatch(newChapters);
  const chapById = new Map(newChapters.map((c) => [c.chapter_id, c]));
  const stats = {
    status: skippedContentFilter.length === newChapters.length ? 'skipped_content_filter' : 'dreamed',
    chapters_reviewed: newChapters.length,
    ...(skippedContentFilter.length > 0 ? { skipped_chapters: skippedContentFilter } : {}),
    created: 0, reinforced: 0, promoted: 0, revised: 0, outdated: 0, chapters_superseded: 0,
  };

  inTx(db, () => {
    for (const item of Array.isArray(res.new_candidates) ? res.new_candidates : []) {
      const ev = (Array.isArray(item.evidence_chapter_ids) ? item.evidence_chapter_ids : []).filter((id) => chapById.has(id));
      if (!item.summary || ev.length === 0) continue;
      const evPersonas = [...new Set(ev.map((id) => chapById.get(id)?.persona || '').filter(Boolean))];
      const inferredPersona = personaFilter || (evPersonas.length === 1 ? evPersonas[0] : '');
      memoryUpdateKnown(db, {
        action: 'upsert_candidate',
        category: item.category || 'preference',
        scope: item.scope || 'global',
        persona: inferredPersona,
        summary: String(item.summary).trim(),
        evidence_chapter_ids: ev,
      });
      stats.created += 1;
    }

    for (const item of Array.isArray(res.reinforce) ? res.reinforce : []) {
      const ev = (Array.isArray(item.evidence_chapter_ids) ? item.evidence_chapter_ids : []).filter((id) => chapById.has(id));
      if (!item.memory_id || ev.length === 0) continue;
      try {
        const memRow = db.prepare('SELECT persona, summary FROM long_term_memories WHERE memory_id = ?').get(item.memory_id);
        if (!memRow) continue;
        if (memRow.persona && ev.some((id) => { const cp = chapById.get(id)?.persona; return cp && cp !== memRow.persona; })) continue;
        const up = memoryUpdateKnown(db, {
          action: 'upsert_candidate',
          memory_id: item.memory_id,
          summary: item.summary || memRow.summary,
          evidence_chapter_ids: ev,
        });
        stats.reinforced += 1;
        if (item.promote || up.evidence_count >= 2) {
          const pr = memoryUpdateKnown(db, { action: 'promote', memory_id: item.memory_id, evidence_chapter_ids: ev });
          if (pr.promoted) stats.promoted += 1;
        }
      } catch { /* skip invalid memory_id */ }
    }

    for (const item of Array.isArray(res.revise) ? res.revise : []) {
      const ev = (Array.isArray(item.evidence_chapter_ids) ? item.evidence_chapter_ids : []).filter((id) => chapById.has(id));
      if (!item.memory_id || !item.summary || ev.length === 0) continue;
      try {
        memoryUpdateKnown(db, { action: 'revise', memory_id: item.memory_id, summary: String(item.summary).trim(), evidence_chapter_ids: ev });
        stats.revised += 1;
      } catch { /* skip */ }
    }

    for (const item of Array.isArray(res.mark_outdated) ? res.mark_outdated : []) {
      if (!item?.memory_id) continue;
      const r = memoryUpdateKnown(db, { action: 'mark_outdated', memory_id: item.memory_id });
      if (r.updated) stats.outdated += 1;
    }

    const getChapMeta = db.prepare("SELECT chapter_id, conversation_id, category, persona, start_at, start_seq, superseded_by, title, brief, keywords, embedding FROM chapters WHERE chapter_id = ? AND status = 'active'");
    const getNextSup = db.prepare('SELECT superseded_by FROM chapters WHERE chapter_id = ?');
    const wouldCreateCycle = (oldId, newId) => {
      const seen = new Set();
      let cur = newId;
      while (cur && !seen.has(cur)) {
        if (cur === oldId) return true;
        seen.add(cur);
        cur = getNextSup.get(cur)?.superseded_by || null;
      }
      return false;
    };
    const linkSup = db.prepare('UPDATE chapters SET superseded_by = ?, updated_at = ? WHERE chapter_id = ?');
    const supNow = new Date().toISOString();
    for (const item of Array.isArray(res.supersede_chapters) ? res.supersede_chapters : []) {
      const oldId = String(item?.older_chapter_id || '').trim();
      const newId = String(item?.newer_chapter_id || '').trim();
      if (!oldId || !newId || oldId === newId) continue;
      const oldCh = getChapMeta.get(oldId);
      const newCh = getChapMeta.get(newId);
      // Enforce chronological order, topic continuity, and transitive cycle prevention
      if (canSupersedeChapter(oldCh, newCh) && !wouldCreateCycle(oldId, newId)) {
        linkSup.run(newId, supNow, oldId);
        stats.chapters_superseded += 1;
      }
    }

    setWatermark(db, wmKey, String(maxReviewedRowid));
  });

  return stats;
}
