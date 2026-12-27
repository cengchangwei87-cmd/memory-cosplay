import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { createIngester, getWatermark, inTx, setWatermark } from './db.mjs';

const INJECTED_MARKERS = ['Current runtime context.', 'Time sampled while preparing', '【陪伴记忆快照】', '【陪伴记忆策略'];

function extractText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const out = [];
  for (const b of content) {
    if (typeof b === 'string' && b.trim()) out.push(b.trim());
    else if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.push(b.text.trim());
  }
  return out.join('\n').trim();
}

function classifyDsh(header, dirName) {
  const s = `${header?.cwd || ''} ${dirName} ${header?.agentPreset || ''}`.toLowerCase();
  if (/dsh-fish|companion|roleplay|rp-memory|qq-chat|qq-bridge|profiles[\\/]desktop/.test(s)) return 'companion';
  if (/workspace|memcycle|kelivo|projects|^[a-z]:[\\/]/i.test(s) || s.includes('c:\\users\\')) return 'engineering';
  return 'general';
}

function findZstdFiles(dirs) {
  const out = [];
  const seen = new Set();
  for (const base of dirs || []) {
    if (!base || !fs.existsSync(base)) continue;
    for (const bucket of fs.readdirSync(base, { withFileTypes: true })) {
      if (!bucket.isDirectory()) continue;
      const bp = path.join(base, bucket.name);
      for (const sess of fs.readdirSync(bp, { withFileTypes: true })) {
        if (!sess.isDirectory()) continue;
        const zp = path.join(bp, sess.name, 'session.v4.jsonl.zstd');
        if (!fs.existsSync(zp)) continue;
        const sid = sess.name.replace(/^session-/, '');
        if (seen.has(sid)) continue;
        seen.add(sid);
        out.push({ sid, dirName: bucket.name, zstdPath: zp });
      }
    }
  }
  return out;
}

function parseDshZstd(zstdPath, sidFallback, dirName, includePayloads = false) {
  const text = zlib.zstdDecompressSync(fs.readFileSync(zstdPath)).toString('utf8');
  let header = {}, title = '', turn = 0, step = 0, lastMsgId = null;
  const callToId = new Map();
  const messages = [];

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'session') { header = ev; continue; }
    if (ev.type === 'session/title' && ev.data?.title) { title = String(ev.data.title); continue; }
    if (ev.type === 'turn/start' && typeof ev.data?.turn === 'number') { turn = ev.data.turn; continue; }
    if (ev.type === 'step/start' && typeof ev.data?.step === 'number') { step = ev.data.step; continue; }

    const sid = String(header.id || sidFallback);
    const convId = `dsh:${sid}`;
    const seq = Number(ev.seq ?? 0);
    const ts = ev.time ? new Date(ev.time).toISOString() : (header.createdAt || new Date().toISOString());

    if (ev.type === 'user/message') {
      const content = extractText(ev.data?.content);
      if (!content || ev.data?.source === 'system' || ev.data?.source === 'harness-context') continue;
      if (INJECTED_MARKERS.some((m) => content.slice(0, 260).includes(m))) continue;
      const mid = `dsh:${sid}:${seq}`;
      messages.push({ message_id: mid, conversation_id: convId, turn_index: turn, step_index: step, seq, parent_msg_id: lastMsgId, role: 'user', speaker: 'user', content, tool_name: null, tool_payload: null, timestamp: ts });
      lastMsgId = mid;
    } else if (ev.type === 'assistant/message') {
      const content = extractText(ev.data?.message?.content);
      if (!content) continue;
      const mid = `dsh:${sid}:${seq}`;
      messages.push({ message_id: mid, conversation_id: convId, turn_index: ev.data?.turn ?? turn, step_index: ev.data?.step ?? step, seq, parent_msg_id: lastMsgId, role: 'assistant', speaker: 'assistant', content, tool_name: null, tool_payload: null, timestamp: ts });
      lastMsgId = mid;
    } else if (ev.type === 'tool/call') {
      const toolName = String(ev.data?.name || 'unknown_tool');
      const argsStr = typeof ev.data?.arguments === 'string' ? ev.data.arguments : JSON.stringify(ev.data?.arguments ?? {});
      const mid = `dsh:${sid}:${seq}`;
      if (ev.data?.callId) callToId.set(ev.data.callId, mid);
      messages.push({
        message_id: mid, conversation_id: convId, turn_index: ev.data?.turn ?? turn, step_index: ev.data?.step ?? step, seq,
        parent_msg_id: lastMsgId, role: 'tool_call', speaker: 'assistant',
        content: `[调用工具 ${toolName}] ${argsStr.slice(0, 200)}`, tool_name: toolName,
        tool_payload: includePayloads ? argsStr.slice(0, 8000) : null, timestamp: ts,
      });
    } else if (ev.type === 'tool/result') {
      const m = ev.data?.message || {};
      const out = extractText(m.content);
      const mid = `dsh:${sid}:${seq}`;
      messages.push({
        message_id: mid, conversation_id: convId, turn_index: ev.data?.turn ?? turn, step_index: ev.data?.step ?? step, seq,
        parent_msg_id: callToId.get(m.toolCallId) || lastMsgId, role: 'tool_result', speaker: 'tool',
        content: `[工具结果${m.isError ? ' (ERROR)' : ''}] ${out.slice(0, 240)}`, tool_name: null,
        tool_payload: includePayloads ? out.slice(0, 12000) : null, timestamp: ts,
      });
    }
  }

  const sid = String(header.id || sidFallback);
  const startedAt = messages[0]?.timestamp || header.createdAt || new Date().toISOString();
  return {
    conversation: {
      conversation_id: `dsh:${sid}`,
      source: 'dsh',
      category: classifyDsh(header, dirName),
      title,
      cwd: String(header.cwd || ''),
      started_at: startedAt,
      ended_at: messages[messages.length - 1]?.timestamp || startedAt,
      meta_json: JSON.stringify({ zstdPath, agentPreset: header.agentPreset || null }),
    },
    messages,
  };
}

