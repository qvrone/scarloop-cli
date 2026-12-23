// Fill a link pattern's slots so the AI can go straight to a filtered page by its URL instead of clicking through the
// filter. The filled URL is the fastest checked way to the step only when every part of it comes from something
// checked:
//   - an option slot carries the VALUE of the live option (read from the page in this run) whose label is the person's
//     word. The label is what the person sees; the value is what the site reads, and they differ ("Urgent" -> 3). A word
//     that matches no live label, or matches two options that carry different values, fills nothing: guessing a value
//     would send the site a filter it never offered.
//   - an input slot carries the person's text, encoded with encodeURIComponent into exactly one query component, so
//     no value can add a path segment, a parameter, a fragment or a new origin ("&q=other", "../admin", "#top").
//   - a parameter in inputs that no slot names is ignored: only the pattern's own slots reach the URL.
//   - two slots with the same name, a slot name that is not a parameter name, control characters or a value over 256
//     characters fill nothing: each could make the URL mean something other than the step.
//     can shape: a `.`/`..`/empty path segment (also percent-encoded) or a slot named like a link verb (?delete=1)
//     fills nothing, so a planted pattern cannot turn the filled URL into a different or state-changing page (T21).
// No I/O: nothing is written, printed or kept. The URL is returned to the caller, who holds it for this step only,
// because an input value is the person's words and the site memory never keeps a typed value (D3.7).
// `why` names a slot (a parameter name the site chose) or the class of the problem, never a value.
import { PARAM_NAME_RE } from './facts.mjs';
import { linkSafe } from './link-class.mjs';

const MAX_VALUE = 256;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_PATTERN = 256;
const ORIGIN_PREFIX = /^https?:\/\/[^/?#]*/i;

/**
 * A `.` or `..` segment, also written percent-encoded (%2e%2e, .%2E), makes the browser walk to another page than the
 * one the pattern names (/a/../logout is /logout), and an empty segment (/a//b) is read differently by different
 * servers; either way the URL would not be the page the link was learned on, so a planted pattern could steer the AI
 * past the link table (T21). A trailing slash (/tickets/) is a plain path and stays. Exported so groundNavigation
 * checks the filled URL the same way.
 */
export function pathSegmentProblem(s) {
  if (typeof s !== 'string') return 'no path';
  const cut = s.search(/[?#]/);
  let path = cut === -1 ? s : s.slice(0, cut);
  const origin = ORIGIN_PREFIX.exec(path);
  if (origin) path = path.slice(origin[0].length);
  if (path === '') return null;
  if (!path.startsWith('/')) return 'the path does not start with /';
  const segs = path.slice(1).split('/');
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i] === '') {
      if (i === segs.length - 1) continue;
      return 'the path has an empty segment';
    }
    let d;
    try { d = decodeURIComponent(segs[i]); } catch { return 'a path segment cannot be decoded'; }
    if (d === '.' || d === '..') return 'the path has a . or .. segment, which leads to another page';
  }
  return null;
}

/** A pattern is a path ("/tickets") or an http(s) URL without query or fragment: the slots add the only query. */
function patternProblem(p) {
  if (typeof p !== 'string' || p === '' || p.length > MAX_PATTERN) return 'the link pattern is missing or too long';
  if (CONTROL.test(p) || /\s/.test(p)) return 'the link pattern has whitespace or a control character';
  if (p.includes('?') || p.includes('#') || p.includes('@')) return 'the link pattern has a query, fragment or user part';
  // "//host" would change the origin of a relative pattern.
  if (p.startsWith('//')) return 'the link pattern starts with //, which names another origin';
  if (!p.startsWith('/') && !/^https?:\/\/[^/]+(\/|$)/i.test(p)) return 'the link pattern is neither a path nor an http(s) URL';
  const seg = pathSegmentProblem(p);
  return seg === null ? null : `the link pattern: ${seg}`;
}

const slotNameIsVerb = (name) => !linkSafe({ name: '', href: '/', paramNames: [name] }).safe;

/** Lower-cased and trimmed, so "URGENT" and " urgent " match the label "Urgent"; nothing else is loosened. */
const norm = (s) => s.trim().toLowerCase();

/** encodeURIComponent, or null for a lone surrogate (which it cannot encode). */
function enc(s) {
  try { return encodeURIComponent(s); } catch { return null; }
}

/**
 * @param {{pattern?: string, slots?: {name: string, kind: 'option'|'input'}[], inputs?: Record<string, string>,
 *   liveOptions?: {name: string, label: string, value: string}[], subkey?: Buffer}} args
 * @returns {{url: string|null, why: string}}
 */
export function fillLink(args) {
  const no = (why) => ({ url: null, why });
  const a = args !== null && typeof args === 'object' ? args : {};
  const pp = patternProblem(a.pattern);
  if (pp) return no(pp);
  const slots = Array.isArray(a.slots) ? a.slots : [];
  const inputs = a.inputs !== null && typeof a.inputs === 'object' ? a.inputs : {};
  const live = Array.isArray(a.liveOptions) ? a.liveOptions : [];

  const seen = new Set();
  for (const s of slots) {
    if (s === null || typeof s !== 'object' || typeof s.name !== 'string' || !PARAM_NAME_RE.test(s.name)) {
      return no('a slot has no parameter name');
    }
    if (s.kind !== 'option' && s.kind !== 'input') return no(`slot ${s.name} is neither an option nor an input`);
    // Checked for every slot, filled or left empty: the pattern itself is then a pattern for a state-changing link.
    if (slotNameIsVerb(s.name)) return no(`slot ${s.name} is named like a verb that changes state or ends the session`);
    // Two slots of one name would put the parameter in the URL twice; which one the site reads is the site's choice.
    if (seen.has(s.name)) return no(`slot ${s.name} appears twice in the pattern`);
    seen.add(s.name);
  }

  const parts = [];
  for (const s of slots) {
    // Own properties only: a name like "constructor" must not read a value off the prototype.
    if (!Object.hasOwn(inputs, s.name) || inputs[s.name] === undefined || inputs[s.name] === null) continue;
    const word = inputs[s.name];
    if (typeof word !== 'string') return no(`slot ${s.name} was given something other than text`);
    let value;
    if (s.kind === 'option') {
      const want = norm(word);
      const values = new Set();
      for (const o of live) {
        if (o === null || typeof o !== 'object' || o.name !== s.name) continue;
        if (typeof o.label !== 'string' || typeof o.value !== 'string') continue;
        if (want !== '' && norm(o.label) === want) values.add(o.value);
      }
      if (values.size === 0) return no(`slot ${s.name}: no live option on the page has that label`);
      if (values.size > 1) return no(`slot ${s.name}: two live options share that label with different values`);
      [value] = values;
    } else {
      value = word;
    }
    if (value.length > MAX_VALUE) return no(`slot ${s.name}: the value is longer than ${MAX_VALUE} characters`);
    if (CONTROL.test(value)) return no(`slot ${s.name}: the value has a control character`);
    const k = enc(s.name);
    const v = enc(value);
    if (k === null || v === null) return no(`slot ${s.name}: the value cannot be encoded`);
    parts.push(`${k}=${v}`);
  }
  const url = parts.length === 0 ? a.pattern : `${a.pattern}?${parts.join('&')}`;
  return { url, why: parts.length === 0 ? 'the pattern with no slot filled' : 'every slot filled from a live option or the person\'s text' };
}
