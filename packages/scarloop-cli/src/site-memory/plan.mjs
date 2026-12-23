// The shortest checked way from one page to another over what the site memory knows. Code proposes, the rule accepts
// (D8): a breadth-first search proposes each hop over the live edges, and the injected site rule (site_rule@3's
// hop_ok, through rule.hopOk) must accept it before the search may step through it. A hop the rule does not accept
// closes that branch only; the search goes on and finds the next shortest way.
//
// What the search can ever see: the facts pass the fact loader first (each kind only from its own builder, T7), then
// liveEdges keeps the edges that are not retired and whose link is link_safe. So an edge through an unsafe link, a
// retired edge or a forged one is never even offered to the rule.
//
// Deterministic: the edges are sorted by (from, action, to) in code-unit order before the search, so equal-length
// routes give the same path whatever order the store returned the facts in. Only the first MAX_PLAN_EDGES (480) in
// that order are used; when edges were cut and no way was found, the reason says the edge limit was reached. BFS gives
// the fewest hops; maxHops (8 by default, DESIGN) bounds the search, and visited pages make a cycle end.
import { liveEdges } from './edges.mjs';
import { loadFacts } from './fact-loader.mjs';

export const DEFAULT_MAX_HOPS = 8;
const MAX_HOPS_CAP = 64;
/**
 * The site rule takes at most 500 rows; a step slice's other predicates use at most 10, so the edges stay under that.
 *  The planner and stepSlice share it.
 */
export const MAX_PLAN_EDGES = 480;

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const cmpEdge = (x, y) => cmp(x[0], y[0]) || cmp(x[1], y[1]) || cmp(x[2], y[2]);

/**
 * The live edges in the fixed (P1, A, P2) code-unit order, cut to the first MAX_PLAN_EDGES: the same store gives the
 * same edges whatever order its facts come in. Returns a new array; `total` is how many live edges there were.
 * @param {Array<[string, string, string]>} edges
 * @returns {{kept: Array<[string, string, string]>, total: number}}
 */
export function capLiveEdges(edges) {
  const all = (Array.isArray(edges) ? edges : []).slice().sort(cmpEdge);
  return { kept: all.slice(0, MAX_PLAN_EDGES), total: all.length };
}

/**
 * @param {{facts: object[], from: string, to: string, rule: {hopOk: (t: string[], tuples: string[][]) => boolean},
 *   maxHops?: number}} input
 * @returns {{path: Array<{from: string, action: string, to: string}> | null, why: string}}
 */
export function planPath(input) {
  const none = (why) => ({ path: null, why });
  if (input === null || typeof input !== 'object') return none('planPath takes {facts, from, to, rule}');
  const { from, to, rule } = input;
  if (typeof from !== 'string' || from === '' || typeof to !== 'string' || to === '') return none('from and to must be page refs');
  if (rule === null || typeof rule !== 'object' || typeof rule.hopOk !== 'function') return none('no site rule to accept the hops');
  const maxHops = Number.isSafeInteger(input.maxHops) && input.maxHops >= 0 ? Math.min(input.maxHops, MAX_HOPS_CAP) : DEFAULT_MAX_HOPS;
  if (from === to) return { path: [], why: 'already on the page' };

  // The tuples the rule sees: every live edge, sorted, frozen so a rule cannot change what the search walks.
  // At most MAX_PLAN_EDGES of them, the first in that order, so the rule is never handed more rows than it takes.
  const { kept, total } = capLiveEdges(liveEdges(loadFacts(input.facts).accepted));
  const tuples = kept.map((t) => Object.freeze(t));
  Object.freeze(tuples);
  const cut = total > tuples.length;
  const out = new Map();
  for (const t of tuples) {
    let l = out.get(t[0]);
    if (!l) { l = []; out.set(t[0], l); }
    l.push(t);
  }

  /** page -> the accepted hop that first reached it (the BFS tree) */
  const via = new Map();
  const seen = new Set([from]);
  let frontier = [from];
  let unacceptedHops = 0;
  for (let depth = 0; depth < maxHops && frontier.length > 0; depth += 1) {
    const next = [];
    for (const p of frontier) {
      for (const t of out.get(p) ?? []) {
        if (seen.has(t[2])) continue;
        let ok;
        try { ok = rule.hopOk([...t], tuples) === true; } catch {
          // An engine error is not an accepted hop; in shadow the plan just records that it found none.
          return none('the site rule could not be run on a hop');
        }
        if (!ok) { unacceptedHops += 1; continue; }
        seen.add(t[2]);
        via.set(t[2], t);
        if (t[2] === to) {
          const path = [];
          for (let cur = to; cur !== from;) {
            const h = via.get(cur);
            path.push({ from: h[0], action: h[1], to: h[2] });
            cur = h[0];
          }
          path.reverse();
          return { path, why: `the shortest way the site memory knows: ${path.length} hop(s), each accepted by the site rule` };
        }
        next.push(t[2]);
      }
    }
    frontier = next;
  }
  // Its own reason: a way may lie among the edges past the cut, so this is not "not reachable".
  if (cut) {
    return none(`the edge limit was reached: the plan worked with the first ${MAX_PLAN_EDGES} of the ${total} live edges `
      + 'the site memory knows, and found no way within them');
  }
  if (tuples.length === 0) return none('the site memory knows no live edge through a safe link');
  if (frontier.length > 0) return none(`no way within ${maxHops} hop(s)`);
  return none(unacceptedHops > 0
    ? 'no way the site rule accepts every hop of'
    : 'the page is not reachable over the live edges the site memory knows');
}
