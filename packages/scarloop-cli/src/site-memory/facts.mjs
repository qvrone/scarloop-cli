// Typed site facts, so the AI reasons from what code saw on a site and can tell which facts are still true, where each
// came from and which ones it must find again by reading the page.
//
// A fact is { kind, args, src, builder, runId, auditSeq, validFrom, evidence, hashed, kid? }. Code makes facts; the AI
// never makes one by saying it. What a fact may hold is fixed here, per kind:
//   - `hashedArgs` are always an HMAC under the site's subkey (64 lower-case hex): names, fingerprints, locators,
//     options. A raw value there is refused, so content can only reach the store as a hash.
//   - `clearText` args hold a short text that the page reader promoted to clear (D3); here they must be at most 40
//     characters and 5 words (D3.4), because a longer text is content whatever the counts say.
//   - `hashOrClear` args (a column header) are either a 64-hex HMAC or such a short clear text. A clear text of at most
//     40 characters can never be 64 hex, so the two never mix up.
//   - A fact with any hash carries `kid`, the id of the device key it was made under: when the key changes, those facts
//     can no longer be matched and are dropped at load (D2) instead of being matched wrongly.
//   - No field is ever named cookie, token, header, password, value, authorization or set-cookie, no arg is an object,
//     and a URL or path keeps no query, fragment or user part (D3.7, I1): the knowledge part never holds a session or
//     a typed value, so nothing in it can sign anyone in or leak what a person wrote.
//   - What each slot may hold, so content cannot reach the store in clear outside the hashed slots:
//       id a short token the reader made: a letter, then up to 63 letters, digits, _ .: -
//       ref   at most 256 characters; no ? # or @ anywhere; no whitespace except single spaces in an app name of at
//             most 5 words before the first ':' ("System Settings:window"); a scheme only http: or https: followed by
//             //, so mailto:, tel:, javascript:, data: are refused; no run of 4 or more digits after the origin (a port
//             in the origin is allowed). A word before ':' is a scheme only when it is a known scheme
//             (KNOWN_SCHEMES) or is followed by //; otherwise it is an app name, so "vscode:window", "zoom.us:window"
//             and "iTerm2:window" are apps the way "Finder:window" always was.
//       param a URL parameter NAME: a letter or _, then up to 63 letters, digits, _ .: - [ ], so
//             "_page", "filter[status]" and "sort.by" fit; no space, = & / ? # that would let a name carry a value.
//       clear also refused when it is one of the D3.4 always-content classes: an email (@), a phone number, any run of
//             4 or more digits, a URL (://) or a date.
//     Every refusal names the arg index and the class only, never the value, because the value may be content.
//   - The rest of D3.4 (aria-label and title text, JSON-key variance, window titles never promoted to clear) is the
//     S1b page reader's job: S1a pins what a fact slot may hold, S1b pins what the reader never promotes to clear.
// `live_edge` is derived from edges while they are not retired; it is never stored, so it cannot go stale.
import { fail } from './errors.mjs';
import { siteKeyProblem } from './subkey.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const KEY_ID = /^[0-9a-f]{16}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_REF = 256;
const MAX_CLEAR_CHARS = 40;
const MAX_CLEAR_WORDS = 5;
const MAX_APP_WORDS = 5;
const ID_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):/;
// The schemes a ref may never carry even without //. An app is named like any word ("vscode", "zoom.us"), so only
// these words (and any word followed by //) are read as a scheme. Compared case-insensitively: a browser treats
// JavaScript: as javascript:, so a mixed-case spelling must not pass as an app name.
export const KNOWN_SCHEMES = Object.freeze(['http', 'https', 'mailto', 'tel', 'javascript', 'data', 'file', 'ftp', 'ws', 'wss',
  'blob', 'about', 'sms', 'intent', 'vbscript']);
const KNOWN_SCHEME_SET = new Set(KNOWN_SCHEMES);
// A URL parameter name, shared with link-fill.mjs so a slot name and a stored link_param name obey one rule.
export const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:[\]-]{0,63}$/;
const DIGIT_RUN = /\d{4,}/;
// D3.4 always-content classes for a clear text (values never echoed): [code, words, test]. The one copy of the rule:
// text-class.mjs `contentClass` reads it through `clearTextClass`, so the reader and this check cannot fork.
const PHONE_RE = /\+\d|\d(?:[ .()-]{0,2}\d){6,}/;
const DATE_RE = /\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.]\d{1,2}[/.]\d{4}/;
const CONTENT_CLASSES = Object.freeze([
  ['email', 'an email address', (s) => s.includes('@')],
  ['url', 'a URL', (s) => s.includes('://')],
  ['phone', 'a phone number', (s) => PHONE_RE.test(s)],
  ['date', 'a date', (s) => DATE_RE.test(s)],
  ['number', 'a number of 4 or more digits', (s) => DIGIT_RUN.test(s)],
]);
const WORDS_RE = /\s+/;

