// (design C1, D7 amendment (4)): which links a stored path may follow without reading each page first.
//
// The link table (link-class.mjs) says a link LOOKS safe to read through (link_safe_at(P, C)): that is enough to read a
// page, because the AI looks at what it lands on. A stored path follows links blind, so it uses only links it has also
// SEEN work: each run that followed link C on page P and read back the page it led to leaves one link_reach(P, C, R).
//
//   recordReach  one link_reach(P, C, R) per run R, through the real store (the same run again adds nothing).
//   linkOk       link_ok(P, C) = a live link_safe_at(P, C) AND live link_reach(P, C, R) from >= needed DISTINCT runs.
//                Distinct runs, not reach lines, are counted: one run that loops over a link proves it once.
//                Only reaches on or after the latest live link_safe_at count.
//                link_ok is derived here every time and never stored (the fact loader refuses it by name), so it goes
//                the moment an unsafe read retires link_safe_at, while the reaches themselves stay as history.
//   okLinks      every (P, C) that is link_ok.
//   navEdges     the live edges (edges.mjs liveEdges) whose (P1, A) is link_ok: the edges stored_path may use.
import { factKey, makeFact } from './facts.mjs';
import { liveEdges } from './edges.mjs';
import { LINK_CLASS_BUILDER } from './link-class.mjs';
import { MAX_LOAD_LIMIT } from './store.mjs';

/** D7 amendment (4): three distinct runs, so one lucky run or one retry loop never makes a link blind-followable. */
export const LINK_OK_RUNS = 3;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isLive = (f) => isObj(f) && f.validTo === undefined;
const isStr = (v) => typeof v === 'string' && v !== '';
/** (P, C) as one key, the same shape edges.mjs uses for an edge's (P1, A). */
const pairKey = (p, c) => JSON.stringify([p, c]);

const isSafeAt = (f) => isLive(f) && f.kind === 'link_safe_at' && Array.isArray(f.args) && f.args.length === 2
  && isStr(f.args[0]) && isStr(f.args[1]);
const isReach = (f) => isLive(f) && f.kind === 'link_reach' && Array.isArray(f.args) && f.args.length === 3
  && isStr(f.args[0]) && isStr(f.args[1]) && isStr(f.args[2]);

/**
 * The live link_safe_at pairs and, per pair, the distinct runs with a live reach that counts. An unsafe read retires
 * the mark; when a later read asserts the link safe again, the link may now lead somewhere else (the planted-link
 * case, T21), so the reaches seen before that are history and the link has to be seen working again from the new mark
 * on. A mark with no readable time counts no reach (we cannot place reaches after it). A pair with no live mark
 * counts all its live reaches: it is not ok anyway, and the count says how close it was.
 */
function index(facts) {
  const list = Array.isArray(facts) ? facts : [];
  const safe = new Map(); // key -> [P, C], in first-seen order
  const line = new Map(); // key -> validFrom of the latest live mark
  for (const f of list) {
    if (!isSafeAt(f)) continue;
    const k = pairKey(f.args[0], f.args[1]);
    if (!safe.has(k)) safe.set(k, [f.args[0], f.args[1]]);
    const at = Number.isFinite(f.validFrom) ? f.validFrom : Infinity;
    if (!line.has(k) || at > line.get(k)) line.set(k, at);
  }
  const runs = new Map(); // key -> Set of run ids
  for (const f of list) {
    if (!isReach(f)) continue;
    const k = pairKey(f.args[0], f.args[1]);
    if (line.has(k) && !(Number.isFinite(f.validFrom) && f.validFrom >= line.get(k))) continue;
    let s = runs.get(k);
    if (!s) { s = new Set(); runs.set(k, s); }
    s.add(f.args[2]);
  }
  return { safe, runs };
}

const neededOf = (opts) => (isObj(opts) && Number.isSafeInteger(opts.needed) && opts.needed > 0 ? opts.needed : LINK_OK_RUNS);

/**
 * Whether link C on page P is link_ok. `reasons` says what is missing (short, never echoes the page or the id).
 * @returns {{ok: boolean, reasons: string[], reaches: number}}
 */
export function linkOk(facts, page, id, opts = {}) {
  const needed = neededOf(opts);
  const { safe, runs } = index(facts);
  const k = pairKey(page, id);
  const reaches = runs.get(k)?.size ?? 0;
  const reasons = [];
  if (!safe.has(k)) reasons.push('the link has no live link_safe_at on this page, so it is only read through, never followed blind');
  if (reaches < needed) reasons.push(`the link was reached by ${reaches} distinct run(s); a stored path needs ${needed}`);
  return { ok: reasons.length === 0, reasons, reaches };
}

/** The [P, C] pairs that are link_ok, in the order their link_safe_at first appears. */
export function okLinks(facts, opts = {}) {
  const needed = neededOf(opts);
  const { safe, runs } = index(facts);
  const out = [];
  for (const [k, pair] of safe) if ((runs.get(k)?.size ?? 0) >= needed) out.push(pair);
  return out;
}

/** The live edges whose (P1, A) is link_ok, in liveEdges' order: the only edges a stored path follows. */
export function navEdges(facts, opts = {}) {
  const ok = new Set(okLinks(facts, opts).map(([p, c]) => pairKey(p, c)));
  if (ok.size === 0) return [];
  return liveEdges(facts).filter(([p1, a]) => ok.has(pairKey(p1, a)));
}

/**
 * Records that run `runId` followed link `id` on page `page` and read the page it led to: one link_reach(P, C, R),
 * made by link_class. The run id is the fact's R and its runId. A live reach by the same run is not written again, so
 * a run that follows the link many times still counts once and the store does not grow with every click.
 * @param {{page: string, id: string, runId: string, at: number, base: {src: string, auditSeq: number, evidence: string}}} input
 * @returns {{appended: number, failed?: string}}
 */
export function recordReach(store, site, input) {
  if (!isObj(store) || typeof store.append !== 'function' || typeof store.load !== 'function') {
    throw new TypeError('recordReach needs the site store');
  }
  if (store.mode === 'off') return { appended: 0 };
  if (!isObj(input)) return { appended: 0, failed: 'recordReach takes {page, id, runId, at, base}' };
  const b = isObj(input.base) ? input.base : {};
  let f;
  try {
    f = makeFact({
      kind: 'link_reach', args: [input.page, input.id, input.runId], builder: LINK_CLASS_BUILDER,
      src: b.src, runId: input.runId, auditSeq: b.auditSeq, validFrom: input.at, evidence: b.evidence,
    });
  } catch (e) {
    return { appended: 0, failed: typeof e?.code === 'string' ? e.code : 'the link_reach fact was made wrong' };
  }
  const loaded = store.load(site, { limit: MAX_LOAD_LIMIT });
  const key = factKey(f);
  if ((Array.isArray(loaded?.facts) ? loaded.facts : []).some((g) => isReach(g) && factKey(g) === key)) return { appended: 0 };
  const r = store.append(site, [f]);
  return { appended: Number.isSafeInteger(r?.appended) ? r.appended : 0 };
}
