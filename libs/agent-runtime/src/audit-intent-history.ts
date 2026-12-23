import type { AuditRecord, SettleRow } from './types.js';

/**
 * The two read queries over the audit (`doubt` and `done`), as pure code, plus the claim contract
 * `AuditSink.claimStarted` uses. `PostgresAuditSink` runs the same rules as SQL (`readIntentHistory`);
 * `InMemoryAuditSink` runs this function over its own log. One spec feeds the same cases to both, so the two cannot
 * drift.
 */

/** The trailing 16-hex argument digest of an intent key (`<runKey>:<digest>`, gateway `intentKeyFor`). */
export function intentDigestOf(intentKey: string | undefined | null): string | null {
  return intentKey ? (/:([0-9a-f]{16})$/.exec(intentKey)?.[1] ?? null) : null;
}

/** What a call asks the audit about: its own intent key, its argument digest, its tool, the look-alike window. */
export interface IntentQuery {
  intentKey: string;
  digest: string;
  toolName: string;
  /** Look-alike window in ms. `null` = unlimited (a connector `manual` tool keeps HX-5's permanence). */
  windowMs: number | null;
  /**
   * E4/C2 (`state_check` calls only): the `doubt` candidate must be an attempt by this same actor
   * (`authority.userId`), or one that names no actor (which makes the call `manual`, C2). Another person's attempt
   * never settles mine. `newestSeq` (the claim's fingerprint) and `done` ignore it. Unset: any actor, as before.
   */
  actorUserId?: string;
  /**
   * A connector write's own reference, `{ <idempotencyArg>: value }`. Set, a third branch also matches rows of the
   * same `toolName` whose `args` contain it (`args @> ref`), among the rows that can be in doubt (`started` or
   * `OUTCOME_UNKNOWN`), with no window (B2: HX-5's permanence). Both the `doubt` candidate and the fingerprint
   * (`newestSeq`) include it. Unset: the read is exactly S2's.
   */
  ref?: Record<string, unknown>;
}

export interface InDoubtAttempt {
  seq: number;
  /** The attempt's `policy.callId`; `null` for a row written without one (it can then never be named by a settle). */
  callId: string | null;
  intentKey: string;
  toolName: string;
  args: Record<string, unknown>;
  /** When the attempt's row was recorded (ms since epoch): `t0` for the bound and the window. */
  recordedAtMs: number;
  /** The key the attempt's handler got when it was itself a resend (`policy.sentUnderKey`); its effect is keyed by it. */
  sentUnderKey: string | null;
  /** The attempt's `authority.userId`, or null when it ran on no one's behalf. */
  actorUserId: string | null;
}

export interface IntentHistory {
  /** `seq` of the newest row that matched the query by intent key or by digest (the claim's fingerprint). */
  newestSeq: number | null;
  /** The newest in-doubt attempt among the matched rows. */
  doubt: InDoubtAttempt | null;
  /** The newest `success`, `replayed` or `settled:happened` row for the same intent key. */
  done: { seq: number; outcome: AuditRecord['outcome']; callId: string | null } | null;
}

/** The claim `AuditSink.claimStarted` takes: the query, the fingerprint Phase 1 saw, and the optional settle row. */
export interface IntentClaim extends IntentQuery {
  /** `newestSeq` Phase 1 read; the claim succeeds only if it is still the newest. `null` = nothing matched. */
  expectSeq: number | null;
  /** Appended before the `started` row, in the same locked step. */
  settle?: SettleRow;
  /**
   * S2-FOUND: append only `settle` (it must be set), no `started` row. The earlier attempt was found, so nothing new
   * is sent; the settle row still moves every claimant's fingerprint (B4).
   */
  settleOnly?: boolean;
}

export type AuditClaimResult = { kind: 'claimed' } | { kind: 'changed' };

