import type { MemoryStore } from './store.js';
import { prefilterLimit, renderMemoryLine, UNVERIFIED_TAG } from './trust.js';
import type { MemoryRecord, MemoryScope } from './types.js';
import { PROCEDURAL_ADVISORY_HEADER, PROCEDURAL_LIMITS, renderProceduralLine, selectProcedural } from './procedural.js';

/**
 * Working memory: assembled per run, never stored.
 *
 * It is the in-context slice — what the model actually sees this turn. Because
 * it is assembled from the durable tiers rather than persisted, a run can be
 * killed and retried without leaving state behind, which is what makes
 * concurrent runs across tenants safe.
 *
 * The budget is the point. Without one, memory grows until it either blows the
 * context window or quietly evicts the most relevant thing to make room for the
 * most recent.
 */

export interface WorkingMemoryBudget {
  /** Rough character budget. Cheap and deterministic — no tokeniser needed. */
  maxChars: number;
  maxProcedural: number;
  maxSemantic: number;
  maxEpisodic: number;
  maxProspective: number;
}

export const DEFAULT_WORKING_BUDGET: WorkingMemoryBudget = {
  maxChars: 6000,
  maxProcedural: 3,
  maxSemantic: 8,
  maxEpisodic: 6,
  maxProspective: 5,
};

export interface WorkingMemory {
  procedural: MemoryRecord[];
  semantic: MemoryRecord[];
  episodic: MemoryRecord[];
  /** Intentions already due. Not everything pending — only what is actionable now. */
  prospective: MemoryRecord[];
  /**
   * Every rendered line, both tiers, in section order. For logs and counts only: the prompt is built from
   * `trustedText` and `quotedText`, never from this.
   */
  text: string;
  /** Lines from records a person in the business entered (origin `operator`), and the rules. */
  trustedText: string;
  /**
   * Lines from records the caller authored or a model distilled from the caller (origin `conversation`,
   * `consolidated`, or unknown). Quoted data: the agent wraps it in the run's nonce envelope, never renders it as
   * trusted text.
   */
  quotedText: string;
  /** What was dropped to fit the budget, so truncation is never silent. */
  droppedForBudget: number;
  /** Ids of the rules that loaded, so an owner can see a trigger miss. */
  proceduralLoaded: string[];
}

/**
 * Rule memory.render_by_origin: the trust tier a record renders in. The origin is set by the writer (the harness),
 * never by the model. Only what a person in the business entered is trusted; caller words, model distillations of
 * them, and rows of unknown origin are quoted.
 */
export type MemoryRenderTier = 'trusted' | 'quoted';
export const RENDER_BY_ORIGIN_RULE = 'memory.render_by_origin';
export function renderTierOf(record: Pick<MemoryRecord, 'origin'>): MemoryRenderTier {
  return record.origin === 'operator' ? 'trusted' : 'quoted';
}

/** The heading suffix of a tier filled by the recency fallback, not by a term match. */
export const RECENCY_FALLBACK_LABEL = 'no keyword match: most recent';

export class WorkingMemoryAssembler {
  constructor(
    private readonly store: MemoryStore,
    private readonly budget: WorkingMemoryBudget = DEFAULT_WORKING_BUDGET,
  ) {}

