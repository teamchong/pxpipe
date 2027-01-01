// Local Codex CLI (`codex exec --json`) eval adapter for ChatGPT/Codex
// subscription runs (`CODEX_CLI=1`) without direct OpenAI API key billing.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export function buildCodexEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  const explicitProxy = String(baseEnv.CODEX_PROXY || '').trim();
  for (const key of Object.keys(env)) {
    if (
      /^(HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|PXPIPE|OPENAI_BASE_URL|OPENAI_API_KEY|OPENAI_ORG_ID|OPENAI_PROJECT_ID|CODEX_BASE_URL|CODEX_API_KEY|CODEX_THREAD_ID|CODEX_PROXY|GEMINI_BASE_URL|ANTHROPIC_BASE_URL)/i.test(
        key,
      )
    ) {
      delete env[key];
    }
  }
  if (explicitProxy) {
    let parsed;
    try {
      parsed = new URL(explicitProxy);
    } catch {
      throw new Error(`Invalid CODEX_PROXY URL: ${explicitProxy}`);
    }
    if (parsed.port === '47821' || parsed.port === '47822') {
      throw new Error(`Quality eval refuses pxpipe proxy port in CODEX_PROXY: ${explicitProxy}`);
    }
    env.HTTP_PROXY = explicitProxy;
    env.HTTPS_PROXY = explicitProxy;
    env.ALL_PROXY = explicitProxy;
    env.http_proxy = explicitProxy;
    env.https_proxy = explicitProxy;
    env.all_proxy = explicitProxy;
    env.NO_PROXY = '127.0.0.1,localhost,::1';
    env.no_proxy = '127.0.0.1,localhost,::1';
  }
  return env;
}

export function codexUsageToResponses(u) {
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.input_tokens || 0);
  const cached = Number(u.cached_input_tokens || 0);
  const cacheWrite = Number(u.cache_write_input_tokens || 0);
  const output = Number(u.output_tokens || 0);
  const reasoning = Number(u.reasoning_output_tokens || 0);
  return {
    input_tokens: input,
    output_tokens: output,
    input_tokens_details: {
      cached_tokens: cached,
      ...(cacheWrite ? { cache_write_tokens: cacheWrite } : {}),
    },
    output_tokens_details: {
      reasoning_tokens: reasoning,
    },
  };
}

export function parseCodexOutput(stdout, lastMessageText = '') {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let lastAgentText = '';
  let lastError = null;
  let usageCount = 0;
  const totalUsage = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
  };

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt.type === 'item.completed' && evt.item?.type === 'agent_message' && typeof evt.item.text === 'string') {
      lastAgentText = evt.item.text;
    } else if (evt.type === 'turn.completed' && evt.usage && typeof evt.usage === 'object') {
      usageCount += 1;
      totalUsage.input_tokens += Number(evt.usage.input_tokens || 0);
      totalUsage.cached_input_tokens += Number(evt.usage.cached_input_tokens || 0);
      totalUsage.cache_write_input_tokens += Number(evt.usage.cache_write_input_tokens || 0);
      totalUsage.output_tokens += Number(evt.usage.output_tokens || 0);
      totalUsage.reasoning_output_tokens += Number(evt.usage.reasoning_output_tokens || 0);
    } else if (evt.type === 'turn.failed') {
      lastError = evt.error?.message || evt.message || JSON.stringify(evt);
    } else if (evt.type === 'error') {
      lastError = evt.message || evt.error?.message || JSON.stringify(evt);
    }
  }

  if (usageCount === 0 && lastError) {
    throw new Error(`codex CLI error: ${String(lastError).slice(0, 400)}`);
  }
  const text = (String(lastMessageText || '').trim() || lastAgentText.trim());
  if (!text) {
    throw new Error(`codex CLI returned empty response: ${String(stdout || '').slice(0, 400)}`);
  }
  if (usageCount === 0) {
    throw new Error(`codex CLI missing usage metadata: ${String(stdout || '').slice(0, 400)}`);
  }
  return { text, usage: codexUsageToResponses(totalUsage) };
}

