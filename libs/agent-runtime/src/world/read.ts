import type { SqlClient, SqlPool } from '../memory/sql.js';
import { WorldFactError } from './errors.js';
import type { PredicateRegistry } from './registry.js';
import type { EntityRef, FactRead } from './types.js';

/**
 * Fresh only when the predicate has a bound and the age the DATABASE computed
 * is within it. A negative or non-finite age means the clocks disagree, which
 * is never fresh (fail closed).
 */
export function freshness(ageMs: number, boundMs: number | null): boolean {
  return boundMs !== null && Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= boundMs;
}

/**
 * SQL fragments every writer-table reader uses, so the clock rule lives once: age is the database's clock_timestamp()
 * minus the observation, in whole milliseconds; times are formatted as UTC ISO 8601 by the database, never by `new
 * Date` on the app server.
 */
export const sqlAgeMs = (observed: string) =>
  `floor(extract(epoch FROM (clock_timestamp() - ${observed})) * 1000)::bigint`;
export const sqlIsoUtc = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/**
 * Run reads inside one transaction scoped to the workspace with
 * transaction-local context (set_config(..., true), never false), so RLS on the
 * writer's table decides what is visible. No workspace, no read.
 */
export async function inWorkspace<T>(
  db: SqlPool,
  workspaceId: string,
  fn: (client: SqlClient) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  if (!workspaceId) throw new WorldFactError('WORLD_MISSING_WORKSPACE', 'a world fact needs a workspace');
  const client = await db.connect();
  try {
    // Reads are READ ONLY; only a writer's own refresh records a read-back.
    await client.query(options.write ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [workspaceId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // the original error is the one worth reporting
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Read one fact from the table its writer owns. A database error throws (a
 * broken reader must be loud, and at the gate a throw denies); a fact the
 * writer never recorded, or recorded in a form nobody mapped, reads `unknown`.
 */
export async function readFact(
  db: SqlPool,
  registry: PredicateRegistry,
  input: { workspaceId: string; predicate: string; entity: EntityRef },
): Promise<FactRead> {
  const def = registry.get(input.predicate);
  if (input.entity.kind !== def.entityKind) {
    throw new WorldFactError(
      'WORLD_ENTITY_KIND_MISMATCH',
      `${def.predicate} is about a ${def.entityKind}, not a ${input.entity.kind}`,
    );
  }
  return inWorkspace(db, input.workspaceId, (client) => def.read(client, input.entity));
}
