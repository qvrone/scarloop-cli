// The step facts the site rule reads before it may use a stored path. A stored path follows remembered links WITHOUT
// reading each page first, so every fact it rests on is built here by code from what the site memory and THIS run saw;
// none is taken from the caller's word. Pure: no store, no files, no model.
//
//   readOnlyOf  read_only(S): every action of the step only reads. navigate and tree only read; a link only reads when
//               linkSafe finds it safe (C1: link_safe is enough to READ through a link, because the AI looks at what it
//               lands on); any other kind (press, select, type, submit, an unknown one) can change something. A malformed
//               action or a list that is not one is `failed` with the reason: nothing is guessed.
//   navPlan     the shortest way over navEdges ONLY (link-ok.mjs: live edges whose link was also seen working by >= 3
//               distinct runs, link_ok). The other edges are taken out of the facts BEFORE the planner runs, so the rule
//               is never even offered a hop through a link that is only read through.
//   navOnlyOf   nav_only(S): a non-empty path whose every hop is one of those edges.
//   locatedOf   located(S) (D4, D11): the step starts from a page read live in THIS run whose structure (struct_fp) is
//               the stored one, and the first hop's link is on that read with exactly one element (a locator; the page
//               reader emits none for two identical links). Otherwise `replan`, with a why naming each check that failed.
//               object put together from stored facts, or a copy of a real one, is never taken for a read of the page.
//               runs at (pageGeneration); a page that changed since the read (a navigation, a reload) moves the
//               generation on, so an older read no longer says what the page is now.
//   freshOf     fresh(S, "stored_path"): every edge of the plan and the stored struct_fp of the start page are live.
//
// Reasons name the check only, never a page ref, an id, an href or a name, because those may be a person's content.
import { loadFacts } from './fact-loader.mjs';
import { linkSafe } from './link-class.mjs';
import { LINK_OK_RUNS, navEdges } from './link-ok.mjs';
import { planPath } from './plan.mjs';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v !== '';
const isLive = (f) => isObj(f) && f.validTo === undefined;
const tupleKey = (t) => JSON.stringify(t);
/** The action kinds that only read: going to an address and reading the accessibility tree. */
const READ_KINDS = new Set(['navigate', 'tree']);
/** An action kind safe to name in a reason (a runner's own word); anything else is not echoed. */
const KIND_WORD = /^[a-z][a-z_-]{0,31}$/;

/**
 * read_only(S) from the step's actions.
 * @returns {{readOnly: true} | {readOnly: false, why: string} | {failed: string}}
 */
export function readOnlyOf(actions) {
  if (!Array.isArray(actions)) return { failed: 'the step\'s actions are not a list' };
  if (actions.length === 0) return { failed: 'no action' };
  // The whole list is checked for shape first: a malformed action anywhere means the step cannot be read, so no
  // read-only answer is given for the rest of it either.
  for (let i = 0; i < actions.length; i += 1) {
    const a = actions[i];
    const n = i + 1;
    if (!isObj(a)) return { failed: `action ${n} is not an object` };
    if (a.kind === undefined || a.kind === null) return { failed: `action ${n} has no kind` };
    if (typeof a.kind !== 'string' || a.kind === '') return { failed: `action ${n} has a kind that is not text` };
    if (a.kind === 'link' && !isObj(a.link)) return { failed: `action ${n} is a link with no link to judge` };
  }
  for (let i = 0; i < actions.length; i += 1) {
    const a = actions[i];
    const n = i + 1;
    if (READ_KINDS.has(a.kind)) continue;
    if (a.kind === 'link') {
      const s = linkSafe(a.link);
      if (s.safe) continue;
      // linkSafe's why never echoes the href or the name.
      return { readOnly: false, why: `action ${n} follows a link that may change something: ${s.why}` };
    }
    const word = KIND_WORD.test(a.kind) ? `a ${a.kind} action` : 'an action of another kind';
    return { readOnly: false, why: `action ${n} is ${word}, which can change something on the page` };
  }
  return { readOnly: true };
}

/**
 * The shortest way from `from` to `to` over link_ok edges only, each hop accepted by `rule.hopOk` (plan.mjs).
 * @returns {{path: Array<{from: string, action: string, to: string}> | null, why: string, hops: number}}
 */
