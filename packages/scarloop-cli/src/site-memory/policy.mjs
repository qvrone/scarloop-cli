// What the person's marks, the site's robots.txt and its published AI preference allow on one path, so the AI picks a
// rung the site allows and never assumes a policy it did not read.
//
//   never      no rung at all (screen and page_call withheld); nothing stored.
//   no_memory  the screen is allowed, nothing is stored; page_call still follows the site's policy.
//   robots.txt read per path (RFC 9309): every group naming one of our agents ('*', GPTBot, ClaudeBot, Claude-User,
//              anthropic-ai, Scarloop's own scarloop-cli and Scarloop, any case) is evaluated on its own with the longest-match rule ('*' wildcard, '$' end
//              anchor, Allow wins a tie); page_call is withheld when ANY of those groups disallows the path. A group for
//              another agent (Bingbot) is not ours and is ignored.
//   unreadable robots.txt (null): page_call is withheld ("robots not read"): a policy that was not read is never
//              assumed to allow. An empty file or an empty Disallow allows everything.
//   aiDisallow the site's published AI preference: path prefixes where page_call is withheld. null means
//              it was not read, and page_call is withheld ("ai preference not read"), the same rule as robots.txt: [] or
//              no field at all means none was published.
// The screen (the person's own navigation, read as today) is withheld only by `never`.
//
// Percent-encoding: /a%64min is the same resource as /admin, so a raw string compare would let an encoded path slip
// past "Disallow: /admin" (or an encoded rule miss the plain path). Rules, paths and AI prefixes are all normalised
// the same way before matching: an escape of an unreserved character (A-Z a-z 0-9 -. _ ~) is decoded, every other
// escape keeps its escape with the hex upper-cased. %2F stays escaped: an escaped slash is not a path separator, and
// decoding it would make /a%2Fb match rules written for /a/b. Non-ASCII: /café, /caf%C3% and /caf%c3%a9 are one
// resource, so each raw non-ASCII character is written as its UTF-8 bytes, %XX upper-case, on rules and paths alike;
// longest match is then counted in bytes of that encoded form. A path with a lone UTF-16 surrogate has no bytes:
// page_call is withheld, never a throw. robotsFromResponse turns the fetch of robots.txt into the robotsText this
// reads (body, '' or null).

/**
 * Our agents, lower case (RFC 9309 matches user-agent names case-insensitively). of #282 (major 9): Scarloop's own
 * product tokens are ours too: robots.txt is fetched as `scarloop-cli/0.2 (...)` (runtime/web-tools.ts UA), so a site
 * that names `scarloop-cli` or `Scarloop` as its logs show it is obeyed. A group line is matched by its product token,
 * the part before any `/version`.
 */
export const OUR_AGENTS = Object.freeze(['*', 'gptbot', 'claudebot', 'claude-user', 'anthropic-ai', 'claude-web', 'claude-searchbot', 'scarloop-cli', 'scarloop']);
/** The product token of a user-agent line's value: the text before any '/' (a version), trimmed. */
export const productToken = (agent) => String(agent).split('/')[0].trim();
/** RFC 9309 §2.5: a crawler must parse at least 500 KiB; past that, the rest is not read. */
const MAX_ROBOTS_CHARS = 500 * 1024;
/** The most of a robots.txt body kept from a fetch; a longer body is cut here, never refused. */
export const MAX_ROBOTS_BODY = 512 * 1024;
const MARKS = new Set(['never', 'no_memory']);
const UNRESERVED = /^[A-Za-z0-9._~-]$/;
/** A UTF-16 surrogate with no partner: text that has no UTF-8 bytes, so it cannot be percent-encoded. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, 'g');
const REPLACEMENT_CHAR = String.fromCharCode(0xfffd);

/**
 * The one matching form, or null when the text holds a lone surrogate and so has no UTF-8 bytes. Escapes of
 * unreserved characters are decoded, every other escape keeps upper-case hex (a byte escape such as %C3 or %E9 is
 * never decoded, so /caf%E9 stays apart from the UTF-8 é), and each raw non-ASCII character becomes its UTF-8 bytes
 * as %XX upper-case. The result is ASCII, so its length is its length in bytes.
 */
function encodeForMatch(s) {
  if (typeof s !== 'string' || LONE_SURROGATE.test(s)) return null;
  return s.replace(/%([0-9A-Fa-f]{2})|[^\x00-\x7F]+/gu, (m, hex) => {
    if (hex === undefined) return encodeURIComponent(m); // well-formed (checked above): never throws, hex upper-case
    const ch = String.fromCharCode(parseInt(hex, 16));
    return UNRESERVED.test(ch) ? ch : '%' + hex.toUpperCase();
  });
}

/**
 * The matching form of a path, rule or prefix (see encodeForMatch). Never throws: a lone surrogate is read as U+FFFD
 * (%EF%BF%BD) here; decidePolicy itself withholds page_call for such a path, and drops such a rule or prefix.
 */
export function normalizePercent(s) {
  if (typeof s !== 'string') return '';
  return encodeForMatch(s.replace(LONE_SURROGATES, () => REPLACEMENT_CHAR));
}

/**
 * What a fetch of /robots.txt means for decidePolicy: 200 with a text body is that body (cut at MAX_ROBOTS_BODY); 404
 * or 410 is '' (no robots.txt published, nothing disallowed); anything else (a failed fetch, a timeout, 401/403, 429,
 * 5xx, a redirect not followed, any other status, or a 200 whose body is not text) is null: not read, so page_call is
 * not assumed allowed. A site that refuses or fails to answer has not said yes.
 * @param {{status?: number, body?: unknown, failed?: boolean}} res
 * @returns {string | null}
 */