/**
 * The D3.4 class of a short text that may never be clear, or null: 'email' | 'url' | 'phone' | 'date' | 'number', or
 * 'long' for more than 40 characters or more than 5 words. Shared by clearProblem and the page reader.
 */
export function clearTextClass(s) {
  if (typeof s !== 'string') return 'long';
  for (const [code, , test] of CONTENT_CLASSES) if (test(s)) return code;
  if (s.length > MAX_CLEAR_CHARS || s.trim().split(WORDS_RE).length > MAX_CLEAR_WORDS) return 'long';
  return null;
}

export const SOURCES = Object.freeze(['watch', 'run', 'read', 'shared']);
export const NEVER_KEPT = Object.freeze(['cookie', 'cookies', 'token', 'header', 'headers', 'password', 'value', 'authorization', 'set-cookie']);
const INPUT_KEYS = new Set(['kind', 'args', 'src', 'builder', 'runId', 'auditSeq', 'validFrom', 'evidence', 'keyId']);
const STORED_KEYS = new Set(['kind', 'args', 'src', 'builder', 'runId', 'auditSeq', 'validFrom', 'evidence', 'hashed', 'kid']);

// Arg types: site = a site key; ref = a page, URL, app:window or path (its shape only, see the header); id = a short
// token made by the reader (c1, f1, t1, u1); hash = 64-hex HMAC; clear = short promoted text; hashOrClear = either;
// int = a non-negative integer; bool; param = a URL parameter name; and fixed word lists.
const T = Object.freeze({
  site: 'site', ref: 'ref', id: 'id', hash: 'hash', clear: 'clear', hashOrClear: 'hashOrClear', int: 'int', bool: 'bool',
  param: 'param', dl: 'dl',
});
// The closed words of a learned desktop path (libs/agent-runtime/src/computer-use/controller/learning.ts).
const CU_VERBS = Object.freeze(['open', 'press', 'type', 'read']);
const CU_GOAL_KINDS = Object.freeze(['text', 'dl']);
const CU_USE_OUTCOMES = Object.freeze(['trial', 'replayed', 'yardstick']);
const DL_MAX = 2000;
/**
 * A learned goal's skeleton (the `dl` slot). The same rule as learning.ts `skeletonProblem`: only the screen's
 * relation names, done, renamed helpers p0.., renamed variables V0.., `_`, `not`, quoted 64-hex hashes and Datalog
 * punctuation. No other word, so no screen text, name or value can be kept in it. Returns a problem or null; the
 * value is never echoed.
 */
export function dlProblem(s, i = 0) {
  if (typeof s !== 'string' || s === '' || s.length > DL_MAX) return `arg ${i} must be a goal skeleton of at most ${DL_MAX} characters`;
  const rest = s.replace(/"[0-9a-f]{64}"/g, '').replace(/\b(?:done|elem|state|app|not|p\d{1,2}|V\d{1,2})\b/g, '').replace(/[ (),.:\-!=_]/g, '');
  return rest === '' ? null : `arg ${i} holds a word outside the goal skeleton's fixed list; a learned goal keeps hashes only`;
}
const SLOT_KINDS = Object.freeze(['option', 'input']);
const SESSION_STATES = Object.freeze(['signed_in', 'signed_out']);

function kind(types, words = {}) {
  const hashedArgs = types.flatMap((t, i) => (t === T.hash ? [i] : []));
  return Object.freeze({ arity: types.length, hashedArgs: Object.freeze(hashedArgs), types: Object.freeze(types), words: Object.freeze(words) });
}