export function navPlan(facts, from, to, rule, opts = {}) {
  const none = (why) => ({ path: null, why, hops: 0 });
  if (!isStr(from) || !isStr(to)) return none('the step names no start page and page to reach, so there is no stored path');
  // Only facts the right builders made (T7), as the planner itself reads them.
  const accepted = loadFacts(facts).accepted;
  const nav = navEdges(accepted, isObj(opts) && opts.needed !== undefined ? { needed: opts.needed } : {});
  if (nav.length === 0) {
    return none(`no link here was seen working by ${LINK_OK_RUNS} distinct runs yet, so there is no stored path; `
      + 'the page is read through instead');
  }
  // Every other edge is left out before planning: a stored path never even considers a link only read through.
  const keep = new Set(nav.map(tupleKey));
  const narrowed = accepted.filter((f) => f.kind !== 'edge' || (Array.isArray(f.args) && keep.has(tupleKey(f.args.slice(0, 3)))));
  const p = planPath({ facts: narrowed, from, to, rule, ...(isObj(opts) && opts.maxHops !== undefined ? { maxHops: opts.maxHops } : {}) });
  if (!Array.isArray(p.path)) return none(`over the links seen working by ${LINK_OK_RUNS} distinct runs: ${p.why}`);
  if (p.path.length === 0) return { path: [], why: p.why, hops: 0 };
  return { path: p.path, why: `${p.why}, over links seen working by ${LINK_OK_RUNS} distinct runs`, hops: p.path.length };
}

const hopTuple = (h) => (isObj(h) && isStr(h.from) && isStr(h.action) && isStr(h.to) ? [h.from, h.action, h.to] : null);
/** The plan's hops as [P1, A, P2], or null when the plan has no usable non-empty path. */
export function planTuples(plan) {
  if (!isObj(plan) || !Array.isArray(plan.path) || plan.path.length === 0) return null;
  const out = [];
  for (const h of plan.path) {
    const t = hopTuple(h);
    if (!t) return null;
    out.push(t);
  }
  return out;
}

/**
 * nav_only(S): every hop of a non-empty path is a navEdges edge of the facts given (when given), else of the plan
 * navPlan made from them.
 */
export function navOnlyOf(plan, facts) {
  const tuples = planTuples(plan);
  if (!tuples) return false;
  if (facts === undefined) return true; // navPlan only ever builds a path from navEdges
  const nav = new Set(navEdges(loadFacts(facts).accepted).map(tupleKey));
  return tuples.every((t) => nav.has(tupleKey(t)));
}

/** The live struct_fp values stored for `page`. */
function storedFps(facts, page) {
  const out = new Set();
  for (const f of loadFacts(facts).accepted) {
    if (isLive(f) && f.kind === 'struct_fp' && Array.isArray(f.args) && f.args[0] === page && isStr(f.args[1])) out.add(f.args[1]);
  }
  return out;
}

/**
 * The handles made by a live read. Module-private and a WeakSet: nothing outside this file can add to it, and a
 * handle no one holds any more is not kept alive by it. Membership is by object identity, so a spread copy, an
 * Object.assign copy or a JSON round trip of a real handle is a different object and is not in it.
 */
const LIVE_HANDLES = new WeakSet();

/**
 * Makes a live handle from the fields of a read of the live page. Only shadow.readLive calls this (a test pins it): the
 * handle stands for "this page was read just now", so it must come from the code that read it. The copy is frozen (and
 * its facts list with it) so no one can move its run or generation on, or slip facts in, after it was made.
 * @param {{runId: string|null, page: string|null, structFp: string|null, facts: object[], ok: boolean, generation?: number|null, failed?: string}} fields
 */
export function mintLiveHandle(fields) {
  if (!isObj(fields)) throw new TypeError('a live handle is made from the fields of a live read');
  const h = Object.freeze({ ...fields, facts: Object.freeze(Array.isArray(fields.facts) ? [...fields.facts] : []) });
  LIVE_HANDLES.add(h);
  return h;
}

/** Whether `x` is a handle mintLiveHandle made (the object itself, not a copy of it). */
export function isLiveHandle(x) {
  return isObj(x) && LIVE_HANDLES.has(x);
}

/** A page generation: a non-negative safe integer (0 is one). */
const isGeneration = (v) => Number.isSafeInteger(v) && v >= 0;

/**
 * located(S) (D4, D11) from the plan's first hop and the live handle of this run (shadow.readLive).
 * @param {{plan: object, live: object, runId: string, generation: number, facts: object[]}} input  generation: the page
 *   generation the step runs at (the step spec's pageGeneration)
 * @returns {{located: boolean, replan: boolean, why: string}}
 */
