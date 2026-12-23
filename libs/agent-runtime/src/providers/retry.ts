import { ProviderError, type ProviderCallRecord, type ProviderErrorKind, type RetryStop } from './errors.js';

/**
 * The retry ladder for one model call.
 *
 * Retry only what a retry can fix, wait as long as the server asked when it
 * asked, otherwise wait a random time under a growing ceiling (AWS "full
 * jitter": `random(0, min(cap, base * 2^n))`, so runs that failed together do
 * not retry together), and stop when any of these limits is reached:
 *
 *   max_attempts          attempts, the first included
 *   budget                the next wait would end after this call's own time budget
 *   deadline              the next wait would end after the run's deadline
 *   retry_after_over_cap  the server asked for longer than we will ever wait
 *   not_retryable         auth, bad_request
 *
 * A Retry-After over the cap is NOT shortened to the cap and retried early:
 * a request sent before the server asked for it is another 429. The call
 * fails with the rate limit instead.
 *
 * The budget and the deadline only decide whether another attempt STARTS. An
 * attempt already in flight is not cut short. Its own time limit belongs to
 * the provider's signal. Only errors typed as ProviderError are retried; any
 * other error, an abort included, goes up untouched on the first throw.
 */

export interface RetryPolicy {
  /** Attempts in total, the first included. 1 means never retry. */
  maxAttempts: number;
  /** The first backoff ceiling; it doubles per retry. */
  baseDelayMs: number;
  /** The highest backoff ceiling. Without it the ceiling doubles without bound. */
  maxDelayMs: number;
  /** The longest Retry-After honoured. A longer one ends the call. */
  maxRetryAfterMs: number;
  /** Total time one call may spend, waiting included, before no further attempt starts. */
  budgetMs: number;
}

/**
 * Sized for the turn path: the run's own wall clock is 60 s, a voice caller
 * is waiting, and three attempts within 20 s is what a turn can afford.
 */
export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 4_000,
  maxRetryAfterMs: 10_000,
  budgetMs: 20_000,
});

export interface RetryClock {
  now(): number;
  /** Resolves after `ms`; rejects with an AbortError as soon as `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface CallWithRetryOptions {
  policy?: Partial<RetryPolicy>;
  /** The run's signal. An abort during a wait ends the call as a cancellation. */
  signal?: AbortSignal;
  /** Epoch ms after which no attempt starts, whatever the budget says. */
  deadlineAt?: number;
  clock?: RetryClock;
  /** In [0, 1). Injected so a test can pin the jitter. */
  random?: () => number;
}

export interface RetriedCall<T> {
  value: T;
  record: ProviderCallRecord;
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

export const SYSTEM_CLOCK: RetryClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

export function resolveRetryPolicy(policy: Partial<RetryPolicy> = {}): RetryPolicy {
  const resolved = { ...DEFAULT_RETRY_POLICY, ...policy };
  if (!Number.isSafeInteger(resolved.maxAttempts) || resolved.maxAttempts < 1) {
    throw new RangeError(`RetryPolicy.maxAttempts must be an integer >= 1, got ${resolved.maxAttempts}`);
  }
  for (const key of ['baseDelayMs', 'maxDelayMs', 'maxRetryAfterMs', 'budgetMs'] as const) {
    if (!Number.isFinite(resolved[key]) || resolved[key] < 0) {
      throw new RangeError(`RetryPolicy.${key} must be a finite number >= 0, got ${resolved[key]}`);
    }
  }
  return resolved;
}

/** Full jitter before retry number `retry` (1 = the first retry). Never above `maxDelayMs`. */
export function fullJitterDelayMs(retry: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retry - 1));
  return Math.floor(random() * ceiling);
}

function giveUp(error: ProviderError, attempts: number, errorKinds: ProviderErrorKind[], waitedMs: number, stoppedBy: RetryStop): never {
  error.retry = { attempts, errorKinds: [...errorKinds], waitedMs, stoppedBy };
  throw error;
}

export async function callWithRetry<T>(call: () => Promise<T>, options: CallWithRetryOptions = {}): Promise<RetriedCall<T>> {
  const policy = resolveRetryPolicy(options.policy);
  const clock = options.clock ?? SYSTEM_CLOCK;
  const random = options.random ?? Math.random;
  const budgetEnd = clock.now() + policy.budgetMs;
  const errorKinds: ProviderErrorKind[] = [];
  let waitedMs = 0;

  for (let attempt = 1; ; attempt += 1) {
    if (options.signal?.aborted) throw abortError();
    try {
      const value = await call();
      return { value, record: { attempts: attempt, errorKinds, waitedMs } };
    } catch (error) {
      if (!(error instanceof ProviderError) || options.signal?.aborted) throw error;
      errorKinds.push(error.kind);
      if (!error.retryable) giveUp(error, attempt, errorKinds, waitedMs, 'not_retryable');
      if (attempt >= policy.maxAttempts) giveUp(error, attempt, errorKinds, waitedMs, 'max_attempts');

      let waitMs: number;
      if (error.retryAfterMs !== undefined) {
        if (error.retryAfterMs > policy.maxRetryAfterMs) giveUp(error, attempt, errorKinds, waitedMs, 'retry_after_over_cap');
        waitMs = error.retryAfterMs;
      } else {
        waitMs = fullJitterDelayMs(attempt, policy, random);
      }

      const resumeAt = clock.now() + waitMs;
      if (options.deadlineAt !== undefined && resumeAt >= options.deadlineAt) {
        giveUp(error, attempt, errorKinds, waitedMs, 'deadline');
      }
      if (resumeAt >= budgetEnd) giveUp(error, attempt, errorKinds, waitedMs, 'budget');

      await clock.sleep(waitMs, options.signal);
      waitedMs += waitMs;
    }
  }
}
