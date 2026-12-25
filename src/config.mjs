import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

export const DEFAULT_CONFIG = {
  dataDir: path.join(PROJECT_ROOT, 'data'),
  sources: {
    enableDsh: true,
    enableKelivo: true,
    dshSessionDirs: [path.join(HOME, '.deepseek', 'sessions'), path.join(HOME, '.dsh', 'sessions')],
    dshArchivePath: path.join(HOME, '.deepseek', 'companion-memory', 'archive.jsonl'),
    kelivoDbPath: path.join(APPDATA, 'com.psyche', 'kelivo', 'kelivo.db'),
  },
  bailian: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    consolidationModel: 'qwen-flash',
    embeddingModel: 'text-embedding-v4',
    embeddingDimensions: 1024,
    embeddingBatchSize: 10,
    enableThinking: false,
    timeoutMs: 60000,
  },
  consolidation: {
    minNewMessages: 12,
    idleMinutes: 30,
    windowMaxChars: 20000,
    maxSingleMsgChars: 4000,
    concurrency: 3,
    defaultIncludeTools: false,
  },
  retrieval: {
    defaultLimit: 8,
    maxLimit: 20,
    ftsPerRoute: 24,
    vecPerRoute: 24,
    rrfK: 60,
    recencyHalfLifeDays: 45,
  },
};

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || m[1] in process.env) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

function merge(base, ov) {
  if (!ov || typeof ov !== 'object' || Array.isArray(ov)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(ov)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object' ? merge(base[k], v) : (v ?? out[k]);
  }
  return out;
}

export function loadConfig(overrides = {}) {
  loadDotEnv(path.join(PROJECT_ROOT, '.env'));
  const cfgPath = ('configPath' in overrides ? overrides.configPath : null)
    ?? ('configPath' in overrides ? null : (process.env.MEMORY_COSPLAY_CONFIG || (fs.existsSync(path.join(PROJECT_ROOT, 'config.local.json')) ? path.join(PROJECT_ROOT, 'config.local.json') : null)));
  const fileCfg = cfgPath && fs.existsSync(cfgPath)
    ? JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''))
    : {};

  const cfg = merge(merge(DEFAULT_CONFIG, fileCfg), overrides);
  cfg.dataDir = process.env.MEMORY_COSPLAY_DATA_DIR
    ? path.resolve(process.env.MEMORY_COSPLAY_DATA_DIR)
    : path.resolve(PROJECT_ROOT, cfg.dataDir);
  if (process.env.BAILIAN_BASE_URL || process.env.DASHSCOPE_BASE_URL) {
    cfg.bailian.baseUrl = process.env.BAILIAN_BASE_URL || process.env.DASHSCOPE_BASE_URL;
  }
  if (process.env.CONSOLIDATION_MODEL) cfg.bailian.consolidationModel = process.env.CONSOLIDATION_MODEL;
  if (process.env.EMBEDDING_MODEL) cfg.bailian.embeddingModel = process.env.EMBEDDING_MODEL;
  cfg.bailian.embeddingBatchSize = Math.max(1, Math.min(10, Number(cfg.bailian.embeddingBatchSize) || 10));
  cfg.dbPath = path.join(cfg.dataDir, 'memory_cosplay.db');
  return cfg;
}

export const getApiKey = (cfg) => (process.env[cfg?.bailian?.apiKeyEnv || 'DASHSCOPE_API_KEY'] || process.env.BAILIAN_API_KEY || '').trim();
