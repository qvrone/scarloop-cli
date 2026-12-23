/**
 * Minimal SQL surface for PostgresMemoryStore.
 *
 * Kept tiny so the store can run against `pg` Pool/Client (or a test double)
 * without pulling the driver into the library's hard dependency graph.
 */
export interface SqlQueryResult<T = Record<string, unknown>> {
  rows: T[];
}

export interface SqlClient {
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<SqlQueryResult<T>>;
}

export interface SqlPool extends SqlClient {
  connect(): Promise<SqlClient & { release(): void }>;
}