/** One audit row as the in-process read sees it. */
export interface HistoryRow {
  seq: number;
  workspaceId: string;
  outcome: AuditRecord['outcome'];
  error?: string;
  intentKey?: string;
  toolName: string;
  args: Record<string, unknown>;
  callId?: string;
  /** For a `settled` row: the call it ends and how. */
  settle?: Pick<SettleRow, 'startedCallId' | 'verdict'>;
  /** `policy.sentUnderKey` of a call that settled an earlier attempt. */
  sentUnderKey?: string;
  /** `authority.userId` of the row. */
  actorUserId?: string;
  recordedAtMs: number;
}

const UNKNOWN_PREFIX = 'OUTCOME_UNKNOWN:';

/** Postgres `jsonb @>` for the values a connector reference holds (objects, arrays, scalars). */
export function jsonContains(container: unknown, contained: unknown): boolean {
  if (Array.isArray(contained)) {
    return Array.isArray(container) && contained.every((c) => container.some((v) => jsonContains(v, c)));
  }
  if (contained !== null && typeof contained === 'object') {
    if (container === null || typeof container !== 'object' || Array.isArray(container)) return false;
    return Object.entries(contained as Record<string, unknown>).every(([k, v]) =>
      Object.hasOwn(container as object, k) && jsonContains((container as Record<string, unknown>)[k], v));
  }
  return container === contained;
}

/** Pure form over one workspace's rows. */
export function readIntentHistoryFrom(rows: readonly HistoryRow[], workspaceId: string, q: IntentQuery, nowMs: number): IntentHistory {
  const mine = rows.filter((r) => r.workspaceId === workspaceId);
  const matched = mine.filter((r) =>
    r.intentKey === q.intentKey
    || (r.toolName === q.toolName && intentDigestOf(r.intentKey) === q.digest
        && (q.windowMs === null || r.recordedAtMs > nowMs - q.windowMs))
    // The connector reference, among the rows that can be in doubt, with no window (B2).
    || (q.ref !== undefined && r.toolName === q.toolName
        && (r.outcome === 'started' || (r.error ?? '').startsWith(UNKNOWN_PREFIX))
        && jsonContains(r.args, JSON.parse(JSON.stringify(q.ref)))));
  const settledFor = (r: HistoryRow) => mine.some((s) => s.outcome === 'settled' && s.intentKey === r.intentKey
    && s.settle?.startedCallId !== undefined && s.settle.startedCallId === r.callId);
  const endedByOutcome = (r: HistoryRow) => mine.some((o) => o.intentKey === r.intentKey && o.callId !== undefined
    && o.callId === r.callId && o.outcome !== 'started');
  const inDoubt = (r: HistoryRow) =>
    (r.outcome === 'started' && !endedByOutcome(r) && !settledFor(r))
    || (r.outcome !== 'settled' && (r.error ?? '').startsWith(UNKNOWN_PREFIX) && !settledFor(r));
  const newest = <T extends { seq: number }>(list: readonly T[]): T | undefined => list.reduce<T | undefined>((a, b) => (!a || b.seq > a.seq ? b : a), undefined);
  // E4/C2: the same-actor filter narrows the doubt candidate only (never the fingerprint). Another person's attempt is
  // not this call's doubt; an attempt that names no one still is (the gateway then treats the call as `manual`).
  const sameActor = (r: HistoryRow) => q.actorUserId === undefined || r.actorUserId === undefined || r.actorUserId === q.actorUserId;
  const doubtRow = newest(matched.filter((r) => inDoubt(r) && sameActor(r)));
  const doneRow = newest(mine.filter((r) => r.intentKey === q.intentKey
    && (r.outcome === 'success' || r.outcome === 'replayed' || (r.outcome === 'settled' && r.settle?.verdict === 'happened'))));
  return {
    newestSeq: newest(matched)?.seq ?? null,
    doubt: doubtRow ? { seq: doubtRow.seq, callId: doubtRow.callId ?? null, intentKey: doubtRow.intentKey!, toolName: doubtRow.toolName, args: doubtRow.args, recordedAtMs: doubtRow.recordedAtMs, sentUnderKey: doubtRow.sentUnderKey ?? null, actorUserId: doubtRow.actorUserId ?? null } : null,
    done: doneRow ? { seq: doneRow.seq, outcome: doneRow.outcome, callId: doneRow.callId ?? null } : null,
  };
}
