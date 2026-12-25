import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16384;

CREATE TABLE IF NOT EXISTS conversations (
  conversation_id TEXT PRIMARY KEY,
  source          TEXT NOT NULL,
  category        TEXT NOT NULL DEFAULT 'general',
  persona         TEXT NOT NULL DEFAULT '',
  title           TEXT NOT NULL DEFAULT '',
  cwd             TEXT NOT NULL DEFAULT '',
  started_at      TEXT NOT NULL,
  ended_at        TEXT NOT NULL,
  meta_json       TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS raw_messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id      TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  turn_index      INTEGER,
  step_index      INTEGER,
  seq             INTEGER NOT NULL,
  parent_msg_id   TEXT,
  role            TEXT NOT NULL,
  speaker         TEXT NOT NULL,
  content         TEXT NOT NULL,
  tool_name       TEXT,
  tool_payload    TEXT,
  timestamp       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_raw_conv_seq ON raw_messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_raw_ts ON raw_messages(timestamp DESC);

-- External-content FTS5: zero duplicate text storage; excludes noisy tool_result dumps from trigram bloat
CREATE VIRTUAL TABLE IF NOT EXISTS raw_fts USING fts5(
  content,
  content='raw_messages',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS raw_ai AFTER INSERT ON raw_messages WHEN new.role != 'tool_result' BEGIN
  INSERT INTO raw_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS raw_ad AFTER DELETE ON raw_messages WHEN old.role != 'tool_result' BEGIN
  INSERT INTO raw_fts(raw_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;
CREATE TRIGGER IF NOT EXISTS raw_au AFTER UPDATE OF content ON raw_messages BEGIN
  INSERT INTO raw_fts(raw_fts, rowid, content) SELECT 'delete', old.id, old.content WHERE old.role != 'tool_result';
  INSERT INTO raw_fts(rowid, content) SELECT new.id, new.content WHERE new.role != 'tool_result';
END;

CREATE TABLE IF NOT EXISTS chapters (
  chapter_id      TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  source          TEXT NOT NULL,
  category        TEXT NOT NULL DEFAULT 'general',
  persona         TEXT NOT NULL DEFAULT '',
  start_seq       INTEGER NOT NULL,
  end_seq         INTEGER NOT NULL,
  start_msg_id    TEXT NOT NULL,
  end_msg_id      TEXT NOT NULL,
  start_at        TEXT NOT NULL,
  end_at          TEXT NOT NULL,
  title           TEXT NOT NULL,
  brief           TEXT NOT NULL,
  keywords        TEXT NOT NULL DEFAULT '',
  detail          TEXT NOT NULL,
  open_threads    TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'active',
  superseded_by   TEXT,
  embedding       BLOB,
  embedding_model TEXT,
  model           TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chapters_conv ON chapters(conversation_id, start_seq);
CREATE INDEX IF NOT EXISTS idx_chapters_time ON chapters(start_at);
CREATE INDEX IF NOT EXISTS idx_chapters_status ON chapters(status, category);

CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts USING fts5(
  title, brief, keywords, detail,
  content='chapters',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS chap_ai AFTER INSERT ON chapters BEGIN
  INSERT INTO chapters_fts(rowid, title, brief, keywords, detail)
  VALUES (new.rowid, new.title, new.brief, new.keywords, new.detail);
END;
CREATE TRIGGER IF NOT EXISTS chap_ad AFTER DELETE ON chapters BEGIN
  INSERT INTO chapters_fts(chapters_fts, rowid, title, brief, keywords, detail)
  VALUES ('delete', old.rowid, old.title, old.brief, old.keywords, old.detail);
END;
CREATE TRIGGER IF NOT EXISTS chap_au AFTER UPDATE OF title, brief, keywords, detail ON chapters BEGIN
  INSERT INTO chapters_fts(chapters_fts, rowid, title, brief, keywords, detail)
  VALUES ('delete', old.rowid, old.title, old.brief, old.keywords, old.detail);
  INSERT INTO chapters_fts(rowid, title, brief, keywords, detail)
  VALUES (new.rowid, new.title, new.brief, new.keywords, new.detail);
END;

CREATE TABLE IF NOT EXISTS long_term_memories (
  memory_id         TEXT PRIMARY KEY,
  category          TEXT NOT NULL,
  scope             TEXT NOT NULL DEFAULT 'global',
  persona           TEXT NOT NULL DEFAULT '',
  summary           TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'candidate',
  evidence_chapters TEXT NOT NULL DEFAULT '[]',
  evidence_count    INTEGER NOT NULL DEFAULT 1,
  superseded_by     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ltm_status_scope ON long_term_memories(status, scope);

CREATE TABLE IF NOT EXISTS sync_watermarks (
  target_key      TEXT PRIMARY KEY,
  cursor_value    TEXT NOT NULL,
  open_chapter_id TEXT,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS id_counters (
  name       TEXT PRIMARY KEY,
  next_value INTEGER NOT NULL
);
`;

function migrateV1IfNeeded(db) {
  const cols = db.prepare('PRAGMA table_info(chapters)').all();
  if (cols.length === 0) return false; // fresh DB
  const hasBlob = cols.some((c) => c.name === 'embedding');
  const hasLegacyJson = cols.some((c) => c.name === 'embedding_json');
  if (hasBlob && !hasLegacyJson) return false;

  // Migrate v1 chapters (preserving already-generated chapters & vectors as Float32 BLOB)
  // and drop legacy standalone FTS tables so SCHEMA_SQL recreates external-content FTS5.
  db.exec(`
    DROP TRIGGER IF EXISTS raw_ai; DROP TRIGGER IF EXISTS raw_ad; DROP TRIGGER IF EXISTS raw_au;
    DROP TRIGGER IF EXISTS chap_ai; DROP TRIGGER IF EXISTS chap_ad; DROP TRIGGER IF EXISTS chap_au;
    DROP TABLE IF EXISTS raw_fts;
    DROP TABLE IF EXISTS chapters_fts;
  `);
  if (!hasBlob) {
    db.exec('ALTER TABLE chapters ADD COLUMN embedding BLOB;');
  }
  if (hasLegacyJson) {
    const rows = db.prepare('SELECT chapter_id, embedding_json FROM chapters WHERE embedding_json IS NOT NULL').all();
    const upd = db.prepare('UPDATE chapters SET embedding = ? WHERE chapter_id = ?');
    for (const r of rows) {
      try {
        const arr = JSON.parse(r.embedding_json);
        const f32 = new Float32Array(arr);
        let norm = 0;
        for (let i = 0; i < f32.length; i++) norm += f32[i] * f32[i];
        norm = Math.sqrt(norm) || 1;
        for (let i = 0; i < f32.length; i++) f32[i] /= norm;
        upd.run(Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength), r.chapter_id);
      } catch { /* ignore */ }
    }
    db.exec('ALTER TABLE chapters DROP COLUMN embedding_json;');
  }
  return true;
}

export function openDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  const migrated = migrateV1IfNeeded(db);
  db.exec(SCHEMA_SQL);
  for (const tbl of ['conversations', 'chapters', 'long_term_memories']) {
    const cols = db.prepare(`PRAGMA table_info(${tbl})`).all();
    if (cols.length > 0 && !cols.some((c) => c.name === 'persona')) {
      db.exec(`ALTER TABLE ${tbl} ADD COLUMN persona TEXT NOT NULL DEFAULT ''`);
    }
  }
  if (migrated) {
    db.exec("INSERT INTO chapters_fts(chapters_fts) VALUES('rebuild');");
    db.exec("INSERT INTO raw_fts(raw_fts) VALUES('rebuild');");
  }
  return db;
}

export function inTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export function nextPrefixedId(db, counterName, prefix, pad = 4) {
  const row = db.prepare('SELECT next_value FROM id_counters WHERE name = ?').get(counterName);
  const val = row ? row.next_value : 1;
  db.prepare(
    'INSERT INTO id_counters(name, next_value) VALUES(?, ?) ON CONFLICT(name) DO UPDATE SET next_value = excluded.next_value'
  ).run(counterName, val + 1);
  return `${prefix}${String(val).padStart(pad, '0')}`;
}

export const getWatermark = (db, key) =>
  db.prepare('SELECT target_key, cursor_value, open_chapter_id, updated_at FROM sync_watermarks WHERE target_key = ?').get(key) || null;

export function setWatermark(db, key, cursorValue, openChapterId = null) {
  db.prepare(`
    INSERT INTO sync_watermarks(target_key, cursor_value, open_chapter_id, updated_at)
    VALUES(?, ?, ?, ?)
    ON CONFLICT(target_key) DO UPDATE SET
      cursor_value = excluded.cursor_value,
      open_chapter_id = excluded.open_chapter_id,
      updated_at = excluded.updated_at
  `).run(key, String(cursorValue), openChapterId, new Date().toISOString());
}

/** Prepared batch ingester shared by all importers (avoids per-session statement re-prepare). */
export function createIngester(db) {
  const upsertConv = db.prepare(`
    INSERT INTO conversations(conversation_id, source, category, persona, title, cwd, started_at, ended_at, meta_json)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET
      persona = CASE WHEN excluded.persona != '' THEN excluded.persona ELSE conversations.persona END,
      title = CASE WHEN excluded.title != '' THEN excluded.title ELSE conversations.title END,
      ended_at = CASE WHEN excluded.ended_at > conversations.ended_at THEN excluded.ended_at ELSE conversations.ended_at END,
      meta_json = CASE WHEN excluded.meta_json != '{}' THEN excluded.meta_json ELSE conversations.meta_json END
  `);
  const insertRaw = db.prepare(`
    INSERT OR IGNORE INTO raw_messages(
      message_id, conversation_id, turn_index, step_index, seq,
      parent_msg_id, role, speaker, content, tool_name, tool_payload, timestamp
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  return (conv, messages) => {
    upsertConv.run(conv.conversation_id, conv.source, conv.category, conv.persona || '', conv.title, conv.cwd, conv.started_at, conv.ended_at, conv.meta_json || '{}');
    let inserted = 0;
    for (const m of messages) {
      inserted += insertRaw.run(
        m.message_id, m.conversation_id, m.turn_index, m.step_index, m.seq,
        m.parent_msg_id, m.role, m.speaker, m.content, m.tool_name, m.tool_payload, m.timestamp
      ).changes;
    }
    return inserted;
  };
}
