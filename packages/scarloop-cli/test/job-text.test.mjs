// Text shown to the owner, the card they approve. `plain()` of cli.mjs strips only C0 and C1 controls, so a bidi
// override or a zero-width character passes: a prefix can read differently from what it is. `safeText` is new
// (src/safe-text.mjs; cli.mjs is not touched): C0/C1 as `plain()` does (to a space), and bidi, line-separator,
// invisible format characters and joiners as VISIBLE escapes. Every hidden character below is written as a source
// escape, never as the raw character.
import test from 'node:test';
import assert from 'node:assert/strict';
import { need } from './need.mjs';

// The old behaviour that must not change (cli.mjs:763).
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const HIDDEN = { U202E: '\u202e', U2066: '\u2066', U200B: '\u200b', FEFF: '\ufeff', E0041: '\u{e0041}', U2028: '\u2028', U2029: '\u2029', U061C: '\u061c', U200E: '\u200e', AD: '\u00ad', U2060: '\u2060', U180E: '\u180e' };

test('M19 safeText escapes U+202E, U+2066, U+200B, U+FEFF, U+E0041 (and the other bidi, separator and format characters) as visible \\u{...} and never drops them', async () => {
  const { safeText } = await need('safe-text.mjs');
  assert.equal(safeText('a\u202eb'), 'a\\u{202e}b');
  assert.equal(safeText('x\u2066y'), 'x\\u{2066}y');
  assert.equal(safeText('x\u200by'), 'x\\u{200b}y');
  assert.equal(safeText('x\ufeffy'), 'x\\u{feff}y');
  assert.equal(safeText('x\u{e0041}y'), 'x\\u{e0041}y');
  for (const [name, ch] of Object.entries(HIDDEN)) {
    const out = safeText('<' + ch + '>');
    assert.ok(out.includes('\\u{'), name + ' is shown as an escape: ' + JSON.stringify(out));
    assert.ok(!out.includes(ch), name + ' does not survive as the raw character');
    assert.ok(out.length > 3, name + ' is not dropped');
  }
});

test('M19 safeText keeps Devanagari and other letters, and shows the joiners ZWJ and ZWNJ as escapes (lintSpec allows them, the card shows them)', async () => {
  const { safeText } = await need('safe-text.mjs');
  assert.equal(safeText('नमस्ते'), 'नमस्ते');
  assert.equal(safeText('क्\u200dष'), 'क्\\u{200d}ष');
  assert.equal(safeText('क\u200cष'), 'क\\u{200c}ष');
  assert.equal(safeText('café Ünïcode 日本語'), 'café Ünïcode 日本語');
});

test('M19 safeText: the old plain() cases are unchanged (C0 and C1 controls become a space, ordinary text passes)', async () => {
  const { safeText } = await need('safe-text.mjs');
  for (const s of ['plain text', 'tab\there', 'esc\u001b[31mred', 'nul\u0000x', 'del\u007fx', 'c1\u0085x', 'line\nbreak\r\n', '']) assert.equal(safeText(s), plain(s), JSON.stringify(s));
  assert.equal(safeText(undefined), '');
  assert.equal(safeText(null), '');
  assert.equal(safeText(42), '42');
});

test('M19 safeText is total: no output for a hidden code point contains the raw character', async () => {
  const { safeText } = await need('safe-text.mjs');
  const hidden = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u00ad\u{e0000}-\u{e007f}]/u;
  for (const cp of [0x00, 0x07, 0x1b, 0x7f, 0x85, 0x9f, 0xad, 0x61c, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2061, 0x2064, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff, 0xe0000, 0xe0041, 0xe007f]) {
    assert.equal(hidden.test(safeText('a' + String.fromCodePoint(cp) + 'b')), false, 'U+' + cp.toString(16));
  }
});
