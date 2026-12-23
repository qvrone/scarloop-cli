/**
 * GAP 4 world state: the fact contract.
 *
 * A fact is read from the table that owns it, never copied. `writer` names the only subsystem allowed to write the
 * predicate.
 *
 * Exact-match values only: facts are never embedded.
 */

/** How the writer knows. Only `verified` (and fresh) can decide an action. */
export type FactVerification = 'verified' | 'reported' | 'inferred' | 'disputed';

export interface EntityRef {
  kind: string;
  id: string;
}

export interface WorldFact {
  entity: EntityRef;
  predicate: string;
  value: string | number | boolean | null;
  verification: FactVerification;
  /** Valid time: when the source says it held, UTC ISO 8601, formatted by the database. */
  observedAt: string;
  /** System time: when Scarloop recorded it, UTC ISO 8601, database clock. */
  recordedAt: string;
  /** The writer's row id or version, as text. Receipts name it. */
  revision: string;
  /** The only writer of this predicate, e.g. 'connector:razorpay'. */
  writer: string;
  /** Database clock now minus observedAt, computed in SQL, never by the app server. */
  ageMs: number;
  /** From the registry. null = this predicate can never decide an action. */
  boundMs: number | null;
  /** boundMs !== null && 0 <= ageMs <= boundMs, or a read-back made during this decision (refreshed). */
  fresh: boolean;
  /**
   * Set only by the world reader when THIS decision read the system of record
   * and the fact is the row that read-back recorded (WS-4a). It is how a
   * bound-0 predicate can decide at all: a stored row never does.
   */
  refreshed?: boolean;
}

export type UnknownReason = 'absent' | 'unmapped' | 'read_failed';

export interface UnknownFact {
  entity: EntityRef;
  predicate: string;
  verification: 'unknown';
  reason: UnknownReason;
}

/** Unknown is not false: an unknown fact refuses, it never allows. */
export type FactRead = WorldFact | UnknownFact;

export const isKnownFact = (fact: FactRead): fact is WorldFact => fact.verification !== 'unknown';

/** GAP 4: one read of the system of record per fact per decision, 5 s at most. */
export const MAX_REFRESH_MS = 5_000;
