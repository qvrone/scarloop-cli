/**
 * GD-4 attempt 6: runs one outbound scan on a worker thread, so a large change set or body does not hold the API's
 * event loop. One worker, lazily started; jobs run one at a time, in order. A job over its time cap, a worker that
 * errors or exits, or a worker that cannot start, gives `failed()`: a refusal, never an empty pass.
 *
 * This module does not import outbound.ts (the worker does), so there is no cycle.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread } from 'node:worker_threads';

import { logSafeError } from './log-safe.js';

// Source mode (`.ts`): Node 22 strips and transforms the library's TypeScript, and the
// hook maps its `./x.js` specifiers to `./x.ts`. Compiled mode (`.js`) needs neither.
const TS_EXEC_ARGV = [
  '--experimental-transform-types',
  '--no-warnings=ExperimentalWarning',
  '--import',
  new URL('./ts-resolve-hook.mjs', import.meta.url).href,
];

function workerEntry(): { url: URL; execArgv: string[] } {
  const here = fileURLToPath(import.meta.url);
  if (here.endsWith('.ts')) {
    return { url: new URL('./outbound-worker.ts', import.meta.url), execArgv: TS_EXEC_ARGV };
  }
  return { url: new URL('./outbound-worker.js', import.meta.url), execArgv: [] };
}

let worker: Worker | null = null;
let chain: Promise<unknown> = Promise.resolve();
let nextId = 1;

/** One log line per minute at most. */
export const POOL_FAILURE_LOG_INTERVAL_MS = 60_000;
let refusalsSinceLog = 0;
let lastLogAt = Number.NEGATIVE_INFINITY;
let flushTimer: NodeJS.Timeout | null = null;
let lastRestartLogAt = Number.NEGATIVE_INFINITY;
/** The worker a job is running on, so an idle-failure listener can tell the two cases apart. */
let jobWorker: Worker | null = null;

function logPoolFailure(reason: string, now: number): void {
  console.error(
    `[guard] GUARD_OUTBOUND_POOL_FAILED: ${reason}; refused ${refusalsSinceLog} outbound scan(s) since the last log. ` +
      'The scan never falls back to the event loop.',
  );
  refusalsSinceLog = 0;
  lastLogAt = now;
}

/**
 * Every pool refusal is counted and goes through the same window (BAR-9 G-11.11d): a start throw,
 * an error, a mid-job exit, or a job timeout (`job timed out`). A reason is logged loudly, at most
 * once per interval. A line suppressed inside the window arms one unref'd timer that reports the
 * count when the window closes, so a storm followed by silence still reports its total (BAR-8 G-11.11).
 */
function poolFailure(reason: string): void {
  refusalsSinceLog += 1;
  const now = Date.now();
  if (now - lastLogAt >= POOL_FAILURE_LOG_INTERVAL_MS) {
    logPoolFailure(reason, now);
    return;
  }
  if (flushTimer !== null) return;
  const delay = Math.max(0, lastLogAt + POOL_FAILURE_LOG_INTERVAL_MS - now);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (refusalsSinceLog > 0) logPoolFailure('refusals after the window closed', Date.now());
  }, delay);
  flushTimer.unref();
}

/**
 * An idle pool worker that exits or errors (no job in flight) is not a refusal, so it is logged
 * as a restart, with its own window and no count (BAR-8 G-11.12).
 */
function restartLog(detail: string): void {
  const now = Date.now();
  if (now - lastRestartLogAt < POOL_FAILURE_LOG_INTERVAL_MS) return;
  console.error(`[guard] GUARD_OUTBOUND_POOL_RESTART: the idle scan worker ${detail}; a new worker starts on the next scan.`);
  lastRestartLogAt = now;
}

/** Test seam (BAR-7, BAR-8): clears the rate limiters, the count, the flush timer and the job marker. */
export function _resetPoolFailureLogForTests(): void {
  refusalsSinceLog = 0;
  lastLogAt = Number.NEGATIVE_INFINITY;
  lastRestartLogAt = Number.NEGATIVE_INFINITY;
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  jobWorker = null;
}