/** The S1a kinds, each with its arity and which args are always hashed. */
export const FACT_KINDS = Object.freeze({
  page: kind([T.site, T.ref]),
  struct_fp: kind([T.ref, T.hash]),
  component: kind([T.ref, T.id, T.id, T.hash]),
  component_text: kind([T.id, T.clear]),
  locator: kind([T.id, T.int, T.id, T.hash]),
  form: kind([T.ref, T.id]),
  field: kind([T.id, T.id, T.id, T.bool]),
  option_hash: kind([T.id, T.hash]),
  options_count: kind([T.id, T.int]),
  option: kind([T.id, T.clear]),
  table: kind([T.ref, T.id]),
  column: kind([T.id, T.int, T.hashOrClear]),
  key_col: kind([T.id, T.int]),
  edge: kind([T.ref, T.id, T.ref]),
  link: kind([T.id, T.ref]),
  // Link U fills URL parameter NAME with an option value or a typed input. The name is the site's own ("_page",
  // "filter[status]"), which an id would refuse; it never holds the value, only the slot's kind.
  link_param: kind([T.id, T.param, 'slot'], { 2: SLOT_KINDS }),
  session_state: kind([T.site, 'state', T.int], { 1: SESSION_STATES }),
  asset_build: kind([T.site, T.hash]),
  // Per page, because a component id is the same for a link of the same role, container and name on every page of the
  // site: "Account" may go to /account on one page and to /logout on another.
  link_safe_at: kind([T.ref, T.id]),
  // (design C1, D7 amendment (4)): run R followed link C on page P and read back the page it led to. One per run;
  // link_ok(P, C) is derived from these in code (link-ok.mjs), never stored.
  link_reach: kind([T.ref, T.id, T.id]),
  // The page's own data call K, by method and route skeleton (':id', ':v' and clear route words only); the site-subkey
  // HMAC of its JSON shape (never the key paths); one call_seen per visit (run) that saw K with shape H; and feeds(K,
  // T) when K's leaves match table T's columns. call_proven is never a stored kind (D9).
  call: kind([T.id, 'method', T.ref], { 1: Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) }),
  call_shape: kind([T.id, T.hash]),
  call_seen: kind([T.id, T.hash, T.id]),
  feeds: kind([T.id, T.id]),
  // What the NeSy controller learned on a desktop app, under the app's site key (controller-memory.mjs appSiteKey).
  // Every name, value, goal constant, words' shape and screen structure is an HMAC under the app's subkey; a slot is a
  // position in the run's said constants (stored +1, 0 = none); a role is a word of the closed role list. A path is
  // one cu_path with its cu_step rows, one goal row and one cu_use row per successful attempt (the first promotes it).
  // cu_edge: a verified press led from state to state (keyed hashes only).
  cu_path: kind([T.hash, T.hash, T.hash, T.int, 'goalKind'], { 4: CU_GOAL_KINDS }),
  cu_step: kind([T.hash, T.int, 'verb', T.id, T.hash, T.int, T.int], { 2: CU_VERBS }),
  cu_goal_text: kind([T.hash, T.hash, T.bool]),
  cu_goal_dl: kind([T.hash, T.dl]),
  cu_use: kind([T.hash, T.id, 'outcome'], { 2: CU_USE_OUTCOMES }),
  cu_edge: kind([T.hash, T.hash]),
  //   call_read(K, H, R)       run R's visit showed call K with shape H as a read under read_class@1 (every row held)
  //   page_made(K, U)          the page fired K after the run followed deep link U (a stamp 'link' record)
  //   call_equiv(K, H, R, v)   run R read the table through K's response and through the screen: 'match' or 'mismatch'
  //   call_audit(K, H, R, v)   the audit after promotion (every 10th use, an asset change): 'match' or 'differ'
  //   call_use(K, R)           run R used page_call for K (counts toward the audit every 10th use)
  // The link pattern of a deep link is link(U, Pattern) + link_param(U, Name, SlotKind): names only, never a value.
  call_read: kind([T.id, T.hash, T.id]),
  page_made: kind([T.id, T.id]),
  call_equiv: kind([T.id, T.hash, T.id, 'verdict'], { 3: Object.freeze(['match', 'mismatch']) }),
  call_audit: kind([T.id, T.hash, T.id, 'verdict'], { 3: Object.freeze(['match', 'differ']) }),
  call_use: kind([T.id, T.id]),
});

/**
 * The store still parses such a line (so an old file loads and its chain verifies), but the fact is never live, never
 * returned by load, never offered to a purge predicate, refused by append and the fact loader, and dropped by the
 * next compaction (store.mjs). link_safe(C) the site-wide safe mark by component id, replaced by link_safe_at(P, C).
 */
export const LEGACY_FACT_KINDS = Object.freeze({
  link_safe: kind([T.id]),
});

