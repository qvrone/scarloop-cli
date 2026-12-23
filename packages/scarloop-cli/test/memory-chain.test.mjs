// bench (a) and the save table: the memory program against the plain-code oracle on every small world, and all 576
// points of `memory_save`. No model.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { oraclePick } from './memory-oracle.mjs';

const root = new URL('..', import.meta.url).pathname;
const rt = async () => {
  const m = await import(root + 'dist/runtime.mjs');
  if (!m.createMemoryChain) throw new Error('dist/runtime.mjs exports no createMemoryChain (A24-min is not built)');
  return m;
};
const mk = async (o) => (await rt()).createMemoryChain(o);
const core = (r) => ({ used: r.used, skipped: r.skipped, gaps: r.gaps, useLessons: r.useLessons });
const note = (name, about, needed_for = [], kind = 'fact') => ({ name, about, needed_for, kind });
const T1_NOTE = note('shop-hours', ['shop-hours'], ['bookings']);

test('program: the doc 2.3 text, 12 clauses, pinned sha', async () => {
  const m = await rt(); const c = await mk();
  assert.equal(c.clauses, 12);
  assert.equal(m.MEMORY_PROGRAM_SHA, createHash('sha256').update(c.program).digest('hex'));
  assert.match(c.program, /^covered\(L\) :- need_link\(L, T\)\.$/m);
  assert.match(c.program, /^show_gap\(T\) :- gap\(T\), kind\("talk"\)\.$/m);
  assert.deepEqual({ ...c.observed }, { kind: 1, msg_about: 1, note: 2, note_about: 2, need_link: 2, lesson: 1 });
});

test('T1 T20: a message about bookings uses shop-hours (needed_for bookings) via link, and shows no gap(bookings)', async () => {
  const c = await mk();
  const r = c.pick({ kind: 'talk', about: ['bookings'], notes: [T1_NOTE], lessons: [] });
  assert.equal(r.complete, true);
  assert.deepEqual(r.used, [{ name: 'shop-hours', how: 'link' }]);
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(r.gaps, []);
});

test('T2: a two-step link is used, a three-step one is not', async () => {
  const c = await mk();
  // a -> b -> c -> d: nb is needed for a, nc for b, nd for c.
  const notes = [note('nb', ['b'], ['a']), note('nc', ['c'], ['b']), note('nd', ['d'], ['c'])];
  const r = c.pick({ kind: 'work', about: ['a'], notes });
  assert.deepEqual(r.used, [{ name: 'nb', how: 'link' }, { name: 'nc', how: 'link2' }]);
  assert.deepEqual(r.skipped, [{ name: 'nd', why: 'other' }]);
});

test('T3 T20: gap(prices) on talk when nothing covers prices; no gap is shown on work', async () => {
  const c = await mk();
  const talk = c.pick({ kind: 'talk', about: ['prices'], notes: [T1_NOTE] });
  assert.deepEqual(talk.gaps, ['prices']);
  assert.deepEqual(talk.skipped, [{ name: 'shop-hours', why: 'other' }]);
  const work = c.pick({ kind: 'work', about: ['prices'], notes: [T1_NOTE] });
  assert.deepEqual(work.gaps, []);
});

test('T4: a preference is used on every message, talk included, with how always', async () => {
  const c = await mk();
  const notes = [note('call-me', ['name'], [], 'preference'), T1_NOTE];
  for (const kind of ['talk', 'work']) for (const about of [[], ['prices'], ['name']]) {
    const r = c.pick({ kind, about, notes });
    assert.deepEqual(r.used.find((u) => u.name === 'call-me'), { name: 'call-me', how: 'always' }, kind + about);
  }
  const r = c.pick({ kind: 'talk', about: ['bookings'], notes });
  assert.deepEqual(r.used, [{ name: 'shop-hours', how: 'link' }, { name: 'call-me', how: 'always' }], 'ranked: link before always');
});

test('T5: lessons for work, none for talk', async () => {
  const c = await mk();
  assert.equal(c.pick({ kind: 'work', about: [], notes: [], lessons: ['l1', 'l2'] }).useLessons, true);
  assert.equal(c.pick({ kind: 'talk', about: [], notes: [], lessons: ['l1', 'l2'] }).useLessons, false);
});

