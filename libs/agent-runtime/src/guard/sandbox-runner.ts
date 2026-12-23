/**
 * The TypeScript side of the Rust sandbox runner (`crates/scarloop-sandbox`). It spawns the runner as a sidecar, writes
 * one JSON request on its stdin and reads one JSON result from its stdout. The runner applies the OS isolation
 * (Linux: Landlock + seccomp; macOS: sandbox-exec); this client only transports and checks the shape.
 *
 * Behind `SCARLOOP_SANDBOX_RUNNER_ENABLED`: with the flag off nothing is spawned. A sidecar that is missing, crashes,
 * hangs or prints anything but a result rejects with a `SandboxRunnerError` — never a fabricated success.
 */

import { execFile, spawn } from 'node:child_process';

export const SANDBOX_FLAG = 'SCARLOOP_SANDBOX_RUNNER_ENABLED';
export const SANDBOX_BIN_ENV = 'SCARLOOP_SANDBOX_BIN';
/** The runner's own wall-clock default; the client adds `graceMs` on top before killing it. */
export const RUNNER_WALL_MS_DEFAULT = 30_000;
export const SIDECAR_GRACE_MS = 5_000;
/** The runner caps each stream at 1 MiB, so a result is well under this. */
const RESULT_MAX_BYTES = 4 * 1024 * 1024;

export interface SandboxRequest {
  /** argv; argv[0] absolute or found on PATH=/usr/bin:/bin. */
  command: string[];
  cwd: string;
  allow_read?: string[];
  allow_write?: string[];
  /** The network grant. Default false. */
  network?: boolean;
  /** Exact canonical `<dir>/.s.PGSQL.N` sockets the command may connect to (macOS only; network stays false; Linux refuses: Landlock has no per-path connect rule). */
  unix_sockets?: string[];
  /** The child's whole environment besides PATH and HOME; the parent's is not inherited. */
  env?: Record<string, string>;
  /**
   * Deny read/write of secret files and writes under .git/ inside each allow_write root. macOS: the profile; Linux: built from Landlock
   *  allow rules (crates/scarloop-sandbox/src/linux_fence.rs), a protected name made in a clean folder is renamed aside (`fence_breach`).
   */
  protect_secrets?: boolean;
  /** Absolute paths the command may never read or write (Scarloop's own control folders), even inside a granted root. macOS and Linux (fenced). */
  deny_paths?: string[];
  /** With protect_secrets: still allow writes under .git/ (only for judged local git commands). */
  allow_git_writes?: boolean;
  /** Names (one segment each) the command may never WRITE, at any depth under every allow_write root, any letter case; reading is not touched. macOS; Linux fenced (a new name in a clean folder is renamed aside: `fence_breach`). */
  deny_write_names?: string[];
  /** Refuse making a hard link or a symbolic link (macOS: the profile; Linux: seccomp). Default off. */
  deny_links?: boolean;
  limits?: {
    wall_ms?: number;
    cpu_s?: number;
    memory_bytes?: number;
    stdout_bytes?: number;
    stderr_bytes?: number;
  };
}

export type SandboxErrorCode =
  | 'bad_request'
  | 'sandbox_unavailable'
  | 'spawn_failed'
  | 'unsupported_platform'
  /** Linux: the command broke a protected entry (made a protected name, hid a folder, changed a protected mode); see the message. `ok` is false. */
  | 'fence_breach';

export interface SandboxResult {
  ok: boolean;
  exit_code: number | null;
  signal: number | null;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
  stdout_bytes: number;
  stderr_bytes: number;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  files_changed: { created: string[]; modified: string[]; deleted: string[]; truncated: boolean };
  sandbox: { platform: string; landlock_abi: number | null; network_granted: boolean };
  error: null | { code: SandboxErrorCode; message: string };
}

export class SandboxRunnerDisabledError extends Error {
  constructor() {
    super(`the sandbox runner is off (${SANDBOX_FLAG} is not "true")`);
    this.name = 'SandboxRunnerDisabledError';
  }
}

export class SandboxRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxRunnerError';
  }
}

/**
 * On when the flag is "true", and ALSO when it is unset in development (NODE_ENV=development). An explicit value
 * other than "true" (including "false") keeps it off. Production stays off until set. The SDK CLI keeps its own
 * default, on (packages/scarloop-cli/src/sandbox.mjs).
 */
export function sandboxRunnerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[SANDBOX_FLAG];
  return v === 'true' || (v === undefined && env.NODE_ENV === 'development');
}

export interface RunSandboxedOptions {
  env?: NodeJS.ProcessEnv;
  /** Path to the runner binary; else `SCARLOOP_SANDBOX_BIN`. */
  binary?: string;
  graceMs?: number;
  /**
   * Stops the run. With a signal the runner leads its own process group, so an abort (and a timeout) kills the runner
   * AND everything it started; the call then rejects with SandboxRunnerError('aborted'). A signal that is already
   * aborted starts nothing. Without a signal nothing changes.
   */
  signal?: AbortSignal;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** The result must have the runner's shape; anything else is a sidecar fault, not a run. */
export function parseResult(raw: string): SandboxResult {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new SandboxRunnerError(`sandbox runner printed non-JSON (${raw.length} bytes)`);
  }
  if (
    !isObj(v) ||
    typeof v.ok !== 'boolean' ||
    typeof v.timed_out !== 'boolean' ||
    typeof v.stdout !== 'string' ||
    typeof v.stderr !== 'string' ||
    !isObj(v.files_changed) ||
    !isObj(v.sandbox) ||
    !(v.error === null || (isObj(v.error) && typeof v.error.code === 'string'))
  ) {
    throw new SandboxRunnerError('sandbox runner printed JSON that is not a result');
  }
  if (v.ok && v.error !== null) {
    throw new SandboxRunnerError('sandbox runner result is ok but carries an error');
  }
  return v as unknown as SandboxResult;
}

