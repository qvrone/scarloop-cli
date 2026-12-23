import type { GoverningTableFacts } from '../gateway.js';
import type { SqlPool } from '../memory/sql.js';
import type { DecidedOnReceipt, DecidesOn } from '../types.js';
import { freshness, readFact } from './read.js';
import { MAX_REFRESH_MS, type PredicateDefinition, type PredicateRegistry, type RefreshOutcome } from './registry.js';
import type { EntityRef, FactRead } from './types.js';

/**
 * GAP 4 WS-3a: world facts at the gate, through the governing-table facts slot
 * (gateway.ts `governingTableFacts`), not a pre-dispatch guard: only this slot
 * sees the call's validated arguments, so only here can the gate know WHICH
 * payment or delivery a call is about.
 *
 * Split of duties (GAP 4 D3):
 *   - `worldFactsReader` reads each declared fact for the entity named in the
 *     arguments and hands ZEN the values of the facts that passed the floor;
 *   - `worldFloor` is the floor, harness code the gateway runs at the
 *     chokepoint: every declared fact must have been read for exactly that
 *     entity and be verified and fresh, or the call is refused with
 *     WORLD_FACT_<REASON> before ZEN, credentials or the handler;
 *   - ZEN decides on the values only (amount, status), which the owner may edit.
 */

/**
 * What the world reader returns in the facts slot: the values for ZEN and the
 * reads behind them. A plain object from any other reader carries no reads, so
 * it can never satisfy a declared fact.
 */
export class TableFacts {
  constructor(
    readonly facts: Record<string, unknown>,
    readonly reads: readonly FactRead[],
  ) {}
}

export type WorldRefusalCode =
  | 'WORLD_FACT_UNREAD'
  | 'WORLD_FACT_UNKNOWN'
  | 'WORLD_FACT_REPORTED'
  | 'WORLD_FACT_INFERRED'
  | 'WORLD_FACT_DISPUTED'
  | 'WORLD_FACT_STALE';

export type FloorVerdict =
  | { ok: true; receipts: DecidedOnReceipt[] }
  | { ok: false; code: WorldRefusalCode; receipts: DecidedOnReceipt[] };

/** Ids, times and verification only: a receipt never carries a fact's value. */
export function receiptOf(read: FactRead): DecidedOnReceipt {
  if (read.verification === 'unknown') {
    return { predicate: read.predicate, entity: { ...read.entity }, verification: 'unknown', reason: read.reason };
  }
  return {
    predicate: read.predicate,
    entity: { ...read.entity },
    revision: read.revision,
    observedAt: read.observedAt,
    ageMs: read.ageMs,
    verification: read.verification,
  };
}

/** The entity id a declaration points at in these arguments; '' when absent or not a string. */
export const entityIdOf = (decl: DecidesOn, args: Record<string, unknown>): string => {
  const value = Object.prototype.hasOwnProperty.call(args, decl.entityArg) ? args[decl.entityArg] : undefined;
  return typeof value === 'string' ? value : '';
};

const decidable = (read: FactRead): WorldRefusalCode | null => {
  switch (read.verification) {
    case 'verified':
      // Re-checked here from the database-computed age, not only the reader's boolean.
      // A read-back made during this decision (WS-4a) counts within the refresh window.
      return read.fresh === true
        && (freshness(read.ageMs, read.boundMs) || (read.refreshed === true && freshness(read.ageMs, MAX_REFRESH_MS)))
        ? null : 'WORLD_FACT_STALE';
    case 'reported':
      return 'WORLD_FACT_REPORTED';
    case 'inferred':
      return 'WORLD_FACT_INFERRED';
    case 'disputed':
      return 'WORLD_FACT_DISPUTED';
    default:
      return 'WORLD_FACT_UNKNOWN';
  }
};

/**
 * The floor. Every declared fact needs a read of that predicate for the exact
 * entity in the arguments, verified and fresh. The first failing declaration
 * names the code; the receipts list every read either way.
 */
export function worldFloor(
  decidesOn: readonly DecidesOn[],
  args: Record<string, unknown>,
  reads: readonly FactRead[],
): FloorVerdict {
  const receipts = reads.map(receiptOf);
  for (const decl of decidesOn) {
    const id = entityIdOf(decl, args);
    const read = reads.find((r) => r.predicate === decl.predicate && r.entity.id === id);
    if (!read) return { ok: false, code: 'WORLD_FACT_UNREAD', receipts };
    const refusal = decidable(read);
    if (refusal) return { ok: false, code: refusal, receipts };
  }
  return { ok: true, receipts };
}

