import { assertGateTable } from './table-lint.js';
import type { DecisionTableRecord, DecisionTableStore } from './types.js';

/**
 * In-memory decision table store for unit tests.
 * Workspace isolation is enforced by keying every lookup on workspaceId.
 */
export class InMemoryDecisionTableStore implements DecisionTableStore {
  private readonly rows: DecisionTableRecord[] = [];

  async getActive(
    workspaceId: string,
    name: string,
    at: Date = new Date(),
  ): Promise<DecisionTableRecord | null> {
    const matches = this.rows
      .filter(
        (r) =>
          r.workspaceId === workspaceId &&
          r.name === name &&
          r.validFrom.getTime() <= at.getTime() &&
          (r.validTo == null || r.validTo.getTime() > at.getTime()),
      )
      .sort((a, b) => b.version - a.version);
    return matches[0] ?? null;
  }

  async listActive(
    workspaceId: string,
    at: Date = new Date(),
  ): Promise<DecisionTableRecord[]> {
    const byName = new Map<string, DecisionTableRecord>();
    for (const r of this.rows) {
      if (r.workspaceId !== workspaceId) continue;
      if (r.validFrom.getTime() > at.getTime()) continue;
      if (r.validTo != null && r.validTo.getTime() <= at.getTime()) continue;
      const existing = byName.get(r.name);
      if (!existing || r.version > existing.version) {
        byName.set(r.name, r);
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async upsert(input: {
    workspaceId: string;
    name: string;
    jdm: unknown;
    version: number;
    validFrom?: Date;
  }): Promise<DecisionTableRecord> {
    // Every writer goes through here or through a store with the same line: a table the lint refuses is never installed.
    assertGateTable(input.jdm, { table: input.name });
    const validFrom = input.validFrom ?? new Date();
    for (const r of this.rows) {
      if (
        r.workspaceId === input.workspaceId &&
        r.name === input.name &&
        r.validTo == null
      ) {
        r.validTo = validFrom;
      }
    }
    const record: DecisionTableRecord = {
      workspaceId: input.workspaceId,
      name: input.name,
      jdm: input.jdm,
      version: input.version,
      validFrom,
      validTo: null,
    };
    this.rows.push(record);
    return { ...record, jdm: structuredClone(record.jdm) };
  }
}
