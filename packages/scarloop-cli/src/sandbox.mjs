// The SDK's client for the Rust sandbox runner (crates/scarloop-sandbox). Same protocol as
// libs/agent-runtime/src/guard/sandbox-runner.ts (one JSON request on the runner's stdin, one JSON result on its
// stdout); this copy exists because the CLI ships as a standalone package with no build step. A spec in
// libs/agent-runtime runs both clients against the same runners so they cannot drift.
//
// Rule RS5-SANDBOX-ROUTE-1: a local command runs only through the runner. A runner that is missing,
// crashes, hangs or prints anything but a result rejects with a SandboxRunnerError; the caller then
// treats the command as NOT run. There is no code path that executes the argv itself.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeMode, resolveNative, RUNNER_FILE } from './native.mjs';

export const SANDBOX_FLAG = 'SCARLOOP_SANDBOX_RUNNER_ENABLED';
export const SANDBOX_BIN_ENV = 'SCARLOOP_SANDBOX_BIN';
export const SANDBOX_ROUTE = Object.freeze({ id: 'RS5-SANDBOX-ROUTE-1', version: 1 });
export const RUNNER_WALL_MS_DEFAULT = 30_000;
export const SIDECAR_GRACE_MS = 5_000;
const RESULT_MAX_BYTES = 4 * 1024 * 1024;

export class SandboxRunnerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SandboxRunnerError';
  }
}

// In the SDK CLI the runner is ON unless the flag is the exact string "false" (the library side,
// guard/sandbox-runner.ts, keeps its own default). A value that is neither "true" nor "false" is
// treated as on: an unrecognised value must not switch a safety control off.
export const sandboxEnabled = (env) => env[SANDBOX_FLAG] !== 'false';

// The exact limit is "NOT protected" in crates/scarloop-sandbox/src/linux_fence.rs. macOS denies by name when a file is
// opened and does not have it.
export const LINUX_SECRET_WARNING = 'On Linux, while a sandboxed command runs, it can read a secret file that another program creates in a folder the command may write to, until that run ends. Do not create or download keys in the project while a command runs.';
export const secretWarningFor = (platform) => (platform === 'linux' ? LINUX_SECRET_WARNING : null);

/** The warning for the first session on Linux that has a runner to run commands with, then null (the settings file remembers). */
export function firstSecretWarning({ platform, runner, settings }) {
  const warning = secretWarningFor(platform);
  if (!warning || !runner || settings.load().linuxSecretWarningSeen === true) return null;
  try { settings.save({ linuxSecretWarningSeen: true }); } catch { /* not saved: said again next time */ }
  return warning;
}

// Where the runner binary is, by where this CLI runs from (src/native.mjs nativeMode):
// - an installed version (it holds native.json): ONLY its own bin/scarloop-sandbox, checked against native.json; an
//   override variable or a copy anywhere else is never used (null = no runner, with runnerWhy saying why);
// - a checkout ("dev"): SCARLOOP_SANDBOX_BIN, then <home>/bin, then the crate's and the workspace's target/ builds;
// - anything else: SCARLOOP_SANDBOX_BIN, then <home>/bin, nothing repo-relative.
export function locateRunner(env, scarloopHome, exists = existsSync) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const mode = nativeMode(root);
  if (mode === 'installed') {
    const r = resolveNative(root, RUNNER_FILE, env);
    return r.ok ? r.path : null;
  }
  if (env[SANDBOX_BIN_ENV]) return env[SANDBOX_BIN_ENV];
  const installed = join(scarloopHome, 'bin', 'scarloop-sandbox');
  if (exists(installed)) return installed;
  if (mode !== 'dev') return null;
  // The crate's own target/, then the Cargo workspace's target/ at the repo root (where `cargo build` puts it).
  const crate = fileURLToPath(new URL('../../../crates/scarloop-sandbox/target/', import.meta.url));
  const workspace = fileURLToPath(new URL('../../../target/', import.meta.url));
  for (const [base, profile] of [[crate, 'release'], [crate, 'debug'], [workspace, 'release'], [workspace, 'debug']]) {
    const built = join(base, profile, 'scarloop-sandbox');
    if (exists(built)) return built;
  }
  return null;
}

