// What makes a data call USABLE as the `page_call` rung, and the inputs the site rule reads for it. Scarloop sends no
// request (I3): `page_call` opens a learned deep link and reads what the page itself fires, so everything here is a
// COUNT or a COMPARISON the host does in memory.
//
//   compareRows(callRows, screenRows)   the rows read through the call's key paths against the rows the screen read in the
//                     same run: equal only when the same rows in the same order, cell by cell in canonical form (numbers
//                     as the shortest decimal, text trimmed and cut at 256 characters, as the runner's tags are made).
//                     No rows on either side is no evidence, never a match. Fail closed: a different order is a mismatch.
//   callProven(facts, K)                call_proven(K), a boolean made from counts in the run and never stored (D9): the
//                     call feeds a table; it is a GET; the same shape (the latest call_shape) was seen on >= 3 distinct
//                     runs; and >= 5 distinct runs (DESIGN) each read the table both ways with equal rows AND read_class@1
//                     held in that run (call_read), with no mismatch and no audit difference after them. A shape change,
//                     a mismatch or an audit difference puts the count back to 0.
//   auditDue(facts, K, {assetChanged})  the screen is also read on every 10th use (DESIGN) and after any asset change.
//   recordEquivalence / recordAudit / recordUse(store, site, ...)  one call_equiv / call_audit / call_use fact; the
//                     rows are compared in memory and only the verdict is kept (I1: no cell, no row count, no value).
//   recordLink(store, site, ...)        link(U, Pattern) + link_param facts of a deep link (link-pattern.mjs).
//   pageCallInputs(facts, spec)         the rule's inputs for one step's page_call (reads_table, deep_link, link_ok,
//                     link_filled, feeds, page_made, call_proven, signed_in, fresh), each from its builder, plus `why`
//                     in plain words when page_call is not ready. The filled URL is NOT in the result.
//   deepLinkUrl(facts, spec)            the filled URL, for the run that executes the step: held in memory by the caller
//                     for that step, never written (D7, T19).
import { loadFacts } from './fact-loader.mjs';
import { factKey, makeFact } from './facts.mjs';
import { linkSafe } from './link-class.mjs';
import { fillLink } from './link-fill.mjs';
import { deepLinkId, linkPatternFacts } from './link-pattern.mjs';
import { linkOk } from './link-ok.mjs';
import { MAX_APPEND_FACTS, MAX_LOAD_LIMIT } from './store.mjs';

export const PAGE_CALL_BUILDER = Object.freeze({ name: 'page_call', version: '1' });
/** DESIGN: checked equivalences, on distinct runs, before a call is proven. */
export const EQUIVALENCES_NEEDED = 5;
/** DESIGN: after promotion, the screen is also read on every 10th use. */
export const AUDIT_EVERY = 10;
/** read_class@1's visit count, kept here so a call is proven only while its shape is still the one seen that often. */
export const SHAPE_VISITS_NEEDED = 3;

const MAX_CELL = 256;
const NUMBER_CELL = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v !== '';
const isLive = (f) => isObj(f) && f.validTo === undefined && Array.isArray(f.args);
const nonNegInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);

/** A cell in the one form both sides compare in (the runner's canonicalLeaf and observe-host's cellForms agree). */
function canonCell(c) {
  if (typeof c === 'number') {
    if (!Number.isFinite(c)) return null;
    return c === 0 ? '0' : String(c);
  }
  if (typeof c !== 'string') return null;
  const s = c.trim().slice(0, MAX_CELL);
  if (NUMBER_CELL.test(s)) {
    const n = Number(s.replace(/,/g, ''));
    if (Number.isFinite(n) && !String(n).includes('e')) return n === 0 ? '0' : String(n);
  }
  return s;
}

function canonRows(rows) {
  if (!Array.isArray(rows)) return null;
  const out = [];
  for (const r of rows) {
    if (!Array.isArray(r)) return null;
    const cells = r.map(canonCell);
    if (cells.some((c) => c === null)) return null;
    out.push(JSON.stringify(cells));
  }
  return out;
}

/**
 * Whether two readings of the same table agree. `why` never holds a cell or a count of cells' content.
 * `comparable` is false when a reading is missing or empty: that is no evidence either way.
 * @returns {{equal: boolean, comparable: boolean, why: string}}
 */
