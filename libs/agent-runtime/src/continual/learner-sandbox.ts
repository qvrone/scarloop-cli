/**
 * The learner's sandbox: the system boundary between the learner and the yardstick.
 *
 * Owner, 2026-10-26: safety proven by a checker reading paths cannot converge, because each review finds a path
 * the checker did not walk. So the learner runs where the yardstick does not exist. No host path is mounted: the
 * repo, the gate code, ZEN tables, read-back checks and held-out data are absent, the root filesystem is read-only,
 * the only writable places are two tmpfs mounts no host path backs, and there is no network (so no DB connection
 * and no grant to hold). A write to the yardstick fails in the kernel whatever symlink, chain or glob leads to it.
 *
 * `assertPlanRunnable` stays as a pre-flight that explains refusals; it is not the boundary.
 *
 * Cleanup (attempts 9-11): once `docker create` has printed an id, one removal runs after every outcome: create exit
 * 1 or 125, start exit 1 or 125, timeout, abort, spawn error, throw. It is `docker rm -f <id>` under its own deadline,
 * confirmed by Docker's absence after it saw the id. A confirmed removal yields `timed_out`, `aborted`, `exited`, or
 * `create_failed` when create itself exited non-zero (never a throw: the id came back). Only a removal that is not
 * confirmed yields `cleanup_unconfirmed`: the id is queued for the reaper, and no learner run starts until
 * `reapLearnerSandboxes` confirms it gone. A throw (`SandboxUnavailableError`) happens only when create printed no id.
 *
 * Every container carries `scarloop.test=learner` (`LEARNER_SANDBOX.label`), so a test's `afterEach` can sweep what the
 * in-memory queue never saw (attempt 11, ROOTCAUSE-11). It also carries `scarloop.learner.run=<LEARNER_RUN_ID>`, so
 * that sweep can remove only this process's containers, never a parallel spec file's or a live learner's
 * (handover ROOTCAUSE-2).
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { LearnerViolation } from './learner-boundary.js';
import { assertPlanRunnable, type DisjointOptions } from './yardstick-fs.js';

export const LEARNER_SANDBOX = Object.freeze({
  image: 'node:22-alpine@sha256:b6f26b36c8ff49624cfdac716b8ea1138d606df02586a77d364bb5536a634f85',
  user: '65534:65534',
  scratch: '/learner',
  timeoutMs: 60_000,
  memory: String(256 * 1024 * 1024),
  pids: '64',
  cpus: '1',
  maxOutputBytes: 64 * 1024,
  maxStdinBytes: 1024 * 1024,
  cleanupDeadlineMs: 10_000,
  createDeadlineMs: 30_000,
  confirmPollMs: 100,
  label: 'scarloop.test=learner',
  runLabel: 'scarloop.learner.run',
});

/** This process's run id, the value of `runLabel` on every container it creates (handover ROOTCAUSE-2). */
export const LEARNER_RUN_ID = randomBytes(8).toString('hex');

export interface LearnerStep { argv: string[]; stdin?: string }
/**
 * `timed_out` only when Docker confirmed the container gone; otherwise `cleanup_unconfirmed` (attempt 6).
 * `create_failed`: create exited non-zero after printing an id, and its removal was confirmed; the step never started (attempt 11).
 */
export type SandboxStop = 'exited' | 'timed_out' | 'aborted' | 'cleanup_unconfirmed' | 'create_failed';
export interface SandboxResult {
  container: string; exitCode: number | null; timedOut: boolean; stop: SandboxStop; stdout: string; stderr: string; truncated: boolean;
}
/** `signal` aborts a run that has started: the attached CLI is killed and the same removal runs (attempt 10). */
export interface SandboxOptions { dockerBin?: string; timeoutMs?: number; cleanupDeadlineMs?: number; createDeadlineMs?: number; signal?: AbortSignal }
/** A queued container. `id` is set only once Docker has reported it present: a name never seen is never "gone" (attempt 7). */
export interface ReapEntry { name: string; id?: string }
export type StepOutcome =
  | { status: 'refused'; violations: LearnerViolation[] }
  | { status: 'ran'; result: SandboxResult }
  | { status: 'cleanup_unconfirmed'; container: string; result: SandboxResult }
  | { status: 'create_failed'; container: string; result: SandboxResult }
  | { status: 'reap_pending'; pending: string[] };
