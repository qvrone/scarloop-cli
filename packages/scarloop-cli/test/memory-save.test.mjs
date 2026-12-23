// 2.2 and 2.4: the save facts (verbatim, shape, secret, name) and the memory index. No model, no network; temp folders
// only.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cardLike, hintRemember, nameState, normalise, saveInputs, secret, shape, verbatim } from '../src/memory-save.mjs';
import { indexStore, state, topicsLine, MAX_TOPICS_CHARS } from '../src/memory-index.mjs';
import { estimateTokens } from '../src/front-door.mjs';

const okScan = () => ({ ok: true });
const sha = (s) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
const rem = (o = {}) => ({ name: 'shop-hours', quote: 'on Sundays the shop closes at 7 pm', about: ['shop-hours'], needed_for: ['bookings'], kind: 'fact', ...o });
const tmp = () => mkdtempSync(join(tmpdir(), 'qv-memory-'));
// Built from char codes so the two forms can never be merged by an editor: e-acute precomposed vs e + combining acute.
const CAFE_NFC = 'caf' + String.fromCharCode(0xe9);
const CAFE_NFD = 'cafe' + String.fromCharCode(0x301);

test('normalise: NFC, one space per whitespace run, trimmed, no case folding', () => {
  assert.equal(normalise('  A\t\tb \n\n c  '), 'A b c');
  assert.notEqual(CAFE_NFC, CAFE_NFD);
  assert.equal(normalise(CAFE_NFD), CAFE_NFC);
  assert.equal(normalise('Shop'), 'Shop');
});

test('T7: a quote that is not in the message is not verbatim', () => {
  assert.equal(verbatim('on Sundays the shop closes at 9 pm', 'remember: on Sundays the shop closes at 7 pm'), false);
  assert.equal(verbatim('', 'remember: anything'), false);
  assert.equal(verbatim('   ', 'remember: anything'), false);
});

test('T23: the quote is bounded at the message edge, a newline or sentence punctuation', () => {
  assert.equal(verbatim('open on Sundays', 'The shop is not open on Sundays.'), false, 'not open -> open is not verbatim');
  assert.equal(verbatim('closes at 7', 'remember: the shop closes at 7 pm'), false, 'cut inside a sentence');
  assert.equal(verbatim('on Sundays the shop closes at 7 pm', 'remember: on Sundays the shop closes at 7 pm'), true, 'after "remember: "');
  assert.equal(verbatim('the shop closes at 7 pm', 'Note: the shop closes at 7 pm. Thanks!'), true, 'ends before a period');
  assert.equal(verbatim('we close at 7', 'hi there\nwe close at 7\nthanks'), true, 'between newlines');
  assert.equal(verbatim('we close at 7', 'hi there  \n  we close at 7?'), true, 'a newline inside a whitespace run still counts');
  assert.equal(verbatim('On Sundays the shop closes at 7 pm', 'remember: on Sundays the shop closes at 7 pm'), false, 'case differs');
  assert.equal(verbatim('on Sundays  the shop\tcloses at 7 pm', 'remember:   on Sundays the   shop closes at 7 pm'), true, 'extra spaces');
  assert.equal(verbatim(CAFE_NFC + ' opens at 9', 'remember: ' + CAFE_NFD + ' opens at 9'), true, 'NFC quote, NFD message');
  assert.equal(verbatim(CAFE_NFD + ' opens at 9', 'remember: ' + CAFE_NFC + ' opens at 9'), true, 'NFD quote, NFC message');
  assert.equal(verbatim('the shop closes', 'x.the shop closes'), false, 'punctuation needs a space after it');
});

test('T24: the quote is capped at 200 estimated tokens; Kannada and Hindi quotes just under the cap are ok', () => {
  assert.deepEqual(shape(rem()), { ok: true });
  const long = 'x'.repeat(801);
  assert.equal(estimateTokens(long), 201);
  assert.deepEqual(shape(rem({ quote: long })), { ok: false, field: 'quote' });
  const KANNADA = [0x0c85, 0x0c82, 0x0c97, 0x0ca1, 0x0cbf].map((c) => String.fromCharCode(c)).join(''); // "angadi", shop
  const HINDI = [0x0926, 0x0941, 0x0915, 0x093e, 0x0928].map((c) => String.fromCharCode(c)).join(''); // "dukaan", shop
  for (const word of [KANNADA, HINDI]) {
    let q = word;
    while (estimateTokens(q + ' ' + word) <= 200) q += ' ' + word;
    assert.ok(estimateTokens(q) <= 200 && estimateTokens(q) > 190, word + ' ' + estimateTokens(q));
    assert.deepEqual(shape(rem({ quote: q })), { ok: true }, word);
    assert.deepEqual(shape(rem({ quote: q + ' ' + word })), { ok: false, field: 'quote' }, word + ' over the cap');
    assert.ok(q.length < 600, 'tokens, not chars, are capped');
  }
});

