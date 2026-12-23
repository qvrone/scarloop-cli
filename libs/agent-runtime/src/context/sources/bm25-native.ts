// The counting half of the BM25 ranker, done by the Rust addon (crates/scarloop-index, `bm25Windows`).
//
// Rule RS6-NATIVE-BM25-1: `rankedHits` (retrieval.ts) needs, for a query, the number of overlapping line windows in
// the corpus, their total length, how many windows hold each query term, and the term frequencies of the windows that
// hold any. That is a pass over every byte of every file, and it is the part that grows with the corpus. The Rust
// addon does the pass whenever it loads (measured faster than TypeScript from a single file up); the TypeScript ranker
// answers only when it cannot. The scoring (idf, saturation, length normalisation, the order of the sum) stays in
// retrieval.ts and is the same expression for both paths, so the scores are identical, not close.
//
// A fallback is never silent. When the addon is missing, will not load, predates `bm25Windows`, throws on this
// input, or is switched off with SCARLOOP_NATIVE_INDEX=off, the reason goes to the `onFallback` sink (a console.warn
// by default) and into the provenance the caller gets back.

import { loadIndexAddonFunction, warnNativeOnce, type AddonLocation } from '../../native/index-addon.js';

export type Bm25Unavailable =
  | 'disabled_by_env'
  | 'addon_not_found'
  | 'addon_load_failed'
  | 'addon_predates_bm25'
  | 'addon_call_failed';

/** Which engine counted the windows, and when it was not the Rust one, why. A string tag: the backend compiles without strictNullChecks. */
export type RankerProvenance =
  | { ranker: 'rust'; addon: string; ms: number; files: number; windows: number }
  | { ranker: 'typescript'; reason: Bm25Unavailable | 'no_terms'; detail: string; ms: number; files: number };

export interface Bm25FallbackEvent {
  reason: Bm25Unavailable;
  detail: string;
  files: number;
}

export interface NativeBm25Options extends AddonLocation {
  /** Where each fallback is reported. Default: console.warn. */
  onFallback?: (event: Bm25FallbackEvent) => void;
}

/** What the addon returns: the corpus totals and the windows that hold a query term, with their frequencies. */
export interface WindowStats {
  docCount: number;
  totalLen: number;
  /** Windows holding each query term, in the order of the terms given. */
  df: number[];
  /** `[file, startLine, endLine, len, ...tf]` per window with at least one query term, file order then line order. */
  windows: number[][];
}

type Bm25WindowsFn = (texts: string[], terms: string[], chunkLines: number, chunkStride: number) => string;

// Logged once per process per reason (warnNativeOnce); every result still says which path answered.
const warnFallback = (e: Bm25FallbackEvent): void => {
  warnNativeOnce('bm25', e.reason);
};

export type WindowStatsResult =
  | { status: 'native'; stats: WindowStats; addon: string; ms: number }
  | { status: 'typescript'; reason: Bm25Unavailable; detail: string };

/**
 * Window statistics for `terms` over `texts` from the Rust addon, or the reason it was not used. `terms` must be
 * the distinct lower-case terms `identifierTerms` made from the query. The reason has already been reported to the
 * sink when this returns.
 */
export function nativeWindowStats(
  texts: readonly string[],
  terms: readonly string[],
  chunk: { lines: number; stride: number },
  options: NativeBm25Options = {},
): WindowStatsResult {
  const sink = options.onFallback ?? warnFallback;
  const fail = (reason: Bm25Unavailable, detail: string): WindowStatsResult => {
    sink({ reason, detail, files: texts.length });
    return { status: 'typescript', reason, detail };
  };
  const loaded = loadIndexAddonFunction<Bm25WindowsFn>('bm25Windows', options);
  if (loaded.status === 'unavailable') return fail(loaded.reason === 'addon_missing_function' ? 'addon_predates_bm25' : loaded.reason, loaded.detail);

  const t0 = performance.now();
  try {
    const stats = JSON.parse(loaded.fn([...texts], [...terms], chunk.lines, chunk.stride)) as WindowStats;
    return { status: 'native', stats, addon: loaded.name, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return fail('addon_call_failed', (e instanceof Error ? e.message : String(e)).slice(0, 400));
  }
}