test('bench (a) exhaustive: every world of 0-3 notes over 3 words equals the oracle', async () => {
  const c = await mk();
  const W = ['a', 'b', 'c'];
  const options = [];
  for (const ab of W) for (const nf of [[], ...W.map((w) => [w])]) for (const kind of ['fact', 'preference']) options.push({ about: [ab], needed_for: nf, kind });
  assert.equal(options.length, 24);
  // multisets of options (notes are named by position, so order adds nothing): size 0..3
  const sets = [[]];
  for (let i = 0; i < options.length; i++) {
    sets.push([i]);
    for (let k = i; k < options.length; k++) {
      sets.push([i, k]);
      for (let l = k; l < options.length; l++) sets.push([i, k, l]);
    }
  }
  const subsets = [[], ...W.map((w) => [w]), ['a', 'b'], ['a', 'c'], ['b', 'c']];
  const choose = (n, k) => { let r = 1; for (let i = 1; i <= k; i++) r = (r * (n - i + 1)) / i; return r; };
  const expected = [0, 1, 2, 3].reduce((s, k) => s + choose(24 + k - 1, k), 0) * 2 * subsets.length;
  let n = 0;
  for (const set of sets) {
    const notes = set.map((o, i) => ({ name: 'n' + i, ...options[o] }));
    for (const kind of ['talk', 'work']) for (const about of subsets) {
      const inp = { kind, about, notes, lessons: ['l1'] };
      const r = c.pick(inp);
      assert.equal(r.complete, true);
      assert.deepEqual(core(r), oraclePick(inp), JSON.stringify(inp));
      n++;
    }
  }
  console.log(`memory bench (a): ${n} worlds checked against the oracle`);
  assert.ok(n > 0);
  assert.equal(n, expected);
  assert.equal(n, 40950);
});

test('limit: an evaluation that does not complete gives complete:false and nothing used (injected and real)', async () => {
  const c = await mk();
  c.evaluate = () => ({ complete: false, limit: 'too much work', db: null });
  const r = c.pick({ kind: 'talk', about: ['bookings'], notes: [T1_NOTE] });
  assert.deepEqual([r.complete, r.used, r.gaps, r.skipped], [false, [], [], []]);
  assert.equal(r.limit, 'too much work');
  assert.equal(r.trace.complete, false);
  assert.match(c.why('shop-hours', r), /could not decide/);
  c.evaluate = () => { throw new Error('boom'); };
  const f = c.pick({ kind: 'talk', about: ['bookings'], notes: [T1_NOTE] });
  assert.deepEqual([f.complete, f.used, f.fault], [false, [], true], 'a fault never throws');
  // A real limit: 60 words, every note needed for all of them, a message about 30: the link2 join is > 2M steps.
  const real = await mk();
  const w = Array.from({ length: 60 }, (_, i) => 'w' + i);
  const notes = w.map((x, i) => note('n' + i, [x], w));
  const big = real.pick({ kind: 'talk', about: w.slice(0, 30), notes });
  assert.ok(real.limits.steps > 0 && real.limits.millis > 0);
  assert.deepEqual([big.complete, big.used, big.gaps], [false, [], []]);
  assert.equal(typeof big.limit, 'string');
});

test('trace: one sink line per pick, counts and hashes only (no topic word, no note name)', async () => {
  const lines = [];
  const c = await mk({ sink: { write: (l) => { lines.push(l); return { ok: true }; } } });
  const secretWords = ['shop-hours', 'bookings', 'haircut-prices', 'zz-private-note', 'gift-cards'];
  const notes = [T1_NOTE, note('zz-private-note', ['gift-cards'], [], 'preference')];
  c.pick({ kind: 'talk', about: ['bookings', 'haircut-prices'], notes, lessons: ['lesson-xyz'], runId: 'run-1', at: 5 });
  assert.equal(lines.length, 1);
  c.pick({ kind: 'work', about: ['bookings'], notes });
  assert.equal(lines.length, 2);
  const text = JSON.stringify(lines);
  for (const s of [...secretWords, 'lesson-xyz']) assert.ok(!text.includes(s), 'trace leaks ' + s);
  const t = lines[0];
  assert.deepEqual(t.counts, { notes: 2, used: 2, skipped: 0, gaps: 1, lessons: 1 });
  assert.match(t.facts, /^[0-9a-f]{64}$/);
  assert.equal(t.program.sha, (await rt()).MEMORY_PROGRAM_SHA);
  assert.equal(typeof t.us, 'number');
});

