// Retrieval over one collection revision. Three methods over the same files: exact (literal and symbol definition),
// ranked (BM25 over identifier sub-words) and graph (added by the caller from the code map). Fused by reciprocal rank,
// then cut to a token allowance by skipping whole items, never by cutting one.
//
// "Ranked" is lexical on purpose: no embeddings and no provider call. It is deterministic, so the same revision and
// query always give the same hits.

import { CONTEXT_SOURCE_LIMITS } from './limits.js';
import { COLLECTION_LIMITS } from './collection-policy.js';
import type { CodeMap } from './code-graph.js';
import { nativeWindowStats, type NativeBm25Options, type RankerProvenance } from './bm25-native.js';

export const CONTEXT_RETRIEVAL_LIMITS = {
  minTokenAllowance: 200,
  defaultTokenAllowance: 2_000,
  maxTokenAllowance: 8_000,
  bytesPerToken: 3,
  maxQueryChars: 256,
  maxHits: 20,
  exactContextLines: 3,
  chunkLines: 12,
  chunkStride: 6,
  bm25K1: 1.2,
  bm25B: 0.75,
  rrfK: 60,
  /** Each method's best candidates that enter fusion; at most 20 hits leave it. */
  maxCandidatesPerMethod: 200,
  graphSeedFiles: 3,
  maxReadLines: 200,
  maxReadBytes: CONTEXT_SOURCE_LIMITS.maxReadSpanBytes,
  maxRelatedDepth: 3,
  defaultRelatedDepth: 1,
  maxImpactFiles: COLLECTION_LIMITS.maxUsableMembers,
  maxRelatedNodes: 100,
  maxSymbolsPerFile: 200,
  maxImportsPerFile: 200,
  maxMergedSpanLines: 40,
  toolTimeoutMs: 30_000,
} as const;

/** What the gateway's `{ ok, outcome, value }` wrapper (and a refused repeat's note) adds around a tool's value. */
const RESULT_WRAPPER_CHARS = 256;

/**
 * Rule RESULT-BUDGET-1: the characters of a context tool's result the model is shown whole before a spill. Derived,
 * not hand-set: `fitResult` keeps `estimateTokens(JSON.stringify(result)) <= allowance`, and a token is
 * `bytesPerToken` bytes, so a result at the default allowance is at most `allowance * bytesPerToken` characters (a
 * character is at least one byte) plus the wrapper. A call that asks for a larger `maxTokens` is cut on a marker
 * boundary (`markerSafeEnd`) and spilled with a spillId the model reads the rest of with read_spill.
 */
export function contextResultBudgetChars(allowanceTokens: number = CONTEXT_RETRIEVAL_LIMITS.defaultTokenAllowance): number {
  return allowanceTokens * CONTEXT_RETRIEVAL_LIMITS.bytesPerToken + RESULT_WRAPPER_CHARS;
}

const R = CONTEXT_RETRIEVAL_LIMITS;

export interface CorpusFile {
  path: string;
  sourceId: string;
  sha256: string;
  text: string;
}

export type RetrievalMethod = 'exact' | 'ranked' | 'graph';

export interface Candidate {
  path: string;
  startLine: number;
  endLine: number;
  method: RetrievalMethod;
  score: number;
  reason: string;
  /** Weighted RRF: a symbol definition counts double. Default 1. */
  weight?: number;
}

export interface FusedHit {
  path: string;
  startLine: number;
  endLine: number;
  methods: RetrievalMethod[];
  score: number;
  reasons: string[];
}

/** A ceiling, not a guess: UTF-8 bytes / 3, rounded up. */
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / R.bytesPerToken);
}

/** Lines of a view: a trailing newline ends the last line (same rule as text-view.ts). */
export function viewLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Every line prefixed with its number: file text is never shown as structure (AC-09). */
export function numberLines(text: string, startLine: number): string {
  return text
    .split('\n')
    .map((line, i) => `${startLine + i}| ${line}`)
    .join('\n');
}

const STOP = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'not', 'but', 'its']);

/** Identifier-aware terms: `getUserName2` → get, user, name, getusername2 (and the digit run). */
export function identifierTerms(text: string): string[] {
  const out: string[] = [];
  for (const word of text.split(/[^A-Za-z0-9]+/)) {
    if (!word) continue;
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([A-Za-z])([0-9])/g, '$1 $2')
      .replace(/([0-9])([A-Za-z])/g, '$1 $2')
      .split(' ');
    for (const part of parts) {
      const t = part.toLowerCase();
      if (t.length > 1 && !STOP.has(t)) out.push(t);
    }
    const whole = word.toLowerCase();
    if (parts.length > 1 && whole.length > 1) out.push(whole);
  }
  return out;
}