/** null when locateRunner finds a runner, else why it does not (for the doctor). */
export function runnerWhy(env, scarloopHome) {
  if (locateRunner(env, scarloopHome)) return null;
  const root = fileURLToPath(new URL('..', import.meta.url));
  if (nativeMode(root) === 'installed') return resolveNative(root, RUNNER_FILE, env).why;
  return `no sandbox runner (set ${SANDBOX_BIN_ENV} or build crates/scarloop-sandbox: cargo build --release --locked -p scarloop-sandbox)`;
}

const isObj = (v) => typeof v === 'object' && v !== null;

// The result must have the runner's shape; anything else is a sidecar fault, not a run.
export function parseResult(raw) {
  let v;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new SandboxRunnerError(`sandbox runner printed non-JSON (${raw.length} bytes)`);
  }
  if (
    !isObj(v) || typeof v.ok !== 'boolean' || typeof v.timed_out !== 'boolean' || typeof v.stdout !== 'string'
    || typeof v.stderr !== 'string' || !isObj(v.files_changed) || !isObj(v.sandbox)
    || !(v.error === null || (isObj(v.error) && typeof v.error.code === 'string'))
  ) {
    throw new SandboxRunnerError('sandbox runner printed JSON that is not a result');
  }
  if (v.ok && v.error !== null) throw new SandboxRunnerError('sandbox runner result is ok but carries an error');
  return v;
}

// request: the runner's JSON request. options: {binary, graceMs, signal}. Resolves with the runner's result (which may
// itself carry `error`); rejects with SandboxRunnerError when there is no usable result. `signal` (an AbortSignal,
// optional) stops the run: on abort the runner's whole process group is killed and the call rejects with
// SandboxRunnerError('aborted'). A signal already aborted rejects at once and starts nothing.
export function runInSandbox(request, { binary, graceMs = SIDECAR_GRACE_MS, signal = null } = {}) {
  if (signal?.aborted) return Promise.reject(new SandboxRunnerError('aborted'));
  if (!binary) return Promise.reject(new SandboxRunnerError(`no sandbox runner binary (set ${SANDBOX_BIN_ENV} or build crates/scarloop-sandbox)`));
  const wallMs = request.limits?.wall_ms ?? RUNNER_WALL_MS_DEFAULT;
  const killAfterMs = wallMs + graceMs;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let onAbort = null;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(result);
    };
    // The runner gets no environment of ours: it builds the child's from the request.
    // detached: the runner leads its own process group, so a kill reaches the sandboxed command too.
    const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], env: {}, detached: true });
    // Kill the runner's whole group and let go of its pipes: a surviving descendant holding the
    // runner's stdout/stderr open must not keep this process alive after we have given up.
    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    };
    timer = setTimeout(() => {
      killGroup();
      finish(new SandboxRunnerError(`sandbox runner did not answer within ${killAfterMs} ms`));
    }, killAfterMs);
    if (signal) {
      onAbort = () => {
        killGroup();
        finish(new SandboxRunnerError('aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const chunks = [];
    let size = 0;
    child.stdout.on('data', (b) => {
      size += b.length;
      if (size > RESULT_MAX_BYTES) {
        killGroup();
        finish(new SandboxRunnerError('sandbox runner result exceeded the size cap'));
        return;
      }
      chunks.push(b);
    });
    child.stderr.resume();
    child.on('error', (e) => finish(new SandboxRunnerError(`sandbox runner failed to start: ${e.message}`)));
    child.on('close', (code, signal) => {
      if (code !== 0) {
        finish(new SandboxRunnerError(`sandbox runner exited ${code ?? signal}`));
        return;
      }
      try {
        finish(null, parseResult(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        finish(e);
      }
    });
    child.stdin.on('error', () => { /* a runner that dies before reading is reported by 'close' */ });
    child.stdin.end(JSON.stringify(request));
  });
}