function start(): Worker {
  const entry = workerEntry();
  if (entry.url.protocol === 'file:' && !existsSync(fileURLToPath(entry.url))) {
    throw new Error(`outbound scan worker missing: ${entry.url.pathname}`);
  }
  const created = new Worker(entry.url, { workerData: { guardOutboundScan: true }, execArgv: entry.execArgv });
  // An idle worker must not keep the process alive (BAR-6 G-6.8).
  created.unref();
  // Idle failures (no job in flight) are logged as restarts; a failure during a job is logged by runOffLoop.
  created.on('error', (error: Error) => {
    if (worker !== created) return;
    worker = null;
    if (jobWorker !== created) restartLog(`errored (${logSafeError(error)})`);
  });
  created.on('exit', (code: number) => {
    if (worker !== created) return;
    worker = null;
    if (jobWorker !== created) restartLog(`exited (code ${code})`);
  });
  worker = created;
  return created;
}

/**
 * Run `job` on the scan worker. `failed` supplies the fail-closed result for a
 * timeout, a worker error, or a worker that exits before it replies.
 */
export function runOffLoop<T>(job: Record<string, unknown>, timeoutMs: number, failed: () => T): Promise<T> {
  const run = (): Promise<T> =>
    new Promise<T>((resolve) => {
      let settled = false;
      let current: Worker;
      try {
        current = worker ?? start();
      } catch (error) {
        poolFailure(`worker did not start (${logSafeError(error)})`);
        resolve(failed());
        return;
      }
      const id = nextId++;
      const finish = (value: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (jobWorker === current) jobWorker = null;
        current.off('message', onMessage);
        current.off('error', onError);
        current.off('exit', onExit);
        current.unref();
        resolve(value);
      };
      const onMessage = (reply: { id?: unknown; scan?: unknown }) => {
        if (reply?.id !== id) return;
        finish(reply.scan as T);
      };
      const onError = (error: Error) => {
        if (worker === current) worker = null;
        poolFailure(`worker error (${logSafeError(error)})`);
        finish(failed());
      };
      const onExit = (code: number) => {
        if (worker === current) worker = null;
        poolFailure(`worker exited (code ${code}) mid-job`);
        finish(failed());
      };
      const timer = setTimeout(() => {
        if (worker === current) worker = null;
        void current.terminate();
        // A job over its cap is a refusal: counted and windowed like every other one (BAR-9 G-11.11d).
        // The reason is fixed text, never scanned input.
        poolFailure('job timed out');
        finish(failed());
      }, timeoutMs);
      current.on('message', onMessage);
      current.on('error', onError);
      current.on('exit', onExit);
      current.ref();
      jobWorker = current;
      current.postMessage({ id, ...job });
    });
  const result = chain.then(run, run);
  chain = result.catch(() => undefined);
  return result;
}

/**
 * GD-4 attempt 6, BAR-6 §11: a startup self-check. A scan worker that cannot start (for example Node 20 rejects
 * `--experimental-transform-types` with ERR_WORKER_INVALID_EXEC_ARGV) makes every outbound scan `unscannable`, logged
 * loudly. The scan never falls back to the event loop.
 */
export const SELF_CHECK_TIMEOUT_MS = 5_000;

export interface ScanWorkerProbeOptions {
  /** Test seam: a different worker flag set (an unknown flag makes `new Worker` throw). */
  execArgv?: string[];
  /** Defaults to SELF_CHECK_TIMEOUT_MS. */
  timeoutMs?: number;
}

/**
 * `definitive` is true when the worker could not start, errored or exited before its pong:
 * that is a broken worker, and the failure is sticky. A timeout is not definitive: the main
 * thread may have been busy (a long synchronous job delays the pong past the timer), so the
 * next scan probes again.
 */