export function importDshSessions(db, cfg, opts = {}) {
  if (!opts.forceSource && cfg?.sources?.enableDsh === false) {
    return { skipped: true, reason: 'DSH source disabled in config', zstdFilesScanned: 0, zstdConversationsTouched: 0, zstdMessagesInserted: 0, dryRun: Boolean(opts.dryRun) };
  }
  const dryRun = Boolean(opts.dryRun);
  const zstdFiles = findZstdFiles(cfg.sources?.dshSessionDirs);
  const stats = { zstdFilesScanned: zstdFiles.length, zstdConversationsTouched: 0, zstdMessagesInserted: 0, archiveSessionsFallback: 0, archiveMessagesInserted: 0, byCategory: {}, dryRun };
  const ingest = dryRun ? null : createIngester(db);
  const seenConvs = new Set();

  inTx(db, () => {
    for (const item of zstdFiles) {
      seenConvs.add(`dsh:${item.sid}`);
      const wmKey = `import:dsh_zstd:${item.sid}`;
      const mtimeMs = fs.statSync(item.zstdPath).mtimeMs;
      const prev = dryRun ? null : getWatermark(db, wmKey);
      if (prev && Number(prev.cursor_value) === mtimeMs) continue;

      let parsed;
      try { parsed = parseDshZstd(item.zstdPath, item.sid, item.dirName, false); } catch { continue; }
      if (parsed.messages.length === 0) {
        if (!dryRun) setWatermark(db, wmKey, mtimeMs);
        continue;
      }
      stats.zstdConversationsTouched += 1;
      stats.byCategory[parsed.conversation.category] = (stats.byCategory[parsed.conversation.category] || 0) + 1;
      if (dryRun) stats.zstdMessagesInserted += parsed.messages.length;
      else {
        stats.zstdMessagesInserted += ingest(parsed.conversation, parsed.messages);
        setWatermark(db, wmKey, mtimeMs);
      }
    }
  });

  // Fallback for older DSH sessions present only in companion-memory/archive.jsonl
  const archivePath = cfg.sources?.dshArchivePath;
  if (archivePath && fs.existsSync(archivePath)) {
    const aMtime = fs.statSync(archivePath).mtimeMs;
    const prevA = dryRun ? null : getWatermark(db, 'import:dsh_archive:mtime');
    if (!prevA || Number(prevA.cursor_value) !== aMtime) {
      const byConv = new Map();
      for (const line of fs.readFileSync(archivePath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (rec.kind !== 'turn' || rec.system_context === true) continue;
        const txt = String(rec.text || '').trim();
        const sid = String(rec.session_id || '').replace(/^session-/, '');
        if (!txt || !sid || seenConvs.has(`dsh:${sid}`)) continue;
        const convId = `dsh:${sid}`;
        if (!byConv.has(convId)) byConv.set(convId, []);
        byConv.get(convId).push({
          message_id: `dsh:${sid}:${rec.seq}`, conversation_id: convId, turn_index: rec.turn ?? null, step_index: rec.step ?? null,
          seq: Number(rec.seq ?? 0), parent_msg_id: null, role: rec.speaker === 'user' ? 'user' : 'assistant',
          speaker: rec.speaker === 'user' ? 'user' : 'assistant', content: txt, tool_name: null, tool_payload: null,
          timestamp: rec.at || new Date().toISOString(),
        });
      }
      stats.archiveSessionsFallback = byConv.size;
      if (dryRun) {
        for (const msgs of byConv.values()) stats.archiveMessagesInserted += msgs.length;
      } else {
        inTx(db, () => {
          for (const [convId, msgs] of byConv.entries()) {
            msgs.sort((a, b) => a.seq - b.seq);
            stats.archiveMessagesInserted += ingest({
              conversation_id: convId, source: 'dsh', category: 'companion', title: '', cwd: '',
              started_at: msgs[0].timestamp, ended_at: msgs[msgs.length - 1].timestamp, meta_json: '{"origin":"archive.jsonl"}',
            }, msgs);
          }
          setWatermark(db, 'import:dsh_archive:mtime', aMtime);
        });
      }
    }
  }
  return stats;
}

const microToIso = (ts) => {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return new Date().toISOString();
  return new Date(n > 1e14 ? Math.floor(n / 1000) : (n > 1e11 ? n : n * 1000)).toISOString();
};

const KELIVO_WORK_TOOLS = new Set(['shell', 'run_command', 'read_file', 'write_file', 'edit_file', 'grep', 'glob', 'list_dir', 'run', 'hosts', 'transfer', 'markitdown']);

function detectKelivoCategory(msgs, title = '') {
  if (msgs.some((m) => m.role === 'tool_call' && KELIVO_WORK_TOOLS.has(String(m.tool_name || '').toLowerCase()))) {
    return 'engineering';
  }
  const sample = `${title}\n${msgs.slice(0, 8).map((m) => m.content.slice(0, 300)).join('\n')}`;
  if (/[A-Za-z]:\\[^\s]+|\.(?:py|mjs|js|ts|tsx|sql|yml|yaml|json|sh|ps1)\b|\b(?:sqlite|git|npm|pnpm|pytest|uvicorn|docker|crontab|traceback)\b|报错|修代码|脚本|部署|重构|数据库/i.test(sample)) {
    return 'engineering';
  }
  return 'companion';
}

function readKelivoAssistantNames(kdb) {
  const map = new Map();
  try {
    const hasTable = kdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_rows'").get();
    if (!hasTable) return map;
    for (const r of kdb.prepare('SELECT id, payload FROM assistant_rows').all()) {
      try {
        const p = JSON.parse(r.payload);
        if (p?.name) map.set(r.id, String(p.name).trim());
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return map;
}

/**
 * Seal all pre-existing Kelivo threads as a baseline so future syncs/consolidations
 * skip historical test chats completely (including later replies in old threads).
 */
export function sealKelivoBaseline(db, cfg, opts = {}) {
  const kelivoPath = opts.kelivoDbPath || cfg.sources?.kelivoDbPath;
  if (!kelivoPath || !fs.existsSync(kelivoPath)) return { skipped: true, reason: `kelivo.db not found at ${kelivoPath}`, sealedConversations: 0 };
  const kdb = new DatabaseSync(`file:${kelivoPath.replace(/\\/g, '/')}?mode=ro`, { readOnly: true });
  try {
    const convs = kdb.prepare('SELECT id, updated_at FROM conversation_rows').all();
    const maxOrdStmt = kdb.prepare('SELECT COALESCE(MAX(message_order), -1) AS max_ord FROM message_rows WHERE conversation_id = ?');
    inTx(db, () => {
      for (const conv of convs) {
        const maxOrd = maxOrdStmt.get(conv.id)?.max_ord ?? -1;
        setWatermark(db, `import:kelivo:${conv.id}`, conv.updated_at);
        setWatermark(db, `import:kelivo_min_order:${conv.id}`, maxOrd);
      }
      setWatermark(db, 'import:kelivo:baseline_at', new Date().toISOString());
    });
    return { status: 'sealed', kelivoDbPath: kelivoPath, sealedConversations: convs.length };
  } finally {
    kdb.close();
  }
}

export function importKelivoDb(db, cfg, opts = {}) {
  if (!opts.forceSource && cfg?.sources?.enableKelivo === false) {
    return { skipped: true, reason: 'Kelivo source disabled in config', conversationsScanned: 0, conversationsImported: 0, messagesInserted: 0, dryRun: Boolean(opts.dryRun) };
  }
  const dryRun = Boolean(opts.dryRun);
  const kelivoPath = opts.kelivoDbPath || cfg.sources?.kelivoDbPath;
  if (!kelivoPath || !fs.existsSync(kelivoPath)) return { skipped: true, reason: `kelivo.db not found at ${kelivoPath}`, dryRun };

  const kdb = new DatabaseSync(`file:${kelivoPath.replace(/\\/g, '/')}?mode=ro`, { readOnly: true });
  try {
    const assistantNames = readKelivoAssistantNames(kdb);
    const convs = kdb.prepare('SELECT id, title, created_at, updated_at, assistant_id FROM conversation_rows ORDER BY created_at ASC').all();
    const selections = new Map(kdb.prepare('SELECT conversation_id, group_id, version FROM timeline_selection_rows').all().map((r) => [`${r.conversation_id}::${r.group_id}`, r.version]));
    const partsByRev = new Map();
    for (const p of kdb.prepare('SELECT revision_id, ordinal, kind, payload FROM message_part_rows ORDER BY revision_id, ordinal ASC').all()) {
      if (!partsByRev.has(p.revision_id)) partsByRev.set(p.revision_id, []);
      partsByRev.get(p.revision_id).push(p);
    }
    const msgStmt = kdb.prepare('SELECT id, role, timestamp, group_id, version, message_order FROM message_rows WHERE conversation_id = ? ORDER BY message_order ASC, version DESC');
    const ingest = dryRun ? null : createIngester(db);
    const stats = { conversationsScanned: convs.length, conversationsImported: 0, messagesInserted: 0, dryRun };

    inTx(db, () => {
      for (const conv of convs) {
        const wmKey = `import:kelivo:${conv.id}`;
        const prev = dryRun ? null : getWatermark(db, wmKey);
        // Track conversation updated_at so edited/regenerated messages are re-synced cleanly
        if (prev && Number(prev.cursor_value) === Number(conv.updated_at)) continue;

        const minOrderWm = getWatermark(db, `import:kelivo_min_order:${conv.id}`);
        const minOrder = minOrderWm ? Number(minOrderWm.cursor_value) : -1;

        const chosen = new Map();
        const ordered = [];
        for (const r of msgStmt.all(conv.id)) {
          if (r.message_order <= minOrder) continue;
          if (!r.group_id) { ordered.push(r); continue; }
          const pref = selections.get(`${conv.id}::${r.group_id}`);
          const cur = chosen.get(r.group_id);
          if (pref !== undefined ? r.version === pref : (!cur || r.version > cur.version)) chosen.set(r.group_id, r);
        }
        ordered.push(...chosen.values());
        ordered.sort((a, b) => a.message_order - b.message_order);

        const msgs = [];
        let prevMid = null;
        const convId = `kelivo:${conv.id}`;
        for (const r of ordered) {
          const ts = microToIso(r.timestamp);
          const baseSeq = r.message_order * 1000;
          const texts = [];
          let step = 0;
          for (const p of partsByRev.get(r.id) || []) {
            if (p.kind === 'text' && p.payload?.trim()) texts.push(p.payload.trim());
            else if (p.kind === 'image') texts.push('[图片]');
            else if (p.kind === 'file') texts.push('[文件]');
            else if (p.kind === 'tool_call') {
              try {
                const obj = JSON.parse(p.payload);
                const tcOrd = Number.isInteger(p.ordinal) ? p.ordinal : ++step;
                const argsStr = typeof obj.arguments === 'string' ? obj.arguments : JSON.stringify(obj.arguments ?? {});
                const outStr = typeof obj.content === 'string' ? obj.content : (obj.content != null ? JSON.stringify(obj.content) : '');
                const outPrev = outStr ? ` -> ${outStr.replace(/\s+/g, ' ').slice(0, 140)}` : '';
                msgs.push({
                  message_id: `kelivo:${r.id}:tc:${tcOrd}`, conversation_id: convId, turn_index: r.message_order, step_index: tcOrd,
                  seq: baseSeq + Math.min(998, tcOrd), parent_msg_id: prevMid, role: 'tool_call', speaker: r.role,
                  content: `[调用工具 ${obj.name || 'tool'}] ${argsStr.slice(0, 140)}${outPrev}`, tool_name: obj.name || 'tool',
                  tool_payload: null, timestamp: ts,
                });
              } catch { /* ignore */ }
            }
          }
          const body = texts.join('\n').trim();
          if (body) {
            const mid = `kelivo:${r.id}`;
            msgs.push({
              message_id: mid, conversation_id: convId, turn_index: r.message_order, step_index: step + 1,
              seq: baseSeq + 999, parent_msg_id: prevMid, role: r.role === 'user' ? 'user' : 'assistant',
              speaker: r.role, content: body, tool_name: null, tool_payload: null, timestamp: ts,
            });
            prevMid = mid;
          }
        }
        if (msgs.length === 0) {
          if (!dryRun && prev) {
            const replaceFromSeq = (minOrder + 1) * 1000;
            db.prepare('DELETE FROM raw_messages WHERE conversation_id = ? AND seq >= ?').run(convId, replaceFromSeq);
            const consolWmKey = `consolidate:${convId}`;
            const affected = db.prepare("SELECT chapter_id, start_seq FROM chapters WHERE conversation_id = ? AND status = 'active' AND end_seq >= ?").all(convId, replaceFromSeq);
            if (affected.length > 0) {
              const markSup = db.prepare("UPDATE chapters SET status = 'superseded', open_threads = '', updated_at = ? WHERE chapter_id = ?");
              const nowIso = new Date().toISOString();
              let rewindTo = replaceFromSeq - 1;
              for (const ch of affected) {
                markSup.run(nowIso, ch.chapter_id);
                rewindTo = Math.min(rewindTo, Number(ch.start_seq) - 1);
              }
              setWatermark(db, consolWmKey, String(Math.max(-1, rewindTo)), null);
            } else {
              const consolWm = getWatermark(db, consolWmKey);
              if (consolWm && Number(consolWm.cursor_value) >= replaceFromSeq) {
                setWatermark(db, consolWmKey, String(Math.max(-1, replaceFromSeq - 1)), null);
              }
            }
            setWatermark(db, wmKey, conv.updated_at);
          }
          continue;
        }
        stats.conversationsImported += 1;
        if (dryRun) {
          stats.messagesInserted += msgs.length;
        } else {
          // Detect edited/regenerated historical turns before replacing raw_messages so derived chapters stay consistent
          if (prev) {
            const replaceFromSeq = (minOrder + 1) * 1000;
            const oldRows = db.prepare('SELECT seq, role, content FROM raw_messages WHERE conversation_id = ? AND seq >= ?').all(convId, replaceFromSeq);
            const oldMap = new Map(oldRows.map((r) => [r.seq, `${r.role}\0${r.content}`]));
            const newMap = new Map(msgs.map((m) => [m.seq, `${m.role}\0${m.content}`]));
            let firstChangedSeq = null;
            for (const seq of new Set([...oldMap.keys(), ...newMap.keys()])) {
              if (oldMap.get(seq) !== newMap.get(seq)) {
                if (firstChangedSeq === null || seq < firstChangedSeq) firstChangedSeq = seq;
              }
            }
            db.prepare('DELETE FROM raw_messages WHERE conversation_id = ? AND seq >= ?').run(convId, replaceFromSeq);
            if (firstChangedSeq !== null) {
              const consolWmKey = `consolidate:${convId}`;
              const consolWm = getWatermark(db, consolWmKey);
              if (consolWm && Number(consolWm.cursor_value) >= firstChangedSeq) {
                const affected = db.prepare("SELECT chapter_id, start_seq FROM chapters WHERE conversation_id = ? AND status = 'active' AND end_seq >= ?").all(convId, firstChangedSeq);
                let rewindTo = firstChangedSeq - 1;
                if (affected.length > 0) {
                  const markSup = db.prepare("UPDATE chapters SET status = 'superseded', open_threads = '', updated_at = ? WHERE chapter_id = ?");
                  const nowIso = new Date().toISOString();
                  for (const ch of affected) {
                    markSup.run(nowIso, ch.chapter_id);
                    rewindTo = Math.min(rewindTo, Number(ch.start_seq) - 1);
                  }
                }
                setWatermark(db, consolWmKey, String(Math.max(-1, rewindTo)), null);
              }
            }
          }
          const persona = (conv.assistant_id && assistantNames.get(conv.assistant_id)) || conv.assistant_id || '';
          const category = detectKelivoCategory(msgs, conv.title);
          stats.messagesInserted += ingest({
            conversation_id: convId, source: 'kelivo', category, persona, title: String(conv.title || ''), cwd: '',
            started_at: microToIso(conv.created_at), ended_at: microToIso(conv.updated_at),
            meta_json: JSON.stringify({ kelivoDbPath: kelivoPath, assistant_id: conv.assistant_id || null }),
          }, msgs);
          setWatermark(db, wmKey, conv.updated_at);
        }
      }
    });
    return stats;
  } finally {
    kdb.close();
  }
}

/** Lazy on-demand hydration of full tool_payload directly from source zstd / kelivo.db without bloating SQLite. */
export function hydrateToolPayloads(db, cfg, convId, messages) {
  const needs = messages.filter((m) => (m.role === 'tool_call' || m.role === 'tool_result') && !m.tool_payload);
  if (needs.length === 0) return messages;

  const conv = db.prepare('SELECT source, meta_json FROM conversations WHERE conversation_id = ?').get(convId);
  if (!conv) return messages;
  let meta = {};
  try { meta = JSON.parse(conv.meta_json || '{}'); } catch { return messages; }

  const payloadMap = new Map();
  if (conv.source === 'dsh' && meta.zstdPath && fs.existsSync(meta.zstdPath)) {
    try {
      const neededSeqs = new Set(needs.map((m) => m.seq));
      const sid = convId.replace(/^dsh:/, '');
      const text = zlib.zstdDecompressSync(fs.readFileSync(meta.zstdPath)).toString('utf8');
      for (const line of text.split('\n')) {
        if (!line.includes('"tool/')) continue;
        const mSeq = line.match(/"seq":\s*(\d+)/);
        if (!mSeq || !neededSeqs.has(Number(mSeq[1]))) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        const seq = Number(ev.seq);
        if (ev.type === 'tool/call') {
          const args = typeof ev.data?.arguments === 'string' ? ev.data.arguments : JSON.stringify(ev.data?.arguments ?? {});
          payloadMap.set(`dsh:${sid}:${seq}`, args.slice(0, 8000));
        } else if (ev.type === 'tool/result') {
          payloadMap.set(`dsh:${sid}:${seq}`, extractText(ev.data?.message?.content).slice(0, 12000));
        }
        if (payloadMap.size >= neededSeqs.size) break;
      }
    } catch { /* ignore */ }
  } else if (conv.source === 'kelivo') {
    const kpath = meta.kelivoDbPath || cfg?.sources?.kelivoDbPath;
    if (kpath && fs.existsSync(kpath)) {
      try {
        const kdb = new DatabaseSync(`file:${kpath.replace(/\\/g, '/')}?mode=ro`, { readOnly: true });
        const revIds = [...new Set(needs.map((m) => m.message_id.split(':')[1]).filter(Boolean))];
        const stmt = kdb.prepare("SELECT ordinal, payload FROM message_part_rows WHERE revision_id = ? AND kind = 'tool_call' ORDER BY ordinal ASC");
        for (const rid of revIds) {
          for (const row of stmt.all(rid)) {
            let formatted = String(row.payload || '').slice(0, 12000);
            try {
              const obj = JSON.parse(row.payload);
              const argsTxt = typeof obj.arguments === 'string' ? obj.arguments : JSON.stringify(obj.arguments ?? {});
              const outTxt = typeof obj.content === 'string' ? obj.content : (obj.content != null ? JSON.stringify(obj.content) : '');
              formatted = JSON.stringify({
                name: obj.name || 'tool',
                arguments: argsTxt.slice(0, 4000),
                ...(outTxt ? { output: outTxt.slice(0, 8000) } : {}),
              });
            } catch { /* fallback raw slice */ }
            payloadMap.set(`kelivo:${rid}:tc:${row.ordinal}`, formatted);
          }
        }
        kdb.close();
      } catch { /* ignore */ }
    }
  }

  return messages.map((m) => (payloadMap.has(m.message_id) ? { ...m, tool_payload: payloadMap.get(m.message_id) } : m));
}