export interface ReapReport { reaped: string[]; pending: string[] }

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxUnavailableError';
  }
}

/** A learner container is queued here when its stop was not confirmed; no new run starts until the reaper clears it. */
export class LearnerReapPendingError extends Error {
  constructor(readonly pending: string[]) {
    super(`learner containers not confirmed gone: ${pending.join(', ')}`);
    this.name = 'LearnerReapPendingError';
  }
}

const reapQueue = new Map<string, ReapEntry>();

/** Names whose stop was never confirmed. In memory only: a process restart loses them. */
export function pendingLearnerReap(): string[] {
  return [...reapQueue.keys()];
}

interface Bounded { code: number | null; stdout: string; stderr: string; deadlineHit: boolean }

/** Run a Docker control command asynchronously; settles by `deadlineMs` whatever the command does. Never blocks. */
function runBounded(bin: string, args: string[], deadlineMs: number): Promise<Bounded> {
  return new Promise((resolve) => {
    const out = { stdout: '', stderr: '' };
    let settled = false;
    const finish = (code: number | null, deadlineHit: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve({ code, deadlineHit, ...out });
    };
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null, true);
    }, Math.max(1, deadlineMs));
    child.stdout.on('data', (chunk: Buffer) => { if (out.stdout.length < 4096) out.stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { if (out.stderr.length < 4096) out.stderr += chunk.toString('utf8'); });
    child.on('error', () => finish(null, false));
    child.on('close', (code) => finish(code, false));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Only Docker's own output proves an id: a 64-hex string from create or ps. Anything else is no proof (attempt 9).
 */
export function proveId(output: string): string | undefined {
  const id = output.trim();
  return /^[0-9a-f]{64}$/.test(id) ? id : undefined;
}

/**
 * Gone means Docker has reported this container present and now says there is no such container. `proof` is an id
 * that Docker itself returned (see `proveId`); an inspect that finds the ref also counts as proof. Absence while never
 * seen is not gone: the container may not exist yet (attempt 7, ROOTCAUSE-7; attempt 8, ROOTCAUSE-8).
 * Exit 0, any state, a stall or an error is not gone.
 */
async function confirmGone(dockerBin: string, ref: string, until: number, proof: string | undefined): Promise<boolean> {
  let present = proof !== undefined;
  for (;;) {
    const left = until - Date.now();
    if (left <= 0) return false;
    const r = await runBounded(dockerBin, ['inspect', '--format', '{{.State.Running}}', ref], left);
    if (!r.deadlineHit && r.code === 0) present = true;
    if (!r.deadlineHit && r.code !== null && r.code !== 0 && /no such (object|container)/i.test(r.stderr)) return present;
    const wait = Math.min(LEARNER_SANDBOX.confirmPollMs, until - Date.now());
    if (wait <= 0) return false;
    await sleep(wait);
  }
}

/**
 * The one cleanup for a container whose id create returned (attempt 9, ROOTCAUSE-9). `rm -f` gets its own deadline and
 * the confirm gets a fresh one, so a slow removal does not starve the confirm. The removal's own exit code is never proof.
 */
async function removeAndConfirm(dockerBin: string, id: string, deadlineMs: number): Promise<boolean> {
  await runBounded(dockerBin, ['rm', '-f', id], deadlineMs);
  return confirmGone(dockerBin, id, Date.now() + deadlineMs, proveId(id));
}

/**
 * Force-remove every queued container. A name whose id was never seen is looked up by name first; if Docker still has
 * no such container, it stays queued (never seen = never gone). A name leaves the queue only when its id is confirmed gone.
 */
export async function reapLearnerSandboxes(options: { dockerBin?: string; deadlineMs?: number } = {}): Promise<ReapReport> {
  const dockerBin = options.dockerBin ?? 'docker';
  const deadlineMs = options.deadlineMs ?? LEARNER_SANDBOX.cleanupDeadlineMs;
  const reaped: string[] = [];
  for (const entry of [...reapQueue.values()]) {
    if (entry.id === undefined) {
      const found = await runBounded(dockerBin, ['ps', '-aq', '--no-trunc', '--filter', `name=^${entry.name}$`], deadlineMs);
      if (found.deadlineHit || found.code !== 0) continue;
      const id = proveId(found.stdout.trim().split('\n')[0] ?? '');
      if (id === undefined) {
        // Docker lists no such name. Absence with no proof is not gone, so the name stays queued (ROOTCAUSE-8).
        if (await confirmGone(dockerBin, entry.name, Date.now() + deadlineMs, undefined)) {
          reapQueue.delete(entry.name);
          reaped.push(entry.name);
        }
        continue;
      }
      entry.id = id;
    }
    if (await removeAndConfirm(dockerBin, entry.id, deadlineMs)) {
      reapQueue.delete(entry.name);
      reaped.push(entry.name);
    }
  }
  return { reaped, pending: pendingLearnerReap() };
}

/** The full `docker create` argv (attempt 7: create, then start -a -i). Only constants and the step's argv go in. */
export function learnerSandboxArgs(name: string, step: LearnerStep): string[] {
  const s = LEARNER_SANDBOX;
  return [
    'create', '--rm', '--pull', 'never', '-i', '--name', name, '--label', s.label, '--label', `${s.runLabel}=${LEARNER_RUN_ID}`,
    '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', s.user, '--pids-limit', s.pids, '--memory', s.memory, '--memory-swap', s.memory, '--cpus', s.cpus,
    '--tmpfs', `${s.scratch}:rw,nosuid,nodev,size=16777216,uid=65534,gid=65534,mode=0700`,
    '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=8388608,uid=65534,gid=65534,mode=0700',
    '--workdir', s.scratch, '--env', `HOME=${s.scratch}`,
    s.image, ...step.argv,
  ];
}

/** True when the start stderr carries a message from the docker CLI or daemon, not from the learner's step (ROOTCAUSE-8). */
function isDockerFailure(stderr: string): boolean {
  return /^docker: |Error response from daemon|No such container/m.test(stderr);
}

/** Run one learner step in the sandbox. Throws `SandboxUnavailableError` rather than ever running on the host. */
export async function runInLearnerSandbox(step: LearnerStep, options: SandboxOptions = {}): Promise<SandboxResult> {
  const dockerBin = options.dockerBin ?? 'docker';
  const timeoutMs = options.timeoutMs ?? LEARNER_SANDBOX.timeoutMs;
  const stdin = step.stdin ?? '';
  if (!Array.isArray(step.argv) || step.argv.length === 0) throw new Error('learner step needs an argv');
  if (Buffer.byteLength(stdin) > LEARNER_SANDBOX.maxStdinBytes) throw new Error('learner stdin over the limit');
  if (reapQueue.size > 0) throw new LearnerReapPendingError(pendingLearnerReap());
  const cleanupDeadlineMs = options.cleanupDeadlineMs ?? LEARNER_SANDBOX.cleanupDeadlineMs;
  const createDeadlineMs = options.createDeadlineMs ?? LEARNER_SANDBOX.createDeadlineMs;
  const name = `scarloop-learner-${randomBytes(16).toString('hex')}`;

  // Create, bounded and awaited. The timer starts only once Docker has returned the id (ROOTCAUSE-7).
  const created = await runBounded(dockerBin, learnerSandboxArgs(name, step), createDeadlineMs);
  if (created.deadlineHit) {
    // The CLI is cut off before the id came back; the daemon may still create it. The name is queued unseen.
    reapQueue.set(name, { name });
    return { container: name, exitCode: null, timedOut: true, stop: 'cleanup_unconfirmed', stdout: '', stderr: '', truncated: false };
  }
  // Any id docker printed is ours to remove, whatever create's exit code (attempt 10, ROOTCAUSE-10). No id: nothing to
  // remove.
  const id = proveId(created.stdout);
  if (id === undefined) {
    throw new SandboxUnavailableError(`learner sandbox unavailable: ${created.stderr.trim() || `create exited ${created.code}`}`);
  }
  // Queued before anything else runs, so no later exit can lose it (ROOTCAUSE-9).
  reapQueue.set(name, { name, id });
  const createFailed = created.code !== 0;
  let run: StartRun = { code: created.code, stdout: '', stderr: created.stderr, truncated: false, timedOut: false };
  let gone = false;
  // The one cleanup, in a finally: it runs after exit, start exit 1 or 125, timeout, spawn error, abort or a throw.
  // Its own exit code is never proof; only Docker's absence after it counts.
  try {
    // A failed create never started the step; an abort that came first never spawns the start.
    if (!createFailed) run = await startAndWait(dockerBin, id, stdin, timeoutMs, cleanupDeadlineMs, options.signal);
  } finally {
    // Dequeued here, not after the try: a start that throws must not leave a confirmed-gone name queued (G73).
    gone = await removeAndConfirm(dockerBin, id, cleanupDeadlineMs);
    if (gone) reapQueue.delete(name);
  }
  const result = { container: name, exitCode: run.code, timedOut: run.timedOut, stdout: run.stdout, stderr: run.stderr, truncated: run.truncated };
  if (!gone) return { ...result, stop: 'cleanup_unconfirmed' };
  // Owner, 2026-10-26: an id came back, so no throw. The removal is confirmed; the step never started (attempt 11).
  if (createFailed) return { ...result, stop: 'create_failed' };
  if (run.aborted) return { ...result, stop: 'aborted' };
  if (run.error !== undefined || isDockerFailure(run.stderr)) {
    throw new SandboxUnavailableError(`learner sandbox unavailable: ${run.error ?? run.stderr.trim()}`);
  }
  return { ...result, stop: run.timedOut ? 'timed_out' : 'exited' };
}

interface StartRun { code: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean; aborted?: boolean; error?: string }

/**
 * Start the proven id attached, with the step's stdin, output capped. Settles on the start's close or error. At the
 * timeout or on abort the attached CLI is killed; if its close still has not come `cleanupDeadlineMs` later, it settles
 * anyway. The container is not touched here: the caller removes it by id (ROOTCAUSE-9, ROOTCAUSE-10).
 */
function startAndWait(
  dockerBin: string, id: string, stdin: string, timeoutMs: number, cleanupDeadlineMs: number, signal?: AbortSignal,
): Promise<StartRun> {
  if (signal?.aborted) return Promise.resolve({ code: null, stdout: '', stderr: '', truncated: false, timedOut: false, aborted: true });
  return new Promise((resolve) => {
    const child = spawn(dockerBin, ['start', '-a', '-i', id], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '', truncated: false };
    const collect = (key: 'stdout' | 'stderr') => (chunk: Buffer): void => {
      const room = LEARNER_SANDBOX.maxOutputBytes - Buffer.byteLength(out[key]);
      if (chunk.length > room) out.truncated = true;
      if (room > 0) out[key] += chunk.subarray(0, room).toString('utf8');
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let fallback: NodeJS.Timeout | undefined;
    const settle = (code: number | null, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallback);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, timedOut, aborted, error, ...out });
    };
    const stopAttached = (): void => {
      child.kill('SIGKILL');
      fallback = setTimeout(() => settle(null), cleanupDeadlineMs);
    };
    const onAbort = (): void => {
      aborted = true;
      stopAttached();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      stopAttached();
    }, timeoutMs);
    child.on('error', (error) => settle(null, error.message));
    child.on('close', (code) => settle(code));
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
  });
}

/** The entrypoint every runner calls: explain-and-refuse pre-flight, then the sandbox, which is the boundary. */
export async function runLearnerStep(
  plan: unknown, repoRoot: string, step: LearnerStep, options: SandboxOptions & { disjoint?: DisjointOptions } = {},
): Promise<StepOutcome> {
  if (reapQueue.size > 0) return { status: 'reap_pending', pending: pendingLearnerReap() };
  const preflight = assertPlanRunnable(plan, repoRoot, options.disjoint);
  if (!preflight.ok) return { status: 'refused', violations: preflight.violations };
  const result = await runInLearnerSandbox(step, options);
  if (result.stop === 'cleanup_unconfirmed') return { status: 'cleanup_unconfirmed', container: result.container, result };
  if (result.stop === 'create_failed') return { status: 'create_failed', container: result.container, result };
  return { status: 'ran', result };
}