export function compareRows(callRows, screenRows) {
  const a = canonRows(callRows);
  const b = canonRows(screenRows);
  if (a === null || b === null) return { equal: false, comparable: false, why: 'a reading was not a list of rows of plain cells' };
  if (a.length === 0 || b.length === 0) return { equal: false, comparable: false, why: 'one reading has no rows, so there is nothing to compare' };
  if (a.length !== b.length) return { equal: false, comparable: true, why: 'the two readings have a different number of rows' };
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return { equal: false, comparable: true, why: `row ${i + 1} differs between the two readings` };
  return { equal: true, comparable: true, why: 'every row and cell is the same in both readings' };
}

/** The live facts of one kind whose first arg is K. */
const ofKind = (facts, kind, K) => (Array.isArray(facts) ? facts : []).filter((f) => isLive(f) && f.kind === kind && f.args[0] === K);
const sortedByTime = (list) => list.map((f, i) => ({ f, i })).sort((x, y) => (x.f.validFrom - y.f.validFrom) || (x.i - y.i)).map((x) => x.f);

/** The shape H the call has NOW: the one of its latest call_seen. */
function currentShape(facts, K) {
  const seen = sortedByTime(ofKind(facts, 'call_seen', K));
  return seen.length === 0 ? null : seen[seen.length - 1].args[1];
}

/**
 * call_proven(K) from counts (see the file header). `opts.needed` is for tests of the counting only.
 * @returns {{proven: boolean, matches: number, needed: number, why: string}}
 */
export function callProven(facts, K, opts = {}) {
  const needed = isObj(opts) && Number.isSafeInteger(opts.needed) && opts.needed > 0 ? opts.needed : EQUIVALENCES_NEEDED;
  const no = (matches, why) => ({ proven: false, matches, needed, why });
  const list = Array.isArray(facts) ? facts : [];
  if (ofKind(list, 'feeds', K).length === 0) return no(0, 'no table is known to be filled by this call');
  const call = ofKind(list, 'call', K)[0];
  if (!call || call.args[1] !== 'GET') return no(0, 'the call is not known to be a GET');
  const H = currentShape(list, K);
  if (H === null) return no(0, 'the call has no shape seen yet');
  const visits = new Set(ofKind(list, 'call_seen', K).filter((f) => f.args[1] === H).map((f) => f.args[2])).size;
  if (visits < SHAPE_VISITS_NEEDED) return no(0, `the current shape was seen on ${visits} run(s); ${SHAPE_VISITS_NEEDED} are needed`);
  const reads = new Set(ofKind(list, 'call_read', K).filter((f) => f.args[1] === H).map((f) => f.args[2]));
  const matches = new Set();
  for (const f of sortedByTime([...ofKind(list, 'call_equiv', K), ...ofKind(list, 'call_audit', K)])) {
    const [, h, run, verdict] = f.args;
    if (f.kind === 'call_equiv') {
      if (verdict === 'mismatch') matches.clear();
      else if (h === H && reads.has(run)) matches.add(run);
    } else if (verdict === 'differ') matches.clear();
  }
  if (matches.size < needed) return no(matches.size, `${matches.size} checked equivalence(s) on the current shape; ${needed} are needed`);
  return { proven: true, matches: matches.size, needed, why: `${matches.size} runs read the same rows through the call and on the screen, none differing since` };
}

/**
 * Whether this use of page_call must also read the screen and compare: every AUDIT_EVERY-th use since the count last
 * restarted, and after any change of the page's script bundle (`assetChanged`, from the page reader).
 * @returns {{due: boolean, uses: number, why: string}}
 */
export function auditDue(facts, K, opts = {}) {
  const list = Array.isArray(facts) ? facts : [];
  const resets = ofKind(list, 'call_equiv', K).filter((f) => f.args[3] === 'mismatch').concat(ofKind(list, 'call_audit', K).filter((f) => f.args[3] === 'differ'));
  const since = resets.reduce((m, f) => Math.max(m, f.validFrom), -1);
  const uses = new Set(ofKind(list, 'call_use', K).filter((f) => f.validFrom > since).map((f) => f.args[1])).size;
  if (isObj(opts) && opts.assetChanged === true) return { due: true, uses, why: "the page's scripts changed since the last check" };
  if ((uses + 1) % AUDIT_EVERY === 0) return { due: true, uses, why: `this is use ${uses + 1}, and every ${AUDIT_EVERY}th use is checked against the screen` };
  return { due: false, uses, why: `use ${uses + 1}; the next check is at use ${Math.ceil((uses + 1) / AUDIT_EVERY) * AUDIT_EVERY}` };
}

