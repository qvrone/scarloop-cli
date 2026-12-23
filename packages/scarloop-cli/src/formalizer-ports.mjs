// Model adapters for slice 2 (`scarloop procedure` and the `/steps` none hook).
//
// Owner rules in force:
//   - F and the Task v1 typer run on the person's own Claude over ACP (`acp:claude`, model-only, no tools) by default, or,
//     when the person names one, on a model reached through Antigravity (`scarloop acp run antigravity --model <id>`).
//   - Reviewer defaults to the local Qwen (`llama-server` on 127.0.0.1:8091), or Antigravity through
//     `scarloop acp run antigravity [--model <id>]`, or null ONLY when the person explicitly sets `--single-family`.
//   - Never reads a model key, never imports or calls Scarloop's own cloud providers.
//   - Every ACP call appends a usage record to `<scarloopHome>/data/steps/usage.jsonl`.
import { spawn as nodeSpawn } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACP_AGENTS, ACP_MODEL_ID, onPath } from './acp-client.mjs';
import { MAX_TASK_CHARS } from './acp-command.mjs';
import { settingsStore } from './compact.mjs';
import { AcpNotReady, makeModelProvider } from './providers.mjs';

export const DEFAULT_QWEN_URL = 'http://127.0.0.1:8091';
export const DEFAULT_QWEN_GGUF_NAME = 'qwen-4b.gguf';
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
export const DEFAULT_QWEN_READY_TIMEOUT_MS = 30_000;

export const NO_CLAUDE_PROCEDURE = 'scarloop procedure needs your own Claude (acp:claude): install Claude Code\'s ACP adapter (claude-agent-acp) and sign in to Claude Code, then run it again. '
  + 'Nothing ran, and no other model was tried.';

export const NO_SECOND_FAMILY_TEXT = 'no second family is reachable: start the local model with scarloop procedure qwen start, or add --single-family to accept tests written by the same author (it stays a trial and never a default)';

export class FormalizerPortError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FormalizerPortError';
    this.code = code;
  }
}

export function qwenUrlOf(env = process.env) {
  const raw = String(env?.SCARLOOP_QWEN_URL ?? '').trim() || DEFAULT_QWEN_URL;
  return raw.replace(/\/+$/, '');
}

export function qwenGgufOf(env = process.env, homeDir = homedir()) {
  const raw = String(env?.SCARLOOP_QWEN_GGUF ?? '').trim();
  return raw || join(homeDir, 'Downloads', DEFAULT_QWEN_GGUF_NAME);
}

function findBalancedJsonObject(body) {
  for (let start = body.indexOf('{'); start >= 0; start = body.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < body.length; i++) {
      const ch = body[i];
      if (inStr) {
        if (esc) { esc = false; }
        else if (ch === '\\') { esc = true; }
        else if (ch === '"') { inStr = false; }
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const v = JSON.parse(body.slice(start, i + 1));
            if (v && typeof v === 'object' && !Array.isArray(v)) return v;
          } catch { /* keep searching */ }
          break;
        }
      }
    }
  }
  return null;
}