export interface ScanWorkerProbe {
  ok: boolean;
  /** Set when `ok` is false. */
  reason?: string;
  /** Set when `ok` is false: true for a worker that could not start, errored or exited. */
  definitive?: boolean;
}

/**
 * One fresh worker, not the pool's, sent one ping. Resolves `ok` only on a pong. Never rejects.
 */
export function probeScanWorker(options: ScanWorkerProbeOptions = {}): Promise<ScanWorkerProbe> {
  return new Promise<ScanWorkerProbe>((resolve) => {
    const entry = workerEntry();
    if (entry.url.protocol === 'file:' && !existsSync(fileURLToPath(entry.url))) {
      resolve({ ok: false, reason: `worker file missing: ${entry.url.pathname}`, definitive: true });
      return;
    }
    let current: Worker;
    try {
      current = new Worker(entry.url, { workerData: { guardOutboundScan: true }, execArgv: options.execArgv ?? entry.execArgv });
    } catch (error) {
      resolve({ ok: false, reason: `worker did not start (${logSafeError(error)})`, definitive: true });
      return;
    }
    // An idle probe must not keep the process alive.
    current.unref();
    let settled = false;
    const done = (result: ScanWorkerProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current.off('message', onMessage);
      current.off('error', onError);
      current.off('exit', onExit);
      void current.terminate();
      resolve(result);
    };
    const onMessage = (reply: { id?: unknown; pong?: unknown }) => {
      if (reply?.id === 0 && reply.pong === true) done({ ok: true });
    };
    const onError = (error: Error) => done({ ok: false, reason: `worker error (${logSafeError(error)})`, definitive: true });
    const onExit = (code: number) => done({ ok: false, reason: `worker exited (code ${code}) before its pong`, definitive: true });
    const timeoutMs = options.timeoutMs ?? SELF_CHECK_TIMEOUT_MS;
    const timer = setTimeout(() => done({ ok: false, reason: `no pong within ${timeoutMs} ms`, definitive: false }), timeoutMs);
    timer.unref();
    current.on('message', onMessage);
    current.on('error', onError);
    current.on('exit', onExit);
    current.postMessage({ id: 0, kind: 'ping' });
  });
}

let health: Promise<boolean> | null = null;
let sticky = false;
let reprobe: Promise<boolean> | null = null;

/**
 * Runs the self-check and records the result. A definitive failure is logged loudly and is
 * sticky until the process restarts; a timeout is logged and re-probed on the next scan.
 * Pass `execArgv` or `timeoutMs` only in tests.
 */
export function runScanWorkerSelfCheck(options: ScanWorkerProbeOptions = {}): Promise<boolean> {
  health = probeScanWorker(options).then((result) => {
    sticky = !result.ok && result.definitive === true;
    if (!result.ok) {
      console.error(
        `[guard] GUARD_OUTBOUND_UNSCANNABLE: the outbound scan worker failed its startup self-check (${result.reason}). ` +
          'Outbound writes are refused as guard.outbound.unscannable' +
          (result.definitive ? ' until this process restarts.' : ' for this scan; the next scan probes again.') +
          ' The scan never falls back to the event loop.',
      );
    }
    return result.ok;
  });
  return health;
}

/** Whether the scan worker is healthy now. Probes first if it never ran, or if the last probe timed out. */
export function scanWorkerHealthy(): Promise<boolean> {
  if (health === null) return runScanWorkerSelfCheck();
  return health.then((ok) => {
    if (ok || sticky) return ok;
    // Single-flight (BAR-7 G-11.9): the scans that find the same timed-out probe share one re-probe.
    if (reprobe === null) {
      reprobe = runScanWorkerSelfCheck().finally(() => {
        reprobe = null;
      });
    }
    return reprobe;
  });
}

// At boot, on the main thread only: the worker's own copy of this module must not probe.
if (isMainThread) void runScanWorkerSelfCheck();