/**
 * Whether a stored read could be improved by asking the system of record now:
 * anything that cannot decide. An absent row too (WS-4b): a delivery whose
 * checks never arrived by webhook can still be read from GitHub. A predicate
 * with nothing to ask about answers 'skipped'.
 */
const wantsRefresh = (read: FactRead): boolean => !(read.verification === 'verified' && read.fresh);

/**
 * Run the predicate's refresh once, under its time limit. A timeout aborts it (it must not write after that) and
 * reads as 'failed'.
 */
async function refreshOnce(def: PredicateDefinition, input: { db: SqlPool; workspaceId: string; entity: EntityRef }): Promise<RefreshOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<RefreshOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'failed' });
    }, Math.min(def.refreshTimeoutMs ?? MAX_REFRESH_MS, MAX_REFRESH_MS));
  });
  try {
    const running = def.refresh!({ ...input, signal: controller.signal });
    // A refresh that fails after the limit is already 'failed'; its late rejection must not go unhandled.
    running.catch(() => undefined);
    return await Promise.race([running, timedOut]);
  } catch {
    return { kind: 'failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One fact for one decision: the stored fact, or, when it cannot decide and
 * the predicate can refresh, what the system of record says now. A failed or
 * late refresh reads unknown: never the stored value it was meant to replace.
 */
export async function readForDecision(
  db: SqlPool,
  registry: PredicateRegistry,
  input: { workspaceId: string; predicate: string; entity: EntityRef },
): Promise<FactRead> {
  const def = registry.get(input.predicate);
  const stored = await readFact(db, registry, input);
  if (!def.refresh || !wantsRefresh(stored)) return stored;
  const outcome = await refreshOnce(def, { db, workspaceId: input.workspaceId, entity: input.entity });
  if (outcome.kind === 'skipped') return stored;
  const failed: FactRead = { entity: input.entity, predicate: input.predicate, verification: 'unknown', reason: 'read_failed' };
  if (outcome.kind === 'failed') return failed;
  if (outcome.kind === 'read') {
    // Only a verified answer about exactly this fact, from its own writer, is the read-back.
    const fact = outcome.fact;
    if (fact.predicate !== input.predicate || fact.entity.kind !== input.entity.kind || fact.entity.id !== input.entity.id
      || fact.writer !== def.writer || fact.verification !== 'verified') return failed;
    return { ...fact, refreshed: true, fresh: freshness(fact.ageMs, MAX_REFRESH_MS) };
  }
  const reread = await readFact(db, registry, input);
  // Only the row this decision recorded counts as refreshed; a newer row from elsewhere is judged as stored.
  if (reread.verification === 'unknown' || reread.revision !== outcome.revision) return reread;
  return { ...reread, refreshed: true, fresh: freshness(reread.ageMs, MAX_REFRESH_MS) };
}

/** 'payment.status' -> { payment: { status } }, so a ZEN field `payment.status` reads it. */
function setPath(target: Record<string, unknown>, predicate: string, value: unknown): void {
  const parts = predicate.split('.');
  let node = target;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    node = (node[part] = next && typeof next === 'object' ? next : {}) as Record<string, unknown>;
  }
  node[parts[parts.length - 1]] = value;
}

/**
 * The facts reader for a governing table whose tools declare `decidesOn`.
 * Reads under the call's workspace (RLS), one fact per declaration. Only a
 * verified, fresh fact's value reaches ZEN. An unregistered predicate or a
 * database error throws, which the gateway turns into POLICY_FACTS_UNAVAILABLE.
 */
export function worldFactsReader(deps: { db: SqlPool; registry: PredicateRegistry }): GoverningTableFacts {
  return async ({ args, context, decidesOn }) => {
    const facts: Record<string, unknown> = {};
    const reads: FactRead[] = [];
    for (const decl of decidesOn ?? []) {
      const def = deps.registry.get(decl.predicate);
      const entity = { kind: def.entityKind, id: entityIdOf(decl, args) };
      const read: FactRead = entity.id
        ? await readForDecision(deps.db, deps.registry, { workspaceId: context.workspaceId, predicate: decl.predicate, entity })
        : { entity, predicate: decl.predicate, verification: 'unknown', reason: 'absent' };
      reads.push(read);
      if (decidable(read) === null && read.verification !== 'unknown') setPath(facts, decl.predicate, read.value);
    }
    return new TableFacts(facts, reads);
  };
}
