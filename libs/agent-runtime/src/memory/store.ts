import { randomUUID } from 'node:crypto';
import { normaliseTerms, recordHasTerm, weighTerms } from './recall.js';
import {
  assertReadableScope,
  isUnownedConversation,
  recordScope,
  scopeMatches,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScope,
  type MemoryTier,
} from './types.js';
import { rankByTerms, searchTerms } from './ranking.js';

/**
 * Memory persistence port.
 *
 * `harness.md` targets SQLite + FTS5 for `state.db`. The interface is kept
 * storage-agnostic so the SQLite implementation can land without touching the
 * agent, and so tests run against an in-memory store rather than a file.
 */
export interface MemoryStore {
  write(record: Omit<MemoryRecord, 'id' | 'createdAt'> & Partial<Pick<MemoryRecord, 'id' | 'createdAt'>>): Promise<MemoryRecord>;
  search(query: MemoryQuery): Promise<MemoryRecord[]>;
  get(scope: MemoryScope, id: string): Promise<MemoryRecord | null>;
  markFulfilled(scope: MemoryScope, id: string, at?: number): Promise<void>;
  /** Count in a tier — consolidation triggers on this rather than on every turn. */
  count(scope: MemoryScope, tier: MemoryTier): Promise<number>;
  /**
   * Deletes the records in `scope`, then every semantic row in the same
   * workspace whose `derivedFrom` cites a deleted id, transitively
   * (`cascade.ts`). A fact distilled from forgotten words is forgotten too.
   */
  delete(scope: MemoryScope, ids: string[]): Promise<void>;
}

/**
 * The two stores that persist memory also supersede and prove a forget. Kept apart from `MemoryStore` so read-only
 * views (a delegated run's refusing store) need not invent them; anything that retires facts — the consolidator, the
 * forget read-back — requires this type, so a store without them fails to compile instead of silently never retiring.
 */
export interface LifecycleMemoryStore extends MemoryStore {
  /**
   * Supersede: set `validTo` on these semantic facts in `scope`. Nothing is
   * deleted and it is reversible; a retired fact leaves `search` and `count`
   * but `get` still returns it for audit. Returns how many were retired now.
   */
  retire(scope: MemoryScope, ids: string[], at?: number): Promise<number>;
  /**
   * Every row in the scope's workspace, live or retired, whose `derivedFrom`
   * cites any of `sourceIds`. The forget read-back: after a delete it must be
   * empty.
   */
  listDerived(scope: MemoryScope, sourceIds: string[], limit?: number): Promise<MemoryRecord[]>;
}

/** Ceiling on one cascade, per level and in depth (`cascade.ts`). */
export const CASCADE_MAX_DEPTH = 4;
export const CASCADE_MAX_PER_LEVEL = 1000;
export const LIST_DERIVED_MAX = 1000;

export class MemoryCascadeLimitError extends Error {}

/**
 * True when the record is filed under exactly this scope: same user, agent,
 * session and subject, an absent dimension matching only an absent one.
 *
 * Reads narrow (a NULL dimension is shared, so a customer reads workspace-level facts); mutations must not. A retire
 * at one customer's scope that matched through the read rule hid a workspace-level fact from every other customer.
 * Every retire, in both stores and in the consolidator, matches on this instead.
 */
export function ownsScope(record: Pick<MemoryRecord, 'scope'>, scope: MemoryScope): boolean {
  const r = record.scope;
  return r.workspaceId === scope.workspaceId
    && (r.userId || undefined) === (scope.userId || undefined)
    && (r.agentId || undefined) === (scope.agentId || undefined)
    && (r.sessionId || undefined) === (scope.sessionId || undefined)
    && (r.subjectId || undefined) === (scope.subjectId || undefined);
}

/**
 * Keyword scoring, deliberately not embeddings.
 *
 * `harness.md` specifies keyword top-k for semantic recall. Embeddings cost a
 * model call on the request path, and for workspace facts ("their plan is Pro",
 * "billing contact is X") exact terms beat similarity — the failure mode of
 * embeddings here is confidently returning a near-miss fact.
 */
export class InMemoryMemoryStore implements LifecycleMemoryStore {
  private readonly records: MemoryRecord[] = [];

  /** The scope rule plus both unowned-conversation rules, as the SQL applies them. */
  private visible(record: MemoryRecord, scope: MemoryScope): boolean {
    return scopeMatches(record.scope, scope) && !isUnownedConversation(record)
      && !this.derivedFromUnownedConversation(record);
  }

  /** `derivedFromUnownedConversationExclusion` in postgres-store.ts: a source episode with no owner. */
  private derivedFromUnownedConversation(record: MemoryRecord): boolean {
    return (record.derivedFrom ?? []).some((id) => this.records.some((source) =>
      source.id === id && source.tier === 'episodic'
      && source.scope.workspaceId === record.scope.workspaceId && isUnownedConversation(source)));
  }

  async write(input: Omit<MemoryRecord, 'id' | 'createdAt'> & Partial<Pick<MemoryRecord, 'id' | 'createdAt'>>): Promise<MemoryRecord> {
    if (!input.scope?.workspaceId) {
      // Failing loudly here is the whole point: an unscoped write is a
      // cross-tenant leak waiting to be read back.
      throw new Error('memory write requires scope.workspaceId');
    }
    const record: MemoryRecord = {
      ...input,
      scope: recordScope(input.scope),
      id: input.id ?? randomUUID(),
      createdAt: input.createdAt ?? Date.now(),
    } as MemoryRecord;
    this.records.push(record);
    return record;
  }