test('why / whyNot: plain words from the engine, naming the link in the T1 world', async () => {
  const c = await mk();
  const r = c.pick({ kind: 'talk', about: ['bookings'], notes: [T1_NOTE, note('gift-cards', ['gift-cards'])] });
  const why = c.why('shop-hours', r);
  assert.equal(typeof why, 'string'); assert.ok(why.length > 0);
  assert.match(why, /need link\("bookings", "shop-hours"\)/);
  assert.match(c.whyNot('shop-hours', r), /nothing stops it/);
  const other = { kind: 'talk', about: ['prices'], notes: [T1_NOTE] };
  const wn = c.whyNot('shop-hours', other);
  assert.ok(wn.length > 0);
  assert.match(wn, /need link\("prices", "shop-hours"\)/);
  assert.match(c.whyNot('gift-cards', r), /not used/);
});

// ---- the save table ----
const DOM = { asked: ['yes', 'no'], verbatim: ['yes', 'no'], shape: ['ok', 'bad'], secret: ['yes', 'no'], signin: ['ok', 'stale'],
  mode: ['auto', 'ask', 'read'], can_ask: ['yes', 'no'], name: ['free', 'mine', 'other'] };
const points = () => Object.keys(DOM).reduce((ps, k) => ps.flatMap((p) => DOM[k].map((v) => ({ ...p, [k]: v }))), [{}]);
const ROW_IDS = ['S-none', 'S-not-verbatim', 'S-bad-shape', 'S-secret', 'S-signin', 'S-read-mode', 'S-name-other-auto',
  'S-name-other-ask', 'S-ask-none', 'S-ask-none-mine', 'S-ask', 'S-ask-mine', 'S-save', 'S-save-mine', 'U-guard'];

test('T6: all 576 points of memory_save match exactly one row, and decideSave names that row', async () => {
  const c = await mk();
  const rows = c.rows;
  assert.deepEqual(rows.map((r) => r.id), ROW_IDS, 'the 15 doc rows, in doc order');
  const guard = rows.at(-1);
  assert.ok(Object.keys(DOM).every((k) => guard.cells[k] === ''), 'the guard has every cell empty');
  for (const r of rows) for (const k of Object.keys(DOM)) assert.ok(r.cells[k] === '' || DOM[k].includes(r.cells[k]), r.id + ' ' + k);
  const match = (r, p) => Object.keys(DOM).every((k) => r.cells[k] === '' || r.cells[k] === p[k]);
  const ps = points();
  assert.equal(ps.length, 576);
  const fired = new Set();
  for (const p of ps) {
    const hits = rows.slice(0, -1).filter((r) => match(r, p));
    assert.equal(hits.length, 1, JSON.stringify(p) + ' matched ' + hits.map((h) => h.id));
    const z = await c.decideSave(p);
    assert.deepEqual([z.rule, z.verdict, z.say], [hits[0].id, hits[0].verdict, hits[0].say], JSON.stringify(p));
    fired.add(z.rule);
  }
  assert.equal(fired.size, 14, 'every row but the guard fires');
  const said = Object.fromEntries(rows.map((r) => [r.id, [r.verdict, r.say]]));
  assert.deepEqual(said['S-secret'], ['refuse', 'secret']);
  assert.deepEqual(said['S-ask'], ['ask', 'ask']);
  assert.deepEqual(said['S-save-mine'], ['save', 'save']);
  assert.deepEqual(said['U-guard'], ['unknown', 'unknown_fault']);
});

test('T6: a smuggled or out-of-domain column is verdict unknown; a rule the trace does not confirm is unknown', async () => {
  const c = await mk();
  const p = { asked: 'yes', verbatim: 'yes', shape: 'ok', secret: 'no', signin: 'ok', mode: 'auto', can_ask: 'no', name: 'free' };
  assert.equal((await c.decideSave(p)).verdict, 'save');
  assert.equal((await c.decideSave({ ...p, smuggled: 'save' })).verdict, 'unknown');
  assert.equal((await c.decideSave({ ...p, mode: 'bogus' })).verdict, 'unknown');
  const { name, ...missing } = p; void name;
  assert.equal((await c.decideSave(missing)).verdict, 'unknown');
  c.zen = async () => ({ verdict: 'save', rule: 'S-save', say: 'save', rule_trace: 'S-none' });
  assert.deepEqual(await c.decideSave(p), { verdict: 'unknown', rule: 'caller:rule-mismatch', say: 'unknown_fault', rule_trace: 'S-none' });
});
