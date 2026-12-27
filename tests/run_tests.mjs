import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';

import { dotUnit, embedTexts, float32ToBlob, toUnitFloat32 } from '../src/bailian.mjs';
import { loadConfig, PROJECT_ROOT } from '../src/config.mjs';
import { canSupersedeChapter, consolidateConversation, consolidatePending, embedMissingChapters, memoryUpdateKnown, runDreamPass } from '../src/consolidate.mjs';
import { openDatabase } from '../src/db.mjs';
import { importDshSessions, importKelivoDb, sealKelivoBaseline } from '../src/import.mjs';
import { memoryKnown, recallDetail, recallRaw, recallSearch } from '../src/recall.mjs';
import { MemoryCosplayRuntime } from '../src/mcp_server.mjs';

const makeTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mc-v2-test-'));

function createFixtures(root) {
  const engDir = path.join(root, 'dsh_sessions', '--C-Users-test-workspace--', 'session-eng-001');
  const compDir = path.join(root, 'dsh_sessions', '--C-Users-test-dsh-fish-home--', 'session-comp-001');
  fs.mkdirSync(engDir, { recursive: true });
  fs.mkdirSync(compDir, { recursive: true });

  const engEvents = [
    { type: 'session', version: 4, id: 'eng-001', createdAt: '2026-12-10T10:00:00.000Z', cwd: 'C:\\Users\\test\\workspace' },
    { type: 'session/title', seq: 1, time: '2026-12-10T10:00:01.000Z', data: { title: '排查 SQLite 锁表问题' } },
    { type: 'turn/start', seq: 2, time: '2026-12-10T10:00:02.000Z', data: { turn: 1 } },
    { type: 'user/message', seq: 3, time: '2026-12-10T10:00:02.000Z', data: { role: 'user', content: [{ type: 'text', text: '为什么导入脚本跑起来提示 database is locked？' }] } },
    { type: 'tool/call', seq: 4, time: '2026-12-10T10:00:03.000Z', data: { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: '{"path":"db.mjs","verbose":true}' } },
    { type: 'tool/result', seq: 5, time: '2026-12-10T10:00:04.000Z', data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'FULL_PAYLOAD_FROM_ZSTD: WAL mode was missing' }] } } },
    { type: 'assistant/message', seq: 6, time: '2026-12-10T10:00:05.000Z', data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '原因找到了，需要以 mode=ro 只读打开 kelivo.db 并开启 WAL。' }] } } },
  ];
  fs.writeFileSync(path.join(engDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(engEvents.map((e) => JSON.stringify(e)).join('\n'))));

  const compEvents = [
    { type: 'session', version: 4, id: 'comp-001', createdAt: '2026-12-08T20:00:00.000Z', cwd: 'C:\\Users\\test\\.dsh-fish\\home' },
    { type: 'turn/start', seq: 1, time: '2026-12-08T20:00:01.000Z', data: { turn: 1 } },
    { type: 'user/message', seq: 99, time: '2026-12-08T20:00:01.000Z', data: { role: 'user', content: [{ type: 'text', text: 'Current runtime context. Time sampled while preparing...' }] } },
    { type: 'user/message', seq: 2, time: '2026-12-08T20:00:01.000Z', data: { role: 'user', content: [{ type: 'text', text: '我最近看完了那本《海风与旧唱片》，以后想多聊这类散文。' }] } },
    { type: 'assistant/message', seq: 3, time: '2026-12-08T20:00:10.000Z', data: { role: 'assistant', content: [{ type: 'text', text: '好呀，那本书里写旧唱片从杂音到清晰的那一段我也很喜欢。' }] } },
  ];
  fs.writeFileSync(path.join(compDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(compEvents.map((e) => JSON.stringify(e)).join('\n'))));

  const archivePath = path.join(root, 'archive.jsonl');
  fs.writeFileSync(archivePath, [
    { kind: 'turn', session_id: 'session-arch-001', seq: 1, at: '2026-11-15T12:00:00.000Z', turn: 1, step: 1, speaker: 'user', text: '记住以后回复尽量简洁，不要长篇大论。' },
    { kind: 'turn', session_id: 'session-arch-001', seq: 2, at: '2026-11-15T12:00:05.000Z', turn: 1, step: 1, speaker: 'assistant', text: '收到，我会保持简洁风格。' },
  ].map((l) => JSON.stringify(l)).join('\n'));

  const kpath = path.join(root, 'kelivo.db');
  const kdb = new DatabaseSync(kpath);
  kdb.exec(`
    CREATE TABLE assistant_rows (id TEXT PRIMARY KEY, sort_order INTEGER, payload TEXT, updated_at INTEGER);
    CREATE TABLE conversation_rows (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER, assistant_id TEXT);
    CREATE TABLE message_rows (id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, timestamp INTEGER, group_id TEXT, version INTEGER, message_order INTEGER);
    CREATE TABLE message_part_rows (part_id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT, revision_id TEXT, ordinal INTEGER, kind TEXT, payload TEXT);
    CREATE TABLE timeline_selection_rows (conversation_id TEXT, group_id TEXT, version INTEGER, PRIMARY KEY (conversation_id, group_id));
  `);
  const tsMicro = 1797000000000000;
  kdb.prepare('INSERT INTO assistant_rows VALUES (?, ?, ?, ?)').run('a1', 0, JSON.stringify({ id: 'a1', name: '伴聊助手' }), tsMicro);
  kdb.prepare('INSERT INTO assistant_rows VALUES (?, ?, ?, ?)').run('a2', 1, JSON.stringify({ id: 'a2', name: '工作助手' }), tsMicro);
  kdb.prepare('INSERT INTO conversation_rows VALUES (?, ?, ?, ?, ?)').run('kconv-1', '测试记忆架构', tsMicro, tsMicro + 5000000, 'a1');
  kdb.prepare('INSERT INTO message_rows VALUES (?, ?, ?, ?, ?, ?, ?)').run('km-1', 'kconv-1', 'user', tsMicro, 'g1', 0, 0);
  kdb.prepare('INSERT INTO message_rows VALUES (?, ?, ?, ?, ?, ?, ?)').run('km-2-v0', 'kconv-1', 'assistant', tsMicro + 1000000, 'g2', 0, 1);
  kdb.prepare('INSERT INTO message_rows VALUES (?, ?, ?, ?, ?, ?, ?)').run('km-2-v1', 'kconv-1', 'assistant', tsMicro + 2000000, 'g2', 1, 1);
  kdb.prepare('INSERT INTO timeline_selection_rows VALUES (?, ?, ?)').run('kconv-1', 'g2', 1);
  kdb.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-1', 'km-1', 0, 'text', '帮我确认渐进式回忆怎么分层');
  kdb.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-1', 'km-2-v0', 0, 'text', '旧版本废弃回复');
  kdb.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-1', 'km-2-v1', 0, 'text', '分为长期认识、历史目录、详细回忆、原始对话四个深度。');
  kdb.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-1', 'km-2-v1', 1, 'tool_call', '{broken-json');
  kdb.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-1', 'km-2-v1', 2, 'tool_call', '{"name":"check","arguments":"ok","content":"TOOL_OUTPUT_FROM_KELIVO"}');
  kdb.close();

  return { sessRoot: path.join(root, 'dsh_sessions'), archivePath, kpath };
}

