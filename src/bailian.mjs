import { getApiKey } from './config.mjs';

export class BailianError extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}

const baseUrlOf = (cfg) => String(cfg?.bailian?.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, '');

export const isBailianConfigured = (cfg) => Boolean(getApiKey(cfg));

async function requestJson(url, apiKey, body, timeoutMs = 60000, retries = 3) {
  for (let i = 0; i <= retries; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (resp.ok) return await resp.json();
      const text = await resp.text().catch(() => '');
      if ((resp.status !== 429 && resp.status < 500) || i === retries) {
        throw new BailianError(`Bailian HTTP ${resp.status}: ${text.slice(0, 300)}`, resp.status);
      }
    } catch (err) {
      clearTimeout(timer);
      if ((err instanceof BailianError && err.status && err.status < 500 && err.status !== 429) || i === retries) throw err;
    }
    await new Promise((r) => setTimeout(r, Math.min(8000, 600 * (2 ** i))));
  }
}

export async function chatCompletionJson(cfg, messages, opts = {}) {
  const apiKey = getApiKey(cfg);
  if (!apiKey) throw new BailianError(`Missing API key env var: ${cfg?.bailian?.apiKeyEnv || 'DASHSCOPE_API_KEY'}`);

  // DashScope requires the word "json" in messages for response_format=json_object
  const hasJsonWord = messages.some((m) => typeof m.content === 'string' && /\bjson\b/i.test(m.content));
  const safeMessages = hasJsonWord ? messages : [{ role: 'system', content: 'Respond strictly in valid JSON.' }, ...messages];

  const data = await requestJson(
    `${baseUrlOf(cfg)}/chat/completions`,
    apiKey,
    {
      model: opts.model || cfg?.bailian?.consolidationModel || 'qwen-flash',
      messages: safeMessages,
      temperature: opts.temperature ?? 0.2,
      response_format: { type: 'json_object' },
      enable_thinking: Boolean(opts.enableThinking ?? cfg?.bailian?.enableThinking ?? false),
    },
    opts.timeoutMs || cfg?.bailian?.timeoutMs || 60000
  );

  const raw = data?.choices?.[0]?.message?.content;
  if (!raw) throw new BailianError('Empty completion content');
  const s = raw.trim();
  try {
    return JSON.parse(s);
  } catch {
    const m = s.match(/```(?:json)?\s*([\s\S]*?)\s*```/i) || s.match(/(\{[\s\S]*\})/);
    if (m) return JSON.parse(m[1]);
    throw new BailianError(`Invalid JSON from model: ${s.slice(0, 200)}`);
  }
}

/** Normalize embedding vector to unit Float32Array so cosine similarity = pure dot product. */
export function toUnitFloat32(arr) {
  const f = new Float32Array(arr.length);
  let norm = 0;
  for (let i = 0; i < arr.length; i++) {
    f[i] = arr[i];
    norm += f[i] * f[i];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < f.length; i++) f[i] /= norm;
  return f;
}

export const float32ToBlob = (f32) => Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);

export function dotUnit(a, b) {
  const len = a.length;
  if (len !== b.length || len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i++) sum += a[i] * b[i];
  return sum;
}

/** Bailian synchronous /embeddings limit is strictly <= 10 inputs per call. */
export async function embedTexts(cfg, texts, opts = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  const apiKey = getApiKey(cfg);
  if (!apiKey) throw new BailianError(`Missing API key env var: ${cfg?.bailian?.apiKeyEnv || 'DASHSCOPE_API_KEY'}`);

  const batchSize = Math.max(1, Math.min(10, opts.batchSize || cfg?.bailian?.embeddingBatchSize || 10));
  const url = `${baseUrlOf(cfg)}/embeddings`;
  const model = opts.model || cfg?.bailian?.embeddingModel || 'text-embedding-v4';
  const dimensions = opts.dimensions || cfg?.bailian?.embeddingDimensions || 1024;
  const timeoutMs = opts.timeoutMs || cfg?.bailian?.timeoutMs || 60000;

  const out = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const chunk = texts.slice(i, i + batchSize).map((t) => (String(t || '').trim() || ' ').slice(0, 12000));
    const data = await requestJson(url, apiKey, { model, input: chunk, dimensions }, timeoutMs);
    const items = (data?.data || []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (items.length !== chunk.length) throw new BailianError(`Embedding count mismatch: ${items.length}/${chunk.length}`);
    for (const item of items) out.push(toUnitFloat32(item.embedding));
  }
  return out;
}