export function robotsFromResponse(res) {
  if (res === null || typeof res !== 'object' || res.failed) return null;
  const { status, body } = res;
  if (status === 200) {
    if (typeof body !== 'string') return null;
    return body.length > MAX_ROBOTS_BODY ? body.slice(0, MAX_ROBOTS_BODY) : body;
  }
  if (status === 404 || status === 410) return '';
  return null;
}

/** One robots rule as a matcher: '*' any run, '$' at the end anchors. Compiled once per rule, matched by index. */
function compileRule(pattern) {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const parts = body.split('*');
  return (path) => {
    if (!path.startsWith(parts[0])) return false;
    let at = parts[0].length;
    for (let i = 1; i < parts.length; i += 1) {
      const last = i === parts.length - 1;
      if (last && anchored) {
        const tail = parts[i];
        return path.length - tail.length >= at && path.endsWith(tail);
      }
      const j = path.indexOf(parts[i], at);
      if (j === -1) return false;
      at = j + parts[i].length;
    }
    return anchored ? at === path.length : true;
  };
}

/** Parses robots.txt into groups {agents: string[], rules: {allow, pattern, match}[]}. */
export function parseRobots(text) {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of text.slice(0, MAX_ROBOTS_CHARS).split(/\r\n|\r|\n/)) {
    const hash = raw.indexOf('#');
    const line = (hash === -1 ? raw : raw.slice(0, hash)).trim();
    if (line === '') continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!lastWasAgent || cur === null) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (cur === null || (key !== 'allow' && key !== 'disallow')) continue;
    if (value === '') continue; // an empty rule allows everything
    // Normalised like the path (m7, m-b), so the longest-match length is measured in bytes of the encoded rule. A rule
    // holding a lone surrogate names no encodable path, so it can match none and is dropped.
    const pattern = encodeForMatch(value.startsWith('/') || value.startsWith('*') ? value : '/' + value);
    if (pattern === null) continue;
    cur.rules.push({ allow: key === 'allow', pattern, match: compileRule(pattern) });
  }
  return groups;
}

/** Longest match in one group: the deciding rule, or null when no rule matches (allowed). */
function decidingRule(group, path) {
  let best = null;
  for (const r of group.rules) {
    if (!r.match(path)) continue;
    if (best === null || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow && !best.allow)) best = r;
  }
  return best;
}

/**
 * @param {{mark?: 'never' | 'no_memory' | null, robotsText: string | null, aiDisallow?: string[] | null, path: string}} input
 *   robotsText null and aiDisallow null both mean "not read" (page_call withheld)
 * @returns {{never: boolean, noMemory: boolean, allowed: {screen: boolean, page_call: boolean}, why: string[]}}
 */
export function decidePolicy(input) {
  const why = [];
  const { mark = null, robotsText, path: rawPath } = input ?? {};
  // m7: only a field left out is "none published"; null (or anything not a list) is a preference that was not read.
  const aiDisallow = input?.aiDisallow === undefined ? [] : input.aiDisallow;
  if (mark !== null && mark !== undefined && !MARKS.has(mark)) {
    // An unknown mark is not read as "no mark": nothing is allowed until the mark is one this code knows.
    return { never: false, noMemory: false, allowed: { screen: false, page_call: false }, why: ['the site carries a mark this code does not know, so nothing is allowed'] };
  }
  if (mark === 'never') {
    return { never: true, noMemory: false, allowed: { screen: false, page_call: false }, why: ['the person marked this site "never": no automation at all'] };
  }
  const noMemory = mark === 'no_memory';
  why.push(noMemory ? 'the person marked this site "don\'t remember": the screen is used, nothing is stored' : 'no mark on this site');

  let pageCall = true;
  const path = encodeForMatch(typeof rawPath === 'string' && rawPath !== '' ? (rawPath.startsWith('/') ? rawPath : '/' + rawPath) : '/');

  if (path === null) {
    // m-b: a lone UTF-16 surrogate has no UTF-8 bytes, so the path cannot be encoded and matched against any rule.
    pageCall = false;
    why.push('the path is not valid text (a lone UTF-16 surrogate), so it cannot be encoded: page_call is withheld');
  } else if (typeof robotsText !== 'string') {
    pageCall = false;
    why.push('robots not read: page_call is not assumed allowed');
  } else {
    let blocked = false;
    for (const g of parseRobots(robotsText)) {
      const ours = g.agents.filter((a) => OUR_AGENTS.includes(productToken(a)));
      if (ours.length === 0) continue;
      const r = decidingRule(g, path);
      if (r && !r.allow) {
        blocked = true;
        why.push(`robots.txt group "${ours.join(', ')}" disallows this path (Disallow: ${r.pattern})`);
      }
    }
    if (blocked) pageCall = false;
    else why.push('robots.txt read: no group for our agents disallows this path');
  }

  if (!Array.isArray(aiDisallow)) {
    pageCall = false;
    why.push('ai preference not read: page_call is not assumed allowed');
  }
  const prefixes = Array.isArray(aiDisallow) ? aiDisallow.filter((p) => typeof p === 'string' && p !== '') : [];
  const hit = path === null ? undefined : prefixes.find((p) => {
    const prefix = encodeForMatch(p.startsWith('/') ? p : '/' + p);
    return prefix !== null && path.startsWith(prefix);
  });
  if (hit !== undefined) {
    pageCall = false;
    why.push(`the site's published AI preference disallows paths under ${hit}`);
  }

  return { never: false, noMemory, allowed: { screen: true, page_call: pageCall }, why };
}