function startMockBailian() {
  const captured = { embedBatchSizes: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    if (req.url.endsWith('/chat/completions')) {
      assert.equal(body.enable_thinking, false);
      assert.equal(body.response_format?.type, 'json_object');
      assert.ok(body.messages.some((m) => /\bjson\b/i.test(m.content)));
      const userMsg = body.messages[body.messages.length - 1].content;
      if (body.messages[0].content.includes('Dreaming')) {
        const chapIds = [...userMsg.matchAll(/\[(C\d+)\s*\|/g)].map((m) => m[1]);
        const memHits = [...userMsg.matchAll(/\[(L\d+)\s*\|/g)].map((m) => m[1]);
        let dreamPayload;
        if (memHits.length === 0) {
          dreamPayload = {
            new_candidates: [{ category: 'preference', scope: 'companion', summary: '用户喜欢散文与简洁风格', evidence_chapter_ids: [chapIds[0]] }],
            reinforce: [], revise: [], mark_outdated: [], supersede_chapters: [],
          };
        } else {
          const hasCatOnLine = (id, cat) => new RegExp(`\\[${id} \\|[^\\n]*\\| ${cat} \\|`).test(userMsg);
          const validComps = chapIds.filter((id) => hasCatOnLine(id, 'companion'));
          const validPair = validComps.length >= 2
            ? { older_chapter_id: validComps[0], newer_chapter_id: validComps[validComps.length - 1] }
            : (chapIds.length >= 2 ? { older_chapter_id: chapIds[0], newer_chapter_id: chapIds[chapIds.length - 1] } : null);
          const engIdx = chapIds.findIndex((id) => hasCatOnLine(id, 'engineering'));
          const compIdx = chapIds.findIndex((id) => hasCatOnLine(id, 'companion'));
          dreamPayload = {
            new_candidates: [],
            reinforce: [{ memory_id: memHits[0], evidence_chapter_ids: [chapIds[chapIds.length - 1]], promote: true }],
            revise: [], mark_outdated: [],
            supersede_chapters: [
              ...(validPair ? [
                validPair,
                { older_chapter_id: validPair.newer_chapter_id, newer_chapter_id: validPair.older_chapter_id }, // reversed chronological order must be rejected
              ] : []),
              ...(engIdx >= 0 && compIdx >= 0 && engIdx !== compIdx ? [
                { older_chapter_id: chapIds[Math.min(engIdx, compIdx)], newer_chapter_id: chapIds[Math.max(engIdx, compIdx)] }, // cross-category must be rejected
              ] : []),
            ],
          };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(dreamPayload) } }] }));
        return;
      }
      const ids = [...userMsg.matchAll(/\[([^\s|\]]+)\s*\|/g)].map((m) => m[1]);
      let payload;
      if (userMsg.includes('TRIGGER_400_INSPECT')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'data_inspection_failed', message: 'Input text data may contain inappropriate content.' } }));
        return;
      }
      if (userMsg.includes('open_chapter') && userMsg.includes('更新补充')) {
        payload = { continue_open_chapter: { end_message_id: ids[ids.length - 1], detail_append: '后续补充：周六去旧书店买续集。', keywords_append: ['旧书店'], open_threads: '' }, new_chapters: [] };
      } else if (userMsg.includes('海风与旧唱片')) {
        payload = { continue_open_chapter: null, new_chapters: [{ start_message_id: ids[0], end_message_id: ids[ids.length - 1], category: 'companion', title: '聊起《海风与旧唱片》', brief: '用户分享读完散文集，两人聊起旧唱片由杂音变清晰的段落。', keywords: ['海风与旧唱片', '散文', '旧唱片'], detail: '用户表示读完《海风与旧唱片》并想多聊这类散文。', open_threads: '继续聊散文' }] };
      } else if (userMsg.includes('database is locked')) {
        payload = { continue_open_chapter: null, new_chapters: [{ start_message_id: ids[0], end_message_id: ids[ids.length - 1], category: 'engineering', title: '排查 SQLite 锁表', brief: '工程调试：kelivo.db 需 mode=ro 并开启 WAL。', keywords: ['SQLite', 'WAL', 'kelivo.db'], detail: '通过 read_file 检查后确认开启 WAL 并以 mode=ro 打开。', open_threads: '' }] };
      } else if (userMsg.includes('Contemporary dance')) {
        assert.ok(body.messages[0].content.includes('Write all fields'), 'English session must select English consolidation prompt');
        payload = { continue_open_chapter: null, new_chapters: [{ start_message_id: ids[0], end_message_id: ids[ids.length - 1], category: 'companion', title: 'Jon and Gina talk about Contemporary dance', brief: 'Jon and Gina shared their favorite dance styles.', keywords: ['Contemporary', 'dance', 'US'], facts: ['[Jon] Contemporary dance is his top favorite style', '[Gina] Also prefers Contemporary dance'], detail: '[Jon] and [Gina] both like Contemporary dance.', open_threads: '' }] };
      } else {
        payload = { continue_open_chapter: null, new_chapters: [{ start_message_id: ids[0], end_message_id: ids[ids.length - 1], category: 'companion', title: '约定回复简洁', brief: '用户偏好简洁风格。', keywords: ['简洁', '偏好'], detail: '用户希望以后回复尽量简洁。', open_threads: '' }] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
      return;
    }

    if (req.url.endsWith('/embeddings')) {
      assert.ok(body.input.length <= 10);
      captured.embedBatchSizes.push(body.input.length);
      const data = body.input.map((txt, index) => ({
        index,
        embedding: [
          /书|读物|阅读|散文|海风与旧唱片/.test(txt) ? 1 : 0,
          /sqlite|database|锁表|工程/i.test(txt) ? 1 : 0,
          /简洁|偏好|风格/.test(txt) ? 1 : 0,
          0.05,
        ],
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}/compatible-mode/v1`, captured })));
}

async function runMcpTest(dataDir, envConfigPath = '') {
  const proc = spawn(process.execPath, [path.join(PROJECT_ROOT, 'src', 'mcp_server.mjs')], {
    env: { ...process.env, MEMORY_COSPLAY_DATA_DIR: dataDir, ...(envConfigPath ? { MEMORY_COSPLAY_CONFIG: envConfigPath } : {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const responses = [];
  let buf = Buffer.alloc(0);
  proc.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length > 0) {
      if (/^content-length:/i.test(buf.subarray(0, 20).toString('utf8'))) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) break;
        const len = Number(buf.subarray(0, sep).toString('utf8').match(/content-length:\s*(\d+)/i)[1]);
        if (buf.length < sep + 4 + len) break;
        responses.push(JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8')));
        buf = buf.subarray(sep + 4 + len);
      } else {
        const i = buf.indexOf('\n');
        if (i < 0) break;
        const line = buf.subarray(0, i).toString('utf8').trim();
        buf = buf.subarray(i + 1);
        if (line) responses.push(JSON.parse(line));
      }
    }
  });
  proc.stdin.write('{bad json\n'); // verify malformed JSON does not crash queue!
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'recall_search', arguments: { query: '散文' } } }) + '\n');

  const framedPayload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }), 'utf8');
  proc.stdin.write(`content-length: ${framedPayload.length}\r\n\r\n`);
  proc.stdin.write(framedPayload);
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'resources/list', params: {} }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: 'memory://known' } }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'memory://known?persona=工作助手' } }) + '\n');

  await new Promise((resolve) => {
    const t = setInterval(() => { if (responses.length >= 8) { clearInterval(t); resolve(); } }, 30);
    setTimeout(() => { clearInterval(t); resolve(); }, 4000);
  });
  proc.stdin.end();
  await new Promise((r) => proc.on('exit', r));
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(responses[0].error.code, -32700);
  assert.equal(responses.find((r) => r.id === 1).result.serverInfo.name, 'memory-cosplay');
  assert.equal(responses.find((r) => r.id === 1).result.serverInfo.version, '0.1.0');
  const toolList = responses.find((r) => r.id === 2).result.tools;
  assert.equal(toolList.length, 6);
  assert.ok('include_recent' in toolList.find((t) => t.name === 'memory_known').inputSchema.properties);
  assert.ok(JSON.parse(responses.find((r) => r.id === 3).result.content[0].text).total_hits >= 1);
  assert.deepEqual(responses.find((r) => r.id === 4).result, {});
  assert.equal(responses.find((r) => r.id === 5).result.resources[0].uri, 'memory://known');
  const knownAll = responses.find((r) => r.id === 6).result.contents[0].text;
  assert.ok(knownAll.includes('长期认识'));
  const knownWorkRes = responses.find((r) => r.id === 7).result.contents[0];
  assert.equal(knownWorkRes.uri, 'memory://known?persona=工作助手');
  assert.ok(knownWorkRes.text.includes('工作助手独有资源锚点'), 'persona-scoped memory://known must include own persona memory');
  assert.ok(!knownWorkRes.text.includes('伴聊助手独有资源锚点'), 'persona-scoped memory://known must exclude other persona memory');
}

async function main() {
  const tmp = makeTempDir();
  const mock = await startMockBailian();
  process.env.DASHSCOPE_API_KEY = 'sk-mock-test-key';

  try {
    const { sessRoot, archivePath, kpath } = createFixtures(tmp);
    const dataDir = path.join(tmp, 'data');
    const cfg = loadConfig({ configPath: null, dataDir, sources: { enableDsh: true, enableKelivo: true, dshSessionDirs: [sessRoot], dshArchivePath: archivePath, kelivoDbPath: kpath }, bailian: { baseUrl: mock.baseUrl } });
    const db = openDatabase(cfg.dbPath);

    // 1. DSH import + injected context filter + idempotency
    const dsh1 = importDshSessions(db, cfg);
    assert.equal(dsh1.zstdConversationsTouched, 2);
    assert.equal(dsh1.archiveSessionsFallback, 1);
    assert.equal(importDshSessions(db, cfg).zstdConversationsTouched, 0);
    assert.ok(!recallRaw(db, cfg, { conversation_id: 'dsh:comp-001' }).messages.some((m) => m.content.includes('Current runtime context')));

    // 2. Kelivo import + ordinal tool_call hydration + updated_at regeneration sync
    assert.equal(importKelivoDb(db, cfg).conversationsImported, 1);
    const kRaw1 = recallRaw(db, cfg, { conversation_id: 'kelivo:kconv-1', include_tools: true });
    assert.ok(kRaw1.messages.some((m) => m.content.includes('四个深度')));
    assert.ok(kRaw1.messages.some((m) => m.role === 'tool_call' && m.tool_payload?.includes('TOOL_OUTPUT_FROM_KELIVO')));
    assert.ok(!kRaw1.messages.some((m) => m.content.includes('旧版本废弃回复')));

    // 2B. Baseline sealing + continuing an old Kelivo thread skips pre-baseline turns + DSH disable switch
    const cleanDir = path.join(tmp, 'clean-kelivo');
    const kpath2 = path.join(tmp, 'kelivo-clean-copy.db');
    fs.copyFileSync(kpath, kpath2);
    const cleanCfg = loadConfig({ configPath: null, dataDir: cleanDir, sources: { enableDsh: false, kelivoDbPath: kpath2 } });
    const cleanDb = openDatabase(cleanCfg.dbPath);
    assert.equal(importDshSessions(cleanDb, cleanCfg).skipped, true);
    assert.equal(sealKelivoBaseline(cleanDb, cleanCfg).sealedConversations, 1);
    assert.equal(importKelivoDb(cleanDb, cleanCfg).conversationsImported, 0);
    const kdbAppend = new DatabaseSync(kpath2);
    const tsApp = 1797000010000000;
    kdbAppend.prepare('INSERT INTO message_rows VALUES (?, ?, ?, ?, ?, ?, ?)').run('km-3', 'kconv-1', 'user', tsApp, null, 0, 2);
    kdbAppend.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-1', 'km-3', 0, 'text', '基线之后的新追问消息');
    kdbAppend.prepare('UPDATE conversation_rows SET updated_at = ? WHERE id = ?').run(tsApp, 'kconv-1');
    kdbAppend.prepare('INSERT INTO conversation_rows VALUES (?, ?, ?, ?, ?)').run('kconv-2', '工作助手会话', tsApp, tsApp + 1000, 'a2');
    kdbAppend.prepare('INSERT INTO message_rows VALUES (?, ?, ?, ?, ?, ?, ?)').run('km2-1', 'kconv-2', 'user', tsApp, null, 0, 0);
    kdbAppend.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-2', 'km2-1', 0, 'text', '工作助手独有需求内容');
    kdbAppend.close();
    const impClean = importKelivoDb(cleanDb, cleanCfg);
    assert.equal(impClean.conversationsImported, 2);
    const appMsgs = recallRaw(cleanDb, cleanCfg, { conversation_id: 'kelivo:kconv-1' }).messages;
    assert.equal(appMsgs.length, 1, 'Pre-baseline turns must NOT be imported when resuming old thread');
    assert.ok(appMsgs[0].content.includes('基线之后的新追问消息'));
    assert.equal(cleanDb.prepare("SELECT persona FROM conversations WHERE conversation_id = 'kelivo:kconv-2'").get().persona, '工作助手');
    cleanDb.close();

    // Simulate user editing/regenerating selection in kelivo.db
    const kdb = new DatabaseSync(kpath);
    kdb.prepare('UPDATE timeline_selection_rows SET version = 0 WHERE conversation_id = ?').run('kconv-1');
    kdb.prepare('UPDATE conversation_rows SET updated_at = updated_at + 1000000 WHERE id = ?').run('kconv-1');
    kdb.close();
    assert.equal(importKelivoDb(db, cfg).conversationsImported, 1);
    assert.ok(recallRaw(db, cfg, { conversation_id: 'kelivo:kconv-1' }).messages.some((m) => m.content.includes('旧版本废弃回复')));

    // 3. Consolidate pending in parallel + verify SQL pending query + source/category filtering
    const engDry = await consolidatePending(db, cfg, { source: 'dsh', category: 'engineering', dryRun: true, force: true });
    assert.equal(engDry.processed, 1);
    assert.equal(engDry.remaining_pending, 0);
    const pend = await consolidatePending(db, cfg, { limitConversations: 5, force: true });
    assert.equal(pend.processed, 4);
    assert.equal(pend.remaining_pending, 0);
    assert.equal((await consolidatePending(db, cfg, { limitConversations: 5, force: true })).processed, 0);

    // 4. Bailian embedding batch chunking (<= 10)
    await embedTexts(cfg, Array.from({ length: 13 }, (_, i) => `文本 ${i}`));
    assert.deepEqual(mock.captured.embedBatchSizes.slice(-2), [10, 3]);

    // 5. Continuous Chinese trigram fallback ("唱片从杂音" doesn't match title directly, but "散文唱片" or "海风旧唱片" trigram matches!)
    const triHit = await recallSearch(db, cfg, { query: '海风旧唱片', use_semantic: false });
    assert.equal(triHit.total_hits, 1);

    // 6. Hybrid semantic recall ("那本读物")
    await embedMissingChapters(db, cfg);
    const semHit = await recallSearch(db, cfg, { query: '我们之前说过的那本读物是什么' });
    assert.equal(semHit.mode, 'hybrid');
    assert.ok(semHit.chapters[0].title.includes('海风与旧唱片'));

    // 7. Lazy tool_payload hydration from original .zstd + range pagination
    const engHit = await recallSearch(db, cfg, { query: '锁表', category: 'engineering' });
    const engDetail = recallDetail(db, { chapter_id: engHit.chapters[0].chapter_id });
    const hydrated = recallRaw(db, cfg, { ...engDetail.chapters[0].raw_anchor, include_tools: true });
    assert.ok(hydrated.messages.some((m) => m.role === 'tool_result' && m.tool_payload?.includes('FULL_PAYLOAD_FROM_ZSTD')));
    const paged = recallRaw(db, cfg, { conversation_id: 'dsh:eng-001', limit: 2 });
    assert.equal(paged.truncated, true);
    assert.ok(paged.next_start_seq > 0);

    // 7B. Total Recall turn-chain & parent_msg_id recovery (window=0 hitting final assistant msg still recovers triggering user + tool_call + tool_result)
    const turnRecovery = recallRaw(db, cfg, { query: 'mode=ro', window: 0, include_tools: true });
    assert.equal(turnRecovery.count, 1);
    const ctxRoles = turnRecovery.matches[0].context.map((m) => m.role);
    assert.ok(ctxRoles.includes('user') && ctxRoles.includes('tool_call') && ctxRoles.includes('tool_result') && ctxRoles.includes('assistant'));

    // 8. Timeline overlap fix: insert adjacent chapter sharing start_seq = end_seq and confirm recallDetail finds it in `after`
    db.prepare(`
      INSERT INTO chapters(chapter_id, conversation_id, source, category, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at)
      VALUES('C9001', 'dsh:eng-001', 'dsh', 'engineering', 3, 6, 'dsh:eng-001:3', 'dsh:eng-001:6', '2026-12-10T10:00:02Z', '2026-12-10T10:00:05Z', '同起止相邻章节', '测试', '', '细节', 'active', '2026-12-10T10:00:06Z', '2026-12-10T10:00:06Z')
    `).run();
    const tl = recallDetail(db, { chapter_id: engHit.chapters[0].chapter_id });
    assert.ok(tl.chapters[0].timeline.after.some((c) => c.chapter_id === 'C9001'));

    // 9. Mid-conversation extend + immediate FTS visibility
    db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('dsh:comp-001:10', 'dsh:comp-001', 2, 1, 10, 'user', 'user', '更新补充：周六去旧书店。', '2026-12-08T20:10:00.000Z')").run();
    assert.equal((await consolidateConversation(db, cfg, 'dsh:comp-001', { force: true })).chapters_updated, 1);
    assert.equal((await recallSearch(db, cfg, { query: '旧书店', use_semantic: false })).total_hits, 1);

    // 10. Anti-fabrication + LIKE wildcard safety + unmatched_terms warning + L1 Dreaming pass
    assert.equal((await recallSearch(db, cfg, { query: '量子太空电梯', use_semantic: false })).total_hits, 0);
    assert.equal((await recallSearch(db, cfg, { query: '%_', use_semantic: false })).total_hits, 0, 'LIKE wildcards must be escaped');
    const partialMiss = await recallSearch(db, cfg, { query: '散文 量子电梯', use_semantic: false });
    assert.ok(partialMiss.unmatched_terms?.includes('量子电梯'));
    assert.ok(partialMiss.note.includes('相邻事件'));

    // Test automated Dreaming pass: batch 1 creates candidate (1 chapter), batch 2 reinforces & promotes to active (2 chapters)
    const d1 = await runDreamPass(db, cfg, { limitChapters: 1 });
    assert.equal(d1.created, 1);
    const knownBeforePromote = memoryKnown(db);
    assert.equal(knownBeforePromote.count, 0, 'Single-chapter candidate must not be active yet');
    assert.equal(knownBeforePromote.pending_candidates, 1);
    assert.equal(memoryKnown(db, { include_candidates: true }).count, 1);
    // Test since/until zero-hit retrospective hint
    const narrowTimeMiss = await recallSearch(db, cfg, { query: '散文', since: '2026-12-20', until: '2026-12-24', use_semantic: false });
    assert.equal(narrowTimeMiss.total_hits, 0);
    assert.ok(narrowTimeMiss.note.includes('事后回顾'));
    const d2 = await runDreamPass(db, cfg, { limitChapters: 5 });
    assert.equal(d2.promoted, 1);
    assert.equal(memoryKnown(db).count, 1);
    // In d2, [C0003 (约定回复简洁, companion), C0002 (SQLite, engineering)] share neither topic nor category -> superseded_by must stay null!
    const falseSupCount = db.prepare('SELECT COUNT(*) AS c FROM chapters WHERE superseded_by IS NOT NULL').get().c;
    assert.equal(falseSupCount, 0, 'Unrelated cross-topic chapters must NEVER be superseded');
    const linkedSearch = await recallSearch(db, cfg, { query: '散文', use_semantic: false });
    assert.ok(linkedSearch.related_memories?.length >= 1, 'L2 search should cross-link related L1 memories');
    const rev = memoryUpdateKnown(db, { action: 'revise', memory_id: 'L0001', summary: '用户喜欢散文，回复偏好简洁直接', evidence_chapter_ids: [engHit.chapters[0].chapter_id] });
    assert.equal(rev.superseded, 'L0001');
    assert.equal(memoryKnown(db).count, 1);

    // 10B. Resilience to Bailian HTTP 400 data_inspection_failed during consolidation
    db.prepare("INSERT INTO conversations(conversation_id, source, category, title, started_at, ended_at) VALUES('dsh:flagged', 'dsh', 'companion', '安全过滤测试', '2026-12-11T10:00:00Z', '2026-12-11T10:00:05Z')").run();
    db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('dsh:flagged:1', 'dsh:flagged', 1, 1, 1, 'user', 'user', 'TRIGGER_400_INSPECT test message', '2026-12-11T10:00:01Z')").run();
    const flaggedRes = await consolidateConversation(db, cfg, 'dsh:flagged', { force: true, embed: false });
    assert.equal(flaggedRes.status, 'consolidated');
    assert.equal(flaggedRes.chapters_created, 1);

    // 10C. Language-matched consolidation + ASCII word-boundary ("US" != "Australia") + CJK bigram fallback + ranked recall_raw
    db.prepare("INSERT INTO conversations(conversation_id, source, category, title, started_at, ended_at) VALUES('dsh:en-001', 'dsh', 'companion', 'English Chat', '2026-12-12T10:00:00Z', '2026-12-12T10:00:10Z')").run();
    db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('dsh:en-001:0', 'dsh:en-001', 0, 0, 0, 'user', 'Jon', 'Contemporary dance in the US is my favorite. Also Australia house just used Dr. Seuss. Caroline got $400,000.', '2026-12-12T10:00:00Z')").run();
    db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('dsh:en-001:1', 'dsh:en-001', 1, 0, 1, 'assistant', 'Gina', 'Just visiting Australia and thinking about house painting costing $10,000.', '2026-12-12T10:00:05Z')").run();
    await consolidateConversation(db, cfg, 'dsh:en-001', { force: true, embed: false });
    const enChap = db.prepare("SELECT rowid, chapter_id FROM chapters WHERE conversation_id = 'dsh:en-001' ORDER BY rowid DESC LIMIT 1").get();
    db.prepare(`
      INSERT INTO chapters(chapter_id, conversation_id, source, category, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at)
      VALUES('C9008', 'dsh:en-001-eng', 'dsh', 'engineering', 0, 1, 'me0', 'me1', '2026-11-05T10:00:00Z', '2026-11-05T10:00:05Z', 'Engineering unrelated note', 'SQLite engineering log', 'SQLite Jon', 'Engineering details.', 'active', '2026-11-05T10:00:05Z', '2026-11-05T10:00:05Z')
    `).run();
    db.prepare(`
      INSERT INTO chapters(chapter_id, conversation_id, source, category, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at)
      VALUES('C9009', 'dsh:en-001-old', 'dsh', 'companion', 0, 1, 'mo0', 'mo1', '2026-11-10T10:00:00Z', '2026-11-10T10:00:05Z', 'Jon and Gina Contemporary dance early chat', 'Early Contemporary dance preferences', 'Contemporary dance Jon Gina', 'Early chat about Contemporary dance.', 'active', '2026-11-10T10:00:05Z', '2026-11-10T10:00:05Z')
    `).run();
    const normCand = memoryUpdateKnown(db, { action: 'upsert_candidate', category: 'project_state/engineering', summary: '规范化分类测试', evidence_chapter_ids: ['C9009'] });
    assert.equal(normCand.category, 'project_state');
    assert.equal(normCand.scope, 'engineering');
    db.prepare("UPDATE sync_watermarks SET cursor_value = ? WHERE target_key = 'dream:last_chapter_rowid'").run(String(enChap.rowid - 1));
    await runDreamPass(db, cfg, { limitChapters: 10 });
    assert.equal(db.prepare('SELECT superseded_by FROM chapters WHERE chapter_id = ?').get('C9009').superseded_by, enChap.chapter_id, 'Same-topic older companion chapter must be superseded by newer chapter');
    assert.equal(db.prepare('SELECT superseded_by FROM chapters WHERE chapter_id = ?').get(enChap.chapter_id).superseded_by, null, 'Reverse-chronological supersede must be rejected');
    assert.equal(db.prepare('SELECT superseded_by FROM chapters WHERE chapter_id = ?').get('C9008').superseded_by, null, 'Cross-category supersede must be rejected');
    assert.equal(recallRaw(db, cfg, { query: "Caroline's favorite", window: 0 }).count, 1, "Possessive 's stripping must match Caroline");
    assert.equal(recallRaw(db, cfg, { query: '$400,000', window: 0 }).count, 1, 'Thousands comma must stay intact and NOT match $10,000 via 000');
    const usChapHit = await recallSearch(db, cfg, { query: 'US dance', use_semantic: false });
    assert.ok(usChapHit.chapters.some((c) => c.conversation_id === 'dsh:en-001'));
    const factSearch = await recallSearch(db, cfg, { query: 'top favorite style', use_semantic: false });
    assert.ok(factSearch.chapters.some((c) => c.conversation_id === 'dsh:en-001'), 'claude-mem atomic facts[] must be indexed in FTS');
    // Test query-aware L1 filtering + contextual recallSearch rescue
    const qKnown = memoryKnown(db, { query: '散文' });
    assert.ok(qKnown.count >= 1);
    const ctxHit = await recallSearch(db, cfg, { query: '不存在的模糊指代词', context: '那本散文旧唱片', use_semantic: false });
    assert.ok(ctxHit.total_hits >= 1, 'Context fallback should rescue referential query');
    // Test chronological recallDetail ordering & superseded_by surfacing (chronological invariant must link older->newer, reject newer->older)
    const allChaps = db.prepare("SELECT chapter_id, start_at, superseded_by FROM chapters WHERE status = 'active' ORDER BY start_at ASC").all();
    assert.ok(allChaps.some((c) => c.superseded_by), 'Dreaming supersede_chapters must link older chapter -> newer chapter');
    const detailChron = recallDetail(db, { chapter_ids: allChaps.slice(0, 2).map((c) => c.chapter_id).reverse() });
    assert.ok(detailChron.chapters[0].start_at <= detailChron.chapters[1].start_at, 'recallDetail must sort returned chapters chronologically');
    assert.ok(detailChron.chapters[0].chronology_index?.startsWith('1/2'));
    // Test cross-session diversity under tight limit
    db.prepare("INSERT INTO conversations(conversation_id, source, category, title, started_at, ended_at) VALUES('dsh:div-b', 'dsh', 'companion', 'Diversity B', '2026-12-13T10:00:00Z', '2026-12-13T10:00:05Z')").run();
    db.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES('C9010', 'dsh:en-001', 'dsh', 'companion', 10, 11, 'm10', 'm11', '2026-12-12T10:05:00Z', '2026-12-12T10:05:05Z', 'Zara boots follow-up 2', 'boots', 'Zara boots', 'detail Zara boots', 'active', '2026-12-12T10:05:05Z', '2026-12-12T10:05:05Z')").run();
    db.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES('C9011', 'dsh:en-001', 'dsh', 'companion', 12, 13, 'm12', 'm13', '2026-12-12T10:06:00Z', '2026-12-12T10:06:05Z', 'Zara boots follow-up 3', 'boots', 'Zara boots', 'detail Zara boots', 'active', '2026-12-12T10:06:05Z', '2026-12-12T10:06:05Z')").run();
    db.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES('C9012', 'dsh:en-001', 'dsh', 'companion', 14, 15, 'm14', 'm15', '2026-12-12T10:07:00Z', '2026-12-12T10:07:05Z', 'Zara boots follow-up 4', 'boots', 'Zara boots', 'detail Zara boots', 'active', '2026-12-12T10:07:05Z', '2026-12-12T10:07:05Z')").run();
    db.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES('C9013', 'dsh:div-b', 'dsh', 'companion', 0, 1, 'm20', 'm21', '2026-12-13T10:00:00Z', '2026-12-13T10:00:05Z', 'Another session mentioning boots', 'navy', 'boots', 'detail', 'active', '2026-12-13T10:00:05Z', '2026-12-13T10:00:05Z')").run();
    const divHit = await recallSearch(db, cfg, { query: 'Zara boots', limit: 3, use_semantic: false });
    assert.ok(divHit.chapters.some((c) => c.conversation_id === 'dsh:div-b'), 'Cross-session diversity must prevent one session from crowding out other matching sessions');
    const rawUsHit = recallRaw(db, cfg, { query: 'US', window: 0 });
    assert.equal(rawUsHit.count, 1, 'Word-bounded US must match "in the US" and NOT "Australia/house/just"');
    const rawSeussHit = recallRaw(db, cfg, { query: 'Dr. Seuss in the Cat|Contemporary', hits: 1, window: 0 });
    assert.equal(rawSeussHit.count, 1, 'hits=1 must cap returned matches cleanly');
    assert.ok(rawSeussHit.matches[0].matched_terms?.includes('Seuss'));

    db.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES('C9002', 'dsh:comp-001', 'dsh', 'companion', 99, 99, 'm99', 'm99', '2026-12-09T10:00:00Z', '2026-12-09T10:00:00Z', '旧书铺与老陆', '老陆是旧书铺里的老朋友', '旧书铺 老陆', '细节描述', 'active', '2026-12-09T10:00:00Z', '2026-12-09T10:00:00Z')").run();
    const cjkNaturalHit = await recallSearch(db, cfg, { query: '老陆是谁', use_semantic: false });
    assert.equal(cjkNaturalHit.chapters[0]?.chapter_id, 'C9002', 'CJK natural question must match 2-char entity on FTS fallback');
    const wrongCatMiss = await recallSearch(db, cfg, { query: 'Contemporary dance', category: 'engineering', use_semantic: false });
    assert.equal(wrongCatMiss.total_hits, 0);
    assert.ok(wrongCatMiss.note.includes("category='all'") || wrongCatMiss.note.includes("设为 'all'"), 'Cross-category 0-hit hint must guide agent to category=all');
    const badConvRaw = recallRaw(db, cfg, { conversation_id: 'dsh:en', query: 'Contemporary' });
    assert.equal(badConvRaw.count, 0);
    assert.ok(badConvRaw.note.includes('不存在') && badConvRaw.note.includes('去掉 conversation_id'));
    db.prepare("INSERT INTO conversations(conversation_id, source, category, title, started_at, ended_at) VALUES('dsh:en-002', 'dsh', 'companion', 'Museum Only', '2026-12-12T11:00:00Z', '2026-12-12T11:00:05Z')").run();
    db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('dsh:en-002:0', 'dsh:en-002', 0, 0, 0, 'user', 'Melanie', 'Visited the museum yesterday; saw a dinosaur.', '2026-12-12T11:00:00Z')").run();
    assert.equal(recallRaw(db, cfg, { conversation_id: 'dsh:en-002', query: 'Dr. Seuss' }).count, 0, 'English trigram Seu inside museum must NEVER false-match Seuss!');

    // 10D. Persona isolation across assistants + single-conversation L1 promote guard
    db.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES('C9020', 'kelivo:kconv-1', 'kelivo', 'companion', '伴聊助手', 100, 101, 'p1', 'p2', '2026-12-14T10:00:00Z', '2026-12-14T10:00:05Z', '伴聊助手专属海边回忆', '独特跨角色测试锚点', '伴聊助手', '独特跨角色测试锚点细节', 'active', '2026-12-14T10:00:05Z', '2026-12-14T10:00:05Z')").run();
    db.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES('C9021', 'kelivo:kconv-2', 'kelivo', 'companion', '工作助手', 100, 101, 'p3', 'p4', '2026-12-14T11:00:00Z', '2026-12-14T11:00:05Z', '工作助手专属架构笔记', '独特跨角色测试锚点', '工作助手', '独特跨角色测试锚点细节', 'active', '2026-12-14T11:00:05Z', '2026-12-14T11:00:05Z')").run();
    const pHit1 = await recallSearch(db, cfg, { query: '独特跨角色测试锚点', persona: '伴聊助手', use_semantic: false });
    assert.ok(pHit1.chapters.some((c) => c.chapter_id === 'C9020') && !pHit1.chapters.some((c) => c.chapter_id === 'C9021'), 'Persona filter must isolate chapters across assistants');
    const sameConvCand = memoryUpdateKnown(db, { action: 'upsert_candidate', category: 'preference', persona: '伴聊助手', summary: '同会话双章防直接升格测试', evidence_chapter_ids: ['C9010', 'C9011'] });
    const denyPromote = memoryUpdateKnown(db, { action: 'promote', memory_id: sameConvCand.memory_id, evidence_chapter_ids: ['C9010'] });
    assert.equal(denyPromote.promoted, false, 'Chapters from a single conversation must not auto-promote to active');
    assert.equal(denyPromote.distinct_conversations, 1);

    // 10E. Cross-session work continuity (open_threads, recent_sessions, Kelivo work auto-tag & WAL zero-API sync)
    db.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, open_threads, status, created_at, updated_at) VALUES('C9030', 'dsh:eng-001', 'dsh', 'engineering', '', 200, 201, 'o1', 'o2', '2026-12-15T10:00:00Z', '2026-12-15T10:00:05Z', 'MCP 续做测试', '修改 app.mjs 后待验证', '续做工单验证锚点', '已改动 app.mjs，等待测试。', 'D:/repo/app.mjs 已修改; 下一步运行测试并检查端口冲突', 'active', '2026-12-15T10:00:05Z', '2026-12-15T10:00:05Z')").run();
    const otHit = await recallSearch(db, cfg, { query: '续做工单验证锚点', use_semantic: false });
    assert.ok(otHit.chapters[0].open_threads?.includes('D:/repo/app.mjs 已修改'), 'recallSearch must expose open_threads text');
    const knownFull = memoryKnown(db, {});
    assert.equal(knownFull.count, knownFull.memories.length, 'memoryKnown.count must remain equal to memories.length');
    assert.ok(knownFull.active_open_threads.some((t) => t.chapter_id === 'C9030' && t.open_threads.includes('D:/repo/app.mjs')), 'memoryKnown must expose active_open_threads');
    assert.ok(knownFull.recent_sessions.length > 0, 'memoryKnown must expose recent_sessions');
    const knownOptOut = memoryKnown(db, { include_recent: false });
    assert.equal(knownOptOut.active_open_threads, undefined);
    assert.equal(knownOptOut.recent_sessions, undefined);

    const kdbWal = new DatabaseSync(kpath2);
    let rt = null;
    try {
      kdbWal.exec('PRAGMA journal_mode = WAL;');
      const tsWork = tsApp + 50000;
      kdbWal.prepare('INSERT INTO conversation_rows VALUES (?, ?, ?, ?, ?)').run('kconv-work', '修复端口报错', tsWork, tsWork + 5000, 'a2');
      kdbWal.prepare('INSERT INTO message_rows VALUES (?, ?, ?, ?, ?, ?, ?)').run('kmw-1', 'kconv-work', 'user', tsWork, null, 0, 0);
      kdbWal.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-work', 'kmw-1', 0, 'text', '继续排查 D:/repo/mcp_server.mjs 端口报错');
      kdbWal.prepare('INSERT INTO message_rows VALUES (?, ?, ?, ?, ?, ?, ?)').run('kmw-2', 'kconv-work', 'assistant', tsWork + 5000, null, 0, 1);
      kdbWal.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-work', 'kmw-2', 0, 'tool_call', '{"name":"read_file","arguments":"{\\"path\\":\\"src/mcp_server.mjs\\"}","content":"ok"}');
      kdbWal.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-work', 'kmw-2', 1, 'text', '我先查看了 mcp_server.mjs 入口。');

      rt = new MemoryCosplayRuntime({ configPath: null, dataDir: cleanDir, sources: { enableDsh: false, enableKelivo: true, kelivoDbPath: kpath2 } });
      const rtKnown = await rt.callTool('memory_known', { persona: '工作助手' });
      const workSnap = rtKnown.recent_sessions.find((s) => s.conversation_id === 'kelivo:kconv-work');
      assert.ok(workSnap, 'Unconsolidated Kelivo work session must appear in recent_sessions on read');
      assert.equal(workSnap.category, 'engineering', 'Kelivo session using read_file/code path must auto-tag as engineering');
      assert.equal(workSnap.consolidated, false);
      assert.ok(workSnap.pending_messages >= 2);
      assert.ok(workSnap.last_user.includes('mcp_server.mjs'));
      assert.ok(workSnap.recent_tools.includes('read_file'));
      assert.equal(rt.db.prepare("SELECT category FROM conversations WHERE conversation_id = 'kelivo:kconv-work'").get().category, 'engineering');
      assert.equal(rt.db.prepare("SELECT category FROM conversations WHERE conversation_id = 'kelivo:kconv-2'").get().category, 'companion');

      // Append uncheckpointed WAL write and verify syncKelivoOnRead picks it up at zero API cost
      kdbWal.prepare('INSERT INTO message_rows VALUES (?, ?, ?, ?, ?, ?, ?)').run('kmw-3', 'kconv-work', 'user', tsWork + 9000, null, 0, 2);
      kdbWal.prepare('INSERT INTO message_part_rows(conversation_id, revision_id, ordinal, kind, payload) VALUES (?, ?, ?, ?, ?)').run('kconv-work', 'kmw-3', 0, 'text', '第三步测试 WAL 实时零成本接续');
      kdbWal.prepare('UPDATE conversation_rows SET updated_at = ? WHERE id = ?').run(tsWork + 9000, 'kconv-work');
      rt._lastSyncCheckMs = 0;
      const walRaw = await rt.callTool('recall_raw', { query: '第三步测试 WAL 实时零成本接续' });
      assert.equal(walRaw.count, 1, 'syncKelivoOnRead must detect uncheckpointed -wal updates immediately');
    } finally {
      rt?.close();
      kdbWal.close();
    }

    // 10F. Regression test: continue_open_chapter > 4000 chars rolls over without losing earliest or latest facts
    const rollSrv = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      const payload = {
        choices: [{
          message: {
            content: JSON.stringify({
              continue_open_chapter: {
                end_message_id: 'kelivo:rollover-1:1',
                detail_append: `续写进展：${'B'.repeat(700)}`,
                facts_append: ['[用户] LATEST_FACT_OMEGA'],
                keywords_append: ['续写锚点'],
                open_threads: '继续核验第三步',
              },
              new_chapters: [],
            }),
          },
        }],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    await new Promise((r) => rollSrv.listen(0, '127.0.0.1', r));
    try {
      const rollPort = rollSrv.address().port;
      const rollCfg = {
        ...cfg,
        bailian: { ...cfg.bailian, baseUrl: `http://127.0.0.1:${rollPort}/v1` },
      };
      db.prepare("INSERT INTO conversations(conversation_id, source, category, persona, title, started_at, ended_at) VALUES('kelivo:rollover-1', 'kelivo', 'engineering', '工作助手', '超长章节续写测试', '2026-12-20T10:00:00Z', '2026-12-20T11:00:00Z')").run();
      db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('kelivo:rollover-1:0', 'kelivo:rollover-1', 0, 0, 0, 'user', 'user', '最早的事实在这里', '2026-12-20T10:00:00Z')").run();
      db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('kelivo:rollover-1:1', 'kelivo:rollover-1', 1, 0, 1, 'user', 'user', '最新的事实在这里 LATEST_FACT_OMEGA', '2026-12-20T11:00:00Z')").run();
      const origDetail = `Facts:\n- [用户] EARLIEST_FACT_ALPHA\n\n${'A'.repeat(3550)}`;
      db.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, open_threads, status, created_at, updated_at) VALUES('C9040', 'kelivo:rollover-1', 'kelivo', 'engineering', '工作助手', 0, 0, 'kelivo:rollover-1:0', 'kelivo:rollover-1:0', '2026-12-20T10:00:00Z', '2026-12-20T10:00:00Z', '超长工程章', '初期进展', '工程', ?, '等待第二步验证', 'active', '2026-12-20T10:00:00Z', '2026-12-20T10:00:00Z')").run(origDetail);
      db.prepare("INSERT INTO sync_watermarks(target_key, cursor_value, open_chapter_id, updated_at) VALUES('consolidate:kelivo:rollover-1', '0', 'C9040', '2026-12-20T10:00:00Z')").run();

      const rollRes = await consolidateConversation(db, rollCfg, 'kelivo:rollover-1', { force: true, embed: false });
      assert.equal(rollRes.chapters_created, 1, 'Oversized continue_open_chapter must roll over into a new continuation chapter');
      const oldCh = db.prepare("SELECT detail, open_threads FROM chapters WHERE chapter_id = 'C9040'").get();
      assert.ok(oldCh.detail.includes('EARLIEST_FACT_ALPHA'), 'Original chapter must keep earliest fact intact');
      assert.equal(oldCh.open_threads, '', 'Original sealed chapter open_threads should clear on rollover');
      const newCh = db.prepare("SELECT chapter_id, title, detail, open_threads FROM chapters WHERE conversation_id = 'kelivo:rollover-1' AND chapter_id != 'C9040'").get();
      assert.ok(newCh && newCh.title.includes('（续）'), 'Continuation chapter must be created with （续） suffix');
      assert.ok(newCh.detail.includes('LATEST_FACT_OMEGA'), 'Latest appended fact must NEVER be silently truncated');
      assert.equal(newCh.open_threads, '继续核验第三步');
      const wm = db.prepare("SELECT open_chapter_id FROM sync_watermarks WHERE target_key = 'consolidate:kelivo:rollover-1'").get();
      assert.equal(wm.open_chapter_id, newCh.chapter_id, 'Watermark open_chapter_id must advance to the new continuation chapter');

      // Stale open_threads warning when a newer unconsolidated session exists
      db.prepare("INSERT INTO conversations(conversation_id, source, category, persona, title, started_at, ended_at) VALUES('kelivo:stale-check', 'kelivo', 'engineering', '工作助手', '更新但未整理的会话', '2026-12-21T10:00:00Z', '2026-12-21T12:00:00Z')").run();
      db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('kelivo:stale-check:0', 'kelivo:stale-check', 0, 0, 0, 'user', 'user', '最新进展未整理', '2026-12-21T12:00:00Z')").run();
      const staleKnown = memoryKnown(db, { persona: '工作助手' });
      assert.equal(staleKnown.has_newer_unconsolidated_session, true, 'memoryKnown must warn when a newer unconsolidated session follows active_open_threads');
      assert.ok(staleKnown.note.includes('未整理'), 'memoryKnown note must mention newer unconsolidated session');
    } finally {
      rollSrv.closeAllConnections?.();
      rollSrv.close();
    }

    // 10G. Audit-2 regressions: per-persona Dreaming watermark isolation, Kelivo historical edit re-consolidation, and canSupersedeChapter guards
    // (1) Dreaming watermark isolation across personas
    const dreamIsoDir = path.join(tmp, 'dream-iso');
    const dreamIsoCfg = loadConfig({ configPath: null, dataDir: dreamIsoDir, sources: { enableDsh: false, enableKelivo: false } });
    const dreamIsoDb = openDatabase(dreamIsoCfg.dbPath);
    const dreamReviewedBatches = [];
    const dreamSrv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const ids = [...(body.messages?.[1]?.content || '').matchAll(/\[(C\d+)\s*\|/g)].map((m) => m[1]);
      dreamReviewedBatches.push(ids);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ new_candidates: [], reinforce: [], revise: [], mark_outdated: [], supersede_chapters: [] }) } }] }));
    });
    await new Promise((r) => dreamSrv.listen(0, '127.0.0.1', r));
    try {
      const isoCfg = { ...dreamIsoCfg, bailian: { ...dreamIsoCfg.bailian, baseUrl: `http://127.0.0.1:${dreamSrv.address().port}/v1` } };
      const insCh = dreamIsoDb.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES(?, ?, 'kelivo', 'companion', ?, 0, 1, 'm0', 'm1', ?, ?, ?, 'b', 'k', 'd', 'active', ?, ?)");
      insCh.run('C0001', 'kelivo:pa1', 'PersonaA', '2026-12-10T10:00:00Z', '2026-12-10T10:00:01Z', 'A1', '2026-12-10T10:00:01Z', '2026-12-10T10:00:01Z');
      insCh.run('C0002', 'kelivo:pb1', 'PersonaB', '2026-12-11T10:00:00Z', '2026-12-11T10:00:01Z', 'B1', '2026-12-11T10:00:01Z', '2026-12-11T10:00:01Z');
      insCh.run('C0003', 'kelivo:pa2', 'PersonaA', '2026-12-12T10:00:00Z', '2026-12-12T10:00:01Z', 'A2', '2026-12-12T10:00:01Z', '2026-12-12T10:00:01Z');
      await runDreamPass(dreamIsoDb, isoCfg, { persona: 'PersonaA' });
      assert.deepEqual(dreamReviewedBatches[0], ['C0001', 'C0003']);
      assert.equal(dreamIsoDb.prepare("SELECT cursor_value FROM sync_watermarks WHERE target_key = 'dream:last_chapter_rowid'").get(), undefined, 'Persona-scoped Dream must NOT advance global watermark');
      assert.ok(dreamIsoDb.prepare("SELECT cursor_value FROM sync_watermarks WHERE target_key = 'dream:last_chapter_rowid:PersonaA'").get(), 'Persona-scoped Dream must track its own watermark key');
      await runDreamPass(dreamIsoDb, isoCfg);
      assert.ok(dreamReviewedBatches[1].includes('C0002'), 'Global Dream pass must NOT skip PersonaB chapters after PersonaA ran');
    } finally {
      dreamIsoDb.close();
      dreamSrv.closeAllConnections?.();
      dreamSrv.close();
    }

    // (2) Editing an already-consolidated Kelivo message invalidates affected chapter and rewinds consolidation watermark
    const editDir = path.join(tmp, 'kelivo-edit-reconsol');
    const editKpath = path.join(tmp, 'kelivo-edit.db');
    fs.copyFileSync(kpath, editKpath);
    const editCfg = loadConfig({ configPath: null, dataDir: editDir, sources: { enableDsh: false, enableKelivo: true, kelivoDbPath: editKpath } });
    const editDb = openDatabase(editCfg.dbPath);
    try {
      importKelivoDb(editDb, editCfg);
      const maxSeqBefore = editDb.prepare("SELECT MAX(seq) AS s FROM raw_messages WHERE conversation_id = 'kelivo:kconv-1'").get().s;
      editDb.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES('C0100', 'kelivo:kconv-1', 'kelivo', 'companion', '伴聊助手', 0, ?, 'kelivo:km-1', 'kelivo:km-2-v1', '2026-12-10T00:00:00Z', '2026-12-10T00:01:00Z', '旧章标题', '旧概要', '旧词', '旧细节', 'active', '2026-12-10T00:01:00Z', '2026-12-10T00:01:00Z')").run(maxSeqBefore);
      editDb.prepare("INSERT INTO sync_watermarks(target_key, cursor_value, open_chapter_id, updated_at) VALUES('consolidate:kelivo:kconv-1', ?, NULL, '2026-12-10T00:01:00Z')").run(String(maxSeqBefore));
      // Edit historical message km-1 (seq=999) without increasing MAX(seq)
      const ekdb = new DatabaseSync(editKpath);
      ekdb.prepare("UPDATE message_part_rows SET payload = '用户修改后的旧消息内容' WHERE revision_id = 'km-1' AND kind = 'text'").run();
      ekdb.prepare("UPDATE conversation_rows SET updated_at = updated_at + 2000000 WHERE id = 'kconv-1'").run();
      ekdb.close();
      importKelivoDb(editDb, editCfg);
      assert.equal(editDb.prepare("SELECT status FROM chapters WHERE chapter_id = 'C0100'").get().status, 'superseded', 'Edited historical message must invalidate affected active chapter');
      const rewound = Number(editDb.prepare("SELECT cursor_value FROM sync_watermarks WHERE target_key = 'consolidate:kelivo:kconv-1'").get().cursor_value);
      assert.ok(rewound < maxSeqBefore, 'Consolidation watermark must rewind below edited message seq');
      const pendAfterEdit = await consolidatePending(editDb, editCfg, { dryRun: true, force: true });
      assert.equal(pendAfterEdit.processed, 1, 'consolidatePending must re-pick edited Kelivo conversation even when MAX(seq) is unchanged');
    } finally {
      editDb.close();
    }

    // (3) canSupersedeChapter guards: same-conv cross-topic without embedding + equal timestamps/cycles
    assert.equal(canSupersedeChapter(
      { chapter_id: 'C1', conversation_id: 'conv-same', category: 'companion', persona: 'p', start_at: '2026-12-10T10:00:00Z', start_seq: 0, title: '伴侣关系约定', brief: '晚安约定', keywords: '约定', embedding: null },
      { chapter_id: 'C2', conversation_id: 'conv-same', category: 'companion', persona: 'p', start_at: '2026-12-10T11:00:00Z', start_seq: 1000, title: '数据库索引调优', brief: 'WAL与FTS5优化', keywords: 'SQLite', embedding: null },
    ), false, 'Same-conv unrelated chapters without embeddings must NOT supersede each other');
    assert.equal(canSupersedeChapter(
      { chapter_id: 'C1', conversation_id: 'conv-a', category: 'companion', persona: 'p', start_at: '2026-12-10T10:00:00Z', start_seq: 0, title: '海边散步', brief: '海边散步', keywords: '海边', embedding: null },
      { chapter_id: 'C2', conversation_id: 'conv-b', category: 'companion', persona: 'p', start_at: '2026-12-10T10:00:00Z', start_seq: 0, title: '海边散步续', brief: '海边散步', keywords: '海边', embedding: null },
    ), false, 'Equal start_at across conversations must NOT supersede');
    assert.equal(canSupersedeChapter(
      { chapter_id: 'C1', conversation_id: 'conv-same', category: 'companion', persona: 'p', start_at: '2026-12-10T10:00:00Z', start_seq: 5, title: '海边散步', brief: '海边散步', keywords: '海边', embedding: null },
      { chapter_id: 'C2', conversation_id: 'conv-same', category: 'companion', persona: 'p', start_at: '2026-12-10T10:00:00Z', start_seq: 5, title: '海边散步续', brief: '海边散步', keywords: '海边', embedding: null },
    ), false, 'Equal start_at and start_seq must NOT supersede');
    assert.equal(canSupersedeChapter(
      { chapter_id: 'C1', conversation_id: 'conv-same', category: 'companion', persona: 'p', start_at: '2026-12-10T10:00:00Z', start_seq: 0, title: '海边散步', brief: '海边散步', keywords: '海边', embedding: null },
      { chapter_id: 'C2', conversation_id: 'conv-same', category: 'companion', persona: 'p', start_at: '2026-12-10T10:00:00Z', start_seq: 1000, title: '海边散步续', brief: '海边散步', keywords: '海边', superseded_by: 'C1', embedding: null },
    ), false, 'Cyclic supersede_by must be rejected');

    // 10H. Audit-3 regressions: Kelivo delete cleanup, Dreaming content-filter binary split, transitive cycle guard, coverage-gap pending_messages, L3/L4 persona isolation
    // (1) Kelivo deleting all imported messages cleans up raw_messages & invalidates dependent chapters
    const delDir = path.join(tmp, 'kelivo-del-clean');
    const delKpath = path.join(tmp, 'kelivo-del.db');
    fs.copyFileSync(kpath, delKpath);
    const delCfg = loadConfig({ configPath: null, dataDir: delDir, sources: { enableDsh: false, enableKelivo: true, kelivoDbPath: delKpath } });
    const delDb = openDatabase(delCfg.dbPath);
    try {
      importKelivoDb(delDb, delCfg);
      const maxSeqDel = delDb.prepare("SELECT MAX(seq) AS s FROM raw_messages WHERE conversation_id = 'kelivo:kconv-1'").get().s;
      delDb.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, open_threads, status, created_at, updated_at) VALUES('C0200', 'kelivo:kconv-1', 'kelivo', 'companion', '伴聊助手', 0, ?, 'kelivo:km-1', 'kelivo:km-2-v1', '2026-12-10T00:00:00Z', '2026-12-10T00:01:00Z', '将被删除的章节', '概要', '词', '细节', '未完事项', 'active', '2026-12-10T00:01:00Z', '2026-12-10T00:01:00Z')").run(maxSeqDel);
      delDb.prepare("INSERT INTO sync_watermarks(target_key, cursor_value, open_chapter_id, updated_at) VALUES('consolidate:kelivo:kconv-1', ?, 'C0200', '2026-12-10T00:01:00Z')").run(String(maxSeqDel));
      const dkdb = new DatabaseSync(delKpath);
      dkdb.prepare("DELETE FROM message_part_rows WHERE conversation_id = 'kconv-1'").run();
      dkdb.prepare("DELETE FROM message_rows WHERE conversation_id = 'kconv-1'").run();
      dkdb.prepare("UPDATE conversation_rows SET updated_at = updated_at + 3000000 WHERE id = 'kconv-1'").run();
      dkdb.close();
      importKelivoDb(delDb, delCfg);
      assert.equal(delDb.prepare("SELECT COUNT(*) AS c FROM raw_messages WHERE conversation_id = 'kelivo:kconv-1'").get().c, 0, 'Deleting all Kelivo messages must clear raw_messages');
      const delCh = delDb.prepare("SELECT status, open_threads FROM chapters WHERE chapter_id = 'C0200'").get();
      assert.equal(delCh.status, 'superseded', 'Dependent chapter must be marked superseded when source messages are deleted');
      assert.equal(delCh.open_threads, '');
      assert.equal(Number(delDb.prepare("SELECT cursor_value FROM sync_watermarks WHERE target_key = 'consolidate:kelivo:kconv-1'").get().cursor_value), -1);
    } finally {
      delDb.close();
    }

    // (2) Dreaming content-filter binary split isolates only the offending chapter + (3) transitive cycle prevention
    const splitDir = path.join(tmp, 'dream-split');
    const splitCfg = loadConfig({ configPath: null, dataDir: splitDir, sources: { enableDsh: false, enableKelivo: false } });
    const splitDb = openDatabase(splitCfg.dbPath);
    const splitSrv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const content = body.messages?.[1]?.content || '';
      if (content.includes('BAD_FILTER_TRIGGER')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'data_inspection_failed: inappropriate content' } }));
        return;
      }
      const ids = [...content.matchAll(/\[(C\d+)\s*\|/g)].map((m) => m[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              new_candidates: ids.includes('C0001') ? [{ category: 'preference', scope: 'companion', summary: '健康章节1正常提炼的偏好', evidence_chapter_ids: ['C0001'] }] : [],
              reinforce: [], revise: [], mark_outdated: [],
              supersede_chapters: ids.includes('C0003') ? [{ older_chapter_id: 'C0003', newer_chapter_id: 'C0001' }] : [],
            }),
          },
        }],
      }));
    });
    await new Promise((r) => splitSrv.listen(0, '127.0.0.1', r));
    try {
      const spCfg = { ...splitCfg, bailian: { ...splitCfg.bailian, baseUrl: `http://127.0.0.1:${splitSrv.address().port}/v1` } };
      const insSp = splitDb.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, superseded_by, status, created_at, updated_at) VALUES(?, ?, 'kelivo', 'companion', '伴聊助手', ?, ?, 'm0', 'm1', ?, ?, ?, 'b', '海边 约定', ?, ?, 'active', ?, ?)");
      // Chain C0001 -> C0002 -> C0003 already exists; attempting C0003 -> C0001 must be rejected as cyclic
      insSp.run('C0001', 'kelivo:sp1', 0, 1, '2026-12-10T10:00:00Z', '2026-12-10T10:00:01Z', '海边约定1', '正常内容一', 'C0002', '2026-12-10T10:00:01Z', '2026-12-10T10:00:01Z');
      insSp.run('C0002', 'kelivo:sp2', 0, 1, '2026-12-11T10:00:00Z', '2026-12-11T10:00:01Z', '海边约定2', 'BAD_FILTER_TRIGGER', 'C0003', '2026-12-11T10:00:01Z', '2026-12-11T10:00:01Z');
      insSp.run('C0003', 'kelivo:sp3', 0, 1, '2026-12-12T10:00:00Z', '2026-12-12T10:00:01Z', '海边约定3', '正常内容三', null, '2026-12-12T10:00:01Z', '2026-12-12T10:00:01Z');
      const spRes = await runDreamPass(splitDb, spCfg);
      assert.equal(spRes.status, 'dreamed');
      assert.deepEqual(spRes.skipped_chapters, ['C0002'], 'Binary split must isolate ONLY the filtered chapter C0002');
      assert.equal(spRes.created, 1, 'Healthy chapters in the same batch must still produce candidate memories');
      assert.equal(splitDb.prepare("SELECT superseded_by FROM chapters WHERE chapter_id = 'C0003'").get().superseded_by, null, 'Transitive cycle A->B->C->A must be rejected');
    } finally {
      splitDb.close();
      splitSrv.closeAllConnections?.();
      splitSrv.close();
    }

    // (4) buildWorkContinuity coverage-gap detection
    const gapDir = path.join(tmp, 'gap-check');
    const gapCfg = loadConfig({ configPath: null, dataDir: gapDir, sources: { enableDsh: false, enableKelivo: false } });
    const gapDb = openDatabase(gapCfg.dbPath);
    try {
      gapDb.prepare("INSERT INTO conversations(conversation_id, source, category, persona, title, started_at, ended_at) VALUES('kelivo:gap1', 'kelivo', 'engineering', '工作助手', '空洞测试', '2026-12-20T10:00:00Z', '2026-12-20T12:00:00Z')").run();
      const insMsg = gapDb.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES(?, 'kelivo:gap1', ?, 0, ?, 'user', 'user', ?, '2026-12-20T10:00:00Z')");
      insMsg.run('g0', 0, 0, '覆盖区间1');
      insMsg.run('g2', 2, 2000, '中间漏掉的空洞消息');
      insMsg.run('g3', 3, 3000, '覆盖区间2');
      const insGapCh = gapDb.prepare("INSERT INTO chapters(chapter_id, conversation_id, source, category, persona, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, status, created_at, updated_at) VALUES(?, 'kelivo:gap1', 'kelivo', 'engineering', '工作助手', ?, ?, 'm0', 'm1', ?, ?, '章', 'b', 'k', 'd', 'active', ?, ?)");
      insGapCh.run('C0001', 0, 1000, '2026-12-20T10:00:00Z', '2026-12-20T10:05:00Z', '2026-12-20T10:05:00Z', '2026-12-20T10:05:00Z');
      insGapCh.run('C0002', 3000, 4000, '2026-12-20T11:00:00Z', '2026-12-20T12:00:00Z', '2026-12-20T12:00:00Z', '2026-12-20T12:00:00Z');
      const gapKnown = memoryKnown(gapDb, { persona: '工作助手' });
      assert.equal(gapKnown.recent_sessions[0].pending_messages, 1, 'Coverage-gap message at seq=2000 must be counted as pending_messages');
    } finally {
      gapDb.close();
    }

    // (5) L3 recallDetail & L4 recallRaw optional persona isolation
    const detIso = recallDetail(db, { chapter_ids: ['C9020', 'C9021'], persona: '伴聊助手', timeline_window: 0 });
    assert.deepEqual(detIso.chapters.map((c) => c.chapter_id), ['C9020'], 'recallDetail with persona must exclude other persona chapters');
    assert.ok(detIso.missing.includes('C9021'));
    db.prepare("INSERT INTO conversations(conversation_id, source, category, persona, title, started_at, ended_at) VALUES('kelivo:iso-a', 'kelivo', 'companion', '伴聊助手', 'A', '2026-12-22T10:00:00Z', '2026-12-22T10:00:01Z')").run();
    db.prepare("INSERT INTO conversations(conversation_id, source, category, persona, title, started_at, ended_at) VALUES('kelivo:iso-b', 'kelivo', 'engineering', '工作助手', 'B', '2026-12-22T10:00:00Z', '2026-12-22T10:00:01Z')").run();
    db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('iso-a-0', 'kelivo:iso-a', 0, 0, 0, 'user', 'user', '跨角色隔离测试口令ALPHA', '2026-12-22T10:00:00Z')").run();
    db.prepare("INSERT INTO raw_messages(message_id, conversation_id, turn_index, step_index, seq, role, speaker, content, timestamp) VALUES('iso-b-0', 'kelivo:iso-b', 0, 0, 0, 'user', 'user', '跨角色隔离测试口令ALPHA', '2026-12-22T10:00:00Z')").run();
    const rawIsoSearch = recallRaw(db, cfg, { query: '跨角色隔离测试口令ALPHA', persona: '伴聊助手' });
    assert.equal(rawIsoSearch.count, 1);
    assert.equal(rawIsoSearch.matches[0].conversation_id, 'kelivo:iso-a');
    const rawIsoRange = recallRaw(db, cfg, { conversation_id: 'kelivo:iso-b', persona: '伴聊助手' });
    assert.equal(rawIsoRange.count, 0);
    // memoryUpdateKnown must reject mixing evidence from another persona on non-global memories
    assert.throws(() => memoryUpdateKnown(db, {
      action: 'upsert_candidate',
      category: 'preference',
      scope: 'companion',
      persona: '伴聊助手',
      summary: '跨角色污染测试',
      evidence_chapter_ids: ['C9020', 'C9021'],
    }), /Persona mismatch/, 'memoryUpdateKnown must reject cross-persona evidence chapters on non-global memories');

    // Insert persona-specific active L1 memories to verify memory://known?persona=... CONTENT isolation in runMcpTest
    db.prepare("INSERT INTO long_term_memories(memory_id, category, scope, persona, summary, status, evidence_chapters, evidence_count, created_at, updated_at) VALUES('L9020', 'preference', 'companion', '伴聊助手', '伴聊助手独有资源锚点', 'active', '[\"C9020\"]', 2, '2026-12-22T10:00:00Z', '2026-12-22T10:00:00Z')").run();
    db.prepare("INSERT INTO long_term_memories(memory_id, category, scope, persona, summary, status, evidence_chapters, evidence_count, created_at, updated_at) VALUES('L9021', 'project_state', 'engineering', '工作助手', '工作助手独有资源锚点', 'active', '[\"C9021\"]', 2, '2026-12-22T10:00:00Z', '2026-12-22T10:00:00Z')").run();
    // mark_outdated must reject cross-persona calls when caller passes persona
    assert.throws(() => memoryUpdateKnown(db, {
      action: 'mark_outdated',
      memory_id: 'L9020',
      persona: '工作助手',
    }), /Persona mismatch/, 'mark_outdated with mismatched caller persona must be rejected');

    // 11. Performance micro-benchmark: 2,000 Float32 BLOB vector dot-product scoring
    const qVec = toUnitFloat32(Array.from({ length: 1024 }, (_, i) => Math.sin(i)));
    const vecs = Array.from({ length: 2000 }, () => toUnitFloat32(Array.from({ length: 1024 }, (_, i) => Math.cos(i))));
    const t0 = performance.now();
    let best = -1;
    for (const v of vecs) { const s = dotUnit(qVec, v); if (s > best) best = s; }
    const vecMs = performance.now() - t0;
    assert.ok(vecMs < 50, `2000x1024 vector scan too slow: ${vecMs}ms`);

    db.close();
    const mcpCfgPath = path.join(tmp, 'mcp-isolated-cfg.json');
    fs.writeFileSync(mcpCfgPath, JSON.stringify({ sources: { enableDsh: false, enableKelivo: false } }));
    await runMcpTest(dataDir, mcpCfgPath);

    console.log(JSON.stringify({ status: 'ALL_TESTS_PASSED', vec2000ScanMs: Number(vecMs.toFixed(2)) }, null, 2));
  } finally {
    mock.server.closeAllConnections?.();
    mock.server.close();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

main().catch((err) => { console.error(err?.stack || String(err)); process.exit(1); });
