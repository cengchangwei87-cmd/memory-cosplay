import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { consolidatePending, memoryUpdateKnown, runDreamPass } from './consolidate.mjs';
import { openDatabase } from './db.mjs';
import { importDshSessions, importKelivoDb } from './import.mjs';
import { formatKnownPrompt, memoryKnown, recallDetail, recallRaw, recallSearch } from './recall.mjs';

export const TOOL_SPECS = [
  {
    name: 'memory_known',
    description: '第一层（长期认识 + 近期工作续接入口）：读取稳定认识清单，并默认附带最近工作断点（active_open_threads 与 recent_sessions，含未整理的最近会话快照，纯本地 0 费用）。用户说“接着上轮/刚才的工作继续”时首选调用此工具。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'global', 'companion', 'engineering'], description: '过滤范围，默认 all' },
        persona: { type: 'string', description: '可选，按助手/角色名隔离过滤，如 默认助手' },
        query: { type: 'string', description: '可选相关性过滤词（长期记忆较多时使用）' },
        limit: { type: 'integer', description: '返回条数上限，默认 40' },
        include_candidates: { type: 'boolean', description: '是否包含尚未升格的候选认识，默认 false' },
        include_recent: { type: 'boolean', description: '是否附带近期未完结线索与最近会话快照，默认 true' },
      },
    },
  },
  {
    name: 'recall_search',
    description: '第二层（历史目录）：按事由或时间查找过去经历与工程调试记录，只返回章节 ID、时间、标题和一句话概要。多词用空格分开；留空按时间倒序浏览。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词，多词用空格分隔；留空按时间倒序浏览' },
        context: { type: 'string', description: '可选，当前对话上下文线索（遇到指代不明如“那本书/上次那事”时用于语义与联想补充）' },
        category: { type: 'string', enum: ['all', 'companion', 'engineering', 'general'], description: "筛选类别，默认且强烈建议保持 'all'；仅在明确只查单一类别时过滤" },
        persona: { type: 'string', description: '可选，按助手/角色名隔离过滤' },
        since: { type: 'string', description: '起始对话日期 YYYY-MM-DD（仅过滤对话发生时间，若查事后回忆的内容请勿加此限制）' },
        until: { type: 'string', description: '结束对话日期 YYYY-MM-DD（仅过滤对话发生时间）' },
        limit: { type: 'integer', description: '返回条数上限，默认 8，最大 20' },
      },
    },
  },
  {
    name: 'recall_detail',
    description: '第三层（详细回忆）：读取章节的完整经过（背景、过程、结论、修正、未完事项）及前后相邻时间线。仍属于整理内容，不能冒充原话。',
    inputSchema: {
      type: 'object',
      properties: {
        chapter_id: { type: 'string', description: '单个章节 ID，如 C0001' },
        chapter_ids: { type: 'array', items: { type: 'string' }, description: '多个章节 ID' },
        persona: { type: 'string', description: '可选，按助手/角色名隔离过滤' },
        timeline_window: { type: 'integer', description: '附带同会话前后各几章目录，默认 2' },
      },
    },
  },
  {
    name: 'recall_raw',
    description: '第四层（原始对话）：核实准确措辞、先后顺序、工具调用与执行结果。可传 recall_detail 的 raw_anchor，也可按关键词检索。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: '会话 ID，如 dsh:xxx 或 kelivo:xxx' },
        start_seq: { type: 'integer', description: '起始 seq' },
        end_seq: { type: 'integer', description: '结束 seq' },
        query: { type: 'string', description: '原话关键词检索（不传区间时使用）' },
        persona: { type: 'string', description: '可选，按助手/角色名隔离过滤' },
        include_tools: { type: 'boolean', description: '是否包含工具调用与结果链路，默认 true' },
        hits: { type: 'integer', description: '关键词检索返回命中条数上限（默认 6，最大 12）' },
        window: { type: 'integer', description: '关键词命中前后展开消息数，默认 3' },
        limit: { type: 'integer', description: '区间读取最多返回消息条数，默认 40' },
      },
    },
  },
  {
    name: 'memory_consolidate',
    description: '触发增量历史整理（Memory Cosplay）：按配置同步最新原话，按水印切分为历史章节，并在有新章节时运行 Dreaming 综合。默认每次只处理最新 1 个会话，避免超时或重复整理旧记录。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: '可选，只整理指定会话' },
        source: { type: 'string', enum: ['kelivo', 'dsh'], description: '可选，限定来源' },
        category: { type: 'string', enum: ['companion', 'engineering', 'general'], description: '可选，限定类别' },
        persona: { type: 'string', description: '可选，限定助手/角色名' },
        sync_first: { type: 'boolean', description: '整理前是否先同步数据源，默认 true' },
        limit_conversations: { type: 'integer', description: '最多整理几个会话，默认 1（轻量防超时）' },
        force: { type: 'boolean', description: '是否忽略最小消息阈值强制整理，默认 true' },
        dream: { type: 'boolean', description: '是否在产生新章节后顺便执行一次 Dreaming 综合，默认 true' },
      },
    },
  },
  {
    name: 'memory_update_known',
    description: '第一层认识维护（Dreaming）：基于多个真实章节新增候选、升格稳定认识，或修正/作废过时认识。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['upsert_candidate', 'promote', 'revise', 'mark_outdated'], description: '操作类型' },
        memory_id: { type: 'string', description: '已有长期认识 ID（promote/revise/mark_outdated 必填）' },
        category: { type: 'string', enum: ['preference', 'identity', 'project_state', 'relationship'], description: '认识分类' },
        scope: { type: 'string', enum: ['global', 'companion', 'engineering'], description: '适用范围' },
        persona: { type: 'string', description: '可选，绑定助手/角色名' },
        summary: { type: 'string', description: '认识内容' },
        evidence_chapter_ids: { type: 'array', items: { type: 'string' }, description: '支撑该认识的历史章节 ID 列表' },
        explicit_user_confirmed: { type: 'boolean', description: '仅当用户明确要求记住时可单章升格' },
      },
      required: ['action'],
    },
  },
];