/** Extract a JSON object from raw model text (whole text, fenced block, or {...} span), or null. */
export function extractJsonObject(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const candidates = [];
  for (const m of t.matchAll(/```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g)) {
    candidates.push(m[1].trim());
  }
  candidates.push(t);
  for (const body of candidates) {
    if (!body) continue;
    try {
      const v = JSON.parse(body);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* try span */ }
    const a = body.indexOf('{');
    const b = body.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try {
        const v = JSON.parse(body.slice(a, b + 1));
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      } catch { /* try balanced object scan */ }
    }
    const found = findBalancedJsonObject(body);
    if (found) return found;
  }
  return null;
}

function appendUsage(scarloopHome, entry) {
  if (!scarloopHome) return;
  try {
    const dir = join(scarloopHome, 'data', 'steps');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, 'usage.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch { /* usage note is best effort */ }
}

export function exchangesFileOf(scarloopHome) {
  if (!scarloopHome) return null;
  return resolve(scarloopHome, 'data', 'procedures', 'exchanges.jsonl');
}

function safeIso(ms) {
  try { return new Date(ms).toISOString(); } catch { return new Date().toISOString(); }
}

function appendExchange(scarloopHome, entry) {
  if (!scarloopHome) return;
  try {
    const dir = resolve(scarloopHome, 'data', 'procedures');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'exchanges.jsonl');
    appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
  } catch { /* exchange log is best effort */ }
}

function withExchangeLog(port, { deps = {}, purpose }) {
  if (!port) return port;
  const clock = typeof deps?.now === 'function' ? deps.now : () => Date.now();
  return {
    ...port,
    async call(req) {
      const started = clock();
      const system = String(req?.system ?? '');
      const user = String(req?.user ?? '');
      const maxTokens = Number(req?.maxTokens) || 2048;
      const provider = port.provider ?? null;
      try {
        const reply = await port.call(req);
        const ended = clock();
        appendExchange(deps.scarloopHome, {
          v: 1,
          at: safeIso(ended),
          purpose,
          provider,
          system,
          user,
          maxTokens,
          reply: typeof reply === 'string' ? reply : String(reply ?? ''),
          ms: Math.max(0, ended - started),
        });
        return reply;
      } catch (err) {
        const ended = clock();
        appendExchange(deps.scarloopHome, {
          v: 1,
          at: safeIso(ended),
          purpose,
          provider,
          system,
          user,
          maxTokens,
          error: String(err?.message ?? err),
          ms: Math.max(0, ended - started),
        });
        throw err;
      }
    },
  };
}

function combinedSignal(timeoutMs, signal) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  timer.unref?.();
  const sig = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal;
  return { sig, clear: () => clearTimeout(timer) };
}

/**
 * A ModelPort over `acp:claude` (model-only, toolChoice none, temperature 0).
 * Refuses any provider whose name is not `'acp'`. Logs every call to `data/steps/usage.jsonl`.
 */
export async function claudePort({ deps = {}, provider = null, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal = null, purpose = 'formalizer' } = {}) {
  let p = provider;
  if (!p) {
    const make = deps.makeAcpProvider ?? makeModelProvider;
    const settings = deps.scarloopHome ? settingsStore(deps.scarloopHome).load() : {};
    try {
      const runtime = deps.makeAcpProvider ? null : await (deps.loadRuntime ?? (() => import('../dist/runtime.mjs')))();
      p = await make({ runtime, keys: null, settings, model: 'acp:claude', env: deps.env ?? process.env });
    } catch (e) {
      if (e instanceof AcpNotReady || /ACP|acp/.test(String(e?.message))) {
        throw new FormalizerPortError('no_claude', NO_CLAUDE_PROCEDURE);
      }
      throw e;
    }
  }
  if (p?.name !== 'acp') throw new FormalizerPortError('no_claude', NO_CLAUDE_PROCEDURE);

  return {
    provider: 'acp:claude',
    async call(req) {
      const { sig, clear } = combinedSignal(timeoutMs, signal);
      let ok = false;
      let model = null;
      let usage = { totalTokens: 0, source: 'not_reported' };
      try {
        const r = await p.chat({
          messages: [
            { role: 'system', content: String(req?.system ?? '') },
            { role: 'user', content: String(req?.user ?? '') },
          ],
          toolChoice: 'none',
          maxTokens: Number(req?.maxTokens) || 2048,
          temperature: 0,
          reasoningEffort: null,
          signal: sig,
        });
        if (r?.model) model = r.model;
        // The agent's own count (usageOf in providers.mjs), or not_reported; never an estimate.
        if (r?.usage?.source && r.usage.source !== 'not_reported') usage = { ...r.usage };
        if (r?.toolCalls?.length) {
          throw new FormalizerPortError('claude_tool_call', 'the model answered with a tool call instead of text');
        }
        ok = true;
        return typeof r?.content === 'string' ? r.content : '';
      } finally {
        clear();
        appendUsage(deps.scarloopHome, {
          at: new Date(deps.now ? deps.now() : Date.now()).toISOString(),
          purpose,
          provider: 'acp:claude',
          model,
          calls: 1,
          chars: String(req?.user ?? '').length,
          usage,
          sessions: p?.acp?.stats?.().sessions ?? null,
          ok,
        });
      }
    },
  };
}

/** Check GET /health on the local llama-server. Returns true only on HTTP 2xx. */
export async function checkQwenHealth({ url = null, env = process.env, fetch: fetchFn = globalThis.fetch, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
  const base = (url ?? qwenUrlOf(env)).replace(/\/+$/, '');
  const { sig, clear } = combinedSignal(timeoutMs, null);
  try {
    const res = await fetchFn(base + '/health', { method: 'GET', signal: sig });
    return Boolean(res && res.ok);
  } catch {
    return false;
  } finally {
    clear();
  }
}

/**
 * A ModelPort over the local llama-server (`127.0.0.1:8091` by default).
 * Sends chat_template_kwargs: { enable_thinking: false }, temperature 0, no logprobs.
 */
export function qwenPort({ url = null, env = process.env, fetch: fetchFn = globalThis.fetch, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal = null } = {}) {
  const base = (url ?? qwenUrlOf(env)).replace(/\/+$/, '');
  return {
    provider: 'local-qwen',
    url: base,
    health: () => checkQwenHealth({ url: base, env, fetch: fetchFn }),
    async call(req) {
      const { sig, clear } = combinedSignal(timeoutMs, signal);
      let res;
      try {
        res = await fetchFn(base + '/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'qwen',
            messages: [
              { role: 'system', content: String(req?.system ?? '') },
              { role: 'user', content: String(req?.user ?? '') },
            ],
            temperature: 0,
            max_tokens: Number(req?.maxTokens) || 2048,
            chat_template_kwargs: { enable_thinking: false },
          }),
          signal: sig,
        });
      } catch (e) {
        clear();
        const reason = e?.name === 'AbortError' ? 'timed out' : 'is not running';
        throw new FormalizerPortError('qwen_not_running', 'the local model on ' + base + ' ' + reason + ': start it with scarloop procedure qwen start');
      } finally {
        clear();
      }
      if (!res || !res.ok) {
        throw new FormalizerPortError('qwen_not_running', 'the local model on ' + base + ' answered status ' + (res?.status ?? 0) + ': check it with scarloop procedure qwen status');
      }
      let body;
      try { body = await res.json(); } catch {
        throw new FormalizerPortError('qwen_bad_reply', 'the local model on ' + base + ' returned unreadable JSON');
      }
      const text = body?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') {
        throw new FormalizerPortError('qwen_bad_reply', 'the local model on ' + base + ' returned no message text');
      }
      return text;
    },
  };
}

/**
 * Start-on-demand control for the local llama-server (`scarloop procedure qwen start|stop|status`).
 * Writes `<scarloopHome>/data/qwen/server.pid`; `stop` stops ONLY a server that Scarloop started.
 */
export function qwenControl({
  scarloopHome,
  env = process.env,
  homeDir = homedir(),
  fetch: fetchFn = globalThis.fetch,
  spawn: spawnFn = nodeSpawn,
  kill: killFn = process.kill,
  sleep: sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  exists: existsFn = existsSync,
  now = () => Date.now(),
  readyTimeoutMs = DEFAULT_QWEN_READY_TIMEOUT_MS,
} = {}) {
  const url = qwenUrlOf(env);
  const gguf = qwenGgufOf(env, homeDir);
  const dir = join(scarloopHome, 'data', 'qwen');
  const pidFile = join(dir, 'server.pid');
  const logFile = join(dir, 'server.log');

  const readPid = () => {
    try {
      const parsed = JSON.parse(readFileSync(pidFile, 'utf8'));
      if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) return parsed;
    } catch { /* absent or corrupt */ }
    return null;
  };
  const isAlive = (pid) => {
    try { killFn(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
  };
  const removePid = () => { try { unlinkSync(pidFile); } catch { /* gone */ } };

  return {
    url,
    gguf,
    pidFile,
    logFile,

    async status() {
      const running = await checkQwenHealth({ url, env, fetch: fetchFn });
      const rec = readPid();
      const owned = Boolean(rec && rec.startedBy === 'scarloop' && isAlive(rec.pid));
      return {
        running,
        owned,
        pid: owned ? rec.pid : null,
        url,
        gguf,
      };
    },

    async start() {
      if (await checkQwenHealth({ url, env, fetch: fetchFn })) {
        const rec = readPid();
        return {
          ok: true,
          started: false,
          alreadyRunning: true,
          pid: rec?.pid ?? null,
          url,
          text: 'the local model is already running on ' + url,
        };
      }
      if (!existsFn(gguf)) {
        return {
          ok: false,
          started: false,
          alreadyRunning: false,
          pid: null,
          url,
          text: 'local model file not found: ' + gguf + ' (set SCARLOOP_QWEN_GGUF to its path)',
        };
      }
      let host = '127.0.0.1';
      let port = '8091';
      try {
        const u = new URL(url);
        if (u.hostname) host = u.hostname;
        if (u.port) port = u.port;
      } catch { /* defaults */ }

      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { chmodSync(dir, 0o700); } catch { /* best effort */ }
      const fd = openSync(logFile, 'w', 0o600);
      let child;
      let exited = false;
      let spawnErr = null;
      try {
        chmodSync(logFile, 0o600);
        const args = ['-m', gguf, '--host', host, '--port', port, '-c', '8192', '-ngl', '99', '--alias', 'qwen'];
        child = spawnFn('llama-server', args, { detached: true, stdio: ['ignore', fd, fd], env });
        child.once?.('error', (e) => { spawnErr = e; exited = true; });
        child.once?.('exit', () => { exited = true; });
        child.unref?.();
      } finally {
        closeSync(fd);
      }
      if (!child || !Number.isInteger(child.pid) || child.pid <= 0) {
        return {
          ok: false,
          started: false,
          alreadyRunning: false,
          pid: null,
          url,
          text: 'could not start llama-server' + (spawnErr ? ': ' + spawnErr.message : '') + ' (install llama.cpp so llama-server is on PATH)',
        };
      }
      writeFileSync(pidFile, JSON.stringify({ pid: child.pid, url, gguf, startedBy: 'scarloop', startedAt: new Date(now()).toISOString() }) + '\n', { mode: 0o600 });
      try { chmodSync(pidFile, 0o600); } catch { /* best effort */ }

      const deadline = now() + readyTimeoutMs;
      while (now() < deadline) {
        if (exited) break;
        if (await checkQwenHealth({ url, env, fetch: fetchFn })) {
          return {
            ok: true,
            started: true,
            alreadyRunning: false,
            pid: child.pid,
            url,
            text: 'local model started on ' + url + ' (process ' + child.pid + ')',
          };
        }
        await sleepFn(200);
      }
      removePid();
      if (!exited) { try { killFn(child.pid, 'SIGTERM'); } catch { /* gone */ } }
      return {
        ok: false,
        started: false,
        alreadyRunning: false,
        pid: null,
        url,
        text: 'the local model did not answer on ' + url + (spawnErr ? ': ' + spawnErr.message : ' (check ' + logFile + ')'),
      };
    },

    async stop() {
      const rec = readPid();
      const owned = Boolean(rec && Number.isInteger(rec.pid) && rec.pid > 0 && rec.startedBy === 'scarloop');
      if (!owned) {
        const healthy = await checkQwenHealth({ url, env, fetch: fetchFn });
        return {
          ok: false,
          stopped: false,
          pid: null,
          text: healthy
            ? 'the local model on ' + url + ' was not started by Scarloop, so Scarloop will not stop it'
            : 'no local model started by Scarloop is running',
        };
      }
      if (rec?.pid && !isAlive(rec.pid)) {
        removePid();
        return {
          ok: true,
          stopped: false,
          pid: rec.pid,
          text: 'the local model Scarloop started (process ' + rec.pid + ') had already exited; removed its pid file',
        };
      }
      if (rec?.pid) {
        try { killFn(rec.pid, 'SIGTERM'); } catch (e) { if (e?.code !== 'ESRCH') throw e; }
      }
      removePid();
      return {
        ok: true,
        stopped: true,
        pid: rec?.pid ?? null,
        text: 'local model stopped' + (rec?.pid ? ' (process ' + rec.pid + ')' : ''),
      };
    },
  };
}

function insideHome(dir, homeDir) {
  try {
    const realDir = realpathSync(resolve(dir));
    const realHome = realpathSync(resolve(homeDir));
    const rel = relative(realHome, realDir);
    return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel));
  } catch {
    return false;
  }
}

function defaultRunCli(argv, env) {
  const bin = fileURLToPath(new URL('../bin/scarloop.mjs', import.meta.url));
  return new Promise((resolvePromise, reject) => {
    const child = nodeSpawn(process.execPath, [bin, ...argv], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
}

// Lines printed by src/acp-command.mjs that are NOT the agent's reply text:
// - stderr receives streamed `acp` text chunks interleaved with step event lines (`  <tool> <STATE>...`) and `cancelling…`;
// - stdout receives the end-of-run summary (`finished (...)`, `files changed: ...`, `restore point: ...`, etc.).
const ACP_STEP_LINE = /^  [a-zA-Z][a-zA-Z0-9._:/-]* (?:(?:VERIFIED|DENIED|UNCERTAIN|FAILED|ALLOWED|REFUSED|NO_EFFECTS|BLOCKED|ERROR)(?: by [^\s@]+@\S+)?|[A-Z][A-Z0-9_]+ by [^\s@]+@\S+)(?:  .*)?$/;
const ACP_CANCEL_LINE = /^cancelling…$/;
const ACP_SUMMARY_HEAD = /^(?:(?:finished|cancelled) \(.+|ended: .+\(.+|restore point: \S+|to put them back: scarloop undo \S+|done without asking \(no rule decided these\): \d+)$/;

function stripAcpEvents(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .split('\n')
    .filter((rawLine) => {
      const l = rawLine.replace(/\r$/, '');
      return !ACP_STEP_LINE.test(l) && !ACP_CANCEL_LINE.test(l);
    })
    .join('\n');
}

function stripAcpSummary(text) {
  if (typeof text !== 'string' || !text) return '';
  const out = [];
  let inFiles = false;
  for (const rawLine of text.split('\n')) {
    const l = rawLine.replace(/\r$/, '');
    if (inFiles) {
      if (l.startsWith('  ')) continue;
      inFiles = false;
    }
    if (l === 'files changed:') { inFiles = true; continue; }
    if (l === 'files changed: none') continue;
    if (ACP_SUMMARY_HEAD.test(l)) continue;
    if (ACP_STEP_LINE.test(l) || ACP_CANCEL_LINE.test(l)) continue;
    out.push(rawLine);
  }
  return out.join('\n');
}

function emptyStreamsNote(res) {
  if (typeof res === 'string') return res.trim() ? '' : ' (output was empty)';
  if (!res || typeof res !== 'object') return ' (stdout and stderr were empty)';
  if (typeof res.text === 'string' && res.stdout === undefined && res.stderr === undefined) {
    return res.text.trim() ? '' : ' (output was empty)';
  }
  const outEmpty = !String(res.stdout ?? '').trim();
  const errEmpty = !String(res.stderr ?? '').trim();
  if (outEmpty && errEmpty) return ' (stdout and stderr were empty)';
  if (errEmpty) return ' (stderr was empty)';
  if (outEmpty) return ' (stdout was empty)';
  return ' (neither stdout nor stderr was empty)';
}

/** The provider name of a model reached through Antigravity (the verifier's family table reads the model from it). */
export const ANTIGRAVITY_PROVIDER = 'acp:antigravity';
export const antigravityProviderOf = (model) => (model ? ANTIGRAVITY_PROVIDER + ':' + model : ANTIGRAVITY_PROVIDER);

/**
 * A ModelPort that runs `scarloop acp run antigravity [--model <id>] --auto --folder <scratch folder under home> "<prompt>"`
 * through an injectable `run(argv)` and returns the JSON object text from its reply streams.
 * model: an Antigravity model id (null = Antigravity's own default; provider stays the bare `acp:antigravity`).
 * purpose: formalizer, typer or reviewer (written in usage.jsonl).
 * A prompt over `scarloop acp run`'s task limit is refused here, never cut.
 */
export function antigravityPort({ deps = {}, run = null, folder = null, homeDir = null, model = null, purpose = 'reviewer' } = {}) {
  const home = homeDir ?? deps.homeDir ?? homedir();
  const pickScratch = () => {
    if (folder) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      return folder;
    }
    const candidate = deps.scarloopHome ? join(deps.scarloopHome, 'data', 'procedures', 'scratch') : null;
    if (candidate) {
      mkdirSync(candidate, { recursive: true, mode: 0o700 });
      if (insideHome(candidate, home)) return candidate;
    }
    const underHome = join(home, '.scarloop', 'data', 'procedures', 'scratch');
    mkdirSync(underHome, { recursive: true, mode: 0o700 });
    return underHome;
  };
  const runner = run ?? deps.runCli ?? ((argv) => defaultRunCli(argv, deps.env ?? process.env));

  const provider = antigravityProviderOf(model);
  return {
    provider,
    model: model ?? null,
    async call(req) {
      const prompt = [
        String(req?.system ?? '').trim(),
        String(req?.user ?? '').trim(),
        'Answer with the JSON object only. Do not run tools or write files.',
      ].filter(Boolean).join('\n\n');
      if (prompt.length > MAX_TASK_CHARS) {
        throw new FormalizerPortError('prompt_too_long', 'the ' + purpose + ' prompt for Antigravity is ' + prompt.length + ' characters, over the ' + MAX_TASK_CHARS
          + ' that scarloop acp run accepts; it was not sent and not cut');
      }
      const scratch = pickScratch();
      const argv = model ? ['acp', 'run', 'antigravity', '--model', model, '--auto', '--folder', scratch, prompt] : ['acp', 'run', 'antigravity', '--auto', '--folder', scratch, prompt];
      let ok = false;
      let res;
      try {
        res = await runner(argv);
        if (res && typeof res === 'object' && typeof res.code === 'number' && res.code !== 0) {
          const detail = String(res.stderr || res.stdout || '').trim().slice(0, 200);
          throw new FormalizerPortError('antigravity_failed', 'antigravity ' + purpose + ' failed (exit ' + res.code + ')' + (detail ? ': ' + detail : ''));
        }
        const streams = typeof res === 'string' ? [res] : [res?.text, stripAcpEvents(res?.stderr), stripAcpSummary(res?.stdout)];
        let parsed = null;
        for (const s of streams) {
          parsed = extractJsonObject(s);
          if (parsed) break;
        }
        if (!parsed) {
          throw new FormalizerPortError('antigravity_no_json', 'antigravity ' + purpose + ' returned no JSON object' + emptyStreamsNote(res));
        }
        ok = true;
        return JSON.stringify(parsed);
      } finally {
        appendUsage(deps.scarloopHome, {
          at: new Date(deps.now ? deps.now() : Date.now()).toISOString(),
          purpose,
          provider,
          model: model ?? 'antigravity',
          calls: 1,
          chars: prompt.length,
          usage: { totalTokens: 0, source: 'not_reported' },
          sessions: 1,
          ok,
        });
      }
    },
  };
}

/**
 * One model choice for `--formalizer`, `--typer` or `--reviewer`: `antigravity:<model id>` names a model reached through
 * Antigravity. The id must have the model-id shape and be on the Antigravity menu (ACP_AGENTS.antigravity.models); the
 * agent's own live list still decides when the run opens. Returns `{ model }`, or `{ error }`, or null when `value` is not
 * of the `antigravity:` form at all.
 */
export function antigravityChoiceOf(value) {
  if (typeof value !== 'string' || !value.startsWith('antigravity:')) return null;
  const model = value.slice('antigravity:'.length);
  if (!ACP_MODEL_ID.test(model)) return { error: 'not a model id: "' + model.slice(0, 60) + '"' };
  const menu = ACP_AGENTS.antigravity.models ?? [];
  if (!menu.includes(model)) return { error: 'Antigravity offers no model "' + model + '" (it offers: ' + menu.join(', ') + ')' };
  return { model };
}

/** The provider name a choice runs under (`acp:claude`, `local-qwen`, `acp:antigravity` or `acp:antigravity:<model>`). */
export function providerOfChoice(choice) {
  if (choice === 'acp:claude') return 'acp:claude';
  if (choice === 'qwen') return 'local-qwen';
  if (choice === 'antigravity') return ANTIGRAVITY_PROVIDER;
  const ag = antigravityChoiceOf(choice);
  return ag && ag.model ? antigravityProviderOf(ag.model) : null;
}

/** A writer port (F or the typer): the person's own Claude, or an Antigravity model. */
async function writerPort({ deps, choice, purpose }) {
  if (choice === 'acp:claude') return claudePort({ deps, purpose });
  const ag = antigravityChoiceOf(choice);
  if (!ag) throw new FormalizerPortError('bad_' + purpose, 'unknown ' + purpose + ' "' + String(choice) + '": choose acp:claude or antigravity:<model>');
  if (ag.error) throw new FormalizerPortError('bad_' + purpose, ag.error);
  return antigravityPort({ deps, run: deps.runCli, homeDir: deps.homeDir, model: ag.model, purpose });
}

/**
 * Build the formalizer ports `{ f, reviewer, typer, note, startedQwen, stopQwen }`.
 * Owner default: F = acp:claude, typer = acp:claude, reviewer = local Qwen.
 * formalizer / typer: 'acp:claude' or 'antigravity:<model>'. A typer not given runs on F's Antigravity model when F is one
 * (no spend on the person's Claude unless asked), else on acp:claude.
 * reviewer: 'qwen', 'antigravity' (Antigravity's own default) or 'antigravity:<model>'.
 * familyOf: the verifier's own family table (from the steps bundle). With it, F and a reviewer KNOWN to be the same family
 * are refused here, before any port is built or any model is called. The verifier still refuses them on its own.
 * Single family (`reviewer: null`) happens ONLY when `singleFamily: true`.
 */
export async function buildFormalizerPorts({ deps = {}, formalizer = undefined, reviewer = undefined, typer: typerChoice = undefined, singleFamily = false, startQwen = false, familyOf = null } = {}) {
  const wantF = formalizer === undefined ? 'acp:claude' : formalizer;
  const fAg = antigravityChoiceOf(wantF);
  const wantTyper = typerChoice === undefined ? (fAg && fAg.model ? wantF : 'acp:claude') : typerChoice;
  const wantReviewer = reviewer === undefined ? 'qwen' : reviewer;

  const fFamily = typeof familyOf === 'function' ? familyOf(providerOfChoice(wantF) ?? '') : 'unknown';
  const rFamily = typeof familyOf === 'function' && !singleFamily && wantReviewer !== null ? familyOf(providerOfChoice(wantReviewer) ?? '') : 'unknown';
  if (fFamily !== 'unknown' && fFamily === rFamily) {
    throw new FormalizerPortError('same_family', 'the formalizer (' + providerOfChoice(wantF) + ') and the reviewer (' + providerOfChoice(wantReviewer) + ') are the same model family ('
      + fFamily + '), and a reviewer from the same family shares its errors: choose a reviewer from another family. Nothing ran.');
  }

  const f = withExchangeLog(await writerPort({ deps, choice: wantF, purpose: 'formalizer' }), { deps, purpose: 'formalizer' });
  const typer = withExchangeLog(await writerPort({ deps, choice: wantTyper, purpose: 'typer' }), { deps, purpose: 'typer' });

  if (singleFamily) {
    return {
      f,
      reviewer: null,
      typer,
      note: 'single-family mode: tests written by the same author (trial only, never a default)',
      startedQwen: false,
      stopQwen: async () => {},
    };
  }

  let reviewerPort = null;
  let note = null;
  let startedQwen = false;
  let stopQwen = async () => {};

  if (wantReviewer === 'qwen') {
    const fetchFn = deps.fetch ?? globalThis.fetch;
    const qp = qwenPort({ env: deps.env ?? process.env, fetch: fetchFn });
    let healthy = await qp.health();
    if (!healthy && startQwen && deps.scarloopHome) {
      const ctl = deps.qwenControl
        ? deps.qwenControl(deps)
        : qwenControl({
            scarloopHome: deps.scarloopHome,
            env: deps.env ?? process.env,
            homeDir: deps.homeDir ?? homedir(),
            fetch: fetchFn,
            spawn: deps.spawnQwen ?? nodeSpawn,
            kill: deps.killQwen ?? process.kill,
            exists: deps.qwenGgufExists ?? existsSync,
            now: deps.now ?? (() => Date.now()),
          });
      const st = await ctl.start();
      if (st.ok) {
        healthy = true;
        if (st.started) {
          startedQwen = true;
          stopQwen = async () => { await ctl.stop(); };
        }
      }
    }
    if (healthy) {
      reviewerPort = qp;
      note = 'reviewer: local Qwen on ' + qp.url;
    }
  } else if (wantReviewer === 'antigravity' || antigravityChoiceOf(wantReviewer)) {
    const rAg = antigravityChoiceOf(wantReviewer);
    if (rAg?.error) throw new FormalizerPortError('bad_reviewer', rAg.error);
    const available = deps.antigravityAvailable !== undefined
      ? Boolean(deps.antigravityAvailable)
      : (typeof deps.runCli === 'function' || onPath(ACP_AGENTS.antigravity.command, deps.env ?? process.env) !== null);
    if (available) {
      reviewerPort = antigravityPort({ deps, run: deps.runCli, homeDir: deps.homeDir, model: rAg?.model ?? null, purpose: 'reviewer' });
      note = 'reviewer: Antigravity over ACP' + (rAg?.model ? ' (' + rAg.model + ')' : '');
    }
  } else if (wantReviewer !== null) {
    throw new FormalizerPortError('bad_reviewer', 'unknown reviewer "' + String(wantReviewer) + '": choose qwen, antigravity or antigravity:<model>');
  }

  if (!reviewerPort) {
    if (!singleFamily) throw new FormalizerPortError('no_reviewer', NO_SECOND_FAMILY_TEXT);
  }

  return {
    f,
    reviewer: withExchangeLog(reviewerPort, { deps, purpose: 'reviewer' }),
    typer,
    note,
    startedQwen,
    stopQwen,
  };
}
