import { dotUnit, embedTexts, isBailianConfigured } from './bailian.mjs';
import { hydrateToolPayloads } from './import.mjs';

const EN_STOPWORDS = new Set([
  'a', 'am', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'did', 'do', 'does',
  'for', 'from', 'go', 'had', 'has', 'have', 'he', 'her', 'hi', 'his', 'how', 'i', 'if',
  'in', 'is', 'it', 'its', 'me', 'my', 'no', 'not', 'of', 'on', 'or', 'our', 'she', 'so',
  'that', 'the', 'their', 'them', 'this', 'to', 'up', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'why', 'will', 'with', 'you', 'your',
]);
const CJK_STOP_BIGRAMS = new Set([
  '什么', '怎么', '怎样', '如何', '为什么', '为何', '是谁', '在哪', '哪里', '哪个', '哪些',
  '这个', '那个', '这些', '那些', '可以', '没有', '不是', '就是', '还是', '或者', '因为',
  '所以', '如果', '虽然', '但是', '不过', '然后', '时候', '以前', '之后', '之前', '以后',
  '我们', '你们', '他们', '她们', '自己', '一下', '一些', '一点', '真的', '觉得', '知道',
  '上次', '那篇', '那件', '件事', '那次', '请问',
]);

const splitTerms = (q) => {
  const raw = String(q || '').trim()
    .split(/(?:[\s，。；;、|]|(?<!\d),|,(?!\d))+/)
    .map((t) => t
      .replace(/^[("'“‘[\s]+|[)"'”’?!,;:.\]\s]+$/g, '')
      .replace(/['’]s$/i, '')
      .replace(/([a-z])'$/i, '$1')
      .trim())
    .filter(Boolean);
  const uniq = [...new Set(raw)];
  const filtered = uniq.filter((t) => !EN_STOPWORDS.has(t.toLowerCase()) && t !== 'us');
  return filtered.length > 0 ? filtered : uniq;
};
const ftsPhrase = (t) => `"${String(t).replace(/"/g, '""')}"`;
const escapeLike = (t) => `%${String(t).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
const asciiWordGlob = (t) => `*[^A-Za-z0-9]${[...t].map((c) => (/[A-Za-z]/.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : (c === '*' || c === '?' || c === '[' ? `[${c}]` : c))).join('')}[^A-Za-z0-9]*`;

function buildTrigrams(term) {
  const chars = [...term];
  const out = [];
  for (let i = 0; i <= chars.length - 3; i++) out.push(chars.slice(i, i + 3).join(''));
  return out;
}

function extractCjkBigrams(term) {
  const chunks = String(term).split(/[的是谁吗呢吧啊嘛了在有去来和跟与给被把从到说过说要]/).flatMap((s) => s.match(/[\u4e00-\u9fff]{2,}/g) || []);
  const out = [];
  for (const ch of chunks) {
    const chars = [...ch];
    if (chars.length === 2) { out.push(ch); continue; }
    for (let i = 0; i <= chars.length - 2; i++) out.push(chars.slice(i, i + 2).join(''));
  }
  return [...new Set(out)].filter((b) => !CJK_STOP_BIGRAMS.has(b)).slice(0, 6);
}

function recencyWeight(iso, halfLife = 45, anchorMs = Date.now()) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 1;
  return 0.82 + 0.18 * Math.exp(-Math.max(0, (anchorMs - ms) / 86400000) / Math.max(1, halfLife));
}

/** Shared lexical search across external-content FTS5 (trigram + CJK fallback + word-bounded short ASCII GLOB / CJK LIKE) ranked by multi-term overlap & BM25. */
function lexicalSearch(db, { ftsTable, baseTable, idCol, likeCols, query, whereSql, baseParams, orderCol, limit, extraLikeFilter = '' }) {
  const terms = splitTerms(query);
  const ftsTerms = terms.filter((t) => [...t].length >= 3);
  const shortTerms = terms.filter((t) => [...t].length < 3);
  const perTermLimit = Math.max(limit, 24);
  const candidates = new Map(); // id -> { score, terms: Set }
  const matchedTerms = new Set();

  const recordHit = (id, term, subRank, scale = 1) => {
    let e = candidates.get(id);
    if (!e) { e = { score: 0, terms: new Set() }; candidates.set(id, e); }
    if (term && !e.terms.has(term)) {
      const lenBoost = 1 + Math.min(1.5, [...term].length * 0.12);
      e.score += scale * lenBoost / (10 + subRank);
      e.terms.add(term);
      matchedTerms.add(term);
    }
  };

  for (const t of ftsTerms) {
    const rows = db.prepare(`
      SELECT b.${idCol} AS id
      FROM ${ftsTable} f
      JOIN ${baseTable} b ON b.rowid = f.rowid
      WHERE ${ftsTable} MATCH ? AND ${whereSql}
      ORDER BY bm25(${ftsTable}) ASC
      LIMIT ?
    `).all(ftsPhrase(t), ...baseParams, perTermLimit);
    rows.forEach((r, idx) => recordHit(r.id, t, idx + 1, 1));

    // Continuous CJK >=4 char query fallback to overlapping 3-char trigrams, then CJK non-stopword bigrams
    if (rows.length === 0 && [...t].length >= 4 && /[\u4e00-\u9fff]/.test(t)) {
      const tris = [...new Set(buildTrigrams(t))];
      let extra = [];
      if (tris.length > 0) {
        extra = db.prepare(`
          SELECT b.${idCol} AS id
          FROM ${ftsTable} f
          JOIN ${baseTable} b ON b.rowid = f.rowid
          WHERE ${ftsTable} MATCH ? AND ${whereSql}
          ORDER BY bm25(${ftsTable}) ASC
          LIMIT ?
        `).all(tris.slice(0, 12).map(ftsPhrase).join(' OR '), ...baseParams, perTermLimit);
        extra.forEach((r, idx) => recordHit(r.id, t, idx + 1, 0.7));
      }
      if (extra.length === 0) {
        const bigrams = extractCjkBigrams(t);
        if (bigrams.length > 0) {
          const conds = [];
          const bParams = [];
          for (const bg of bigrams) {
            const pat = escapeLike(bg);
            conds.push(`(${likeCols.map((c) => `b.${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
            for (let k = 0; k < likeCols.length; k++) bParams.push(pat);
          }
          const selCols = likeCols.map((c) => `b.${c}`).join(', ');
          const cjkRows = db.prepare(`SELECT b.${idCol} AS id, ${selCols} FROM ${baseTable} b WHERE (${conds.join(' OR ')}) AND ${whereSql} ${extraLikeFilter} ORDER BY b.${orderCol} DESC LIMIT ?`)
            .all(...bParams, ...baseParams, perTermLimit * 2);
          const scoredCjk = cjkRows.map((r) => {
            const txt = likeCols.map((c) => r[c] || '').join('\n');
            const hits = bigrams.filter((bg) => txt.includes(bg)).length;
            return { id: r.id, hits };
          }).filter((x) => x.hits > 0).sort((a, b) => b.hits - a.hits);
          scoredCjk.slice(0, perTermLimit).forEach((x, idx) => recordHit(x.id, t, idx + 1, 0.55 * x.hits));
        }
      }
    }
  }

  for (const t of shortTerms) {
    const isAscii = /^[\x00-\x7F]+$/.test(t);
    const cond = isAscii
      ? `(${likeCols.map((c) => `(' ' || COALESCE(b.${c}, '') || ' ') GLOB ?`).join(' OR ')})`
      : `(${likeCols.map((c) => `b.${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`;
    const pat = isAscii ? asciiWordGlob(t) : escapeLike(t);
    const titleBoost = likeCols.length > 1
      ? `(CASE WHEN ${isAscii ? `(' ' || COALESCE(b.${likeCols[0]}, '') || ' ') GLOB ?` : `b.${likeCols[0]} LIKE ? ESCAPE '\\'`} THEN 0 ELSE 1 END), `
      : '';
    const sql = `SELECT b.${idCol} AS id FROM ${baseTable} b WHERE ${cond} AND ${whereSql} ${extraLikeFilter} ORDER BY ${titleBoost}b.${orderCol} DESC LIMIT ?`;
    const params = likeCols.map(() => pat);
    if (likeCols.length > 1) params.push(...baseParams, pat, perTermLimit);
    else params.push(...baseParams, perTermLimit);
    db.prepare(sql).all(...params).forEach((r, idx) => recordHit(r.id, t, idx + 1, 0.85));
  }

  const ordered = [...candidates.entries()].sort((a, b) => (b[1].terms.size - a[1].terms.size) || (b[1].score - a[1].score));
  const ranks = new Map();
  const termHits = new Map();
  ordered.forEach(([id, info], idx) => {
    ranks.set(id, idx + 1);
    termHits.set(id, info.terms);
  });

  const unmatchedTerms = terms.filter((t) => !matchedTerms.has(t));
  return { ranks, termHits, termsCount: terms.length, unmatchedTerms };
}

// In-process Float32 vector cache keyed by db instance + chapter signature
const vecCache = new WeakMap();

function getChapterVectors(db) {
  const sig = db.prepare("SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_u, COALESCE(SUM(rowid), 0) AS s_rid FROM chapters WHERE status = 'active' AND embedding IS NOT NULL").get();
  const cached = vecCache.get(db);
  if (cached && cached.cnt === sig.cnt && cached.max_u === sig.max_u && cached.s_rid === sig.s_rid) return cached.items;

  const rows = db.prepare("SELECT chapter_id, category, persona, start_at, end_at, embedding FROM chapters WHERE status = 'active' AND embedding IS NOT NULL").all();
  const items = rows.map((r) => ({
    chapter_id: r.chapter_id,
    category: r.category,
    persona: r.persona || '',
    start_at: r.start_at,
    end_at: r.end_at,
    vec: new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4),
  }));
  vecCache.set(db, { cnt: sig.cnt, max_u: sig.max_u, s_rid: sig.s_rid, items });
  return items;
}

function buildWorkContinuity(db, persona = null) {
  const pCond = persona ? "AND (persona = ? OR persona = '')" : '';
  const pArgs = persona ? [persona] : [];

  const activeOpenThreads = db.prepare(`
    SELECT chapter_id, conversation_id, category, persona, end_at, title, brief, open_threads
    FROM chapters
    WHERE status = 'active' AND TRIM(COALESCE(open_threads, '')) != '' ${pCond}
    ORDER BY end_at DESC
    LIMIT 3
  `).all(...pArgs).map((r) => ({
    chapter_id: r.chapter_id,
    conversation_id: r.conversation_id,
    category: r.category,
    end_at: r.end_at,
    title: r.title,
    open_threads: String(r.open_threads).trim().slice(0, 240),
    brief: r.brief,
  }));

  const latestChapStmt = db.prepare("SELECT chapter_id, title, brief, open_threads, end_seq FROM chapters WHERE conversation_id = ? AND status = 'active' ORDER BY end_seq DESC, rowid DESC LIMIT 1");
  const pendingCountStmt = db.prepare(`
    SELECT COUNT(*) AS c
    FROM raw_messages r
    WHERE r.conversation_id = ?
      AND r.role IN ('user', 'assistant')
      AND NOT EXISTS (
        SELECT 1 FROM chapters ch
        WHERE ch.conversation_id = r.conversation_id
          AND ch.status = 'active'
          AND r.seq BETWEEN ch.start_seq AND ch.end_seq
      )
  `);
  const lastRoleStmt = db.prepare('SELECT content FROM raw_messages WHERE conversation_id = ? AND role = ? ORDER BY seq DESC LIMIT 1');
  const recentToolsStmt = db.prepare(`
    SELECT DISTINCT r.tool_name
    FROM raw_messages r
    WHERE r.conversation_id = ?
      AND r.tool_name IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM chapters ch
        WHERE ch.conversation_id = r.conversation_id
          AND ch.status = 'active'
          AND r.seq BETWEEN ch.start_seq AND ch.end_seq
      )
    ORDER BY r.seq DESC
    LIMIT 6
  `);

  const recentConvs = db.prepare(`
    SELECT conversation_id, source, category, persona, title, ended_at
    FROM conversations
    WHERE 1=1 ${pCond}
    ORDER BY ended_at DESC
    LIMIT 3
  `).all(...pArgs);

  const recentSessions = [];
  for (const c of recentConvs) {
    const lc = latestChapStmt.get(c.conversation_id);
    const pendingMsgs = pendingCountStmt.get(c.conversation_id)?.c || 0;
    const item = {
      conversation_id: c.conversation_id,
      category: c.category,
      ...(c.persona ? { persona: c.persona } : {}),
      ...(c.title ? { title: c.title } : {}),
      ended_at: c.ended_at,
      consolidated: Boolean(lc),
      pending_messages: pendingMsgs,
    };
    if (lc) {
      item.latest_chapter = {
        chapter_id: lc.chapter_id,
        title: lc.title,
        brief: lc.brief,
        ...(lc.open_threads && lc.open_threads.trim() ? { open_threads: lc.open_threads.trim().slice(0, 220) } : {}),
      };
    }
    if (!lc || pendingMsgs > 0) {
      const lu = lastRoleStmt.get(c.conversation_id, 'user')?.content;
      const la = lastRoleStmt.get(c.conversation_id, 'assistant')?.content;
      const tools = recentToolsStmt.all(c.conversation_id).map((t) => t.tool_name).filter(Boolean);
      if (lu) item.last_user = lu.replace(/\s+/g, ' ').slice(0, 140);
      if (la) item.last_assistant = la.replace(/\s+/g, ' ').slice(0, 140);
      if (tools.length > 0) item.recent_tools = tools;
    }
    recentSessions.push(item);
  }

  return { activeOpenThreads, recentSessions };
}

export function memoryKnown(db, args = {}) {
  const scope = args.scope ? String(args.scope).trim() : null;
  const persona = args.persona ? String(args.persona).trim() : null;
  const query = args.query ? String(args.query).trim() : '';
  const limit = Math.max(1, Math.min(100, Number(args.limit) || 40));
  const includeRecent = args.include_recent !== false;
  const statuses = args.include_candidates ? ['active', 'candidate'] : ['active'];
  const params = [...statuses];
  let sql = `SELECT memory_id, category, scope, persona, summary, status, evidence_chapters, evidence_count, updated_at
             FROM long_term_memories WHERE status IN (${statuses.map(() => '?').join(',')})`;
  if (scope && scope !== 'all') { sql += " AND (scope = ? OR scope = 'global')"; params.push(scope); }
  if (persona) { sql += " AND (persona = ? OR persona = '' OR scope = 'global')"; params.push(persona); }
  sql += " ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC";

  let memories = db.prepare(sql).all(...params).map((r) => ({
    ...r,
    evidence_chapters: JSON.parse(r.evidence_chapters || '[]'),
  }));
  const totalInScope = memories.length;
  if (query && memories.length > 0) {
    const qTerms = splitTerms(query);
    memories = memories.map((m) => {
      const low = m.summary.toLowerCase();
      let matchScore = 0;
      for (const t of qTerms) if (low.includes(t.toLowerCase())) matchScore += 2 + Math.min(2, [...t].length * 0.2);
      return { ...m, _score: matchScore + (m.status === 'active' ? 0.5 : 0) + Math.min(0.4, m.evidence_count * 0.1) };
    }).sort((a, b) => b._score - a._score).slice(0, limit).map(({ _score, ...rest }) => rest);
  } else if (memories.length > limit) {
    memories = memories.slice(0, limit);
  }
  const candidateCount = args.include_candidates
    ? 0
    : db.prepare("SELECT COUNT(*) AS c FROM long_term_memories WHERE status = 'candidate'").get().c;
  const continuity = includeRecent ? buildWorkContinuity(db, persona) : { activeOpenThreads: [], recentSessions: [] };
  const latestOpenEnd = continuity.activeOpenThreads[0]?.end_at || '';
  const hasNewerUnconsolidated = Boolean(
    latestOpenEnd && continuity.recentSessions.some((s) => s.pending_messages > 0 && s.ended_at > latestOpenEnd),
  );
  const staleHint = hasNewerUnconsolidated
    ? ' 注意：active_open_threads 之后已有更新的未整理会话，接手前请优先参考 recent_sessions 或 recall_raw。'
    : '';
  return {
    count: memories.length,
    ...(totalInScope > memories.length ? { total_in_scope: totalInScope } : {}),
    ...(candidateCount > 0 ? { pending_candidates: candidateCount } : {}),
    memories,
    ...(continuity.activeOpenThreads.length > 0 ? { active_open_threads: continuity.activeOpenThreads } : {}),
    ...(continuity.recentSessions.length > 0 ? { recent_sessions: continuity.recentSessions } : {}),
    ...(hasNewerUnconsolidated ? { has_newer_unconsolidated_session: true } : {}),
    note: (memories.length === 0
      ? (continuity.recentSessions.length > 0 || continuity.activeOpenThreads.length > 0
        ? '暂无已升格的长期认识，但已附上近期未完结线索/最近会话快照；若要接着上轮干活，可直接根据 conversation_id/chapter_id 调 recall_detail 或 recall_raw(include_tools=true) 取回细节。'
        : (candidateCount > 0
          ? `当前没有已升格的 active 认识，但有 ${candidateCount} 条单次经历候选认识（可用 include_candidates=true 查看），也可再用 recall_search 检索章节。`
          : '当前还没有长期认识。请用 recall_search 检索历史章节。'))
      : 'L1 summaries are high-level takeaways only — NEVER treat L1 as complete or as proof something never happened. Use active_open_threads / recent_sessions to resume recent work, and verify uncovered facts with recall_search / recall_detail / recall_raw.') + staleHint,
  };
}

export function formatKnownPrompt(db, args = {}) {
  const res = memoryKnown(db, args);
  const lines = [];
  if (res.count > 0) {
    lines.push('# 当前长期认识（L1，已确认）');
    lines.push(...res.memories.map((m) => `- [${m.memory_id} | ${m.category}/${m.scope}] ${m.summary} (依据: ${m.evidence_chapters.join(',')})`));
  }
  if (res.active_open_threads?.length) {
    const staleTag = res.has_newer_unconsolidated_session ? '（注意：已有更新的未整理会话）' : '';
    lines.push('', `# 未完结工作线索${staleTag}（可直接 recall_detail / recall_raw 续作）`);
    lines.push(...res.active_open_threads.map((t) => `- [${t.chapter_id} | ${t.end_at.slice(0, 10)}] ${t.title} -> 待办: ${t.open_threads}`));
  }
  if (res.recent_sessions?.length) {
    lines.push('', '# 最近会话工作快照');
    for (const s of res.recent_sessions) {
      const head = `- [${s.conversation_id} | ${s.category} | ${s.ended_at.slice(0, 16)}] ${s.title || '(无标题)'}`;
      const tail = s.latest_chapter
        ? `（已整理至 ${s.latest_chapter.chapter_id}；新增未整理 ${s.pending_messages} 条${s.last_user ? `；最新问题: ${s.last_user}` : ''}）`
        : `（未整理，共 ${s.pending_messages} 条${s.last_user ? `；最近: ${s.last_user}` : ''}）`;
      lines.push(`${head} ${tail}`);
    }
  }
  return lines.join('\n');
}

export async function recallSearch(db, cfg, args = {}) {
  const query = String(args.query || '').trim();
  const context = String(args.context || '').trim();
  const category = args.category ? String(args.category).trim() : 'all';
  const persona = args.persona ? String(args.persona).trim() : null;
  const since = args.since ? String(args.since).trim() : null;
  const until = args.until ? String(args.until).trim() : null;
  const limit = Math.max(1, Math.min(cfg?.retrieval?.maxLimit || 20, Number(args.limit) || cfg?.retrieval?.defaultLimit || 8));

  const where = ["b.status = 'active'"];
  const params = [];
  if (category && category !== 'all') { where.push('b.category = ?'); params.push(category); }
  if (persona) { where.push("(b.persona = ? OR b.persona = '')"); params.push(persona); }
  if (since) { where.push('b.end_at >= ?'); params.push(since); }
  if (until) { where.push('b.start_at <= ?'); params.push(until.length === 10 ? `${until}T23:59:59.999Z` : until); }
  const whereSql = where.join(' AND ');

  const formatIdx = (r, qTerms = []) => {
    let snippet = '';
    if (r.detail && qTerms.length > 0) {
      const lowerD = r.detail.toLowerCase();
      for (const t of qTerms) {
        const pos = lowerD.indexOf(t.toLowerCase());
        if (pos >= 0 && !r.title.toLowerCase().includes(t.toLowerCase()) && !r.brief.toLowerCase().includes(t.toLowerCase())) {
          const s = Math.max(0, pos - 35);
          const e = Math.min(r.detail.length, pos + t.length + 75);
          snippet = `${s > 0 ? '...' : ''}${r.detail.slice(s, e).trim()}${e < r.detail.length ? '...' : ''}`;
          break;
        }
      }
      if (!snippet && r.detail.startsWith('Facts:\n')) {
        const factPreview = r.detail.slice(7).split(/\r?\n\r?\n/)[0].replace(/\s+/g, ' ').trim();
        if (factPreview && !r.brief.includes(factPreview.slice(0, 30))) snippet = factPreview.slice(0, 140);
      }
    }
    return {
      chapter_id: r.chapter_id, conversation_id: r.conversation_id, source: r.source, category: r.category,
      ...(r.persona ? { persona: r.persona } : {}),
      start_at: r.start_at, end_at: r.end_at, title: r.title, brief: r.brief,
      ...(r.keywords ? { keywords: r.keywords.slice(0, 120) } : {}),
      ...(snippet ? { match_snippet: snippet } : {}),
      ...(r.superseded_by ? { superseded_by: r.superseded_by, is_outdated_version: true } : {}),
      ...(r.open_threads && r.open_threads.trim() ? { open_threads: r.open_threads.trim().slice(0, 220), has_open_threads: true } : { has_open_threads: false }),
    };
  };

  if (!query) {
    const rows = db.prepare(`
      SELECT b.chapter_id, b.conversation_id, b.source, b.category, b.persona, b.start_at, b.end_at, b.title, b.brief, b.superseded_by, b.open_threads
      FROM chapters b WHERE ${whereSql} ORDER BY b.end_at DESC LIMIT ?
    `).all(...params, limit);
    return {
      query: '', mode: 'browse', total_hits: rows.length, chapters: rows.map(formatIdx),
      note: rows.length ? '以上为最近章节目录；需要具体经过请调 recall_detail。' : '目前还没有历史章节。',
    };
  }

  let lex = lexicalSearch(db, {
    ftsTable: 'chapters_fts', baseTable: 'chapters', idCol: 'chapter_id',
    likeCols: ['title', 'brief', 'keywords', 'detail'],
    query, whereSql, baseParams: params, orderCol: 'end_at', limit: cfg?.retrieval?.ftsPerRoute || 24,
  });
  if (lex.ranks.size === 0 && context) {
    lex = lexicalSearch(db, {
      ftsTable: 'chapters_fts', baseTable: 'chapters', idCol: 'chapter_id',
      likeCols: ['title', 'brief', 'keywords', 'detail'],
      query: `${query} ${context.slice(0, 200)}`, whereSql, baseParams: params, orderCol: 'end_at', limit: cfg?.retrieval?.ftsPerRoute || 24,
    });
  }
  const ftsRanks = lex.ranks;

  const vecRanks = new Map();
  let usedSemantic = false;
  if (isBailianConfigured(cfg) && args.use_semantic !== false) {
    const untilBound = until && until.length === 10 ? `${until}T23:59:59.999Z` : until;
    const vecItems = getChapterVectors(db).filter((v) =>
      (category === 'all' || v.category === category)
      && (!persona || v.persona === persona || v.persona === '')
      && (!since || v.end_at >= since)
      && (!untilBound || v.start_at <= untilBound)
    );
    if (vecItems.length > 0) {
      try {
        const semQuery = context ? `${query}\nContext: ${context.slice(0, 350)}` : query;
        const [qVec] = await embedTexts(cfg, [semQuery]);
        usedSemantic = true;
        const scored = [];
        for (const item of vecItems) {
          const sim = dotUnit(qVec, item.vec);
          if (sim > 0.05) scored.push({ chapter_id: item.chapter_id, sim });
        }
        scored.sort((a, b) => b.sim - a.sim);
        scored.slice(0, cfg?.retrieval?.vecPerRoute || 24).forEach((s, i) => vecRanks.set(s.chapter_id, i + 1));
      } catch { usedSemantic = false; }
    }
  }

  const allIds = new Set([...ftsRanks.keys(), ...vecRanks.keys()]);
  if (allIds.size === 0) {
    const hints = [];
    if (since || until) {
      const noTimeWhere = ["b.status = 'active'", ...(category && category !== 'all' ? ['b.category = ?'] : [])].join(' AND ');
      const noTimeParams = category && category !== 'all' ? [category] : [];
      const fallbackLex = lexicalSearch(db, {
        ftsTable: 'chapters_fts', baseTable: 'chapters', idCol: 'chapter_id',
        likeCols: ['title', 'brief', 'keywords', 'detail'],
        query, whereSql: noTimeWhere, baseParams: noTimeParams, orderCol: 'end_at', limit: 5,
      });
      if (fallbackLex.ranks.size > 0) {
        hints.push(`注意：在指定对话日期 [${since || '...'} ~ ${until || '...'}] 内为 0 条，但在其它时间段的对话中命中了 ${fallbackLex.ranks.size} 条相关记录（对话可能是事后回顾）。请去掉 since/until 再查一次。`);
      }
    }
    if (category && category !== 'all') {
      const noCatWhere = ["b.status = 'active'", ...(since ? ['b.end_at >= ?'] : []), ...(until ? ['b.start_at <= ?'] : [])].join(' AND ');
      const noCatParams = [...(since ? [since] : []), ...(until ? [until.length === 10 ? `${until}T23:59:59.999Z` : until] : [])];
      const fallbackCat = lexicalSearch(db, {
        ftsTable: 'chapters_fts', baseTable: 'chapters', idCol: 'chapter_id',
        likeCols: ['title', 'brief', 'keywords', 'detail'],
        query, whereSql: noCatWhere, baseParams: noCatParams, orderCol: 'end_at', limit: 5,
      });
      if (fallbackCat.ranks.size > 0) {
        hints.push(`注意：在 category='${category}' 下为 0 条，但在其它分类中命中了 ${fallbackCat.ranks.size} 条相关章节。请去掉 category 或设为 'all' 再查一次。`);
      }
    }
    return {
      query, mode: usedSemantic ? 'hybrid' : 'fts_only', total_hits: 0, chapters: [],
      unmatched_terms: lex.unmatchedTerms,
      note: hints.join(' ') || '没有找到相关历史章节。不要用相近主题或猜测补全；请换关键词重试或直接说明记不清。',
    };
  }

  const rows = db.prepare(`
    SELECT chapter_id, conversation_id, source, category, persona, start_at, end_at, title, brief, keywords, detail, superseded_by, open_threads
    FROM chapters WHERE chapter_id IN (${[...allIds].map(() => '?').join(',')})
  `).all(...allIds);

  const latestRow = db.prepare("SELECT MAX(end_at) AS max_e FROM chapters WHERE status = 'active'").get();
  const anchorMs = Date.parse(latestRow?.max_e) || Date.now();
  const qTerms = splitTerms(query);
  const rrfK = cfg?.retrieval?.rrfK || 60;
  const halfLife = cfg?.retrieval?.recencyHalfLifeDays || 45;
  const ranked = rows.map((r) => {
    const matchedCount = lex.termHits.get(r.chapter_id)?.size || 0;
    const termBoost = lex.termsCount > 1 ? (1 + 0.35 * matchedCount) : 1;
    const supPenalty = r.superseded_by && r.superseded_by !== r.chapter_id ? 0.78 : 1;
    const rrf = (ftsRanks.has(r.chapter_id) ? 1 / (rrfK + ftsRanks.get(r.chapter_id)) : 0)
              + (vecRanks.has(r.chapter_id) ? 1 / (rrfK + vecRanks.get(r.chapter_id)) : 0);
    return { row: r, score: rrf * termBoost * supPenalty * recencyWeight(r.end_at, halfLife, anchorMs) };
  }).sort((a, b) => b.score - a.score);

  // Soft cross-session diversity: keep at most 2 chapters per session on first pass so multi-session clues stay in top-K
  const chosen = [], deferred = [], convSeen = new Map();
  for (const item of ranked) {
    const cnt = convSeen.get(item.row.conversation_id) || 0;
    if (cnt < 2 && chosen.length < limit) {
      chosen.push(item);
      convSeen.set(item.row.conversation_id, cnt + 1);
    } else {
      deferred.push(item);
    }
  }
  while (chosen.length < limit && deferred.length > 0) chosen.push(deferred.shift());
  const selected = chosen.map((x) => formatIdx(x.row, qTerms));

  // Cross-link related L1 memories whose evidence overlaps returned chapters or whose text matches query terms
  const chapIdSet = new Set(selected.map((c) => c.chapter_id));
  const relatedMemories = db.prepare(`SELECT memory_id, category, scope, summary, evidence_chapters FROM long_term_memories WHERE status = 'active' ${persona ? "AND (persona = ? OR persona = '' OR scope = 'global')" : ''}`)
    .all(...(persona ? [persona] : []))
    .filter((m) => {
      const ev = JSON.parse(m.evidence_chapters || '[]');
      return ev.some((id) => chapIdSet.has(id)) || qTerms.some((t) => m.summary.toLowerCase().includes(t.toLowerCase()));
    })
    .slice(0, 4)
    .map((m) => ({ memory_id: m.memory_id, summary: m.summary }));

  const newestHint = (() => {
    const byNewest = [...selected].sort((a, b) => b.end_at.localeCompare(a.end_at));
    const hasOutdated = selected.some((c) => c.is_outdated_version);
    if (hasOutdated || (byNewest.length > 1 && byNewest[0].chapter_id !== selected[0].chapter_id)) {
      return `Notice: Results span dates [${byNewest[byNewest.length - 1].start_at.slice(0, 10)} .. ${byNewest[0].end_at.slice(0, 10)}]; newest is ${byNewest[0].chapter_id} (${byNewest[0].end_at.slice(0, 10)})${hasOutdated ? ' and some older entries are marked superseded_by' : ''}. Batch-read top + newest chapters with recall_detail(chapter_ids=[...]) and verify updates in recall_raw.`;
    }
    return '';
  })();

  const hasPartialMiss = !usedSemantic && lex.unmatchedTerms.length > 0;
  return {
    query, mode: usedSemantic ? 'hybrid' : 'fts_only', total_hits: selected.length, chapters: selected,
    ...(relatedMemories.length > 0 ? { related_memories: relatedMemories } : {}),
    ...(lex.unmatchedTerms.length > 0 ? { unmatched_terms: lex.unmatchedTerms } : {}),
    note: hasPartialMiss
      ? `注意：关键词 [${lex.unmatchedTerms.join(', ')}] 未直接命中。若涉及新场景下的偏好迁移，可调 recall_detail 查看相关章节；若在寻找特定专有名词/个人背景且目录未体现，请直接用 recall_raw(query=...) 在原话中检索核心词，不要把相邻事件冒充目标事件。${newestHint ? ' ' + newestHint : ''}`
      : (newestHint || '这只是章节目录。很多顺带提及的细节、数量或更新分布在多个章节或原话中：若是计数、比较或最新状态，请批量调用 recall_detail(chapter_ids=[...]) 查看全部相关章节；若目录未直接回答，请再用 recall_raw(query=...) 检索原话。'),
  };
}

export function recallDetail(db, args = {}) {
  const wanted = [
    ...(args.chapter_id ? [String(args.chapter_id).trim()] : []),
    ...(Array.isArray(args.chapter_ids) ? args.chapter_ids.map((x) => String(x || '').trim()) : []),
  ].filter(Boolean);
  const uniq = [...new Set(wanted)];
  if (uniq.length === 0) throw new Error('recall_detail requires chapter_id or chapter_ids');

  const persona = args.persona ? String(args.persona).trim() : null;
  const tw = Math.max(0, Math.min(5, Number(args.timeline_window ?? 2)));
  const getOne = db.prepare('SELECT rowid, * FROM chapters WHERE chapter_id = ?');
  const getBefore = db.prepare("SELECT chapter_id, title, start_at, end_at FROM chapters WHERE conversation_id = ? AND status = 'active' AND (start_seq < ? OR (start_seq = ? AND rowid < ?)) ORDER BY start_seq DESC, rowid DESC LIMIT ?");
  const getAfter = db.prepare("SELECT chapter_id, title, start_at, end_at FROM chapters WHERE conversation_id = ? AND status = 'active' AND (start_seq > ? OR (start_seq = ? AND rowid > ?)) ORDER BY start_seq ASC, rowid ASC LIMIT ?");
  const getSup = db.prepare('SELECT chapter_id, title, start_at, end_at, brief FROM chapters WHERE chapter_id = ?');

  const foundRows = [], missing = [];
  for (const cid of uniq) {
    const r = getOne.get(cid);
    if (!r || (persona && r.persona && r.persona !== persona)) missing.push(cid);
    else foundRows.push(r);
  }
  // Sort requested chapters chronologically so Chain-of-Note reading follows time (oldest -> newest)
  foundRows.sort((a, b) => String(a.start_at).localeCompare(String(b.start_at)) || (a.start_seq - b.start_seq));

  const chapters = foundRows.map((r, idx) => ({
    ...(foundRows.length > 1 ? { chronology_index: `${idx + 1}/${foundRows.length} (${r.start_at.slice(0, 10)})` } : {}),
    chapter_id: r.chapter_id, conversation_id: r.conversation_id, source: r.source, category: r.category,
    start_at: r.start_at, end_at: r.end_at, title: r.title, keywords: r.keywords, detail: r.detail,
    open_threads: r.open_threads, status: r.status,
    superseded_by: r.superseded_by ? (getSup.get(r.superseded_by) || null) : null,
    raw_anchor: { conversation_id: r.conversation_id, start_seq: r.start_seq, end_seq: r.end_seq, start_msg_id: r.start_msg_id, end_msg_id: r.end_msg_id },
    timeline: tw > 0
      ? { before: getBefore.all(r.conversation_id, r.start_seq, r.start_seq, r.rowid, tw).reverse(), after: getAfter.all(r.conversation_id, r.start_seq, r.start_seq, r.rowid, tw) }
      : { before: [], after: [] },
  }));
  const hasSup = chapters.some((c) => c.superseded_by);
  return {
    count: chapters.length, chapters, missing,
    note: `${hasSup ? 'WARNING: Older chapter has superseded_by pointing to a newer chapter — prefer the newer chapter! ' : ''}Chapters are sorted oldest -> newest. Even when superseded_by is null, ALWAYS treat the LATEST-dated explicit user statement as authoritative for updated facts/counts/locations/numbers (never dismiss a newer user self-report merely because it is casual, brief, or lacks extra corroborating details). 若涉及精确名称、数字或先后顺序，请用 raw_anchor 调用 recall_raw 核对逐字原文。`,
  };
}

export function recallRaw(db, cfg, args = {}) {
  const convId = args.conversation_id ? String(args.conversation_id).trim() : null;
  const persona = args.persona ? String(args.persona).trim() : null;
  const query = args.query ? String(args.query).trim() : null;
  const includeTools = args.include_tools !== false;
  const limit = Math.max(1, Math.min(80, Number(args.limit) || 40));
  const roleSql = includeTools ? '' : "AND role IN ('user', 'assistant')";
  const formatMsg = (r) => ({
    message_id: r.message_id, seq: r.seq, turn_index: r.turn_index, step_index: r.step_index,
    parent_msg_id: r.parent_msg_id, role: r.role, speaker: r.speaker, timestamp: r.timestamp, content: r.content,
    ...(includeTools && r.tool_name ? { tool_name: r.tool_name } : {}),
    ...(includeTools && r.tool_payload ? { tool_payload: r.tool_payload } : {}),
  });

  if (convId && !query) {
    if (persona) {
      const convMeta = db.prepare('SELECT persona FROM conversations WHERE conversation_id = ?').get(convId);
      if (convMeta?.persona && convMeta.persona !== persona) {
        return { mode: 'range', conversation_id: convId, count: 0, truncated: false, messages: [], note: '该会话不属于当前 persona，已跳过。' };
      }
    }
    const conds = ['conversation_id = ?'], params = [convId];
    if (args.start_seq != null && Number.isFinite(Number(args.start_seq))) { conds.push('seq >= ?'); params.push(Number(args.start_seq)); }
    if (args.end_seq != null && Number.isFinite(Number(args.end_seq))) { conds.push('seq <= ?'); params.push(Number(args.end_seq)); }
    const rows = db.prepare(`SELECT * FROM raw_messages WHERE ${conds.join(' AND ')} ${roleSql} ORDER BY seq ASC LIMIT ?`).all(...params, limit + 1);
    const truncated = rows.length > limit;
    const sliced = truncated ? rows.slice(0, limit) : rows;
    const hydrated = includeTools ? hydrateToolPayloads(db, cfg, convId, sliced) : sliced;
    return {
      mode: 'range', conversation_id: convId, count: hydrated.length, truncated,
      ...(truncated ? { next_start_seq: rows[limit].seq } : {}),
      messages: hydrated.map(formatMsg),
    };
  }

  if (!query) throw new Error('recall_raw requires either conversation_id or query');
  const hitLimit = Math.max(1, Math.min(12, Number(args.hits) || (args.limit && Number(args.limit) <= 12 ? Number(args.limit) : 6)));
  const windowSize = Math.max(0, Math.min(10, Number(args.window ?? 3)));
  const roleClause = roleSql.replace(/\brole\b/g, 'b.role');
  const personaClause = persona ? "AND b.conversation_id IN (SELECT conversation_id FROM conversations WHERE persona = ? OR persona = '')" : '';
  const baseParams = [
    ...(convId ? [convId] : []),
    ...(persona ? [persona] : []),
  ];
  const whereSql = `${convId ? 'b.conversation_id = ?' : '1=1'} ${roleClause} ${personaClause}`;
  const lexRaw = lexicalSearch(db, {
    ftsTable: 'raw_fts', baseTable: 'raw_messages', idCol: 'message_id', likeCols: ['content'],
    query, whereSql, baseParams, orderCol: 'timestamp', limit: Math.max(24, hitLimit * 4),
    extraLikeFilter: "AND b.role != 'tool_result'",
  });

  if (lexRaw.ranks.size === 0) {
    if (convId) {
      const convExists = db.prepare('SELECT 1 FROM conversations WHERE conversation_id = ?').get(convId);
      const globalLex = lexicalSearch(db, {
        ftsTable: 'raw_fts', baseTable: 'raw_messages', idCol: 'message_id', likeCols: ['content'],
        query, whereSql: `1=1 ${roleClause} ${personaClause}`, baseParams: persona ? [persona] : [], orderCol: 'timestamp', limit: 4,
        extraLikeFilter: "AND b.role != 'tool_result'",
      });
      if (!convExists) {
        return {
          mode: 'search', query, count: 0, matches: [],
          note: `会话 ID "${convId}" 不存在（请勿缩写或猜测 conversation_id；库中有 ${globalLex.ranks.size > 0 ? `${globalLex.ranks.size}+ 条匹配` : '其它会话'}）。请去掉 conversation_id 全局调用 recall_raw(query=...)。`,
        };
      }
      if (globalLex.ranks.size > 0) {
        return {
          mode: 'search', query, count: 0, matches: [],
          note: `仅在单个会话 ${convId} 中未命中，但同库其它会话中有 ${globalLex.ranks.size}+ 条匹配原话（目标信息可能分布在另一次对话中）。请去掉 conversation_id 全局调用 recall_raw(query=...)。`,
        };
      }
    }
    return { mode: 'search', query, count: 0, matches: [], note: '在原始对话记录中未找到匹配内容。禁止凭猜测编造原话。' };
  }

  const getHit = db.prepare('SELECT message_id, conversation_id, turn_index, seq, parent_msg_id FROM raw_messages WHERE message_id = ?');
  const getByMsgId = db.prepare('SELECT * FROM raw_messages WHERE message_id = ?');
  const getTurn = db.prepare(`SELECT * FROM raw_messages WHERE conversation_id = ? AND turn_index = ? ${roleSql} ORDER BY seq ASC LIMIT 40`);
  const getBefore = db.prepare(`SELECT * FROM raw_messages WHERE conversation_id = ? AND seq < ? ${roleSql} ORDER BY seq DESC LIMIT ?`);
  const getAfter = db.prepare(`SELECT * FROM raw_messages WHERE conversation_id = ? AND seq > ? ${roleSql} ORDER BY seq ASC LIMIT ?`);

  const matches = [];
  for (const mid of [...lexRaw.ranks.keys()].slice(0, hitLimit)) {
    const h = getHit.get(mid);
    if (!h) continue;
    const bySeq = new Map();

    // Total Recall DAG / Turn-Chain recovery: recover full logical turn (user -> tool_calls -> tool_results -> assistant)
    if (h.turn_index !== null && h.turn_index !== undefined) {
      for (const r of getTurn.all(h.conversation_id, h.turn_index)) bySeq.set(r.seq, r);
    } else {
      const anchor = getByMsgId.get(h.message_id);
      if (anchor) bySeq.set(anchor.seq, anchor);
    }
    // Walk parent_msg_id chain backward up to 6 hops so triggering prompt/tool_call is never orphaned
    let pId = h.parent_msg_id;
    for (let hop = 0; hop < 6 && pId; hop++) {
      const pRow = getByMsgId.get(pId);
      if (!pRow) break;
      if (includeTools || pRow.role === 'user' || pRow.role === 'assistant') bySeq.set(pRow.seq, pRow);
      pId = pRow.parent_msg_id;
    }

    const seqs = [...bySeq.keys()];
    const minSeq = seqs.length ? Math.min(...seqs) : h.seq;
    const maxSeq = seqs.length ? Math.max(...seqs) : h.seq;
    if (windowSize > 0) {
      for (const r of getBefore.all(h.conversation_id, minSeq, windowSize)) bySeq.set(r.seq, r);
      for (const r of getAfter.all(h.conversation_id, maxSeq, windowSize)) bySeq.set(r.seq, r);
    }

    const rawCtx = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    const hydrated = includeTools ? hydrateToolPayloads(db, cfg, h.conversation_id, rawCtx) : rawCtx;
    const hitTerms = [...(lexRaw.termHits.get(mid) || [])];
    matches.push({ conversation_id: h.conversation_id, anchor_message_id: h.message_id, anchor_seq: h.seq, turn_index: h.turn_index, ...(hitTerms.length ? { matched_terms: hitTerms } : {}), context: hydrated.map(formatMsg) });
  }
  return { mode: 'search', query, count: matches.length, ...(lexRaw.unmatchedTerms.length ? { unmatched_terms: lexRaw.unmatchedTerms } : {}), matches };
}