  async search(query: MemoryQuery): Promise<MemoryRecord[]> {
    if (!query.scope?.workspaceId) {
      throw new Error('memory search requires scope.workspaceId');
    }
    assertReadableScope(query.scope);
    const tagsAny = query.tagsAny ?? [];
    const candidates = this.records.filter((r) => {
      if (!this.visible(r, query.scope)) return false;
      if (r.validTo !== undefined) return false;
      if (query.tiers && !query.tiers.includes(r.tier)) return false;
      if (r.tier === 'prospective') {
        if (!query.includeFulfilled && r.fulfilledAt) return false;
        if (query.dueBefore !== undefined && (r.dueAt ?? Infinity) > query.dueBefore) return false;
      }
      if (tagsAny.length && !(r.tags ?? []).some((t) => tagsAny.includes(t))) return false;
      // Excluded before the limit, as the Postgres store does.
      const excluded = query.excludeTags?.[r.tier];
      if (excluded?.length && (r.tags ?? []).some((t) => excluded.includes(t))) return false;
      return true;
    });
    const recency = (a: MemoryRecord, b: MemoryRecord) => (b.occurredAt ?? b.createdAt) - (a.occurredAt ?? a.createdAt);

    // The same prune, weights and order as PostgresMemoryStore.keywordLane.
    const terms = normaliseTerms(query.terms);
    if (!terms.length) {
      candidates.sort(tagsAny.length ? recency : (a, b) => (b.importance ?? 0) - (a.importance ?? 0) || recency(a, b));
      return candidates.slice(0, query.limit ?? 20);
    }
    const df = terms.map((t) => candidates.filter((r) => recordHasTerm(r.content, r.tags, t)).length);
    const weighted = weighTerms(terms, candidates.length, df);
    const scoreOf = new Map<MemoryRecord, number>();
    for (const r of candidates) {
      let s = 0;
      for (const { term, weight } of weighted) if (recordHasTerm(r.content, r.tags, term)) s += weight;
      scoreOf.set(r, s);
    }
    const ranked = candidates.filter((r) => (scoreOf.get(r) ?? 0) > 0);
    ranked.sort((a, b) => (scoreOf.get(b)! - scoreOf.get(a)!) || (b.importance ?? 0) - (a.importance ?? 0) || recency(a, b));
    return ranked.slice(0, query.limit ?? 20);
  }

  async get(scope: MemoryScope, id: string): Promise<MemoryRecord | null> {
    assertReadableScope(scope);
    const found = this.records.find((r) => r.id === id);
    // Scope is re-checked on read, not just on search — an id is guessable and
    // must not be a way around tenant isolation.
    if (!found || !this.visible(found, scope)) return null;
    return found;
  }

  async markFulfilled(scope: MemoryScope, id: string, at = Date.now()): Promise<void> {
    const found = await this.get(scope, id);
    if (found) found.fulfilledAt = at;
  }

  async count(scope: MemoryScope, tier: MemoryTier): Promise<number> {
    assertReadableScope(scope);
    return this.records.filter((r) => r.tier === tier && r.validTo === undefined && this.visible(r, scope)).length;
  }

  async delete(scope: MemoryScope, ids: string[]): Promise<void> {
    assertReadableScope(scope);
    const deleted: string[] = [];
    for (const id of ids) {
      const index = this.records.findIndex((r) => r.id === id && this.visible(r, scope));
      if (index >= 0) deleted.push(...this.records.splice(index, 1).map((r) => r.id));
    }
    // The cascade twin of `cascadeDerivedDelete`: workspace-wide, seeded only
    // from ids this call actually deleted, bounded the same way.
    let level = deleted;
    for (let depth = 0; level.length > 0; depth += 1) {
      const cited = new Set(level);
      const next = this.records.filter((r) => r.tier === 'semantic'
        && r.scope.workspaceId === scope.workspaceId
        && (r.derivedFrom ?? []).some((source) => cited.has(source)));
      if (next.length === 0) break;
      if (depth >= CASCADE_MAX_DEPTH || next.length > CASCADE_MAX_PER_LEVEL) {
        throw new MemoryCascadeLimitError(`forget cascade exceeds ${CASCADE_MAX_DEPTH} levels x ${CASCADE_MAX_PER_LEVEL} rows`);
      }
      const drop = new Set(next.map((r) => r.id));
      for (let i = this.records.length - 1; i >= 0; i -= 1) {
        if (drop.has(this.records[i]!.id)) this.records.splice(i, 1);
      }
      level = [...drop];
    }
  }

  async retire(scope: MemoryScope, ids: string[], at = Date.now()): Promise<number> {
    assertReadableScope(scope);
    let retired = 0;
    for (const record of this.records) {
      if (record.tier !== 'semantic' || record.validTo !== undefined) continue;
      if (!ids.includes(record.id) || !this.visible(record, scope) || !ownsScope(record, scope)) continue;
      record.validTo = at;
      retired += 1;
    }
    return retired;
  }

  async listDerived(scope: MemoryScope, sourceIds: string[], limit = LIST_DERIVED_MAX): Promise<MemoryRecord[]> {
    if (!scope?.workspaceId) throw new Error('memory listDerived requires scope.workspaceId');
    const cited = new Set(sourceIds);
    return this.records
      .filter((r) => r.scope.workspaceId === scope.workspaceId && (r.derivedFrom ?? []).some((id) => cited.has(id)))
      .slice(0, Math.min(limit, LIST_DERIVED_MAX));
  }
}