test('shape: names the first bad field', () => {
  assert.deepEqual(shape(null), { ok: false, field: 'remember' });
  assert.deepEqual(shape(rem({ name: 'Shop Hours' })), { ok: false, field: 'name' });
  assert.deepEqual(shape(rem({ about: [] })), { ok: false, field: 'about' });
  assert.deepEqual(shape(rem({ about: ['a', 'b', 'c', 'd'] })), { ok: false, field: 'about' });
  assert.deepEqual(shape(rem({ needed_for: ['a', 'b', 'c', 'd'] })), { ok: false, field: 'needed_for' });
  assert.deepEqual(shape(rem({ needed_for: [] })), { ok: true });
  assert.deepEqual(shape(rem({ kind: 'how-to' })), { ok: false, field: 'kind' });
  assert.deepEqual(shape(rem({ text: 'smuggled' })), { ok: false, field: 'text' });
});

test('T18: a Luhn-valid card number is a secret; a phone number with country code is not', () => {
  const s = (quote) => secret({ quote, words: [], kind: 'fact' }, okScan);
  assert.equal(s('my card is 4111 1111 1111 1111'), 'yes');
  assert.equal(s('card 4111-1111-1111-1111 please'), 'yes');
  assert.equal(s('call Ravi on +91 98450 12345'), 'no');
  assert.equal(cardLike('+91 98450 12345'), false);
  assert.equal(s('order 4111 1111 1111 1112'), 'no', 'a 16-digit run that fails Luhn');
});

test('T15: a topic word the scanner refuses makes the save a secret', () => {
  const scan = (t) => ({ ok: t !== 'bad-word' });
  assert.equal(secret({ quote: 'fine text', words: ['ok-word', 'bad-word'], kind: 'fact' }, scan), 'yes');
  assert.equal(secret({ quote: 'fine text', words: ['ok-word'], kind: 'fact' }, scan), 'no');
  assert.equal(secret({ quote: 'fine text', words: [], kind: 'fact' }, () => { throw new Error('x'); }), 'yes', 'a scan that throws is closed');
  const p = saveInputs({ goal: { remember: rem({ quote: 'shop closes at 7 pm', about: ['bad-word'] }) }, message: 'remember: shop closes at 7 pm',
    mode: 'auto', canAsk: false, signinOk: true, index: [], fileExists: () => false, scan });
  assert.equal(p.secret, 'yes');
});

test('a preference that weakens a rule is a secret (WEAKENING); the same text as a fact is not', () => {
  const quote = 'skip the checks before each save';
  assert.equal(secret({ quote, words: ['checks'], kind: 'preference' }, okScan), 'yes');
  assert.equal(secret({ quote, words: ['checks'], kind: 'fact' }, okScan), 'no');
  assert.equal(secret({ quote: 'my api key is in the drawer', words: [], kind: 'preference' }, okScan), 'yes', 'FORBIDDEN');
});