// ── writers ────────────────────────────────────────────────────────────────────────────────────────────────────

function storedOf(store, site) {
  try {
    const loaded = store.load(site, { limit: MAX_LOAD_LIMIT });
    return Array.isArray(loaded?.facts) ? loaded.facts : [];
  } catch { return []; } // a site file the store does not use gives no history, so nothing is counted
}
const liveAccepted = (stored) => loadFacts(stored).accepted.filter(isLive);

function appendFacts(store, site, facts) {
  const held = new Set(liveAccepted(storedOf(store, site)).map((f) => factKey(f)));
  const fresh = facts.filter((f) => !held.has(factKey(f)));
  let appended = 0;
  for (let k = 0; k < fresh.length; k += MAX_APPEND_FACTS) {
    const r = store.append(site, fresh.slice(k, k + MAX_APPEND_FACTS));
    appended += Number.isSafeInteger(r?.appended) ? r.appended : 0;
  }
  return appended;
}

function needStore(store, who) {
  if (!isObj(store) || typeof store.append !== 'function' || typeof store.load !== 'function') throw new TypeError(`${who} needs the site store`);
}

function make(store, kind, args, i) {
  const b = isObj(i.base) ? i.base : {};
  return makeFact({
    kind, args, src: b.src ?? 'run', builder: PAGE_CALL_BUILDER, runId: i.runId, auditSeq: b.auditSeq, validFrom: i.at,
    evidence: b.evidence, keyId: store.keyId,
  });
}

/**
 * The checks the two comparing writers share. `read` says whether the call was a read in this run's visit under its
 * current shape: only a MATCH needs it (a match counts the run); a difference is always recorded, because a divergence
 * dropped for want of a read would leave the call proven (fail open).
 */
function readOfThisRun(store, site, i) {
  if (!isStr(i.K) || !isStr(i.runId)) return { failed: 'the call and the run are needed' };
  if (nonNegInt(i.at) === null) return { failed: 'the time of the comparison is needed' };
  const facts = liveAccepted(storedOf(store, site));
  const H = currentShape(facts, i.K);
  if (H === null) return { failed: 'the call has no shape seen yet' };
  const read = ofKind(facts, 'call_read', i.K).some((f) => f.args[1] === H && f.args[2] === i.runId);
  return { facts, H, read };
}

const NOT_A_READ = "read_class@1 did not hold for this call in this run's visit, so the run is not counted";

/**
 * One call_equiv(K, H, R, verdict): run R read the table through the call and on the screen. The rows are compared here
 * and dropped; only the verdict is kept. A comparison that cannot be made (no rows, a visit that was not a read) is
 * {failed} and is neither a match nor a mismatch.
 * @param {{K: string, runId: string, at: number, callRows: unknown[][], screenRows: unknown[][], base: object}} input
 * @returns {{verdict: 'match'|'mismatch', proven: boolean, matches: number, appended: number, why: string}|{failed: string}}
 */
export function recordEquivalence(store, site, input) {
  needStore(store, 'recordEquivalence');
  const i = isObj(input) ? input : {};
  const ctx = readOfThisRun(store, site, i);
  if (ctx.failed) return { failed: ctx.failed };
  const cmp = compareRows(i.callRows, i.screenRows);
  if (!cmp.comparable) return { failed: cmp.why };
  const verdict = cmp.equal ? 'match' : 'mismatch';
  if (verdict === 'match' && !ctx.read) return { failed: NOT_A_READ };
  let appended;
  try { appended = appendFacts(store, site, [make(store, 'call_equiv', [i.K, ctx.H, i.runId, verdict], i)]); }
  catch (e) { return { failed: typeof e?.code === 'string' ? `the equivalence fact was refused (${e.code})` : 'the equivalence fact was made wrong' }; }
  const proof = callProven(liveAccepted(storedOf(store, site)), i.K);
  return { verdict, proven: proof.proven, matches: proof.matches, appended, why: cmp.why };
}

/**
 * One call_audit(K, H, R, verdict) after promotion: the call's rows against the screen's, and the call's row count
 * against the page's own pager total when it shows one. A difference puts the count back to 0 (the call is demoted).
 * @returns {{verdict: 'match'|'differ', demoted: boolean, proven: boolean, appended: number, why: string}|{failed: string}}
 */
