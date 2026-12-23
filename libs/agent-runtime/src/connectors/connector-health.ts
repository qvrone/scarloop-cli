import type { RunContext } from '../types.js';

/**
 * Trustworthy connector health. Three deterministic rules sit between the model and an app; none of them is a model
 * choice.
 *
 * - `connector_open_circuit`: after `failureThreshold` consecutive failures
 *   (5xx, 429, timeout) of one connection, its circuit opens for `openMs`:
 *   it is not listed and not called, and the run is told it is unreachable.
 * - `connector_rate_limit`: a token bucket per workspace and connection; an
 *   empty bucket refuses the call before the app is reached.
 * - `read_retry_429`: a READ that got 429 or 5xx is tried once more, after the
 *   app's Retry-After or `backoffMs`. A write is never retried here: it needs a
 *   postcondition (the gateway's rule), and a lost reply is an unknown outcome.
 *
 * The state lives in a `ConnectorHealthStore`. The backend's is Redis (the
 * BullMQ Redis), so every process shares one breaker; the in-memory store is
 * for a single process and for tests. A store that fails reads as CLOSED with a
 * full bucket (fail open), and says so through `onDegraded`: a down limiter
 * must not stop all work.
 *
 * Keyed by connection id, not connector id: one workspace's dead account must
 * not open the circuit for every workspace using the same app.
 */

export const OPEN_CIRCUIT_RULE = 'connector_open_circuit';
export const RATE_LIMIT_RULE = 'connector_rate_limit';
export const READ_RETRY_RULE = 'read_retry_429';

/** Conservative defaults until there is live traffic to tune them (record the numbers that replace them). */
export const HEALTH_DEFAULTS: Readonly<HealthConfig> = Object.freeze({
  failureThreshold: 5,
  /** A failure older than this no longer counts toward the threshold. */
  failureWindowMs: 60_000,
  openMs: 30_000,
  bucketCapacity: 60,
  refillPerSecond: 2,
  retry: Object.freeze({ maxAttempts: 2, backoffMs: 300 }),
  /** A Retry-After longer than this is not waited for: the read fails with the app's answer. */
  maxRetryAfterMs: 5_000,
});

export interface HealthConfig {
  failureThreshold: number;
  failureWindowMs: number;
  openMs: number;
  bucketCapacity: number;
  refillPerSecond: number;
  retry: { maxAttempts: number; backoffMs: number };
  maxRetryAfterMs: number;
}

export interface ConnectorHealthStore {
  /** Whether the connection's circuit is open now. */
  isOpen(connectionId: string): Promise<boolean>;
  /** One failure; returns true when this failure opened the circuit. */
  recordFailure(connectionId: string): Promise<boolean>;
  recordSuccess(connectionId: string): Promise<void>;
  /** Takes one token from the workspace's bucket for this connection; false when it is empty. */
  take(workspaceId: string, connectionId: string): Promise<boolean>;
}

/** One process only: what a Redis store shares between processes, this keeps in a Map. */
export class InMemoryConnectorHealthStore implements ConnectorHealthStore {
  private readonly failures = new Map<string, { count: number; at: number }>();
  private readonly openUntil = new Map<string, number>();
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly config: Pick<HealthConfig, 'failureThreshold' | 'failureWindowMs' | 'openMs' | 'bucketCapacity' | 'refillPerSecond'> = HEALTH_DEFAULTS,
  ) {}

  async isOpen(connectionId: string): Promise<boolean> {
    const until = this.openUntil.get(connectionId);
    return until !== undefined && this.now() < until;
  }

  async recordFailure(connectionId: string): Promise<boolean> {
    const now = this.now();
    const seen = this.failures.get(connectionId);
    const count = seen && now - seen.at < this.config.failureWindowMs ? seen.count + 1 : 1;
    this.failures.set(connectionId, { count, at: now });
    if (count >= this.config.failureThreshold) {
      this.failures.delete(connectionId);
      this.openUntil.set(connectionId, now + this.config.openMs);
      return true;
    }
    return false;
  }

  async recordSuccess(connectionId: string): Promise<void> {
    this.failures.delete(connectionId);
  }

  async take(workspaceId: string, connectionId: string): Promise<boolean> {
    const key = `${workspaceId}|${connectionId}`;
    const now = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.config.bucketCapacity, at: now };
    const tokens = Math.min(this.config.bucketCapacity, bucket.tokens + ((now - bucket.at) / 1000) * this.config.refillPerSecond);
    if (tokens < 1) {
      this.buckets.set(key, { tokens, at: now });
      return false;
    }
    this.buckets.set(key, { tokens: tokens - 1, at: now });
    return true;
  }
}

