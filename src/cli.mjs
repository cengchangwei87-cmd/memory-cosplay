import { isBailianConfigured } from './bailian.mjs';
import { loadConfig } from './config.mjs';
import { consolidatePending, embedMissingChapters, memoryUpdateKnown, runDreamPass } from './consolidate.mjs';
import { openDatabase } from './db.mjs';
import { importDshSessions, importKelivoDb, sealKelivoBaseline } from './import.mjs';
import { startStdioServer } from './mcp_server.mjs';
import { formatKnownPrompt, memoryKnown, recallDetail, recallRaw, recallSearch } from './recall.mjs';

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      flags[a.slice(2)] = (!next || next.startsWith('--')) ? true : (i += 1, next);
    } else pos.push(a);
  }
  return { cmd: pos[0] || 'status', pos: pos.slice(1), flags };
}

async function main() {
  const { cmd, pos, flags } = parseArgs(process.argv.slice(2));
  const overrides = {
    ...(flags['data-dir'] ? { dataDir: flags['data-dir'] } : {}),
    ...(flags.config ? { configPath: flags.config } : {}),
  };
  if (cmd === 'serve') return startStdioServer(overrides);

  const cfg = loadConfig(overrides);
  const db = openDatabase(cfg.dbPath);
  const dryRun = Boolean(flags['dry-run']);

  try {
    let out;
    switch (cmd) {
      case 'init':
      case 'status':
        out = {
          dbPath: cfg.dbPath,
          bailianConfigured: isBailianConfigured(cfg),
          bailianModel: cfg.bailian.consolidationModel,
          embeddingModel: cfg.bailian.embeddingModel,
          conversations: db.prepare('SELECT source, category, COUNT(*) AS cnt FROM conversations GROUP BY source, category').all(),
          rawMessages: db.prepare('SELECT COUNT(*) AS cnt FROM raw_messages').get().cnt,
          chapters: db.prepare("SELECT category, COUNT(*) AS cnt FROM chapters WHERE status = 'active' GROUP BY category").all(),
          embeddedChapters: db.prepare("SELECT COUNT(*) AS cnt FROM chapters WHERE status = 'active' AND embedding IS NOT NULL").get().cnt,
          longTermMemories: db.prepare('SELECT status, COUNT(*) AS cnt FROM long_term_memories GROUP BY status').all(),
        };
        break;
      case 'import-dsh': out = importDshSessions(db, cfg, { dryRun, forceSource: true }); break;
      case 'import-kelivo': out = importKelivoDb(db, cfg, { dryRun, forceSource: true }); break;
      case 'import-all': out = { dsh: importDshSessions(db, cfg, { dryRun }), kelivo: importKelivoDb(db, cfg, { dryRun }) }; break;
      case 'baseline-kelivo': out = sealKelivoBaseline(db, cfg); break;
      case 'consolidate':
        out = await consolidatePending(db, cfg, {
          conversationId: flags.conversation,
          source: flags.source,
          category: flags.category,
          persona: flags.persona,
          limitConversations: flags.limit ? Number(flags.limit) : 5,
          force: flags.force !== 'false',
          includeTools: Boolean(flags['include-tools']),
          dryRun,
          embed: !flags['no-embed'],
        });
        break;
      case 'embed-chapters': out = await embedMissingChapters(db, cfg, { conversationId: flags.conversation }); break;
      case 'dream': out = await runDreamPass(db, cfg, { limitChapters: flags.limit ? Number(flags.limit) : 20, persona: flags.persona, fromScratch: Boolean(flags['from-scratch']) }); break;
      case 'known':
        if (flags.format === 'prompt') { console.log(formatKnownPrompt(db, { scope: flags.scope || 'all', persona: flags.persona, query: flags.query })); return; }
        out = memoryKnown(db, { scope: flags.scope || 'all', persona: flags.persona, query: flags.query || pos.join(' '), limit: flags.limit ? Number(flags.limit) : undefined, include_candidates: Boolean(flags['include-candidates']) });
        break;
      case 'search': out = await recallSearch(db, cfg, { query: pos.join(' ') || flags.query || '', context: flags.context || '', category: flags.category || 'all', persona: flags.persona, since: flags.since, until: flags.until, limit: flags.limit ? Number(flags.limit) : undefined }); break;
      case 'detail': out = recallDetail(db, { chapter_id: pos[0] || flags.id, chapter_ids: flags.ids ? String(flags.ids).split(',') : undefined, timeline_window: flags.window ? Number(flags.window) : 2 }); break;
      case 'raw': out = recallRaw(db, cfg, { conversation_id: flags.conversation, start_seq: flags['start-seq'], end_seq: flags['end-seq'], query: pos.join(' ') || flags.query, include_tools: !flags['no-tools'], window: flags.window, limit: flags.limit }); break;
      case 'update-known': out = memoryUpdateKnown(db, { action: flags.action, memory_id: flags.id, category: flags.category, scope: flags.scope, persona: flags.persona, summary: flags.summary, evidence_chapter_ids: flags.evidence ? String(flags.evidence).split(',') : [], explicit_user_confirmed: Boolean(flags.confirmed) }); break;
      case 'compact': db.exec('VACUUM;'); out = { vacuum: 'ok' }; break;
      default: throw new Error(`Unknown command: ${cmd}`);
    }
    console.log(JSON.stringify(out, null, 2));
  } finally {
    db.close();
  }
}

main().catch((err) => { console.error(err?.stack || String(err)); process.exit(1); });
