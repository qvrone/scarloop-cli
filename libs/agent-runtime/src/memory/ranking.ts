import type { MemoryRecord } from './types.js';

/**
 * The memory ranking rule, shared by both stores so the in-memory store the unit specs use ranks exactly as the SQL
 * in postgres-store.ts does.
 *
 *   1. a record must match minTermMatches(terms) of the query terms
 *   2. matched-term count, descending
 *   3. the same count weighted by idf over this query's candidates, descending
 *   4. importance, descending (absent last)
 *   5. recency, descending
 *
 * The model never chooses memory: this rule and the scope filter do.
 */

/** Trimmed, lower-cased, de-duplicated, empty ones dropped. */
export function searchTerms(terms: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of terms ?? []) {
    const t = raw.trim().toLowerCase();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Two matching terms, or one when the prompt has only one content term. */
export function minTermMatches(terms: readonly string[]): number {
  return terms.length >= 2 ? 2 : 1;
}

function matches(record: MemoryRecord, term: string): boolean {
  if (record.content.toLowerCase().includes(term)) return true;
  return (record.tags ?? []).some((tag) => tag.toLowerCase().includes(term));
}

/**
 * Apply rule 1 and order by 2–5. `candidates` are already scope-filtered.
 * N and df count the candidates that match at least one term, as the SQL does.
 */
export function rankByTerms(candidates: MemoryRecord[], rawTerms: readonly string[]): MemoryRecord[] {
  const terms = searchTerms(rawTerms);
  const hits = candidates
    .map((record) => ({ record, m: terms.map((t): number => (matches(record, t) ? 1 : 0)) }))
    .filter((h) => h.m.some((x) => x === 1));
  const n = hits.length;
  const df = terms.map((_, i) => hits.reduce((s, h) => s + h.m[i], 0));
  const min = minTermMatches(terms);
  return hits
    .map((h) => ({
      record: h.record,
      matched: h.m.reduce((s, x) => s + x, 0),
      weighted: h.m.reduce((s, x, i) => s + x * (Math.log((n + 1) / (df[i] + 1)) + 1), 0),
    }))
    .filter((h) => h.matched >= min)
    .sort((a, b) =>
      b.matched - a.matched
      || b.weighted - a.weighted
      || (b.record.importance ?? -Infinity) - (a.record.importance ?? -Infinity)
      || (b.record.occurredAt ?? b.record.createdAt) - (a.record.occurredAt ?? a.record.createdAt))
    .map((h) => h.record);
}