export function runSandboxed(
  request: SandboxRequest,
  options: RunSandboxedOptions = {},
): Promise<SandboxResult> {
  const env = options.env ?? process.env;
  if (!sandboxRunnerEnabled(env)) {
    return Promise.reject(new SandboxRunnerDisabledError());
  }
  const binary = options.binary ?? env[SANDBOX_BIN_ENV];
  if (!binary) {
    return Promise.reject(new SandboxRunnerError(`no sandbox runner binary (${SANDBOX_BIN_ENV} is unset)`));
  }
  const wallMs = request.limits?.wall_ms ?? RUNNER_WALL_MS_DEFAULT;
  const killAfterMs = wallMs + (options.graceMs ?? SIDECAR_GRACE_MS);
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(new SandboxRunnerError('aborted'));

  return new Promise<SandboxResult>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, result?: SandboxResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(result as SandboxResult);
    };
    // The runner gets no environment of ours: it builds the child's from the request. With a signal the runner leads
    // its own group, so killing the group reaches the sandboxed command too.
    const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], env: {}, ...(signal ? { detached: true } : {}) });
    // fix. Kill the runner and what it started, in an order that leaks nothing:
    //  1. only while the runner is OURS: `exitCode`/`signalCode` still null (a pid we have seen exit may be someone else's now; node
    //     reaps it on the event loop, so a check and a signal in the same tick cannot straddle a reap). It is checked again after the
    //     one await below.
    //  SIGSTOP the runner's group first: a stopped runner starts nothing new, and cannot wait() for its children, so
    //  their pids
    //     stay ours (zombies are never reused) while we scan.
    //  3. scan the runner's direct children (asynchronously and bounded: a slow pgrep must not block the event loop for up to 2 s),
    //     SIGSTOP each child's group (each leads its own, run.rs; the OS's setsid/setpgid deny keeps every descendant inside it),
    //     then SIGKILL the children's groups, then the runner's. A process that forks while we scan lands in a stopped group and is
    //     killed with it, never an orphan that escaped the scan. Then the children's groups are swept until empty (see below).
    // Scope: only the runner's own child groups. (A runner-printed pgid, S7a, is the cleaner long-term fix: no scan at all.)
    const alive = () => child.exitCode === null && child.signalCode === null;
    const sig = (pid: number, s: NodeJS.Signals): boolean => { try { process.kill(pid, s); return true; } catch { return false; } };
    const childrenOf = (pid: number) => new Promise<number[]>((done) => {
      try {
        execFile('pgrep', ['-P', String(pid)], { encoding: 'utf8', timeout: 2000 }, (err, out) => {
          // pgrep exits 1 for "none": an error with no output. A timeout or no pgrep: nothing found, the runner is still killed below.
          done(err ? [] : String(out).split('\n').map(Number).filter((n) => Number.isInteger(n) && n > 1));
        });
      } catch { done([]); }
    });
    const killRunner = async (): Promise<void> => {
      if (!(signal && child.pid)) { child.kill('SIGKILL'); return; }
      const pid = child.pid;
      if (alive()) {
        sig(-pid, 'SIGSTOP') || sig(pid, 'SIGSTOP');
        const kids = await childrenOf(pid);
        if (alive()) {
          for (const k of kids) sig(-k, 'SIGSTOP') || sig(k, 'SIGSTOP');
          for (const k of kids) sig(-k, 'SIGKILL') || sig(k, 'SIGKILL');
          sig(-pid, 'SIGKILL') || sig(pid, 'SIGKILL');
          // A process that was inside fork() when the group was signalled joins the group AFTER the signal went round (macOS has
          // no recheck at fork; found by the many-aborts leak check, which leaked one `sleep` in about half its runs): sweep the
          // children's groups again until each is empty (kill(-g, 0) fails) or the bound (25 x 10 ms) is reached.
          let groups = kids;
          for (let i = 0; i < 25 && groups.length > 0; i += 1) {
            await new Promise<void>((r) => setTimeout(r, 10));
            groups = groups.filter((g) => sig(-g, 'SIGKILL'));
          }
        }
      }
      // A descendant holding the runner's pipes open must not keep this process alive after we have given up.
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
    };
    let killing = false;
    const killThen = (err: Error) => { if (killing) return; killing = true; killRunner().then(() => finish(err), () => finish(err)); };
    const onAbort = () => killThen(new SandboxRunnerError('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      killThen(new SandboxRunnerError(`sandbox runner did not answer within ${killAfterMs} ms`));
    }, killAfterMs);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (b: Buffer) => {
      size += b.length;
      if (size > RESULT_MAX_BYTES) {
        killThen(new SandboxRunnerError('sandbox runner result exceeded the size cap'));
        return;
      }
      chunks.push(b);
    });
    child.stderr.resume();
    child.on('error', (e) => finish(new SandboxRunnerError(`sandbox runner failed to start: ${e.message}`)));
    child.on('close', (code, signal) => {
      if (killing) return; // killThen finishes with the reason (aborted, timeout, size cap) once the groups are swept
      if (code !== 0) {
        finish(new SandboxRunnerError(`sandbox runner exited ${code ?? signal}`));
        return;
      }
      try {
        finish(null, parseResult(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        finish(e as Error);
      }
    });
    child.stdin.on('error', () => {
      /* a runner that dies before reading is reported by 'close' */
    });
    child.stdin.end(JSON.stringify(request));
  });
}