const byPathLine = (a: { path: string; startLine: number }, b: { path: string; startLine: number }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : a.startLine - b.startLine;

function span(line: number, total: number, around: number): { startLine: number; endLine: number } {
  return { startLine: Math.max(1, line - around), endLine: Math.min(total, line + around) };
}

/**
 * Lines containing `query`. A symbol defined with exactly that name ranks
 * first, then case-sensitive lines, then case-insensitive ones.
 */
export function exactHits(files: readonly CorpusFile[], query: string, map?: CodeMap): Candidate[] {
  const q = query.trim();
  if (!q) return [];
  const lower = q.toLowerCase();
  const out: Candidate[] = [];
  for (const file of files) {
    const lines = viewLines(file.text);
    const defs = new Set(
      (map?.files.get(file.path)?.symbols ?? []).filter((s) => s.name === q).map((s) => s.line),
    );
    lines.forEach((line, i) => {
      const n = i + 1;
      let score = 0;
      let reason = '';
      if (defs.has(n)) {
        score = 3;
        reason = `defines ${q}`;
      } else if (line.includes(q)) {
        score = 2;
        reason = `contains "${q}"`;
      } else if (line.toLowerCase().includes(lower)) {
        score = 1;
        reason = `contains "${q}" (any case)`;
      }
      if (score > 0) {
        out.push({ path: file.path, ...span(n, lines.length, R.exactContextLines), method: 'exact', score, reason, ...(score === 3 ? { weight: 2 } : {}) });
      }
    });
  }
  return out.sort((a, b) => b.score - a.score || byPathLine(a, b));
}

/**
 * BM25 over overlapping line windows; a window with no query term never scores.
 *
 * The window counting is done by the Rust addon when it loads; `rankedHitsTypescript` (the original ranker, kept as
 * the reference and the fallback) answers otherwise, and every fallback is reported (bm25-native.ts). Both paths
 * score with the same expression, so the hits are equal.
 */
export function rankedHits(files: readonly CorpusFile[], query: string, options: NativeBm25Options = {}): Candidate[] {
  return rankedHitsWithProvenance(files, query, options).hits;
}

/** `rankedHits` plus which engine counted the windows (and, when it was not Rust, why). */
export function rankedHitsWithProvenance(files: readonly CorpusFile[], query: string, options: NativeBm25Options = {}): { hits: Candidate[]; provenance: RankerProvenance } {
  const t0 = performance.now();
  const qTerms = [...new Set(identifierTerms(query))];
  const elapsed = () => Math.round(performance.now() - t0);
  if (qTerms.length === 0) return { hits: [], provenance: { ranker: 'typescript', reason: 'no_terms', detail: 'the query has no terms', ms: elapsed(), files: files.length } };
  const counted = nativeWindowStats(files.map((f) => f.text), qTerms, { lines: R.chunkLines, stride: R.chunkStride }, options);
  if (counted.status === 'typescript') {
    const hits = rankedHitsTypescript(files, query);
    return { hits, provenance: { ranker: 'typescript', reason: counted.reason, detail: counted.detail, ms: elapsed(), files: files.length } };
  }
  const { stats } = counted;
  if (stats.docCount === 0) return { hits: [], provenance: { ranker: 'rust', addon: counted.addon, ms: elapsed(), files: files.length, windows: 0 } };
  const avg = stats.totalLen / stats.docCount || 1;
  const out: Candidate[] = [];
  for (const w of stats.windows) {
    let score = 0;
    const matched: string[] = [];
    for (let i = 0; i < qTerms.length; i++) {
      const f = w[4 + i];
      if (f === 0) continue;
      const n = stats.df[i];
      const idf = Math.log(1 + (stats.docCount - n + 0.5) / (n + 0.5));
      score += (idf * f * (R.bm25K1 + 1)) / (f + R.bm25K1 * (1 - R.bm25B + (R.bm25B * w[3]) / avg));
      matched.push(qTerms[i]);
    }
    if (score > 0) out.push({ path: files[w[0]].path, startLine: w[1], endLine: w[2], method: 'ranked', score, reason: `terms ${matched.join(', ')}` });
  }
  out.sort((a, b) => b.score - a.score || byPathLine(a, b));
  return { hits: out, provenance: { ranker: 'rust', addon: counted.addon, ms: elapsed(), files: files.length, windows: stats.windows.length } };
}

/** The original TypeScript ranker: the reference the native path must equal, and the fallback when it cannot run. */
export function rankedHitsTypescript(files: readonly CorpusFile[], query: string): Candidate[] {
  const qTerms = [...new Set(identifierTerms(query))];
  if (qTerms.length === 0) return [];
  interface Doc { path: string; startLine: number; endLine: number; tf: Map<string, number>; len: number }
  const docs: Doc[] = [];
  for (const file of files) {
    // Each line tokenized once; windows overlap, so they share line terms.
    const lineTerms = viewLines(file.text).map((line) => identifierTerms(line));
    for (let start = 0; start < lineTerms.length; start += R.chunkStride) {
      const end = Math.min(lineTerms.length, start + R.chunkLines);
      const tf = new Map<string, number>();
      let len = 0;
      for (let i = start; i < end; i++) {
        for (const t of lineTerms[i]) tf.set(t, (tf.get(t) ?? 0) + 1);
        len += lineTerms[i].length;
      }
      docs.push({ path: file.path, startLine: start + 1, endLine: end, tf, len });
      if (end === lineTerms.length) break;
    }
  }
  if (docs.length === 0) return [];
  const avg = docs.reduce((s, d) => s + d.len, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const t of qTerms) df.set(t, docs.filter((d) => d.tf.has(t)).length);
  const out: Candidate[] = [];
  for (const d of docs) {
    let score = 0;
    const matched: string[] = [];
    for (const t of qTerms) {
      const f = d.tf.get(t) ?? 0;
      if (f === 0) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += (idf * f * (R.bm25K1 + 1)) / (f + R.bm25K1 * (1 - R.bm25B + (R.bm25B * d.len) / avg));
      matched.push(t);
    }
    if (score > 0) out.push({ path: d.path, startLine: d.startLine, endLine: d.endLine, method: 'ranked', score, reason: `terms ${matched.join(', ')}` });
  }
  return out.sort((a, b) => b.score - a.score || byPathLine(a, b));
}

/**
 * Reciprocal-rank fusion over each method's list, then candidates of one file
 * whose spans overlap or touch merge into one hit. A hit scores the sum over
 * methods of its best rank in each: agreement between methods counts, many
 * lines matched by one method do not outvote a better single match.
 */
export function fuseHits(lists: readonly Candidate[][]): FusedHit[] {
  const scored: (Candidate & { rrf: number })[] = [];
  for (const list of lists) {
    list.slice(0, R.maxCandidatesPerMethod).forEach((c, rank) => scored.push({ ...c, rrf: (c.weight ?? 1) / (R.rrfK + rank + 1) }));
  }
  scored.sort((a, b) => b.rrf - a.rrf || byPathLine(a, b));

  const hits: FusedHit[] = [];
  const best = new Map<FusedHit, Map<RetrievalMethod, number>>();
  const byFile = new Map<string, FusedHit[]>();
  for (const c of scored) {
    const into = (byFile.get(c.path) ?? []).find(
      (h) =>
        h.path === c.path &&
        c.startLine <= h.endLine + 1 &&
        c.endLine >= h.startLine - 1 &&
        Math.max(h.endLine, c.endLine) - Math.min(h.startLine, c.startLine) + 1 <= R.maxMergedSpanLines,
    );
    if (into) {
      into.startLine = Math.min(into.startLine, c.startLine);
      into.endLine = Math.max(into.endLine, c.endLine);
      const per = best.get(into)!;
      if ((per.get(c.method) ?? 0) < c.rrf) {
        into.score += c.rrf - (per.get(c.method) ?? 0);
        per.set(c.method, c.rrf);
      }
      if (!into.methods.includes(c.method)) into.methods.push(c.method);
      if (!into.reasons.includes(c.reason)) into.reasons.push(c.reason);
    } else {
      const hit: FusedHit = { path: c.path, startLine: c.startLine, endLine: c.endLine, methods: [c.method], score: c.rrf, reasons: [c.reason] };
      best.set(hit, new Map([[c.method, c.rrf]]));
      hits.push(hit);
      byFile.set(c.path, [...(byFile.get(c.path) ?? []), hit]);
    }
  }
  return hits.sort((a, b) => b.score - a.score || byPathLine(a, b));
}

/**
 * Keep items in rank order while their cost fits. An item that does not fit is
 * skipped whole and counted; a smaller later one may still fit.
 */
export function fitAllowance<T>(
  items: readonly T[],
  allowance: number,
  cost: (item: T) => number,
): { kept: T[]; omitted: number; tokensUsed: number } {
  const kept: T[] = [];
  let omitted = 0;
  let tokensUsed = 0;
  for (const item of items) {
    const c = cost(item);
    if (tokensUsed + c > allowance) {
      omitted++;
      continue;
    }
    kept.push(item);
    tokensUsed += c;
  }
  return { kept, omitted, tokensUsed };
}