/** Whether a fact (or a stored record's fact) is of a legacy shape (LEGACY_FACT_KINDS). */
export function isLegacyFact(f) {
  return f !== null && typeof f === 'object' && typeof f.kind === 'string' && Object.hasOwn(LEGACY_FACT_KINDS, f.kind);
}

/**
 * Kind -> the name of the one builder that may make it, so a fact the wrong code made (or code pretending to be a
 * builder) never reaches the site rule: fact-loader.mjs refuses it. Kinds whose builder does not exist yet (link,
 * link_param, session_state, asset_build) are absent on purpose: until their builder is written, any such line in a
 * store was not made by it and is refused. `call_proven` and `link_ok` are never here: they are booleans the stats
 * and link builders emit from counts in the run (D9), never loaded from the store, so a stored one is forged.
 */
export const BUILDER_OF = Object.freeze({
  page: 'page_reader',
  struct_fp: 'page_reader',
  component: 'page_reader',
  component_text: 'page_reader',
  locator: 'page_reader',
  form: 'page_reader',
  field: 'page_reader',
  option_hash: 'page_reader',
  options_count: 'page_reader',
  option: 'page_reader',
  table: 'page_reader',
  column: 'page_reader',
  key_col: 'page_reader',
  edge: 'edge_recorder',
  link_safe_at: 'link_class',
  link_reach: 'link_class',
  // The host side of the runner's observe op (observe-host.mjs).
  call: 'observe_host',
  call_shape: 'observe_host',
  call_seen: 'observe_host',
  feeds: 'observe_host',
  // The controller's learner (controller-memory.mjs).
  cu_path: 'cu_learner',
  cu_step: 'cu_learner',
  cu_goal_text: 'cu_learner',
  cu_goal_dl: 'cu_learner',
  cu_use: 'cu_learner',
  cu_edge: 'cu_learner',
  // The read verdict and the link the page fired K after (observe-host.mjs), the learned deep-link pattern
  // (link-pattern.mjs) and the equivalence, audit and use counts (page-call.mjs). call_proven is still never stored.
  call_read: 'observe_host',
  page_made: 'observe_host',
  link: 'link_pattern',
  link_param: 'link_pattern',
  call_equiv: 'page_call',
  call_audit: 'page_call',
  call_use: 'page_call',
});

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const isNonNegInt = (v) => Number.isSafeInteger(v) && v >= 0;
const quoteName = (k) => JSON.stringify(String(k).slice(0, 40));

/** A key on a fact that names a secret: refused by name so the caller sees which field it tried to keep. */
function neverKeptProblem(obj) {
  for (const k of Object.keys(obj)) {
    if (NEVER_KEPT.includes(k.toLowerCase())) return `field ${quoteName(k)} is never kept: the site memory holds no cookie, token, header, password or typed value`;
  }
  return null;
}

function stringProblem(s, i, max) {
  if (typeof s !== 'string' || s.length === 0) return `arg ${i} must be a non-empty string`;
  if (s.length > max) return `arg ${i} is longer than ${max} characters`;
  if (CONTROL.test(s)) return `arg ${i} has a control character`;
  return null;
}

/** An id the reader made (c1, f1, t1, u1, data-testid): a short token, never free text. */
function idProblem(s, i) {
  if (typeof s !== 'string' || !ID_RE.test(s)) return `arg ${i} must be a short identifier (a letter, then up to 63 letters, digits, _ . : -)`;
  return null;
}

/**
 * A page, URL, path or app:window: its shape only. Query and fragment values, user parts, other schemes and long
 * numbers in a path may be a person's words, a token or a record id (D3.7, D7), so they are refused, not cut.
 */
