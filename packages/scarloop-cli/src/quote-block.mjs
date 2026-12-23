// The ONE quoting function for text from files. Text from a file reaches the model only as a quoted block: every line
// starts with '> ', and long lines are cut into pieces so no marker can sit mid-line. Control, bidi and zero-width
// characters are removed, except that joiners stay between two letters or marks, or two emoji parts; no variation
// selector survives after an ideograph. Headers are cleaned (tabs and newlines become '?') and capped. The removed set
// is built from numbers at load time so this source holds no hidden character. Paths also lose '[', ']' and '>' so a
// folder name cannot close or open a header (review m1, extends D1). cutAt is the one cut helper: it never splits a
// surrogate pair.

export const QUOTE_LINE_MAX = 400;
export const QUOTE_HEADER_MAX = 200;
export const QUOTE_PATH_MAX = 180;

const ch = (n) => String.fromCodePoint(n);
const range = (a, b) => ch(a) + '-' + ch(b);
// C0 controls except tab and newline, DEL and C1 (includes NEL), line and paragraph separators, bidi, zero-width, BOM,
// soft hyphen, Arabic letter mark, Mongolian vowel separator, word joiner and invisible operators, tag characters
// (m2), the default-ignorable fillers of review n6 are removed by the IGNORABLE step below.
const STRIP_SET = range(0x00, 0x08) + range(0x0b, 0x1f) + range(0x7f, 0x9f) + ch(0x2028) + ch(0x2029)
  + range(0x202a, 0x202e) + range(0x2066, 0x2069) + ch(0x200b) + range(0x200e, 0x200f) + ch(0xfeff)
  + ch(0xad) + ch(0x61c) + ch(0x180e) + range(0x2060, 0x2064) + range(0xe0000, 0xe007f);
const STRIP = new RegExp('[' + STRIP_SET + ']', 'gu');
const HEADER_STRIP = new RegExp('[' + STRIP_SET + ch(0x09) + ch(0x0a) + ']', 'gu');

// The joiners U+200C and U+200D are handled apart. Review round 3, n6, narrows the amended D1: a joiner needs a letter
// on one side (and a letter or mark on the other), or a pictographic on both sides for emoji (a variation selector or
// skin tone after the first pictographic is allowed); else it is removed. U+FE0E/U+FE0F are kept only after a
// pictographic or on a keycap.
const BS = ch(92);
const JOINER = new RegExp('[' + ch(0x200c) + ch(0x200d) + ']', 'gu');
const LETTER = new RegExp('^' + BS + 'p{L}$', 'u');
const LETTER_OR_MARK = new RegExp('^[' + BS + 'p{L}' + BS + 'p{M}]$', 'u');
const PICTO = new RegExp('^' + BS + 'p{Extended_Pictographic}$', 'u');
// m2 extends design D1 again: every default-ignorable point (and U+FFF9..U+FFFB) goes unless it means something. No
// variation selector is kept after an ideograph.
const IGNORABLE = new RegExp('[' + BS + 'p{Default_Ignorable_Code_Point}' + range(0xfff9, 0xfffb) + ']', 'gu');
const KEYCAP_BASE = new Set([0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x23, 0x2a]);
// m3 extends design D1 again: one joiner right after a virama is kept, even at a word end or a wrap.
const VIRAMA = new Set([0x094d, 0x09cd, 0x0a4d, 0x0acd, 0x0b4d, 0x0bcd, 0x0c4d, 0x0ccd, 0x0d3b, 0x0d3c, 0x0d4d, 0x0dca, 0x1039,
  0x1714, 0x17d2, 0x1b44, 0xa8c4, 0xa9c0, 0x11046, 0x110b9, 0x111c0]);
const isJoiner = (c) => c === 0x200c || c === 0x200d;

// The code point that ends just before unit index i, and where it starts (surrogate-aware), or null.
function pointBefore(text, i) {
  if (i <= 0) return null;
  const lo = text.charCodeAt(i - 1);
  const hi = i > 1 ? text.charCodeAt(i - 2) : 0;
  if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) return { cp: text.codePointAt(i - 2), at: i - 2 };
  return { cp: text.codePointAt(i - 1), at: i - 1 };
}

const is = (re, cp) => cp !== null && cp !== undefined && re.test(ch(cp));

