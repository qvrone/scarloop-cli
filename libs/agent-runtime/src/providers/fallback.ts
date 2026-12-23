import { ProviderError, type FallbackRecord, type ProviderCallRecord, type ProviderErrorKind } from './errors.js';
import { callWithRetry, SYSTEM_CLOCK, type CallWithRetryOptions, type RetriedCall } from './retry.js';

/**
 * HX-1 seam: one fallback provider per run.
 *
 * Off by default. Nothing is wired here: no second provider key exists. This is the interface a run uses once a
 * second route exists. Whether to fall back is a versioned rule table, and the rule that decided is recorded whether
 * it allowed the fallback or refused it.
 *
 * "One per run" is the caller's state: the agent offers a fallback only until
 * one has been used, and then stays on it for the rest of the run rather than
 * flapping back to a primary that just failed.
 */

export interface ProviderFallbackRule {
  id: string;
  when: { kinds: readonly ProviderErrorKind[] };
  fallback: boolean;
}

/** Rules are tried in order; the first match wins; no match means no fallback. */
export interface ProviderFallbackTable {
  name: string;
  version: number;
  rules: readonly ProviderFallbackRule[];
}

/**
 * Conservative default. A failure another route might not share may fall back.
 * A bad key or a bad request may not: the first is a configuration fault that
 * must stay loud, and the second would usually fail the same way on a second
 * route, at a second price.
 */
export const DEFAULT_PROVIDER_FALLBACK_TABLE: ProviderFallbackTable = Object.freeze({
  name: 'provider_fallback',
  version: 1,
  rules: Object.freeze([
    Object.freeze({ id: 'PF-TRANSIENT', when: Object.freeze({ kinds: Object.freeze(['rate_limited', 'overloaded', 'server', 'timeout', 'network'] as const) }), fallback: true }),
    Object.freeze({ id: 'PF-PERMANENT', when: Object.freeze({ kinds: Object.freeze(['auth', 'bad_request'] as const) }), fallback: false }),
  ]),
});

export function decideFallback(table: ProviderFallbackTable, error: Pick<ProviderError, 'kind'>): { fallback: boolean; ruleId: string | null } {
  for (const rule of table.rules) {
    if (rule.when.kinds.includes(error.kind)) return { fallback: rule.fallback, ruleId: rule.id };
  }
  return { fallback: false, ruleId: null };
}

/**
 * One failed call seen as several kinds (a routed build call whose candidates each failed). It falls back only when
 * every kind is a typed provider kind and the table allows each one; the first kind that refuses, or that no rule
 * matches, decides otherwise. `null` is a failure that was not a typed provider error (a budget refusal, a bug): it
 * never falls back, and no rule id is invented for it. No kinds at all: no fallback.
 */
export function decideFallbackOnKinds(
  table: ProviderFallbackTable,
  kinds: readonly (ProviderErrorKind | null)[],
): { fallback: boolean; ruleId: string | null } {
  if (kinds.length === 0) return { fallback: false, ruleId: null };
  let allowed: { fallback: boolean; ruleId: string | null } | null = null;
  for (const kind of kinds) {
    if (kind === null) return { fallback: false, ruleId: null };
    const decision = decideFallback(table, { kind });
    if (!decision.fallback) return decision;
    allowed ??= decision;
  }
  return allowed!;
}

export interface FallbackRoute<T> {
  call: () => Promise<T>;
  table: ProviderFallbackTable;
  /** True when this run has already used its one fallback. */
  used: boolean;
}

export interface FallbackCall<T> extends RetriedCall<T> {
  /** Present only when a fallback rule was consulted. */
  fallback?: FallbackRecord;
}

/**
 * The primary through the retry ladder; if it gives up with a provider error
 * and a rule allows it, the fallback through its own ladder, once. With no
 * route this is exactly `callWithRetry`.
 */
export async function callWithFallback<T>(
  primary: () => Promise<T>,
  route: FallbackRoute<T> | null,
  options: CallWithRetryOptions = {},
): Promise<FallbackCall<T>> {
  try {
    return await callWithRetry(primary, options);
  } catch (error) {
    if (!route || !(error instanceof ProviderError) || options.signal?.aborted) throw error;
    const decision = decideFallback(route.table, error);
    const base = { ruleId: decision.ruleId, tableVersion: route.table.version };
    if (!decision.fallback) {
      error.fallback = { ...base, used: false };
      throw error;
    }
    if (route.used) {
      error.fallback = { ...base, used: false, skipped: 'already_used' };
      throw error;
    }
    const now = (options.clock ?? SYSTEM_CLOCK).now();
    if (options.deadlineAt !== undefined && now >= options.deadlineAt) {
      error.fallback = { ...base, used: false, skipped: 'deadline' };
      throw error;
    }
    const primaryRecord: ProviderCallRecord | undefined = error.retry;
    const used: FallbackRecord = { ...base, used: true, ...(primaryRecord ? { primary: primaryRecord } : {}) };
    try {
      const result = await callWithRetry(route.call, options);
      return { ...result, fallback: used };
    } catch (fallbackError) {
      if (fallbackError instanceof ProviderError) fallbackError.fallback = used;
      throw fallbackError;
    }
  }
}
