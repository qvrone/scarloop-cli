import { findSensitiveSpans, type ScrubCategory } from './scrub.js';

/**
 * relevance-ranked keyword recall, shared by both stores so a ranking cannot pass on one store and fail on the other.
 *
 * Stays on ILIKE (no tsvector, pg_trgm or embeddings: migration 122+ is
 * deferred). Each search counts, over the scope's rows, how many hold each
 * term; a term in more than DF_PRUNE_RATIO of them says nothing about which
 * row is meant ("you", "appointment", "क्या") and is dropped. This is
 * data-driven, so it needs no English stopword list and does not penalise
 * Hindi or any other script. Below DF_PRUNE_MIN_ROWS rows the counts are too
 * small to trust and nothing is dropped.
 *
 * Each kept term then scores ln(rows / rows holding it), so one rare term
 * ("reference") outweighs several common ones ("hello", "again", "tell").
 * Measured on evals/lanes/X/46ca8ac630: a plain count of kept terms found the
 * right episode in 0 of 20 reachable trials; the weighted sum in 10 of 20.
 */
export const DF_PRUNE_RATIO = 0.3;
export const DF_PRUNE_MIN_ROWS = 20;
/** Records the fact gate fetches by category tag before the recency window. */
export const CATEGORY_LOOKUP_LIMIT = 5;

export interface WeightedTerm {
  term: string;
  weight: number;
}

/** Trimmed, lowercased, de-duplicated, non-empty: the form both stores match on. */
export function normaliseTerms(terms: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of terms ?? []) {
    const t = raw.trim().toLowerCase();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * Prune and weigh `terms` given `total` rows in scope and `df[i]` rows holding
 * `terms[i]`. Below the minimum row count every term is kept with weight 1. If
 * pruning would drop every term, all are kept with weight 1: a question made
 * only of common words must still filter, never fall back to "no terms".
 */
export function weighTerms(terms: readonly string[], total: number, df: readonly number[]): WeightedTerm[] {
  if (total < DF_PRUNE_MIN_ROWS) return terms.map((term) => ({ term, weight: 1 }));
  const kept: WeightedTerm[] = [];
  terms.forEach((term, i) => {
    const n = df[i] ?? 0;
    if (n > DF_PRUNE_RATIO * total) return;
    kept.push({ term, weight: Math.log(total / Math.max(n, 1)) });
  });
  return kept.length ? kept : terms.map((term) => ({ term, weight: 1 }));
}

/** ILIKE pattern for a term, with LIKE's own wildcards escaped so `_` and `%` match themselves. */
export function ilikePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The in-memory twin of `content ILIKE p OR any tag ILIKE p`. */
export function recordHasTerm(content: string, tags: readonly string[] | undefined, term: string): boolean {
  if (content.toLowerCase().includes(term)) return true;
  return (tags ?? []).some((tag) => tag.toLowerCase().includes(term));
}

/** The tag for a category. Carries the category only, never a value. */
export function categoryTag(category: ScrubCategory): string {
  return `cat:${category.toLowerCase()}`;
}

/**
 * Category tags for the scrub categories found in caller text, using the same
 * detector the fact gate reads values with. The value stays in `content`, the
 * exact-match side; the tag says only that a value of this kind is there.
 */
export function categoryTags(callerText: string): string[] {
  const out: string[] = [];
  for (const { category } of findSensitiveSpans(callerText)) {
    const tag = categoryTag(category);
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}