function keepJoiners(text, replacement) {
  return text.replace(JOINER, (j, i) => {
    const p = pointBefore(text, i);
    if (p !== null && VIRAMA.has(p.cp)) return j;
    const next = i + 1 < text.length ? text.codePointAt(i + 1) : null;
    if (p === null || next === null) return replacement;
    const prev = p.cp;
    if (is(LETTER, prev) && is(LETTER_OR_MARK, next)) return j;
    if (is(LETTER_OR_MARK, prev) && is(LETTER, next)) return j;
    if (is(PICTO, next)) {
      if (is(PICTO, prev)) return j;
      if (prev === 0xfe0f || (prev >= 0x1f3fb && prev <= 0x1f3ff)) {
        const pp = pointBefore(text, p.at);
        if (pp !== null && is(PICTO, pp.cp)) return j;
      }
    }
    return replacement;
  });
}

// After the strip: an ignorable point goes unless it is a joiner (decided next) or U+FE0E/U+FE0F after a pictographic
// or on a keycap; then the joiner rule runs on what is left (review n6, m2). No variation selector survives after an
// ideograph.
function contextPass(text, replacement) {
  const kept = text.replace(IGNORABLE, (m, i) => {
    const c = m.codePointAt(0);
    if (isJoiner(c)) return m;
    const p = pointBefore(text, i);
    const prev = p === null ? null : p.cp;
    const at = i + m.length;
    const next = at < text.length ? text.codePointAt(at) : null;
    if ((c === 0xfe0e || c === 0xfe0f) && (is(PICTO, prev) || (KEYCAP_BASE.has(prev) && next === 0x20e3))) return m;
    return replacement;
  });
  return keepJoiners(kept, replacement);
}

// Cut to n code units, but never between the two halves of a surrogate pair (review N6, n7). The one shared cut
// helper: quote-block.mjs, project-instructions.mjs and commands.mjs all use it.
export function cutAt(s, n) {
  const t = s.slice(0, n);
  if (t.length > 0) {
    const last = t.charCodeAt(t.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) return t.slice(0, -1);
  }
  return t;
}

export function cleanQuoted(text) {
  return contextPass(String(text ?? '').replace(STRIP, ''), '');
}

const headerChars = (text) => contextPass(String(text ?? '').replace(HEADER_STRIP, '?'), '?');

export function cleanHeader(text) {
  return cutAt(headerChars(text), QUOTE_HEADER_MAX);
}

// Head, a mark, the last 60 code units, so two files in one deep folder never share a name (review N1). The header cap
// is not applied first: it would cut the tail before it could be kept. The cap is in UTF-16 units and never splits a
// surrogate pair (review n7).
export function cleanPath(p) {
  const cleaned = headerChars(p).replace(/[\[\]>]/g, '?');
  if (cleaned.length > QUOTE_PATH_MAX) {
    // The nit extends design D1 again: the mark says how many units were cut, so two deep folders differ.
    let tail = cleaned.slice(-60);
    const first = tail.charCodeAt(0);
    if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);
    let head = '';
    let n = 0;
    for (let d = 1; d <= 7; d++) {
      head = cutAt(cleaned, QUOTE_PATH_MAX - tail.length - (5 + d));
      n = cleaned.length - head.length - tail.length;
      if (String(n).length === d) break;
    }
    return head + ch(0x2026) + '(+' + n + ')' + ch(0x2026) + tail;
  }
  return cleaned;
}

export function quoteBlock(header, text, { end = header, cut = false } = {}) {
  const pieces = [];
  for (const line of cleanQuoted(text).split('\n')) {
    const points = Array.from(line);
    if (points.length === 0) { pieces.push('> '); continue; }
    // A joiner cut away from one of its neighbours does not survive at a piece's edge (review n6); a virama keeps its
    // joiner, so a piece never ends on a virama with the joiner left for the next piece (review m3).
    const cpOf = (k) => (k >= 0 && k < points.length ? points[k].codePointAt(0) : null);
    let i = 0;
    while (i < points.length) {
      let end = Math.min(i + QUOTE_LINE_MAX, points.length);
      if (end < points.length && end - 1 > i && VIRAMA.has(cpOf(end - 1)) && isJoiner(cpOf(end))) end -= 1;
      const piece = points.slice(i, end);
      i = end;
      while (piece.length > 0 && isJoiner(piece[0].codePointAt(0))) piece.shift();
      while (piece.length > 0 && isJoiner(piece[piece.length - 1].codePointAt(0))
        && !(piece.length > 1 && VIRAMA.has(piece[piece.length - 2].codePointAt(0)))) piece.pop();
      pieces.push('> ' + piece.join(''));
    }
  }
  return '[' + cleanHeader(header) + ']\n' + pieces.join('\n') + (cut ? '\n> (cut short)' : '') + '\n[end of ' + cleanHeader(end) + ']';
}
