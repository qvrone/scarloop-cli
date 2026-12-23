// The edge recorder, so the site memory knows which click on which page led where and the planner can work out the
// fastest checked way to a page.
//
//   edgeFacts      one edge(P1, A, P2) from the page facts of the read before a click and the read after it.
//   reconcileEdges what to assert and what to retire: a click A on P1 leads to one page; when it now leads to P3, the
//                  old edge to P2 is no longer true and is retired (append-and-retire, never deleted, D2). The same
//                  edge seen again is not written again, so a store does not grow with every visit.
//   recordEdge     the two through the real store.
//   liveEdges      the edges the planner may use: not retired, and their link has a live link_safe_at on the page the
//                  edge starts from, so a path can never go through a link that could change
//                  something or sign the person out. Enough to READ a page through; a stored path, which follows links
//                  without reading each page first, uses navEdges (link-ok.mjs): these edges narrowed to link_ok links.
//                  ("confirmed since the last asset_build change" waits for the asset_build builder, which does not
//                  exist yet; until then no asset_build fact can be loaded, fact-loader.mjs.)
import { factKey, makeFact } from './facts.mjs';
import { MAX_LOAD_LIMIT } from './store.mjs';

export const EDGE_BUILDER = Object.freeze({ name: 'edge_recorder', version: '1' });

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isLive = (f) => isObj(f) && f.validTo === undefined;
const isEdge = (f) => isObj(f) && f.kind === 'edge' && Array.isArray(f.args) && f.args.length === 3;
/** (P1, A) as one key: an action on a page leads to exactly one page at a time. */
const fromKey = (f) => JSON.stringify([f.args[0], f.args[1]]);

/** The page ref of one read: its one live page fact, or why there is none to use. */
function pageOf(facts) {
  if (!Array.isArray(facts)) return { why: 'no facts' };
  let ref = null;
  for (const f of facts) {
    if (!isLive(f) || f.kind !== 'page' || !Array.isArray(f.args) || typeof f.args[1] !== 'string') continue;
    // Two different pages in one read cannot say where the click started or ended, so nothing is recorded.
    if (ref !== null && ref !== f.args[1]) return { why: 'the read holds more than one page' };
    ref = f.args[1];
  }
  return ref === null ? { why: 'the read holds no page fact' } : { ref };
}

/**
 * edge(P1, A, P2) made by edge_recorder, or no fact with `failed` saying why.
 * @param {{before: object[], after: object[], actionId: string, base: {src: string, runId: string, auditSeq: number,
 *   validFrom: number, evidence: string}}} input
 * @returns {{facts: object[], failed?: string}}
 */
export function edgeFacts(input) {
  if (!isObj(input)) return { facts: [], failed: 'edgeFacts takes {before, after, actionId, base}' };
  const p1 = pageOf(input.before);
  if (p1.why) return { facts: [], failed: `before: ${p1.why}` };
  const p2 = pageOf(input.after);
  if (p2.why) return { facts: [], failed: `after: ${p2.why}` };
  const b = isObj(input.base) ? input.base : {};
  try {
    const f = makeFact({
      kind: 'edge', args: [p1.ref, input.actionId, p2.ref], builder: EDGE_BUILDER,
      src: b.src, runId: b.runId, auditSeq: b.auditSeq, validFrom: b.validFrom, evidence: b.evidence,
    });
    return { facts: [f] };
  } catch (e) {
    return { facts: [], failed: typeof e?.code === 'string' ? e.code : 'the edge fact was refused' };
  }
}

/**
 * What to write for these new edges against the live facts: new edges not already live, and the live edges whose (P1,
 * A) now leads elsewhere. Retired history in `liveFacts` is ignored.
 * @returns {{assert: object[], retire: object[]}}
 */
export function reconcileEdges(liveFacts, newFacts) {
  const live = (Array.isArray(liveFacts) ? liveFacts : []).filter((f) => isLive(f) && isEdge(f));
  const liveKeys = new Set(live.map(factKey));
  // The last new edge per (P1, A) wins: one action leads to one page.
  const byFrom = new Map();
  for (const f of Array.isArray(newFacts) ? newFacts : []) if (isEdge(f)) byFrom.set(fromKey(f), f);
  const assert = [];
  for (const f of byFrom.values()) if (!liveKeys.has(factKey(f))) assert.push(f);
  const retire = [];
  const retiredKeys = new Set();
  for (const old of live) {
    const neu = byFrom.get(fromKey(old));
    if (!neu || neu.args[2] === old.args[2]) continue;
    const k = factKey(old);
    if (!retiredKeys.has(k)) { retiredKeys.add(k); retire.push(old); }
  }
  return { assert, retire };
}

/**
 * Records one click's edge in the store: the new edge appended, then each conflicting old edge retired from the new
 * edge's validFrom. Appended first, so a crash in between leaves both live and the next record retires the old one
 * (reconcileEdges retires it even when the new edge is already live); it never leaves the click with no edge at all.
 * @returns {{appended: number, retired: number, failed?: string}}
 */
export function recordEdge(store, site, input) {
  if (!isObj(store) || typeof store.append !== 'function' || typeof store.load !== 'function' || typeof store.retire !== 'function') {
    throw new TypeError('recordEdge needs the site store');
  }
  if (store.mode === 'off') return { appended: 0, retired: 0 };
  const made = edgeFacts(input);
  if (made.facts.length === 0) return { appended: 0, retired: 0, failed: made.failed ?? 'no edge' };
  const loaded = store.load(site, { limit: MAX_LOAD_LIMIT });
  const plan = reconcileEdges(Array.isArray(loaded?.facts) ? loaded.facts : [], made.facts);
  let appended = 0;
  if (plan.assert.length > 0) {
    const r = store.append(site, plan.assert);
    if (Number.isSafeInteger(r?.appended)) appended = r.appended;
  }
  let retired = 0;
  const at = made.facts[0].validFrom;
  for (const old of plan.retire) {
    try {
      // A clock that went back must not retire a fact before it began (the store refuses that).
      store.retire(site, factKey(old), Math.max(at, old.validFrom));
      retired += 1;
    } catch (e) {
      // Another writer retired it first: what this call wanted is already true.
      if (e?.code !== 'STORE_NOT_LIVE') throw e;
    }
  }
  return { appended, retired };
}

/**
 * The live edges as [P1, A, P2] tuples, in the order given, each once: the edge is not retired and its action has a
 * live link_safe_at(P1, A) on the edge's OWN page. A component id names the same-looking link on every page, so
 * safety judged on another page says nothing about this one ("Account" can be /account here and /logout there). The
 * legacy site-wide link_safe(A) is never read here.
 * @returns {Array<[string, string, string]>}
 */
export function liveEdges(facts) {
  const list = Array.isArray(facts) ? facts : [];
  const safe = new Set();
  for (const f of list) {
    if (isLive(f) && f.kind === 'link_safe_at' && Array.isArray(f.args) && f.args.length === 2
      && typeof f.args[0] === 'string' && typeof f.args[1] === 'string') safe.add(fromKey(f));
  }
  const out = [];
  const seen = new Set();
  for (const f of list) {
    if (!isLive(f) || !isEdge(f) || !safe.has(fromKey(f))) continue;
    const k = factKey(f);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push([f.args[0], f.args[1], f.args[2]]);
  }
  return out;
}