export function recordAudit(store, site, input) {
  needStore(store, 'recordAudit');
  const i = isObj(input) ? input : {};
  const ctx = readOfThisRun(store, site, i);
  if (ctx.failed) return { failed: ctx.failed };
  const cmp = compareRows(i.callRows, i.screenRows);
  if (!cmp.comparable) return { failed: cmp.why };
  let equal = cmp.equal;
  let why = cmp.why;
  if (equal && i.pagerTotal !== undefined && i.pagerTotal !== null) {
    if (!Number.isSafeInteger(i.pagerTotal) || i.pagerTotal < 0) return { failed: "the page's own row total must be a non-negative integer" };
    if (i.pagerTotal !== i.callRows.length) { equal = false; why = "the call's row count is not the total the page's own pager shows"; }
  }
  const verdict = equal ? 'match' : 'differ';
  if (verdict === 'match' && !ctx.read) return { failed: NOT_A_READ };
  let appended;
  try { appended = appendFacts(store, site, [make(store, 'call_audit', [i.K, ctx.H, i.runId, verdict], i)]); }
  catch (e) { return { failed: typeof e?.code === 'string' ? `the audit fact was refused (${e.code})` : 'the audit fact was made wrong' }; }
  const proof = callProven(liveAccepted(storedOf(store, site)), i.K);
  return { verdict, demoted: !equal, proven: proof.proven, appended, why };
}

/**
 * One call_use(K, R): run R used page_call for K, so the audit count moves. Only a call that is proven now counts.
 * @returns {{appended: number, due?: boolean, failed?: string}}
 */
export function recordUse(store, site, input) {
  needStore(store, 'recordUse');
  const i = isObj(input) ? input : {};
  if (!isStr(i.K) || !isStr(i.runId) || nonNegInt(i.at) === null) return { appended: 0, failed: 'the call, the run and the time are needed' };
  const facts = liveAccepted(storedOf(store, site));
  if (!callProven(facts, i.K).proven) return { appended: 0, failed: 'the call is not proven, so its use is not counted' };
  let appended;
  try { appended = appendFacts(store, site, [make(store, 'call_use', [i.K, i.runId], i)]); }
  catch (e) { return { appended: 0, failed: typeof e?.code === 'string' ? `the use fact was refused (${e.code})` : 'the use fact was made wrong' }; }
  return { appended, due: auditDue(liveAccepted(storedOf(store, site)), i.K, { assetChanged: i.assetChanged === true }).due };
}

/**
 * link(U, Pattern) and link_param(U, Name, Kind) for a deep link found on page `page` as component `id` (D7). The
 * pattern and the names are kept; the values of the link are not even passed in.
 * @returns {{appended: number, deepLink?: string, failed?: string}}
 */
export function recordLink(store, site, input) {
  needStore(store, 'recordLink');
  const i = isObj(input) ? input : {};
  const b = isObj(i.base) ? i.base : {};
  const made = linkPatternFacts({ ...i, base: { src: b.src ?? 'run', auditSeq: b.auditSeq, evidence: b.evidence } });
  if (typeof made.failed === 'string') return { appended: 0, failed: made.failed };
  let appended;
  try { appended = appendFacts(store, site, made.facts); }
  catch (e) { return { appended: 0, failed: typeof e?.code === 'string' ? `the link fact was refused (${e.code})` : 'the link fact was made wrong' }; }
  return { appended, deepLink: deepLinkId(i.page, i.id) };
}

// ── the rule's inputs ──────────────────────────────────────────────────────────────────────────────────────────

/** The stored pattern and slots of deep link U, or null when no live link(U, Pattern) exists. */
function storedLink(facts, U) {
  const link = facts.find((f) => f.kind === 'link' && f.args[0] === U);
  if (!link) return null;
  const slots = facts.filter((f) => f.kind === 'link_param' && f.args[0] === U).map((f) => ({ name: f.args[1], kind: f.args[2] }));
  return { pattern: link.args[1], slots };
}

/**
 * The filled deep-link URL for this step, or why not. Every slot of the pattern needs a value from the step's inputs
 * and every option slot must match a live option of the page (link-fill.mjs); the URL is returned to the caller and
 * written nowhere. A pattern that does not pass link_class@1 any more is never filled.
 * @param {object[]} stored  the site's facts as the store loads them
 * @param {{page: string, link: string, inputs?: Record<string, string>, liveOptions?: object[]}} spec
 * @returns {{url: string|null, why: string}}
 */
