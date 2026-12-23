// Where a navigation target came from. Going to a URL directly is the fastest way to a page, but a URL the model
// composed itself may name a page the site never linked (/admin/users) or one that changes state (/logout), so a
// target is grounded only when it comes from one of three checked sources, tried in this order:
//   pattern    it is exactly the URL fillLink filled for this step from a known link pattern (C5), and that URL is
//              safe by linkSafe (its path and parameter names) with no `.`/`..`/empty path segment;
//   person     it is exactly a URL the person wrote (absolute, or a /path resolved against the page), query included;
//   page_link  it is exactly the resolved href (path AND query) of a link on the current page, on the page's own
//              origin (D10: same-origin links), and that link is safe by linkSafe (link-class.mjs). So neither branch
// lets the AI change any part of the URL: a filter value the AI chose reaches a URL only through fillLink (the
// `pattern` branch), which takes it from a live option or the person's text and encodes it into one parameter of a
// checked pattern. Anything else is not grounded, and the AI finds the page by reading and clicking instead. No I/O.
import { linkSafe } from './link-class.mjs';
import { pathSegmentProblem } from './link-fill.mjs';

const MAX_TARGET = 2048;

/** An http(s) URL, absolute or resolved against `base`; null for anything else (a URL we cannot read grounds nothing). */
function httpUrl(s, base) {
  if (typeof s !== 'string' || s === '' || s.length > MAX_TARGET) return null;
  try {
    const u = base ? new URL(s, base) : new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch { return null; }
}

/** The path of a filled URL or a pattern, without its query: what the two must share for `pattern`. */
const pathOf = (s) => {
  const q = s.search(/[?#]/);
  return q === -1 ? s : s.slice(0, q);
};

/**
 * The URLs in the person's words, each exactly as written, with trailing sentence punctuation removed: an absolute
 * http(s) URL, or a token starting with / read against the current page (the person said "open /settings" while on
 * the site). With no page, a /path has nothing to be read against and grounds nothing.
 */
function urlsInWords(words, base) {
  if (typeof words !== 'string' || words === '') return [];
  const out = [];
  for (const raw of words.split(/\s+/)) {
    const tok = raw.replace(/^[<("'[]+/, '').replace(/[>)"'\].,;:!]+$/, '');
    let u = null;
    if (/^https?:\/\//i.test(tok)) u = httpUrl(tok);
    else if (tok.startsWith('/') && base) u = httpUrl(tok, base);
    if (u) out.push(u);
  }
  return out;
}

/**
 * @param {{target?: string, personWords?: string, pageLinks?: {name?: string, href?: string, paramNames?: string[],
 *   method?: string}[], patterns?: {pattern?: string}[], filled?: string|null, pageUrl?: string, subkey?: Buffer}} args
 *   `pageUrl` is the current page: it reads a relative target or href, and its origin is the only origin a page link
 *   grounds on. Without it no page link grounds. `personWords` must be the person's own words, never page text.
 * @returns {{grounded: boolean, how: 'pattern'|'person'|'page_link'|null}}
 */
export function groundNavigation(args) {
  const none = { grounded: false, how: null };
  const a = args !== null && typeof args === 'object' ? args : {};
  const target = a.target;
  if (typeof target !== 'string' || target === '' || target.length > MAX_TARGET) return none;

  // pattern: the exact string fillLink returned for this step, and its path is one of the known patterns, so a
  // filled value that was never produced by fillLink (or a pattern nobody knows) is not mistaken for one. The pattern
  // and its slot names come from facts a page can shape, so the filled URL is classified here as well (m-b): a verb
  // in its path or a parameter name (?delete=1, /session/logout), or a dot or empty segment, grounds nothing.
  if (typeof a.filled === 'string' && a.filled !== '' && target === a.filled) {
    const patterns = Array.isArray(a.patterns) ? a.patterns : [];
    const path = pathOf(a.filled);
    if (patterns.some((p) => p !== null && typeof p === 'object' && typeof p.pattern === 'string' && p.pattern === path)
      && pathSegmentProblem(a.filled) === null && linkSafe({ href: a.filled }).safe) {
      return { grounded: true, how: 'pattern' };
    }
  }

  const page = httpUrl(a.pageUrl);
  const base = page ? page.href : undefined;
  const t = httpUrl(target, base);
  if (!t) return none;

  // person: only the whole URL as the person wrote it. They chose that page AND that query; a query the AI adds or
  // changes (?email=attacker%40x.com) is the AI's choice, not theirs.
  for (const u of urlsInWords(a.personWords, base)) {
    if (u.href === t.href) return { grounded: true, how: 'person' };
  }

  // page_link: only on the page's own origin (D10), and only a link whose resolved href is the target exactly. Every
  // link on the page with that exact href must be safe: if one is not (the same href sent as DELETE by data-method, or
  // named "Sign out"), we cannot tell which one the AI means, and going to the URL directly would do what it does.
  if (!page || t.origin !== page.origin) return none;
  const links = Array.isArray(a.pageLinks) ? a.pageLinks : [];
  let match = false;
  for (const link of links) {
    if (link === null || typeof link !== 'object') continue;
    const u = httpUrl(link.href, base);
    if (!u || u.origin !== page.origin || u.href !== t.href) continue;
    if (!linkSafe(link).safe) return none;
    match = true;
  }
  return match ? { grounded: true, how: 'page_link' } : none;
}
