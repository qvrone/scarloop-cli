// Which links the AI may follow to learn a site. A GET link can still change state (GET /tickets/1/archive, /logout, a
// tracking pixel, a "mark all read"), so a link is followed only when nothing in its path, its parameter names or its
// accessible name reads as a verb that changes something or ends the session. The answer is the `link_safe_at(P, C)`
// fact the page reader emits for the link's component on that page; edges through any other link are never live, so a
// plan can never route through one (edges.mjs liveEdges, plan.mjs).
//
// Matching is whole-token and case-insensitive: a path segment or a parameter name is split into its word tokens, and
// a verb must equal a token, so /bookmarks ('mark' is not a token), /tickets/closed ('closed' is not 'close') and
// /reading-list stay safe. A multi-word verb (mark-all, sign-out, log-out) must appear as a contiguous run of tokens.
// A letter next to a digit also splits (logout2 -> logout 2), see LETTER_DIGIT. Tokens: camelCase is split first
// (markAsRead -> mark as read, LogOut -> log out, HTMLExport -> html export), because apps write verbs that way in
// paths and parameter names; then any run of characters that are not letters or digits separates tokens, which covers
// - _. / + and ~. A link can also change something while its href is a plain GET: Rails UJS and Turbo send
// `data-method` / `data-turbo-method` as another HTTP method on click, so a method other than GET makes the link not
// safe.
//
// What this does NOT decide (D7, D9): "reached by >= 3 distinct runs" is a count over runs; it makes link_ok(P, C) in
// link-ok.mjs (from link_reach facts), not `link_safe`.

export const LINK_CLASS_BUILDER = Object.freeze({ name: 'link_class', version: '1' });

/**
 * The pinned verb table of `link_class@1`, reviewed like a rule: change it only through the design. Each entry is
 * matched as its word tokens (so 'log-out' and 'log_out' are one run, log then out).
 */
export const LINK_VERBS = Object.freeze([
  'archive', 'delete', 'remove', 'mark', 'mark-all', 'read', 'send', 'export', 'download', 'token', 'confirm',
  'unsubscribe', 'logout', 'signout', 'sign-out', 'track', 'ping', 'seen', 'approve', 'close',
  'log-out', 'log_out', 'logoff', 'signoff', 'sign-off', 'destroy', 'unfollow',
  // Log off written as two words (/log-off, /log_off, /LogOff); 'logoff' alone only matched the one-word spelling.
  // 'log' alone stays out, so /log, /logs and /blog-off-topic stay safe.
  'log-off', 'log_off',
]);

/**
 * An exact copy of the browser contract's committing-name regex (libs/agent-runtime/src/computer-use/browser/
 * contract.ts, IRREVERSIBLE_NAME). Copied, not imported, because the CLI's plain .mjs cannot load the TypeScript lib;
 * test/site-memory-s2b-edges.test.mjs reads contract.ts and fails if the two ever differ.
 */
export const IRREVERSIBLE_NAME = /\b(?:submit|pay|purchase|buy|place\s+order|checkout|delete|remove|destroy|erase|send|publish|post|deploy|release|confirm|transfer|refund|revoke|deactivate|disable|cancel\s+(?:subscription|account|plan|order)|close\s+account|archive|approve|sign\s+and\s+submit)\b/i;

/** Names that end the session: following one signs the person out, which the AI never does to learn a site. */
const SIGN_OUT_NAME = /\b(?:sign|log)[\s-]*(?:out|off)\b/i;

const TOKEN_SPLIT = /[^\p{L}\p{N}]+/u;
/**
 * camelCase boundaries: a lower-case letter or digit then an upper-case one (markAll), and the end of an acronym
 * before a capitalised word (HTMLExport).
 */
const CAMEL_LOWER_UPPER = /([\p{Ll}\p{N}])(\p{Lu})/gu;
const CAMEL_ACRONYM = /(\p{Lu})(\p{Lu}\p{Ll})/gu;
/**
 * A letter next to a digit is a token boundary, because apps number their endpoints (/logout2, /signout3, ?logout2=1)
 * and a verb with a number stuck to it changes state just the same. No verb holds a digit, so this never splits a
 * verb itself.
 */
const LETTER_DIGIT = /(\p{L})(\p{N})/gu;
const DIGIT_LETTER = /(\p{N})(\p{L})/gu;
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;
const MAX_HREF = 2048;

// camelCase first (it reads the case), then letter/digit boundaries, then lower case and the separator split.
const tokensOf = (s) => s.replace(CAMEL_ACRONYM, '$1 $2').replace(CAMEL_LOWER_UPPER, '$1 $2')
  .replace(LETTER_DIGIT, '$1 $2').replace(DIGIT_LETTER, '$1 $2').toLowerCase()
  .split(TOKEN_SPLIT).filter((t) => t !== '');