export function locatedOf(input) {
  const i = isObj(input) ? input : {};
  const tuples = planTuples(i.plan);
  // No stored path: nothing to locate and nothing to plan again.
  if (!tuples) return { located: false, replan: false, why: 'there is no stored path to locate' };
  const no = (why) => ({ located: false, replan: true, why });
  const live = i.live;
  if (!isObj(live)) return no('there is no live read in this run of the page the path starts from');
  // m-e: the facts below are only worth anything if code read them off the page just now; an object of the same shape
  // put together from stored facts, or a copy of a real handle, says nothing about the page as it is.
  if (!isLiveHandle(live)) return no('the handle was not made by a live read, so it says nothing about the page now');
  if (!isStr(live.runId)) return no('there is no live read in this run of the page the path starts from');
  if (!isStr(i.runId)) return no('the step names no run, so no live read can be tied to it');
  // D11: only a read made in this run says what the page is now; a handle from an earlier run is history.
  if (live.runId !== i.runId) return no('the live read is from another run, not this one');
  if (live.ok !== true) return no('the live read in this run did not finish');
  // m-d: within one run the page changes too (a navigation, a reload). The step and the read each name the page
  // generation they belong to; only a read of the generation the step runs at says what the page is for this step.
  if (!isGeneration(i.generation)) return no('the step names no page generation, so no live read can be tied to the page as it is now');
  if (!isGeneration(live.generation)) return no('the live read holds no page generation, so it cannot be tied to the page as it is now');
  if (live.generation !== i.generation) return no('the page changed since the live read (its page generation moved on), so the read is out of date');
  const [from, C] = tuples[0];
  const lf = loadFacts(Array.isArray(live.facts) ? live.facts : []).accepted;
  if (live.page !== from) return no('the live read is of another page than the one the path starts from');
  // Every failed check is named, so the reason says all that differs, not only the first thing found.
  const failed = [];
  const liveFp = lf.find((f) => f.kind === 'struct_fp' && Array.isArray(f.args) && f.args[0] === from)?.args?.[1] ?? live.structFp;
  const stored = storedFps(i.facts, from);
  if (stored.size === 0) failed.push('no struct_fp is stored for the start page');
  else if (!isStr(liveFp) || !stored.has(liveFp)) failed.push('the struct_fp of the live page differs from the stored one');
  const present = lf.some((f) => f.kind === 'component' && Array.isArray(f.args) && f.args[0] === from && f.args[1] === C);
  if (!present) failed.push('the first link of the path is gone from the live page');
  // The reader emits a locator only for an element that resolves to exactly one: none means it is ambiguous.
  else if (!lf.some((f) => f.kind === 'locator' && Array.isArray(f.args) && f.args[0] === C)) {
    failed.push('the first link of the path is ambiguous on the live page (no locator resolves to exactly one element)');
  }
  if (failed.length > 0) return no(failed.join('; '));
  return { located: true, replan: false, why: 'the first link was found once on the page read live in this run at the step\'s page generation, whose struct_fp is the stored one' };
}

/** fresh(S, "stored_path"): every edge of the plan and the stored struct_fp of its start page are live facts. */
export function freshOf(input) {
  const i = isObj(input) ? input : {};
  const tuples = planTuples(i.plan);
  if (!tuples) return false;
  const accepted = loadFacts(i.facts).accepted;
  const edges = new Set();
  for (const f of accepted) {
    if (isLive(f) && f.kind === 'edge' && Array.isArray(f.args) && f.args.length === 3) edges.add(tupleKey(f.args));
  }
  if (!tuples.every((t) => edges.has(tupleKey(t)))) return false;
  return storedFps(accepted, tuples[0][0]).size > 0;
}

/**
 * live_edge for the rule input: the plan's tuples first (so a cap never cuts the path the step rests on), then the other
 * live edges in the planner's order, `cap` in all.
 */
export function liveEdgeRows(planRows, otherRows, cap) {
  const out = [];
  const seen = new Set();
  for (const t of [...(Array.isArray(planRows) ? planRows : []), ...(Array.isArray(otherRows) ? otherRows : [])]) {
    if (out.length >= cap) break;
    const k = tupleKey(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push([...t]);
  }
  return out;
}