  async assemble(scope: MemoryScope, terms: string[], now = Date.now()): Promise<WorkingMemory> {
    // Procedural is loaded by selection, not search: a bounded pool, then the deterministic trigger selector (`always`
    // first, then trigger matches, cap maxProcedural). "Most important, then newest" loaded the wrong rule whenever a
    // workspace kept more than three. Semantic rows the prompt will not show (unverified) are excluded BEFORE the
    // limit (a store that cannot filter by tag is asked for more and cut after), so many unverified facts cannot push
    // the grounded ones out of the block.
    const semanticQuery = { excludeTags: { semantic: [UNVERIFIED_TAG] }, limit: prefilterLimit(this.budget.maxSemantic) };
    const [proceduralPool, semanticHits, episodicHits, prospective] = await Promise.all([
      this.store.search({ scope, tiers: ['procedural'], limit: PROCEDURAL_LIMITS.pool }),
      this.store.search({ scope, tiers: ['semantic'], terms, ...semanticQuery }),
      this.store.search({ scope, tiers: ['episodic'], terms, limit: this.budget.maxEpisodic }),
      this.store.search({
        scope,
        tiers: ['prospective'],
        dueBefore: now,
        limit: this.budget.maxProspective,
      }),
    ]);
    const procedural = selectProcedural(proceduralPool, terms, this.budget.maxProcedural);

    // A tier whose terms matched nothing falls back to the existing recency path (no terms), and the block says so, so
    // the model is never told a recent record is a relevant one. Two matching terms are required (ranking.ts), which a
    // very short prompt often cannot meet.
    const asked = terms.some((t) => t.trim());
    const fallback = async (hits: MemoryRecord[], tier: 'semantic' | 'episodic', limit: number) =>
      asked && hits.length === 0
        ? { records: await this.store.search({ scope, tiers: [tier], ...(tier === 'semantic' ? semanticQuery : { limit }) }), recency: true }
        : { records: hits, recency: false };
    const [semanticPick, episodicPick] = await Promise.all([
      fallback(semanticHits, 'semantic', this.budget.maxSemantic),
      fallback(episodicHits, 'episodic', this.budget.maxEpisodic),
    ]);
    const episodic = episodicPick.records;
    const label = (heading: string, recency: boolean) =>
      recency ? `${heading} (${RECENCY_FALLBACK_LABEL})` : heading;

    // A fact the harness could not tie to the caller's words is stored but never loaded into a prompt.
    const semantic = semanticPick.records.filter((record) => renderMemoryLine(record) !== null).slice(0, this.budget.maxSemantic);

    // Order is the priority order for trimming: how to act, then durable facts,
    // then what is due, then history. History is the first thing to lose.
    const trimmable: Array<[string, MemoryRecord[]]> = [
      [label('Known facts', semanticPick.recency), semantic],
      ['Due now', prospective],
      [label('Recent events', episodicPick.recency), episodic],
    ];

    const lines: string[] = [];
    const parts: Record<MemoryRenderTier, string[]> = { trusted: [], quoted: [] };
    let used = 0;
    let dropped = 0;

    // Procedural is emitted unconditionally, ahead of the budget.
    //
    // It used to sit in the same loop as the other tiers, which meant a budget
    // too small for its header silently discarded the rules — the agent would
    // then act with facts and history but no policy, which is worse than acting
    // with nothing. "Rules must survive" is an invariant, so procedural claims
    // its space first and the remaining tiers divide what is left. A budget
    // smaller than the rules themselves is honoured by overshooting rather than
    // by dropping them.
    if (procedural.length > 0) {
      // Rules are entered by an approved person (procedural.ts writes origin operator).
      lines.push(PROCEDURAL_ADVISORY_HEADER);
      parts.trusted.push(PROCEDURAL_ADVISORY_HEADER);
      used += PROCEDURAL_ADVISORY_HEADER.length;
      for (const record of procedural) {
        const line = renderProceduralLine(record.content);
        lines.push(line);
        parts.trusted.push(line);
        used += line.length;
      }
    }

    for (const [heading, records] of trimmable) {
      if (records.length === 0) continue;
      const header = `## ${heading}`;
      if (used + header.length > this.budget.maxChars) {
        dropped += records.length;
        continue;
      }
      lines.push(header);
      used += header.length;
      // The section heading is repeated in each tier that has a line under it.
      const headed: Record<MemoryRenderTier, boolean> = { trusted: false, quoted: false };
      for (let i = 0; i < records.length; i++) {
        const line = renderMemoryLine(records[i]) ?? '';
        if (used + line.length > this.budget.maxChars) {
          // Trim from the bottom of this section — once one line misses, the rest go.
          dropped += records.length - i;
          break;
        }
        lines.push(line);
        const tier = renderTierOf(records[i]);
        if (!headed[tier]) {
          parts[tier].push(header);
          headed[tier] = true;
        }
        parts[tier].push(line);
        used += line.length;
      }
    }

    return {
      procedural,
      semantic,
      episodic,
      prospective,
      text: lines.join('\n'),
      trustedText: parts.trusted.join('\n'),
      quotedText: parts.quoted.join('\n'),
      droppedForBudget: dropped,
      proceduralLoaded: procedural.map((r) => r.id),
    };
  }
}