export function deepLinkUrl(stored, spec) {
  const no = (why) => ({ url: null, why });
  const s = isObj(spec) ? spec : {};
  const U = deepLinkId(s.page, s.link);
  if (U === '') return no('the step names no deep link');
  const facts = liveAccepted(stored);
  const l = storedLink(facts, U);
  if (!l) return no('no deep link pattern is stored for this link');
  if (!linkSafe({ name: '', href: new URL(l.pattern).pathname, paramNames: l.slots.map((x) => x.name) }).safe) {
    return no('the stored link pattern no longer passes link_class@1');
  }
  const inputs = isObj(s.inputs) ? s.inputs : {};
  const missing = l.slots.filter((x) => !Object.hasOwn(inputs, x.name) || typeof inputs[x.name] !== 'string' || inputs[x.name] === '');
  if (missing.length > 0) return no(`slot ${missing[0].name} has no value from the step's inputs`);
  return fillLink({ pattern: l.pattern, slots: l.slots, inputs, liveOptions: Array.isArray(s.liveOptions) ? s.liveOptions : [] });
}

/**
 * The inputs site_rule@3 reads for one step's page_call, each built from stored facts and this run's facts (never from
 * the caller's word), and why it is not ready. Facts of the rule: reads_table, deep_link, link_ok, link_filled, feeds,
 * page_made, call_proven, signed_in and fresh(S, "page_call").
 *   link_ok(U)   linkOk (>= 3 distinct runs reached the link on its page) and a stored pattern for the link.
 *   fresh        some proven call that feeds the table was made by following this deep link, the pattern is stored,
 *                and the page's scripts have not changed since the last check (`assetChanged` false). signed_in the
 *   caller's live check of the sign-out marker.
 * @param {object[]} stored
 * @param {{step: string, table: string, page: string, link: string, inputs?: object, liveOptions?: object[],
 *   signedIn?: boolean, assetChanged?: boolean}} spec
 * @returns {{facts: Record<string, string[][]>, ready: boolean, why: string, proven: string[]}}
 */
export function pageCallInputs(stored, spec) {
  const s = isObj(spec) ? spec : {};
  const facts = {};
  const put = (pred, tuple) => { (facts[pred] ??= []).push(tuple); };
  const out = (ready, why, proven = []) => ({ facts, ready, why, proven });
  const S = s.step;
  const T = s.table;
  const U = deepLinkId(s.page, s.link);
  if (!isStr(S) || !isStr(T)) return out(false, 'the step names no table to read through a call');
  if (U === '') return out(false, 'the step names no deep link');
  const live = liveAccepted(stored);
  put('reads_table', [S, T]);
  put('deep_link', [S, U]);
  const l = storedLink(live, U);
  const lo = linkOk(live, s.page, s.link);
  if (l && lo.ok) put('link_ok', [U]);
  const url = deepLinkUrl(stored, s);
  if (url.url !== null) put('link_filled', [S, U]);
  for (const f of live) {
    if (f.kind === 'feeds' && f.args[1] === T) put('feeds', [f.args[0], T]);
    if (f.kind === 'page_made' && f.args[1] === U) put('page_made', [f.args[0], U]);
  }
  const proven = [];
  const feeding = new Set(live.filter((f) => f.kind === 'feeds' && f.args[1] === T).map((f) => f.args[0]));
  const proofWhy = [];
  for (const K of feeding) {
    const p = callProven(live, K);
    if (p.proven) { proven.push(K); put('call_proven', [K]); } else proofWhy.push(p.why);
  }
  if (s.signedIn === true) put('signed_in', [S]);
  const made = live.some((f) => f.kind === 'page_made' && f.args[1] === U && proven.includes(f.args[0]));
  const fresh = l !== null && made && proven.length > 0 && s.assetChanged !== true;
  if (fresh) put('fresh', [S, 'page_call']);
  let why;
  if (!l) why = 'no deep link pattern is stored for this link';
  else if (!lo.ok) why = lo.reasons[0];
  else if (feeding.size === 0) why = 'no data call is known to fill this table';
  else if (proven.length === 0) why = proofWhy[0] ?? 'no call is proven';
  else if (!made) why = 'the proven call was not seen fired by this deep link';
  else if (s.assetChanged === true) why = "the page's scripts changed, so the call is read against the screen again first";
  else if (url.url === null) why = url.why;
  else if (s.signedIn !== true) why = 'no signed-in page is open';
  else why = 'a proven call, a link seen working, every slot filled and the person signed in';
  return out(fresh && url.url !== null && s.signedIn === true, why, proven);
}