function refProblem(s, i) {
  const p = stringProblem(s, i, MAX_REF);
  if (p) return p;
  if (s.includes('?') || s.includes('#')) return `arg ${i} has a query or fragment; only the pattern of a URL or path is kept`;
  if (s.includes('@')) return `arg ${i} has an @ (a user part or an address); only the pattern is kept`;
  if (/\s/.test(s)) {
    // Only an app name may hold spaces: single spaces, at most 5 words, before the first ':'; nothing after it.
    const colon = s.indexOf(':');
    const app = colon > 0 ? s.slice(0, colon) : '';
    if (/[^\S ]/.test(s) || app === '' || /\s/.test(s.slice(colon)) || !/^\S+( \S+)*$/.test(app) || app.split(' ').length > MAX_APP_WORDS) {
      return `arg ${i} has whitespace outside an app name of at most ${MAX_APP_WORDS} words`;
    }
  }
  let path = s;
  const m = SCHEME_RE.exec(s);
  const word = m ? m[1].toLowerCase() : '';
  // The word before ':' is a scheme only if it is a known one or a // follows; otherwise it names an app and the whole
  // ref is checked as a path below (its 4-digit rule still applies).
  if (m && (KNOWN_SCHEME_SET.has(word) || s.startsWith(m[0] + '//'))) {
    if ((word !== 'http' && word !== 'https') || !s.startsWith(m[0] + '//')) {
      return `arg ${i} has a scheme other than http:// or https://`;
    }
    const rest = s.slice(m[0].length + 2);
    const slash = rest.indexOf('/');
    path = slash === -1 ? '' : rest.slice(slash);
  }
  if (DIGIT_RUN.test(path)) return `arg ${i} has a number of 4 or more digits in its path; keep the pattern (:id) instead`;
  return null;
}

function clearProblem(s, i) {
  const p = stringProblem(s, i, MAX_CLEAR_CHARS);
  if (p) return p + ' (clear text is at most 40 characters)';
  if (s.trim().split(/\s+/).length > MAX_CLEAR_WORDS) return `arg ${i} has more than 5 words; a longer text is content and is kept only as a hash`;
  if (s.startsWith('/') && (s.includes('?') || s.includes('#'))) return `arg ${i} is a path with a query or fragment; only its pattern is kept`;
  for (const [, what, test] of CONTENT_CLASSES) {
    if (test(s)) return `arg ${i} looks like ${what}, which is always content (D3.4); it is kept only as a hash`;
  }
  return null;
}

/** Checks args against the kind; returns { problem } or { hashed }. Values are never echoed: they may be content. */
function argsCheck(spec, args) {
  if (!Array.isArray(args)) return { problem: 'args must be a list' };
  if (args.length !== spec.arity) return { problem: `args must have exactly ${spec.arity} values, got ${args.length}` };
  let hashed = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const t = spec.types[i];
    let p = null;
    if (a !== null && typeof a === 'object') p = `arg ${i} must be a plain value, not an object or list`;
    else if (t === T.hash) {
      if (typeof a !== 'string' || !HEX64.test(a)) p = `arg ${i} must be a 64-hex HMAC; a raw value is never kept there`;
      else hashed = true;
    } else if (t === T.hashOrClear) {
      if (typeof a === 'string' && HEX64.test(a)) hashed = true;
      else p = clearProblem(a, i);
    } else if (t === T.clear) p = clearProblem(a, i);
    else if (t === T.site) p = typeof a === 'string' && siteKeyProblem(a) === null ? null : `arg ${i} must be a site key`;
    else if (t === T.ref) p = refProblem(a, i);
    else if (t === T.id) p = idProblem(a, i);
    else if (t === T.param) p = typeof a === 'string' && PARAM_NAME_RE.test(a) ? null : `arg ${i} must be a URL parameter name (a letter or _, then up to 63 letters, digits, _ . : - [ ])`;
    else if (t === T.int) p = isNonNegInt(a) ? null : `arg ${i} must be a non-negative integer`;
    else if (t === T.bool) p = typeof a === 'boolean' ? null : `arg ${i} must be true or false`;
    else if (t === T.dl) p = dlProblem(a, i);
    else p = spec.words[i].includes(a) ? null : `arg ${i} must be one of ${spec.words[i].join(', ')}`;
    if (p) return { problem: p };
  }
  return { hashed };
}

function kindProblem(k, kinds = FACT_KINDS) {
  if (k === 'live_edge') return 'kind "live_edge" is derived from edges and never stored';
  if (typeof k !== 'string' || !Object.hasOwn(kinds, k)) return `unknown kind ${quoteName(k)}`;
  return null;
}

function commonProblem(f) {
  if (!SOURCES.includes(f.src)) return `src must be one of ${SOURCES.join(', ')}`;
  const b = f.builder;
  if (!isPlainObject(b) || Object.keys(b).length !== 2 || typeof b.name !== 'string' || typeof b.version !== 'string'
    || b.name === '' || b.version === '' || b.name.length > 100 || b.version.length > 50 || CONTROL.test(b.name) || CONTROL.test(b.version)) {
    return 'builder must be exactly {name, version}, two short strings';
  }
  if (typeof f.runId !== 'string' || f.runId === '' || f.runId.length > 200 || CONTROL.test(f.runId)) return 'runId must be a short non-empty string';
  if (!isNonNegInt(f.auditSeq)) return 'auditSeq must be a non-negative integer';
  if (!isNonNegInt(f.validFrom)) return 'validFrom must be epoch milliseconds (a non-negative integer)';
  if (typeof f.evidence !== 'string' || !HEX64.test(f.evidence)) return 'evidence must be a 64-hex digest';
  return null;
}