// Each verb as its tokens, split the same way as the text it is matched against, so the table's spelling of a
// separator never matters.
const VERB_TOKENS = LINK_VERBS.map(tokensOf);
const SINGLE = new Set(VERB_TOKENS.filter((t) => t.length === 1).map((t) => t[0]));
const MULTI = VERB_TOKENS.filter((t) => t.length > 1);

/** Whether a segment or a parameter name holds a verb as a whole token or a contiguous run of tokens. */
function holdsVerb(text) {
  const tokens = tokensOf(text);
  for (const t of tokens) if (SINGLE.has(t)) return true;
  for (const run of MULTI) {
    for (let i = 0; i + run.length <= tokens.length; i += 1) {
      let all = true;
      for (let j = 0; j < run.length; j += 1) if (tokens[i + j] !== run[j]) { all = false; break; }
      if (all) return true;
    }
  }
  return false;
}

/** Percent-decoded, or null when the encoding is broken (a link the classifier cannot read is not followed). */
function decoded(s) {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return null; }
}

/**
 * Splits an href into its path and its query parameter names without a URL parser (this runs once per link in the
 * page reader's read, which has a p95 budget). Returns {path, params} or {why} when the link is not an http(s) page.
 */
function partsOf(href) {
  let rest = href;
  const scheme = SCHEME_RE.exec(href);
  if (scheme) {
    const s = scheme[1].toLowerCase();
    if (s !== 'http' && s !== 'https') return { why: 'not an http(s) link' };
    rest = href.slice(scheme[0].length);
    if (!rest.startsWith('//')) return { why: 'not an http(s) link' };
  }
  if (rest.startsWith('//')) {
    // An authority (absolute or protocol-relative): the path starts at its first / ? or #; none means the root.
    const after = rest.slice(2);
    const cut = after.search(/[/?#]/);
    rest = cut === -1 ? '/' : after.slice(cut);
    if (rest[0] !== '/') rest = '/' + rest;
  }
  const hash = rest.indexOf('#');
  if (hash !== -1) rest = rest.slice(0, hash);
  const q = rest.indexOf('?');
  const path = q === -1 ? rest : rest.slice(0, q);
  const query = q === -1 ? '' : rest.slice(q + 1);
  // A fragment-only or query-only link has no path of its own: where it goes depends on the page it is on.
  if (path === '') return { why: 'the link has no path' };
  const params = [];
  for (const pair of query.split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    params.push(eq === -1 ? pair : pair.slice(0, eq));
  }
  return { path, params };
}

/**
 * Whether the AI may follow this link to learn the site. `why` is short and never echoes the href or the name, which
 * may be a person's content.
 * `method` is the link's data-method or data-turbo-method attribute, if any (the page reader passes it); it is read
 * here and never kept.
 * @param {{name?: string, href?: string, paramNames?: string[], method?: string}} link
 * @returns {{safe: boolean, why: string}}
 */
export function linkSafe(link) {
  const no = (why) => ({ safe: false, why });
  if (link === null || typeof link !== 'object') return no('no link');
  const name = typeof link.name === 'string' ? link.name : '';
  if (IRREVERSIBLE_NAME.test(name)) return no('the link is named like a committing action');
  if (SIGN_OUT_NAME.test(name)) return no('the link is named like signing out');
  if (link.method !== undefined && link.method !== null) {
    // A click sends this method instead of GET, so the href's path says nothing about what the click does.
    if (typeof link.method !== 'string') return no('the link\'s data-method is not text');
    const m = link.method.trim().toLowerCase();
    if (m !== '' && m !== 'get') return no('the link has a data-method other than GET, so a click can change something');
  }
  const href = typeof link.href === 'string' ? link.href.trim() : '';
  if (href === '') return no('the link has no href');
  if (href.length > MAX_HREF) return no('the href is too long to classify');
  const parts = partsOf(href);
  if (parts.why) return no(parts.why);
  for (const seg of parts.path.split('/')) {
    if (seg === '') continue;
    const s = decoded(seg);
    if (s === null) return no('a path segment cannot be decoded');
    if (holdsVerb(s)) return no('a path segment is a verb that changes state or ends the session');
  }
  const names = [...parts.params, ...(Array.isArray(link.paramNames) ? link.paramNames : [])];
  for (const p of names) {
    if (typeof p !== 'string') return no('a parameter name is not text');
    const s = decoded(p);
    if (s === null) return no('a parameter name cannot be decoded');
    if (holdsVerb(s)) return no('a parameter name is a verb that changes state or ends the session');
  }
  return { safe: true, why: 'an http(s) path with no state-changing verb and a plain name' };
}