export function buildCodexArgs({ model, reasoningEffort, workDir, lastMessagePath, imagePaths }) {
  const args = [
    'exec',
    '--model',
    model,
    '--verbosity',
    'low',
    '--sandbox',
    'read-only',
    '--web-search',
    'disabled',
    '--no-subagents',
    '--no-read-memories',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--ephemeral',
    '--json',
    '-C',
    workDir,
    '-o',
    lastMessagePath,
  ];
  if (reasoningEffort && reasoningEffort !== 'provider-default') {
    args.push('--effort', reasoningEffort);
  }
  for (const imgPath of imagePaths) {
    args.push('-i', imgPath);
  }
  args.push('-');
  return args;
}

function resolveCodexBin() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const sep = process.platform === 'win32' ? ';' : ':';
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `codex${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  const local = join(homedir(), '.local', 'bin', 'codex');
  if (existsSync(local)) return local;
  throw new Error('codex binary not found. Set CODEX_BIN to its full path.');
}

async function runCodexOnce({ codexBin, args, prompt, cwd, env, timeoutMs, lastMessagePath }) {
  const started = Date.now();
  const stdout = await new Promise((resolveP, rejectP) => {
    const child = spawn(codexBin, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      rejectP(new Error(`codex CLI timed out after ${timeoutMs}ms`));
    }, timeoutMs + 10000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectP(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolveP(out);
      else rejectP(new Error(`codex CLI exited ${code}: ${(err || out).slice(0, 400)}`));
    });
    child.stdin.end(prompt);
  });
  const lastMessage = existsSync(lastMessagePath) ? readFileSync(lastMessagePath, 'utf8') : '';
  const parsed = parseCodexOutput(stdout, lastMessage);
  return { ...parsed, ms: Date.now() - started };
}

export async function callCodexCli({
  model,
  content,
  reasoningEffort = 'low',
  timeoutMs = 120000,
  retries = 3,
}) {
  const workDir = mkdtempSync(join(tmpdir(), 'pxpipe-codex-eval-'));
  try {
    const textParts = [];
    const imagePaths = [];
    for (const part of content) {
      if (part.type === 'input_text') {
        textParts.push(part.text);
      } else if (part.type === 'input_image' && typeof part.image_url === 'string') {
        const match = /^data:([^;]+);base64,(.+)$/.exec(part.image_url);
        if (!match) throw new Error('Codex eval requires base64 data images');
        const ext = match[1].includes('jpeg') || match[1].includes('jpg') ? 'jpg'
          : match[1].includes('webp') ? 'webp' : 'png';
        const imgPath = join(workDir, `eval-img-${imagePaths.length + 1}.${ext}`);
        writeFileSync(imgPath, Buffer.from(match[2], 'base64'));
        imagePaths.push(imgPath);
      } else {
        throw new Error(`unsupported Codex eval content part: ${part.type}`);
      }
    }
    const prompt = [
      'Answer directly from the provided prompt and attached images without running tools or shell commands.',
      ...textParts,
    ].join('\n\n');
    const lastMessagePath = join(workDir, 'last-message.txt');
    const effectiveTimeoutMs = Math.max(timeoutMs, Number(process.env.CODEX_TIMEOUT_MS || 300000));
    const args = buildCodexArgs({ model, reasoningEffort, workDir, lastMessagePath, imagePaths });
    const codexBin = resolveCodexBin();
    const env = buildCodexEnv(process.env);

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await runCodexOnce({
          codexBin,
          args,
          prompt,
          cwd: workDir,
          env,
          timeoutMs: effectiveTimeoutMs,
          lastMessagePath,
        });
      } catch (err) {
        const msg = String(err?.message || err);
        const transient = /429|500|502|503|504|ECONNRESET|ETIMEDOUT|timed out|overloaded|try again/i.test(msg);
        if (transient && attempt < retries) {
          const waitMs = 5000 * Math.pow(1.6, attempt);
          console.warn(
            `[retry] codex CLI (${msg.slice(0, 80)}...), retrying in ${(waitMs / 1000).toFixed(1)}s (attempt ${attempt + 1}/${retries})`,
          );
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }
        throw err;
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
