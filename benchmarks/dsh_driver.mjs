import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getApiKey, PROJECT_ROOT } from '../src/config.mjs';

const DSH_BASE = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness');
const DSH_EXE = path.join(DSH_BASE, 'DeepSeek Harness.exe');
const DSH_CLI_JS = path.join(DSH_BASE, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');

export function isDshInstalled() {
  return fs.existsSync(DSH_EXE) && fs.existsSync(path.join(DSH_BASE, 'resources', 'app.asar'));
}

/**
 * Invoke DeepSeek Harness (`dsh --profile headless`) with an isolated `memory-cosplay` MCP instance.
 * Runs inside a fresh empty cwd and reads the prompt via stdin (`-`).
 */
export async function runDshMcpAgent(cfg, {
  dataDir,
  prompt,
  provider = process.env.DSH_PROVIDER || '',
  model = process.env.DSH_MODEL || '',
  baseUrl = process.env.DSH_BASE_URL || '',
  apiKeyEnv = process.env.DSH_API_KEY_ENV || '',
  timeoutMs = 180000,
}) {
  if (!isDshInstalled()) throw new Error(`DeepSeek Harness not found at ${DSH_EXE}`);

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-dsh-run-'));
  const sandboxCwd = path.join(sandboxDir, 'cwd');
  fs.mkdirSync(sandboxCwd, { recursive: true });
  const patchPath = path.join(sandboxDir, 'patch.yml');
  const dashKey = getApiKey(cfg) || '';
  const serverPath = path.join(PROJECT_ROOT, 'src', 'mcp_server.mjs');
  const nodeExe = process.execPath;

  const modelPatch = baseUrl && provider && model && apiKeyEnv
    ? `- id: llm-pi-ai
  config:
    providers:
      ${provider}:
        displayName: ${provider}
        apiKeyEnv: ${apiKeyEnv}
        api: openai-completions
        baseURL: ${baseUrl}
        models:
          - id: ${model}
            name: ${model}
            input:
              - text
`
    : '';

  const defaultModelPatch = provider && model
    ? `- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: ${provider}
    model: ${model}
`
    : '';

  const patchYaml = `${defaultModelPatch}${modelPatch}- insert:
    - id: mcp-memory-cosplay
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: memory-cosplay
        transport: stdio
        command: '${nodeExe.replace(/'/g, "''")}'
        args:
          - '${serverPath.replace(/'/g, "''")}'
        env:
          MEMORY_COSPLAY_DATA_DIR: '${dataDir.replace(/'/g, "''")}'
          DASHSCOPE_API_KEY: '${dashKey.replace(/'/g, "''")}'
        toolCallTimeoutMs: 120000
`;
  fs.writeFileSync(patchPath, patchYaml, 'utf8');

  const retrievedConvs = new Set();
  const toolSteps = [];
  const callNameById = new Map();
  let finalAnswer = '';
  let sessionId = '';
  let dshError = null;
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, steps: 0 };

  const extractConvs = (rawRes) => {
    const s = String(rawRes || '');
    try {
      const out = JSON.parse(s);
      for (const c of out.chapters || []) if (c.conversation_id) retrievedConvs.add(c.conversation_id);
      if (out.conversation_id) retrievedConvs.add(out.conversation_id);
      for (const m of out.matches || []) if (m.conversation_id) retrievedConvs.add(m.conversation_id);
    } catch {
      // DSH --json may truncate tool_result over ~8KB; extract conversation_ids directly
      for (const m of s.matchAll(/"conversation_id"\s*:\s*"([^"]+)"/g)) {
        retrievedConvs.add(m[1]);
      }
    }
  };

  try {
    for (let attempt = 0; attempt <= 2; attempt++) {
      retrievedConvs.clear();
      toolSteps.length = 0;
      callNameById.clear();
      finalAnswer = '';
      sessionId = '';
      dshError = null;
      try {
        await new Promise((resolve, reject) => {
          const child = spawn(DSH_EXE, [
            '--expose-internals', DSH_CLI_JS,
            '--profile', 'headless',
            '--patch', patchPath,
            '--approval-policy', 'never',
            '--json',
            '-',
          ], {
            cwd: sandboxCwd,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            stdio: ['pipe', 'pipe', 'pipe'],
          });

          let stdoutBuf = '';
          let stderrBuf = '';
          const timer = setTimeout(() => {
            try { child.kill('SIGTERM'); } catch {}
            reject(new Error(`DSH headless timed out after ${timeoutMs}ms`));
          }, timeoutMs);

          const handleLine = (line) => {
            const s = line.trim();
            if (!s || !s.startsWith('{')) return;
            let ev;
            try { ev = JSON.parse(s); } catch { return; }
            if (ev.type === 'session' && ev.sessionId) sessionId = ev.sessionId;
            if (ev.type === 'tool_call') {
              const shortName = String(ev.tool || '').replace(/^mcp__memory-cosplay__/, '');
              callNameById.set(ev.callId, ev.tool);
              toolSteps.push({ name: shortName, rawTool: ev.tool, args: ev.input || {} });
            } else if (ev.type === 'tool_result' && ev.result) {
              const rawTool = callNameById.get(ev.callId) || '';
              if (rawTool.startsWith('mcp__memory-cosplay__')) extractConvs(ev.result);
            } else if (ev.type === 'status' && ev.phase === 'step_end' && ev.usage) {
              usage.steps += 1;
              usage.inputTokens += ev.usage.inputTokens || 0;
              usage.outputTokens += ev.usage.outputTokens || 0;
              usage.cacheReadTokens += ev.usage.cacheReadTokens || 0;
            } else if (ev.type === 'final') {
              finalAnswer = String(ev.text || '').trim();
              if (ev.reason?.kind === 'error') {
                dshError = ev.reason?.error?.message || ev.reason?.error?.code || 'DSH error';
              }
            }
          };

          child.stdout.on('data', (chunk) => {
            stdoutBuf += chunk.toString('utf8');
            let idx;
            while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
              const line = stdoutBuf.slice(0, idx);
              stdoutBuf = stdoutBuf.slice(idx + 1);
              handleLine(line);
            }
          });
          child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });
          child.on('error', (err) => { clearTimeout(timer); reject(err); });
          child.on('close', (code) => {
            clearTimeout(timer);
            if (stdoutBuf.trim()) handleLine(stdoutBuf);
            if (dshError) reject(new Error(`DSH error: ${dshError}`));
            else if (code !== 0 && !finalAnswer) reject(new Error(`DSH exited ${code}: ${stderrBuf.slice(0, 300)}`));
            else resolve();
          });

          child.stdin.write(prompt, 'utf8');
          child.stdin.end();
        });
        break;
      } catch (err) {
        const transient = /HTTP\/2 stream failed|ECONNRESET|ETIMEDOUT|502|503|429|socket hang up|timed out/i.test(err.message);
        if (!transient || attempt === 2) throw err;
        await new Promise((r) => setTimeout(r, 1500 * (2 ** attempt)));
      }
    }
  } finally {
    try { fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }

  return {
    finalAnswer,
    retrievedConvs: [...retrievedConvs],
    toolSteps,
    usage,
    sessionId,
  };
}