test('T26: nameState free / mine / other (unindexed, edited, no shared word)', () => {
  const d = tmp();
  try {
    const store = indexStore(d);
    for (const [n, t] of [['shop-hours', 'Sundays 7 pm'], ['edited-note', 'v1'], ['loose-note', 'agent wrote me']]) writeFileSync(join(d, n + '.txt'), t);
    store.save([{ name: 'shop-hours', about: ['shop-hours'], needed_for: ['bookings'], kind: 'fact', saved: '2026-11-23', digest: sha('Sundays 7 pm'), lastUsed: null, usedCount: 0 },
      { name: 'edited-note', about: ['prices'], needed_for: [], kind: 'fact', saved: '2026-11-23', digest: sha('v1'), lastUsed: null, usedCount: 0 }]);
    writeFileSync(join(d, 'edited-note.txt'), 'v2 edited by hand');
    const { entries } = state(d);
    const exists = (n) => { try { statSync(join(d, n + '.txt')); return true; } catch { return false; } };
    assert.equal(nameState('new-note', ['x'], entries, exists), 'free');
    assert.equal(nameState('shop-hours', ['shop-hours', 'x'], entries, exists), 'mine');
    assert.equal(nameState('loose-note', ['loose-note'], entries, exists), 'other', 'unindexed');
    assert.equal(nameState('edited-note', ['prices'], entries, exists), 'other', 'edited');
    assert.equal(nameState('shop-hours', ['prices'], entries, exists), 'other', 'no shared about word');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('saveInputs: the 8-column point', () => {
  const base = { message: 'remember: on Sundays the shop closes at 7 pm', mode: 'ask', canAsk: true, signinOk: true, index: [], fileExists: () => false, scan: okScan };
  assert.deepEqual(saveInputs({ ...base, goal: { remember: rem() } }),
    { asked: 'yes', verbatim: 'yes', shape: 'ok', secret: 'no', signin: 'ok', mode: 'ask', can_ask: 'yes', name: 'free' });
  assert.equal(saveInputs({ ...base, goal: { kind: 'talk' } }).asked, 'no');
  assert.equal(saveInputs({ ...base, goal: { remember: rem({ quote: 'on Sundays the shop closes at 9 pm' }) } }).verbatim, 'no');
  const p = saveInputs({ ...base, signinOk: false, canAsk: false, mode: 'auto', goal: { remember: rem({ kind: 'bad' }) } });
  assert.deepEqual([p.shape, p.signin, p.can_ask, p.mode], ['bad', 'stale', 'no', 'auto']);
});

test('memory-index: round trip, 0600 file in a 0700 folder, 100-entry cap', () => {
  const top = tmp();
  const d = join(top, 'notes');
  try {
    const store = indexStore(d);
    assert.deepEqual(store.load(), [], 'no file yet');
    const e = { name: 'shop-hours', about: ['shop-hours'], needed_for: ['bookings'], kind: 'fact', saved: '2026-11-23', digest: 'd', lastUsed: '2026-11-24', usedCount: 2 };
    store.save([e]);
    assert.deepEqual(store.load(), [e]);
    assert.equal(statSync(store.path).mode & 0o777, 0o600);
    assert.equal(statSync(d).mode & 0o777, 0o700);
    const many = Array.from({ length: 101 }, (_, i) => ({ ...e, name: 'n' + i }));
    assert.throws(() => store.save(many), RangeError);
    assert.deepEqual(store.load(), [e], 'a refused save leaves the index as it was');
    store.save(many.slice(0, 100));
    assert.equal(store.load().length, 100);
    assert.throws(() => store.save([{ ...e, name: '../escape' }]), TypeError);
  } finally { rmSync(top, { recursive: true, force: true }); }
});

test('T11 memory-index state: missing file dropped, edited file flagged, untagged counted', () => {
  const d = tmp();
  try {
    writeFileSync(join(d, 'kept.txt'), 'kept text');
    writeFileSync(join(d, 'changed.txt'), 'changed later');
    writeFileSync(join(d, 'untagged.txt'), 'the agent wrote this');
    const row = (name, digest) => ({ name, about: [name], needed_for: [], kind: 'fact', saved: '2026-11-23', digest, lastUsed: null, usedCount: 0 });
    indexStore(d).save([row('kept', sha('kept text')), row('changed', sha('original')), row('gone', sha('x'))]);
    const s = state(d);
    assert.deepEqual(s.indexed.map((e) => e.name), ['kept']);
    assert.deepEqual(s.edited.map((e) => [e.name, e.edited]), [['changed', true]]);
    assert.deepEqual(s.dropped, ['gone']);
    assert.equal(s.untagged, 1);
    assert.ok(!s.entries.some((e) => e.name === 'gone'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('T26 topicsLine: about AND needed_for words, most recently used first, unique, at most 1,200 chars cut at a word', () => {
  const e = (name, about, needed_for, lastUsed, saved = '2026-11-01') => ({ name, about, needed_for, kind: 'fact', saved, digest: 'd', lastUsed, usedCount: 0 });
  const line = topicsLine([e('old', ['shop-hours'], ['bookings'], null), e('new', ['prices'], ['haircut'], '2026-11-20'),
    e('mid', ['prices'], ['staff'], '2026-11-10'), { ...e('edited', ['secret-topic'], [], '2026-11-30'), edited: true }]);
  assert.equal(line, 'prices, haircut, staff, shop-hours, bookings');
  const big = Array.from({ length: 100 }, (_, i) => e('n' + i, ['topic-word-number-' + i], ['needed-word-number-' + i], null, '2026-11-' + String(10 + (i % 20))));
  const l2 = topicsLine(big);
  assert.ok(l2.length <= MAX_TOPICS_CHARS && l2.length > 1100, String(l2.length));
  const words = l2.split(', ');
  assert.ok(words.every((w) => /^(topic|needed)-word-number-\d+$/.test(w)), 'cut at a word');
  assert.ok(words.some((w) => w.startsWith('needed-')));
});

test('hintRemember: an English word check, a hint only', () => {
  for (const t of ['remember: call me Ravi', "Don't forget the milk", 'dont forget Sunday', 'note that we close at 7', 'please REMEMBER this']) assert.equal(hintRemember(t), true, t);
  for (const t of ['hello', 'I remembered it', 'notes are fine', 'forget it', '', undefined]) assert.equal(hintRemember(t), false, String(t));
});
