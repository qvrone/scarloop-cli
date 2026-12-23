import type { ChatMessage } from './types.js';

/**
 * Typed provider errors.
 *
 * A provider used to throw a plain `Error("Sarvam API error (429): ...")`, so
 * nothing above it could tell a rate limit (wait and try again) from a revoked
 * key or an unknown model (trying again only burns time and money). Every
 * failure of a model call now carries a `kind` from a closed alphabet, and only
 * some kinds may ever be retried.
 *
 * The kind, the HTTP status and a parsed Retry-After are the only things the
 * rest of the runtime reads. The message keeps the provider's detail for a
 * person reading a log; it is never written to the run ledger, because a 400's
 * detail can echo request text.
 */

export const PROVIDER_ERROR_KINDS = [
  'rate_limited',
  'overloaded',
  'server', // any other 5xx
  'auth',
  'bad_request', // 400 and every other 4xx, e.g. an unknown model
  'timeout', // 408, or the connection/headers/body timed out
  'network', // fetch itself failed: DNS, reset, refused
] as const;

export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number];

/**
 * The kinds a retry can help with. Everything else fails the same way on every
 * attempt: a bad key stays bad, an unknown model stays unknown.
 */
const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set<ProviderErrorKind>([
  'rate_limited',
  'overloaded',
  'server',
  'timeout',
  'network',
]);

export function isRetryableKind(kind: ProviderErrorKind): boolean {
  return RETRYABLE.has(kind);
}

/** Why a retry ladder stopped. Recorded on the run ledger with the attempt count. */
export type RetryStop =
  | 'not_retryable'
  | 'max_attempts'
  | 'budget'
  | 'deadline'
  | 'retry_after_over_cap';

/** What one model call cost in attempts. Counts and kinds only: nothing a model or a caller wrote. */
export interface ProviderCallRecord {
  /** Calls made, the first one included. */
  attempts: number;
  /** One entry per failed attempt, in order. Empty when the first attempt succeeded. */
  errorKinds: ProviderErrorKind[];
  /** Total time spent waiting between attempts. */
  waitedMs: number;
  /** Set only when the call failed: why no further attempt was made. */
  stoppedBy?: RetryStop;
}

/**
 * What the fallback rule decided for a failed call (HX-1 seam, see fallback.ts).
 * The rule id is recorded whether it allowed the fallback or refused it.
 */
export interface FallbackRecord {
  /** The rule that decided; null when no rule matched (no fallback). */
  ruleId: string | null;
  tableVersion: number;
  used: boolean;
  /** Set when a rule allowed the fallback but it could not start. */
  skipped?: 'deadline' | 'already_used';
  /** The primary's attempts, when the fallback was used. */
  primary?: ProviderCallRecord;
}

/**
 * The ledger copy of a call record: named fields only, so a field added to
 * the record later cannot reach the ledger without being listed here.
 */
export function providerCallForLedger(record: ProviderCallRecord): ProviderCallRecord {
  return {
    attempts: record.attempts,
    errorKinds: [...record.errorKinds],
    waitedMs: record.waitedMs,
    ...(record.stoppedBy ? { stoppedBy: record.stoppedBy } : {}),
  };
}

export function fallbackRecordForLedger(record: FallbackRecord): FallbackRecord {
  return {
    ruleId: record.ruleId,
    tableVersion: record.tableVersion,
    used: record.used,
    ...(record.skipped ? { skipped: record.skipped } : {}),
    ...(record.primary ? { primary: providerCallForLedger(record.primary) } : {}),
  };
}

export class ProviderError extends Error {
  readonly retryable: boolean;
  /** Set by the retry ladder when it gives up, so the caller can record what was tried. */
  retry?: ProviderCallRecord;
  /** Set when a fallback rule was consulted for this failure. */
  fallback?: FallbackRecord;

  constructor(
    readonly provider: string,
    readonly kind: ProviderErrorKind,
    message: string,
    readonly status?: number,
    /** The server's Retry-After, in ms, uncapped. The ladder decides whether to honour it. */
    readonly retryAfterMs?: number,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'ProviderError';
    this.retryable = isRetryableKind(kind);
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * The kind for a non-2xx status.
 *
 * Conservative by construction: a 4xx this table does not name is a
 * `bad_request`, never retried. Retrying an error we do not understand is how a
 * revoked key turns into a burst of identical failures.
 */
export function kindForStatus(status: number): ProviderErrorKind {
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'auth';
  if (status === 408) return 'timeout';
  if (status === 503 || status === 529) return 'overloaded';
  if (status >= 500 && status <= 599) return 'server';
  return 'bad_request';
}

/** IMF-fixdate, e.g. "Wed, 21 Oct 2015 07:28:00 GMT". The only date form accepted. */
const IMF_FIXDATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Retry-After as milliseconds from `nowMs`, or undefined when absent or unreadable.
 *
 * Two forms: delay-seconds, or an HTTP-date. Only the IMF-fixdate form is read as a date. It names GMT, so
 * `Date.parse` cannot read it as local time. The obsolete asctime form names no zone, so it is refused and the ladder
 * uses its own backoff. A date in the past means "now" (0).
 *
 * The value is NOT capped here. The cap is the ladder's decision, because a
 * server asking for an hour must not be quietly retried after a minute.
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Number.isFinite(ms) ? Math.ceil(ms) : undefined;
  }
  if (IMF_FIXDATE.test(trimmed)) {
    const at = Date.parse(trimmed);
    if (!Number.isFinite(at)) return undefined;
    return Math.max(0, at - nowMs);
  }
  return undefined;
}

/** undici reports these as `TypeError: fetch failed` with the code on `cause`. */
const TIMEOUT_CAUSE_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ETIMEDOUT',
]);

/**
 * The kind for a `fetch` that rejected before a response arrived.
 *
 * Returns null for an abort: a cancelled run must reach the caller as the
 * AbortError it is, or `isCancellationError` stops recognising it and a Stop
 * reads as a provider fault.
 */
export function kindForFetchFailure(error: unknown): ProviderErrorKind | null {
  const name = error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)
    ? (error as Error).name
    : undefined;
  if (name === 'AbortError') return null;
  if (name === 'TimeoutError') return 'timeout';
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof code === 'string' && TIMEOUT_CAUSE_CODES.has(code)) return 'timeout';
  return 'network';
}

/** Terminal protocol-state failure: retries, vendor fallback and escalation cannot repair it. */
export class ProviderContinuationError extends Error {
  readonly code = 'PROVIDER_CONTINUATION_INVALID';
  constructor() {
    super('Provider continuation requires its original model, account, configuration and unchanged history');
    this.name = 'ProviderContinuationError';
  }
}

export function assertContinuationModel(messages: readonly ChatMessage[], providerId: string, modelId: string): void {
  for (const message of messages) {
    const state = message.providerContinuation;
    if (state && (message.role !== 'assistant' || state.providerId !== providerId || state.modelId !== modelId)) throw new ProviderContinuationError();
  }
}