export class MemoryCosplayRuntime {
  constructor(cfgOverrides = {}) {
    this.cfg = loadConfig(cfgOverrides);
    this.db = openDatabase(this.cfg.dbPath);
    this._lastSyncCheckMs = 0;
    this._lastKelivoSig = '';
  }

  close() { this.db.close(); }

  /** Zero-cost local read-only sync of recent Kelivo WAL frames before reading so new sessions see last session's end state. */
  syncKelivoOnRead() {
    if (this.cfg?.sources?.enableKelivo === false) return;
    const kpath = this.cfg?.sources?.kelivoDbPath;
    if (!kpath || !fs.existsSync(kpath)) return;
    const now = Date.now();
    if (now - this._lastSyncCheckMs < 1500) return;
    this._lastSyncCheckMs = now;
    try {
      const dbSt = fs.statSync(kpath);
      const walSt = fs.existsSync(`${kpath}-wal`) ? fs.statSync(`${kpath}-wal`) : null;
      const sig = `${dbSt.mtimeMs}:${dbSt.size}|${walSt ? `${walSt.mtimeMs}:${walSt.size}` : '0'}`;
      if (sig === this._lastKelivoSig) return;
      importKelivoDb(this.db, this.cfg);
      this._lastKelivoSig = sig;
    } catch { /* never break read tools if source DB is busy */ }
  }

