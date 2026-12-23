/**
 * Agent memory tiers.
 *
 * The four-part split (working / episodic / semantic / procedural) is the CoALA
 * taxonomy the field has converged on. The categories are not neuroscience
 * cosplay — each has a genuinely different access pattern, update frequency and
 * retrieval mechanism, which is why collapsing them into one vector store makes
 * retrieval unpredictable.
 *
 * Two additions beyond CoALA, both requested and both real:
 *
 * - **prospective** — "remember to do X later". Not a standard CoALA category,
 *   but it is the tier that already exists in this product as BullMQ jobs
 *   (followup_reminder, medicine_reminder). Modelling it as memory rather than
 *   scheduling is what lets the agent reason about its own pending intentions.
 * - **hierarchical** — not a tier but a property: summaries of summaries, so a
 *   long history stays inside a context budget.
 */

export type MemoryTier =
  | 'working'
  | 'episodic'
  | 'semantic'
  | 'procedural'
  | 'prospective';

/**
 * Every memory write is scoped. Shared memory without scoping is how one
 * tenant's agent reads another's data — the failure mode the 2026 shared-memory
 * work is entirely about. `workspaceId` is mandatory; the rest narrow further.
 */
export interface MemoryScope {
  /** Tenant. Always required — there is no unscoped read or write. */
  workspaceId: string;
  /**
   * The signed-in operator (JWT `userId` / users.id). Omit for memory every
   * teammate in the workspace may see. Never an email.
   */
  userId?: string;
  /** Narrows to one agent. Omit for workspace-wide (shared) memory. */
  agentId?: string;
  /**
   * How a READ treats the agent axis. Absent is the legacy narrowing rule: the agent's own records plus every
   * agentless (shared) record. `'exact'` is persistent-Bubble visibility: only records written under this exact
   * `agentId`. An agentless record is never read into a Bubble — a NULL agent is missing provenance, not permission
   * to share. Requires `agentId`; without one the read fails closed. Ignored by `write()`, which stores the record's
   * scope, not a query mode.
   */
  agentVisibility?: 'exact';
  /** Narrows to one conversation. Omit for memory that outlives a session. */
  sessionId?: string;
  /** Narrows to one end customer. */
  subjectId?: string;
}

/**
 * Refuse a read that asked for exact-agent visibility without naming the agent.
 * Falling back to shared memory there would hand a Bubble everyone's records.
 */
export function assertReadableScope(scope: MemoryScope): void {
  if (scope.agentVisibility === 'exact' && !scope.agentId) {
    throw new Error('exact agent visibility requires scope.agentId');
  }
}

/** The scope a record is stored under: read-mode flags are not part of it. */
export function recordScope(scope: MemoryScope): MemoryScope {
  const { agentVisibility: _readMode, ...stored } = scope;
  return stored;
}

export interface MemoryRecord {
  id: string;
  tier: MemoryTier;
  scope: MemoryScope;
  /** The content itself. Kept as text so every tier is searchable the same way. */
  content: string;
  /** Free-form tags used for cheap keyword narrowing before ranking. */
  tags?: string[];
  createdAt: number;
  /** Episodic events are about a moment; this is that moment, not the write time. */
  occurredAt?: number;
  /**
   * Prospective only: when this intention becomes due. Nothing fires before it.
   */
  dueAt?: number;
  /** Prospective only: set once acted on, so it is not surfaced twice. */
  fulfilledAt?: number;
  /**
   * How many raw records this one summarises. 0 for an original observation,
   * higher for consolidated or hierarchical summaries.
   */
  derivedFrom?: string[];
  /** Higher wins when the working set is trimmed to budget. */
  importance?: number;
  /**
   * Who produced the text. Absent on records written before provenance
   * existed. The exact-fact gate states as "on file" only what a caller or an
   * operator said, never what a model wrote — see `fact-gate.ts`.
   */
  origin?: MemoryOrigin;
  /** The agent run that wrote it: the run ledger's id, when the run had one. */
  sourceRunId?: string;
  /**
   * Semantic only: when this fact was retired (superseded). A retired fact is
   * never searched or counted, but `get()` still returns it, so what replaced
   * what stays auditable. Clearing it restores the fact.
   */
  validTo?: number;
}

/**
 * - `conversation`: a turn transcript; `caller:` lines are the caller's words,
 *   `agent:` lines are model output.
 * - `consolidated`: distilled by a model from the `derivedFrom` records.
 * - `operator`: entered by a person in the workspace.
 */
export type MemoryOrigin = 'conversation' | 'consolidated' | 'operator';

export interface MemoryQuery {
  scope: MemoryScope;
  tiers?: MemoryTier[];
  /** Keyword terms. Deliberately not embeddings — see WorkingMemoryAssembler. */
  terms?: string[];
  /**
   * Only records carrying at least one of these tags, exactly (no ILIKE), newest first. The fact gate's category
   * lookup (`cat:phone`).
   */
  tagsAny?: string[];
  limit?: number;
  /** Prospective only: return intentions due at or before this time. */
  dueBefore?: number;
  includeFulfilled?: boolean;
  /**
   * Per tier, drop rows carrying any of these tags BEFORE the limit, so rows a reader will not show cannot use up its
   * slots. Keyed by tier because the same tag means different things in different tiers: an unverified episode is
   * shown (masked), an unverified fact is not.
   */
  excludeTags?: Partial<Record<MemoryTier, string[]>>;
}

/**
 * Scope matching is *narrowing*, not equality.
 *
 * A record scoped to the workspace only is visible to every agent in that
 * workspace; a record scoped to an agent is visible only when querying as that
 * agent. This is what makes workspace-level records genuinely shared memory
 * while keeping tenant isolation absolute.
 */
export function scopeMatches(record: MemoryScope, query: MemoryScope): boolean {
  // Tenant isolation is not negotiable and is checked first.
  if (record.workspaceId !== query.workspaceId) return false;
  if (record.userId && record.userId !== query.userId) return false;
  if (query.agentVisibility === 'exact') {
    // Bubble visibility: the record must carry this exact agent. Agentless
    // records do not match, whatever their origin.
    if (!query.agentId || record.agentId !== query.agentId) return false;
  } else if (record.agentId && record.agentId !== query.agentId) {
    return false;
  }
  if (record.sessionId && record.sessionId !== query.sessionId) return false;
  if (record.subjectId && record.subjectId !== query.subjectId) return false;
  return true;
}

/**
 * A record that holds someone's words, or a model's distillation of them, but
 * names nobody they belong to: no user, subject, agent or session.
 *
 * The narrowing rule above reads a missing dimension as "shared", so such a
 * record would be read by every caller of the business. That is how an
 * anonymous phone caller's words reached the next customer. These records are
 * therefore read by nobody — not shared, not owned. What may be shared across a
 * workspace is what an operator put there, or a plain fact with no caller in it.
 *
 * `origin` absent is a record written before provenance: it is judged by the
 * same tests `fact-gate.ts` uses — the `caller:` episode format, or a
 * `derivedFrom` list, which only consolidation writes. Mirrored in SQL by
 * `UNOWNED_CONVERSATION_EXCLUSION` in `postgres-store.ts`.
 */
export function isUnownedConversation(record: MemoryRecord): boolean {
  const { userId, subjectId, agentId, sessionId } = record.scope;
  if (userId || subjectId || agentId || sessionId) return false;
  if (record.origin === 'conversation' || record.origin === 'consolidated') return true;
  if (record.origin !== undefined) return false;
  return record.content.startsWith('caller:') || Boolean(record.derivedFrom?.length);
}
