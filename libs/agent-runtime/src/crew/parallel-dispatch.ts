import { MAX_PARALLEL_CHILDREN_PER_RUN } from './crew-grant.js';

/**
 * Bounded parallel dispatch of a step's independent read calls.
 *
 * The model may emit many calls in one step; it cannot declare them safe to run
 * together. The agent decides eligibility from the tool registry (and, for
 * `crew.delegate`, from the member's resolved grant), groups consecutive
 * eligible calls into runs, and dispatches a run of two or more here, at most
 * `PARALLEL_TOOL_WIDTH` at a time. Writes, and anything not eligible, stay
 * strictly sequential.
 */

/** Calls of one step in flight at once: the crew's per-run child bound, so that cap is the live one. */
export const PARALLEL_TOOL_WIDTH = MAX_PARALLEL_CHILDREN_PER_RUN;
/** Parallel calls in flight across every run of this process (DB pool pressure). */
export const PROCESS_PARALLEL_TOOL_CAP = 24;

export interface DispatchRun {
  start: number;
  /** Exclusive. */
  end: number;
  /** Only a run of two or more eligible calls is parallel. */
  parallel: boolean;
}

/**
 * Maximal consecutive runs of eligible calls; every index once, in order. With
 * `keysOf`, a call sharing a key with an earlier call of the same run starts a
 * new run instead, so two identical calls never run together.
 */
export function partitionRuns(eligible: readonly boolean[], keysOf?: (index: number) => readonly string[]): DispatchRun[] {
  const runs: DispatchRun[] = [];
  let i = 0;
  while (i < eligible.length) {
    if (!eligible[i]) {
      runs.push({ start: i, end: i + 1, parallel: false });
      i += 1;
      continue;
    }
    const seen = new Set(keysOf?.(i) ?? []);
    let j = i + 1;
    while (j < eligible.length && eligible[j]) {
      const keys = keysOf?.(j) ?? [];
      if (keys.some((key) => seen.has(key))) break;
      for (const key of keys) seen.add(key);
      j += 1;
    }
    runs.push({ start: i, end: j, parallel: j - i >= 2 });
    i = j;
  }
  return runs;
}

/** A process-wide counting semaphore; FIFO. */
export class ProcessToolGate {
  private inFlight = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(readonly cap: number = PROCESS_PARALLEL_TOOL_CAP) {}

  async acquire(): Promise<() => void> {
    if (this.inFlight >= this.cap) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.inFlight += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      // The slot passes straight to the next waiter, so the count never dips under a queue.
      if (next) next();
      else this.inFlight -= 1;
    };
  }

  get held(): number {
    return this.inFlight;
  }
}

export const processToolGate = new ProcessToolGate();

export type BoundedResult<T> = PromiseSettledResult<T> | { status: 'skipped' };

/**
 * Runs `tasks` at most `width` at a time, starting them in order, and returns
 * each result at its task's index (call order, never completion order). A task
 * not yet started when `shouldStart` turns false is `skipped`, and so is every
 * task after it: tasks start in order, so the skipped ones are always a suffix.
 */
export async function runBounded<T>(
  tasks: readonly (() => Promise<T>)[],
  options: { width: number; shouldStart?: () => boolean; gate?: ProcessToolGate },
): Promise<BoundedResult<T>[]> {
  const results: BoundedResult<T>[] = new Array(tasks.length);
  const width = Math.max(1, Math.floor(options.width));
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (true) {
      if (next >= tasks.length) return;
      if (stopped || (options.shouldStart && !options.shouldStart())) {
        stopped = true;
        return;
      }
      const index = next;
      next += 1;
      const release = options.gate ? await options.gate.acquire() : () => undefined;
      try {
        results[index] = { status: 'fulfilled', value: await tasks[index]!() };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      } finally {
        release();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, tasks.length) }, worker));
  for (let i = 0; i < tasks.length; i += 1) {
    if (results[i] === undefined) results[i] = { status: 'skipped' };
  }
  return results;
}