/**
 * The store as the source uses it: every method fails OPEN (circuit closed,
 * token granted, failure not counted) and reports the failure once per call
 * through `onDegraded`, with the rule it could not apply.
 */
export function failOpen(store: ConnectorHealthStore, onDegraded: (rule: string, error: unknown) => void): ConnectorHealthStore {
  const guarded = async <T>(rule: string, fallback: T, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      try {
        onDegraded(rule, error);
      } catch {
        // a broken reporter must not turn fail-open into fail-closed
      }
      return fallback;
    }
  };
  return {
    isOpen: (id) => guarded(OPEN_CIRCUIT_RULE, false, () => store.isOpen(id)),
    recordFailure: (id) => guarded(OPEN_CIRCUIT_RULE, false, () => store.recordFailure(id)),
    recordSuccess: (id) => guarded(OPEN_CIRCUIT_RULE, undefined, () => store.recordSuccess(id)),
    take: (ws, id) => guarded(RATE_LIMIT_RULE, true, () => store.take(ws, id)),
  };
}

/** Why a connection's tools are missing from a run. */
export type UnreachableReason = 'timeout' | 'server_error' | 'rate_limited' | 'unauthorized' | 'circuit_open' | 'error';

export interface UnreachableApp {
  connectionId: string;
  connectorId: string;
  appName: string;
  accountLabel: string | null;
  reason: UnreachableReason;
}

const REASON_TEXT: Record<UnreachableReason, string> = {
  timeout: 'did not answer in time',
  server_error: 'answered with a server error',
  rate_limited: 'is rate limiting requests',
  unauthorized: 'refused access; a sign-in is needed',
  circuit_open: `failed repeatedly and is paused (rule ${OPEN_CIRCUIT_RULE})`,
  error: 'could not be reached',
};

/** The text written on the connection's status row (the Connections page). */
export function unreachableStatusText(reason: UnreachableReason): string {
  return `Unreachable: the app ${REASON_TEXT[reason]}. Its tools are left out of runs until it answers again.`;
}

/**
 * Per run: which apps were left out and why. Keyed by the exact RunContext the
 * gateway listed with, so it cannot leak into another run; the agent reads it
 * after the gateway resolved the run's tools.
 */
const notes = new WeakMap<RunContext, UnreachableApp[]>();

/** Replaces what an earlier listing on the same context noted: a context reused for a later run must not keep stale facts. */
export function noteUnreachable(runContext: RunContext, apps: readonly UnreachableApp[]): void {
  notes.set(runContext, [...apps]);
}

export function unreachableAppsOf(runContext: RunContext): readonly UnreachableApp[] {
  return notes.get(runContext) ?? [];
}

/**
 * One line per unreachable app (and per tool source that failed), for the
 * run's context: unavailability is a fact the model plans around, not a guess.
 */
export function unreachableBlock(apps: readonly UnreachableApp[], failedSources: readonly { source: string; reason?: string }[] = []): string | null {
  const lines = [
    ...apps.map((a) => `${a.appName}${a.accountLabel ? ` (${a.accountLabel})` : ''}: unreachable, tools unavailable (the app ${REASON_TEXT[a.reason]}).`),
    ...failedSources.map((s) => (s.reason?.startsWith('refused: ') ? `${s.source}: not offered to this run (${s.reason.slice(9)}).` : `${s.source}: unreachable, tools unavailable.`)),
  ];
  if (lines.length === 0) return null;
  return `[unavailable apps] Facts from the harness for this run. Do not call or promise these apps' actions; tell the person if the task needs one.\n${[...new Set(lines)].join('\n')}`;
}