  async callTool(name, args = {}) {
    switch (name) {
      case 'memory_known':
        this.syncKelivoOnRead();
        return memoryKnown(this.db, args);
      case 'recall_search':
        this.syncKelivoOnRead();
        return recallSearch(this.db, this.cfg, args);
      case 'recall_detail':
        return recallDetail(this.db, args);
      case 'recall_raw':
        this.syncKelivoOnRead();
        return recallRaw(this.db, this.cfg, args);
      case 'memory_consolidate': {
        const sync = args.sync_first !== false
          ? {
            ...(this.cfg?.sources?.enableDsh !== false ? { dsh: importDshSessions(this.db, this.cfg) } : {}),
            ...(this.cfg?.sources?.enableKelivo !== false ? { kelivo: importKelivoDb(this.db, this.cfg) } : {}),
          }
          : null;
        const consolidate = await consolidatePending(this.db, this.cfg, {
          conversationId: args.conversation_id,
          source: args.source,
          category: args.category,
          persona: args.persona,
          limitConversations: args.limit_conversations ?? 1,
          force: args.force !== false,
        });
        const dream = args.dream !== false && consolidate.processed > 0
          ? await runDreamPass(this.db, this.cfg, { persona: args.persona })
          : null;
        return { sync, consolidate, ...(dream ? { dream } : {}) };
      }
      case 'memory_update_known': return memoryUpdateKnown(this.db, args);
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }
}

async function handleRpc(runtime, msg) {
  const { id, method, params } = msg;
  const isNote = id === undefined || id === null;
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'memory-cosplay', version: '0.1.0' } } };
  }
  if (method === 'notifications/initialized' || method === 'ping') return isNote ? null : { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOL_SPECS } };
  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: [{ uri: 'memory://known', name: 'Long-Term Memories (L1)', mimeType: 'text/markdown', description: '已确认的长期认识快照；多助手共用时请传 memory://known?persona=<助手名> 或使用 memory_known(persona=...) 隔离。' }] } };
  }
  if (method === 'resources/read') {
    const rawUri = String(params?.uri || '');
    let parsedUri = null;
    try { parsedUri = new URL(rawUri); } catch { /* fall through */ }
    if (parsedUri && parsedUri.protocol === 'memory:' && parsedUri.hostname === 'known') {
      runtime.syncKelivoOnRead();
      const persona = (parsedUri.searchParams.get('persona') || process.env.MEMORY_COSPLAY_PERSONA || '').trim() || undefined;
      return { jsonrpc: '2.0', id, result: { contents: [{ uri: rawUri, mimeType: 'text/markdown', text: formatKnownPrompt(runtime.db, persona ? { persona } : {}) || '# 暂无已确认的长期认识' }] } };
    }
    return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${params?.uri}` } };
  }
  if (method === 'tools/call') {
    try {
      const data = await runtime.callTool(params?.name, params?.arguments || {});
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: false } };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ error: err.message || String(err) }) }], isError: true } };
    }
  }
  return isNote ? null : { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export function startStdioServer(cfgOverrides = {}) {
  const runtime = new MemoryCosplayRuntime(cfgOverrides);
  let buf = Buffer.alloc(0);
  let queue = Promise.resolve();

  const emit = (obj, framed) => {
    if (!obj) return;
    const json = JSON.stringify(obj);
    if (framed) {
      const b = Buffer.from(json, 'utf8');
      process.stdout.write(`Content-Length: ${b.length}\r\n\r\n`);
      process.stdout.write(b);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const dispatch = (raw, framed) => {
    queue = queue.then(async () => {
      let msg;
      try { msg = JSON.parse(raw); } catch {
        emit({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, framed);
        return;
      }
      try {
        emit(await handleRpc(runtime, msg), framed);
      } catch (err) {
        process.stderr.write(`[memory-cosplay] RPC error (${msg?.method || 'unknown'}): ${err?.message || String(err)}\n`);
        if (msg?.id !== undefined && msg?.id !== null) {
          emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err?.message || String(err) } }, framed);
        }
      }
    }).catch((err) => {
      process.stderr.write(`[memory-cosplay] dispatch error: ${err?.message || String(err)}\n`);
    });
  };

  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
      if (/^content-length:/i.test(buf.subarray(0, 20).toString('utf8'))) {
        const sep = buf.indexOf('\r\n\r\n');
        const sepLen = sep >= 0 ? 4 : 2;
        const altSep = sep >= 0 ? sep : buf.indexOf('\n\n');
        if (altSep < 0) break;
        const m = buf.subarray(0, altSep).toString('utf8').match(/content-length:\s*(\d+)/i);
        const len = m ? Number(m[1]) : 0;
        if (!m || buf.length < altSep + sepLen + len) break;
        const body = buf.subarray(altSep + sepLen, altSep + sepLen + len).toString('utf8');
        buf = buf.subarray(altSep + sepLen + len);
        dispatch(body, true);
      } else {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        if (line) dispatch(line, false);
      }
    }
  });
  process.stdin.on('end', () => queue.finally(() => runtime.close()));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) startStdioServer();
