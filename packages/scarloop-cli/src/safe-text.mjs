// Text shown to the owner, the card they approve. `plain()` of cli.mjs strips only C0 and C1 controls, so a bidi
// override, a line separator or a zero-width character passes and a prefix can read differently from what it is.
// safeText does what plain() does (controls become a space) and shows every other invisible or direction-changing
// character as a visible escape (never dropped: a reader sees that something is there). ZWJ and ZWNJ are escaped too:
// lintSpec allows them for Indic text, the card shows them.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// soft hyphen, Arabic letter mark, Mongolian vowel separator, zero-width and direction marks (200B-200F), line and
// paragraph separators and bidi embeddings (2028-202E), word joiner, invisible operators and bidi isolates
// (2060-2069), the byte order mark, tags. Also shown as escapes (each can hide in a card or make one text read as
// another): the combining grapheme joiner, the Hangul and Halfwidth fillers (blank letters), the Khmer inhibiting
// vowels, all variation selectors (180B-180D, FE00-FE0F, E0100-E01EF), the interlinear annotation marks and the object
// replacement character, the non-characters, lone surrogates, and the spaces that are not an ordinary space (no-break,
// Ogham, en/em, narrow no-break, medium math, ideographic).
const HIDDEN = /[\u00a0\u00ad\u034f\u061c\u115f\u1160\u1680\u17b4\u17b5\u180b-\u180e\u2000-\u200f\u2028-\u202f\u205f-\u2069\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffc\ufffe\uffff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;

export function safeText(value) {
  return String(value ?? '').replace(CONTROL, ' ').replace(HIDDEN, (c) => '\\u{' + c.codePointAt(0).toString(16) + '}');
}
