// A deep link is kept as a PATTERN only: the origin, the path and the NAMES of its query parameters with what fills
// each one. The values of the link never reach a fact, because a value is the person's words or a record the page
// showed ("?q=Jane+Doe", "?status=3"):
//   link(U, Pattern)             Pattern = origin + path, no query, no fragment, no user part
//   link_param(U, Name, Kind)    Kind 'option' (the page's own filter control gave the value) or 'input' (a value of the
//                                step); the slot is filled in memory for the run by link-fill.mjs and dropped after.
// U is the id of the link ON ITS PAGE (deepLinkId): the same component id names a same-looking link on every page, and
// link_ok is per page (link-ok.mjs), so the deep link is the pair (page, component) and nothing less.
//
// What this refuses (each is a link that could not be filled back the same way, or that could change state):
//   - a link of another origin than the site's own;
//   - a link the link table (link-class.mjs, link_class@1) does not take: a verb in the path or a parameter name, a
//     committing or sign-out name, a data-method other than GET;
//   - a path with a segment that holds a digit or is not a route word the site memory already holds in clear (the
//     reader's ROUTE_WORDS plus the clear texts of the site, `routeWords`). The slots are query parameters only, so a
//     path with a record id or a slug ("/tickets/4821", "/acme/tickets") would be stored as one record's page and
//     filled back as that same record, never as the page for the person's words; and a tenant or a handle is never
//     a route word, so it can never be written into a pattern;
//   - a parameter name that is not a param name (PARAM_NAME_RE), appears twice, or is the same name with two kinds.
// Pure: no I/O. The caller appends the facts (page-call.mjs recordLink does).
import { createHash } from 'node:crypto';
import { factKey, makeFact, PARAM_NAME_RE } from './facts.mjs';
import { linkSafe } from './link-class.mjs';
import { pathSegmentProblem } from './link-fill.mjs';
import { ROUTE_WORDS } from './page-reader.mjs';

export const LINK_PATTERN_BUILDER = Object.freeze({ name: 'link_pattern', version: '1' });

const MAX_PARAMS = 16;
const ROUTE_SEGMENT = /^[A-Za-z][A-Za-z0-9._~-]{0,63}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v !== '';

/**
 * The id of the deep link (page P, component C): 'u' + 16 hex of sha256 over both ids. The ids are already in the store
 * in clear, so this is no secret; it only makes one short token of the pair the rule's link_ok(U) talks about.
 * @returns {string} '' when either is not a non-empty string
 */
export function deepLinkId(page, id) {
  if (!isStr(page) || !isStr(id)) return '';
  return 'u' + createHash('sha256').update(JSON.stringify([page, id])).digest('hex').slice(0, 16);
}

/**
 * The pattern and slot names of a link, or why it is not kept. No value of the query is read into the result.
 * @param {{origin: string, href: string, name?: string, method?: string, optionParams?: Iterable<string>}} link
 *   optionParams: the parameter names whose value the page's own filter control offers (the caller found them by
 *   matching the link's value to a live option's value in memory; the value is never passed here).
 *   routeWords: the words the site memory holds in clear (default: the page reader's ROUTE_WORDS).
 * @returns {{pattern: string, slots: {name: string, kind: 'option'|'input'}[]}|{failed: string}}
 */
export function linkPatternOf(link) {
  const no = (failed) => ({ failed });
  if (!isObj(link)) return no('linkPatternOf takes {origin, href}');
  if (!isStr(link.origin) || !isStr(link.href)) return no('the link needs the site origin and its href');
  let origin;
  let u;
  try {
    origin = new URL(link.origin);
    u = new URL(link.href, origin);
  } catch {
    return no('the link or the origin is not a URL');
  }
  if ((origin.protocol !== 'http:' && origin.protocol !== 'https:') || origin.origin !== link.origin.replace(/\/+$/, '')) {
    return no('the origin must be an http(s) origin with no path');
  }
  if (u.origin !== origin.origin) return no("the link is on another origin than the site's own");
  if (u.username !== '' || u.password !== '') return no('the link has a user part');
  const safe = linkSafe({ name: link.name, href: u.pathname + u.search, method: link.method });
  if (!safe.safe) return no(`link_class@1 does not take it: ${safe.why}`);
  const words = new Set(link.routeWords ?? ROUTE_WORDS);
  const segProblem = pathSegmentProblem(u.pathname);
  if (segProblem) return no(`the path: ${segProblem}`);
  for (const seg of u.pathname.split('/')) {
    if (seg === '') continue;
    if (!ROUTE_SEGMENT.test(seg) || /\d/.test(seg) || !words.has(seg)) {
      return no('the path has a segment that is a record id or a slug, and the slots are query parameters only');
    }
  }
  const optionParams = new Set(link.optionParams ?? []);
  const names = [];
  for (const [name] of u.searchParams) {
    if (!PARAM_NAME_RE.test(name)) return no('a parameter name is not a plain parameter name');
    if (names.includes(name)) return no('a parameter name appears twice');
    names.push(name);
  }
  if (names.length > MAX_PARAMS) return no(`the link has more than ${MAX_PARAMS} parameters`);
  const slots = names.map((name) => ({ name, kind: optionParams.has(name) ? 'option' : 'input' }));
  return { pattern: origin.origin + u.pathname, slots };
}

/**
 * link(U, Pattern) and one link_param(U, Name, Kind) per slot, made by this builder. A link that cannot be kept gives
 * {failed} and nothing.
 * @param {{page: string, id: string, origin: string, href: string, name?: string, method?: string,
 *   optionParams?: Iterable<string>, runId: string, at: number, base: {src: string, auditSeq: number, evidence: string}}} input
 * @returns {{facts: object[]}|{failed: string}}
 */
export function linkPatternFacts(input) {
  const i = isObj(input) ? input : {};
  const U = deepLinkId(i.page, i.id);
  if (U === '') return { failed: 'the deep link needs the page and the link component it was found on' };
  const p = linkPatternOf(i);
  if (typeof p.failed === 'string') return { failed: p.failed };
  const b = isObj(i.base) ? i.base : {};
  const facts = [];
  try {
    const make = (kind, args) => makeFact({
      kind, args, builder: LINK_PATTERN_BUILDER, src: b.src, runId: i.runId, auditSeq: b.auditSeq, validFrom: i.at, evidence: b.evidence,
    });
    facts.push(make('link', [U, p.pattern]));
    for (const s of p.slots) facts.push(make('link_param', [U, s.name, s.kind]));
  } catch (e) {
    return { failed: typeof e?.code === 'string' ? `the link fact was refused (${e.code})` : 'the link fact was made wrong' };
  }
  // Same fact twice in one call (never expected) would only be appended once by the store; keep the list clean anyway.
  const seen = new Set();
  return { facts: facts.filter((f) => { const k = factKey(f); if (seen.has(k)) return false; seen.add(k); return true; }) };
}
