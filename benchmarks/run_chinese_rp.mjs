import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getApiKey, loadConfig } from '../src/config.mjs';
import { embedMissingChapters } from '../src/consolidate.mjs';
import { openDatabase } from '../src/db.mjs';
import { recallDetail, recallSearch } from '../src/recall.mjs';

const SYNTHETIC_CORPUS = [
  {
    title: '星海驿站的第一晚',
    body: '夜晚风浪不大，我们在驿站二楼露台喝着热可可，约定明天退潮后去东岸礁石区捡玻璃石。',
    query: '退潮后约定去哪里干什么',
    expectTitle: '星海驿站',
  },
  {
    title: '旧书铺与老陆',
    body: '巷口修表铺旁边的旧书铺老板叫老陆，他总在柜台后留一壶茉莉花茶，还帮忙修过一只黄铜指南针。',
    query: '老陆是谁',
    expectTitle: '老陆',
  },
  {
    title: '红砖灯塔与黄铜钥匙',
    body: '灯塔管理员把一把编号 17 的黄铜钥匙放在门框暗格里，用来开启地下储藏室的应急电源箱。',
    query: '那把黄铜钥匙是干嘛用的',
    expectTitle: '黄铜钥匙',
  },
];

async function main() {
  const args = process.argv.slice(2);
  const memDir = args.find((a, i) => args[i - 1] === '--dir') || process.env.RP_MEM_DIR || '';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-zh-bench-'));
  const cfg = { ...loadConfig(), dataDir: tmpDir, dbPath: path.join(tmpDir, 'zh.db') };
  const db = openDatabase(cfg.dbPath);

  try {
    const ins = db.prepare(`
      INSERT INTO chapters(chapter_id, conversation_id, source, category, start_seq, end_seq, start_msg_id, end_msg_id, start_at, end_at, title, brief, keywords, detail, open_threads, status, created_at, updated_at)
      VALUES(?, ?, 'dsh', 'companion', ?, ?, ?, ?, ?, ?, ?, ?, '', ?, '', 'active', ?, ?)
    `);

    let docs = SYNTHETIC_CORPUS;
    let cases = SYNTHETIC_CORPUS.map((d) => [d.query, d.expectTitle]);
    if (memDir && fs.existsSync(memDir)) {
      const files = fs.readdirSync(memDir).filter((f) => /^M\d+\.md$/.test(f)).sort();
      docs = files.map((f) => {
        const raw = fs.readFileSync(path.join(memDir, f), 'utf8').replace(/^\uFEFF/, '');
        const lines = raw.split(/\r?\n/);
        return { title: lines[0].replace(/^#\s*/, '').trim() || f, body: lines.slice(1).join('\n').trim(), file: f };
      });
      cases = docs.slice(0, 5).map((d) => [d.title, d.title]);
    }

    docs.forEach((doc, idx) => {
      const brief = doc.body.replace(/\s+/g, ' ').slice(0, 80);
      const cid = `C${String(idx + 1).padStart(4, '0')}`;
      const ts = new Date(Date.parse('2026-11-01T12:00:00Z') + idx * 3600000).toISOString();
      ins.run(cid, `zh:${doc.file || idx}`, idx, idx, `${idx}:0`, `${idx}:0`, ts, ts, doc.title, brief, doc.body, ts, ts);
    });

    if (getApiKey(cfg)) await embedMissingChapters(db, cfg);

    let ftsTop1 = 0;
    let ftsTop8 = 0;
    let hybTop1 = 0;
    let hybTop8 = 0;
    const details = [];

    for (const [query, expectTitle] of cases) {
      const ftsRes = await recallSearch(db, cfg, { query, use_semantic: false, limit: 8 });
      const hybRes = await recallSearch(db, cfg, { query, use_semantic: Boolean(getApiKey(cfg)), limit: 8 });
      const fIdx = ftsRes.chapters.findIndex((c) => c.title.includes(expectTitle));
      const hIdx = hybRes.chapters.findIndex((c) => c.title.includes(expectTitle));
      if (fIdx === 0) ftsTop1 += 1;
      if (fIdx >= 0) ftsTop8 += 1;
      if (hIdx === 0) hybTop1 += 1;
      if (hIdx >= 0) hybTop8 += 1;
      details.push({
        query,
        expectTitle,
        ftsRank: fIdx >= 0 ? fIdx + 1 : 'miss',
        hybRank: hIdx >= 0 ? hIdx + 1 : 'miss',
        top3: hybRes.chapters.slice(0, 3).map((c) => c.title),
      });
    }

    const top1 = await recallSearch(db, cfg, { query: cases[0][0], limit: 1 });
    assert.ok(top1.chapters.length === 1);
    const det = recallDetail(db, { chapter_id: top1.chapters[0].chapter_id });
    assert.ok(det.chapters[0].detail.length > 0);

    console.log(JSON.stringify({
      corpusSize: docs.length,
      totalCases: cases.length,
      ftsHitAt1: `${ftsTop1}/${cases.length}`,
      ftsRecallAt8: `${ftsTop8}/${cases.length}`,
      hybridHitAt1: `${hybTop1}/${cases.length}`,
      hybridRecallAt8: `${hybTop8}/${cases.length}`,
      details,
    }, null, 2));
  } finally {
    db.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