/**
 * The one check of a made fact, used by makeFact and again by the store on every append and on every line it loads,
 * so a hand-made object that skipped makeFact is held to the same rule. Returns a problem or null.
 */
export function factProblem(f) {
  return storedProblem(f, FACT_KINDS);
}

/**
 * The same check for a stored line of a legacy shape (LEGACY_FACT_KINDS), so an old line is still held to every slot
 * rule (no clear content can hide in it) even though it is never used. Only the store's parser calls it.
 */
export function legacyFactProblem(f) {
  return storedProblem(f, LEGACY_FACT_KINDS);
}

function storedProblem(f, kinds) {
  if (!isPlainObject(f)) return 'a fact must be a plain object';
  const nk = neverKeptProblem(f);
  if (nk) return nk;
  for (const k of Object.keys(f)) if (!STORED_KEYS.has(k)) return `unknown field ${quoteName(k)}`;
  const kp = kindProblem(f.kind, kinds);
  if (kp) return kp;
  const a = argsCheck(kinds[f.kind], f.args);
  if (a.problem) return a.problem;
  const cp = commonProblem(f);
  if (cp) return cp;
  if (f.hashed !== a.hashed) return `hashed must be ${a.hashed} for these args`;
  if (a.hashed) {
    if (typeof f.kid !== 'string' || !KEY_ID.test(f.kid)) return 'a hashed fact must carry kid, the 16-hex device key id';
  } else if (Object.hasOwn(f, 'kid')) return 'a clear fact carries no kid';
  return null;
}

/**
 * Makes one fact from code that saw it. Refused with BAD_FACT (nothing returned) on any wrong field.
 * @param {{kind: string, args: unknown[], src: string, builder: {name: string, version: string}, runId: string,
 *   auditSeq: number, validFrom: number, evidence: string, keyId?: string}} input
 */
export function makeFact(input) {
  if (!isPlainObject(input)) fail('BAD_FACT', 'a fact input must be a plain object');
  const nk = neverKeptProblem(input);
  if (nk) fail('BAD_FACT', nk);
  for (const k of Object.keys(input)) if (!INPUT_KEYS.has(k)) fail('BAD_FACT', `unknown field ${quoteName(k)}`);
  const kp = kindProblem(input.kind);
  if (kp) fail('BAD_FACT', kp);
  const a = argsCheck(FACT_KINDS[input.kind], input.args);
  if (a.problem) fail('BAD_FACT', `${input.kind}: ${a.problem}`);
  if (a.hashed && (typeof input.keyId !== 'string' || !KEY_ID.test(input.keyId))) {
    fail('BAD_FACT', 'a hashed fact needs keyId, the 16-hex id of the device key its hashes were made with');
  }
  const b = input.builder;
  const fact = {
    kind: input.kind,
    args: [...input.args],
    src: input.src,
    builder: isPlainObject(b) ? { name: b.name, version: b.version } : b,
    runId: input.runId,
    auditSeq: input.auditSeq,
    validFrom: input.validFrom,
    evidence: input.evidence,
    hashed: a.hashed,
  };
  if (a.hashed) fact.kid = input.keyId;
  const p = factProblem(fact);
  if (p) fail('BAD_FACT', p);
  return fact;
}

/** The same fact's identity whatever its source, run or field order: kind and args only. */
export function factKey(fact) {
  if (fact === null || typeof fact !== 'object' || typeof fact.kind !== 'string' || !Array.isArray(fact.args)) {
    fail('BAD_FACT', 'factKey needs a fact with kind and args');
  }
  return JSON.stringify([fact.kind, fact.args]);
}

/** A copy in the one field order the store writes, so equal facts always give equal bytes. */
export function canonicalFact(f) {
  const out = {
    kind: f.kind, args: [...f.args], src: f.src, builder: { name: f.builder.name, version: f.builder.version },
    runId: f.runId, auditSeq: f.auditSeq, validFrom: f.validFrom, evidence: f.evidence, hashed: f.hashed,
  };
  if (f.hashed) out.kid = f.kid;
  return out;
}
