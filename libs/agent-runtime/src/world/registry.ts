import type { SqlClient, SqlPool } from '../memory/sql.js';
import { WorldFactError } from './errors.js';
import { ciStatusPredicate } from './predicates/ci-status.js';
import { paymentStatusPredicate } from './predicates/payment-status.js';
import type { EntityRef, FactRead, WorldFact } from './types.js';

export { WorldFactError } from './errors.js';

/**
 * One predicate: who alone writes it, what it is about, how old it may be to
 * decide an action, and how it is read from the writer's own table.
 */
export interface PredicateDefinition {
  readonly predicate: string;
  readonly entityKind: string;
  /** The only writer, e.g. 'connector:razorpay'. */
  readonly writer: string;
  /**
   * The age at which it may still decide an action. 0 = it must be read again
   * during the decision itself; null = it never decides. A bound change is a
   * reviewed diff, never a silent loosening.
   */
  readonly boundMs: number | null;
  /** Personal data: never in a prompt block, never embedded. */
  readonly pii: boolean;
  /** Runs inside a workspace-scoped, read-only transaction (see read.ts). Every query has a LIMIT. */
  read(client: SqlClient, entity: EntityRef): Promise<FactRead>;
  /**
   * Read the system of record once and record what it said, as this
   * predicate's writer (WS-4a). Called by the world reader when the stored
   * fact cannot decide (stale, unverified, or bound 0). Must not write once
   * `signal` is aborted (the decision gave up). 'recorded' = re-read the
   * writer's table for that row; 'read' = the fact the system of record gave
   * during this decision, for a table that cannot mark a row as read back
   * (WS-4b, ci.status); 'skipped' = nothing to re-read; 'failed' = the read
   * did not answer usably; a throw is 'failed'.
   */
  refresh?(input: { db: SqlPool; workspaceId: string; entity: EntityRef; signal: AbortSignal }): Promise<RefreshOutcome>;
  /** The refresh's time limit; at most MAX_REFRESH_MS. */
  readonly refreshTimeoutMs?: number;
}

/** String-tagged: backend-api compiles this library with strict:false. */
export type RefreshOutcome =
  | { kind: 'recorded'; revision: string }
  | { kind: 'read'; fact: WorldFact }
  | { kind: 'skipped' }
  | { kind: 'failed' };

// Lives in types.ts so a predicate module can use it without importing this registry (an import cycle).
export { MAX_REFRESH_MS } from './types.js';

/**
 * Predicate registry. One definition per predicate: a second one throws at
 * startup, so two subsystems can never both claim to write the same fact.
 */
export class PredicateRegistry {
  private readonly defs = new Map<string, PredicateDefinition>();

  register(def: PredicateDefinition): this {
    if (this.defs.has(def.predicate)) {
      throw new WorldFactError(
        'WORLD_PREDICATE_DUPLICATE',
        `${def.predicate} is registered twice (writers ${this.defs.get(def.predicate)!.writer} and ${def.writer}); a predicate has one writer`,
      );
    }
    this.defs.set(def.predicate, def);
    return this;
  }

  get(predicate: string): PredicateDefinition {
    const def = this.defs.get(predicate);
    if (!def) throw new WorldFactError('WORLD_PREDICATE_UNREGISTERED', `${predicate} is not registered`);
    return def;
  }

  has(predicate: string): boolean {
    return this.defs.has(predicate);
  }

  list(): PredicateDefinition[] {
    return [...this.defs.values()];
  }
}

export function createPredicateRegistry(defs: readonly PredicateDefinition[]): PredicateRegistry {
  const registry = new PredicateRegistry();
  for (const def of defs) registry.register(def);
  return registry;
}

/** v1: one predicate per unit. */
export const WORLD_PREDICATES = createPredicateRegistry([paymentStatusPredicate(), ciStatusPredicate()]);
