// F1 (2026-12-01): text search and listing are never silently partial. Measured on a real 44,819-file checkout:
// file.search walked 4,404 files and answered `hits: []`, `truncated: false` for a string that was there (the old walk
// stopped at 5,000 entries, last folder first). Every result now says what it covered; a stop says where and how to go on.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, promises as fsp, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { codingTools, codeTools, compareProjectPaths, walkProject, projectSource, fitPage } from '../dist/runtime.mjs';
import { renderRun } from '../src/ui.mjs';
import { coverageSeen } from '../src/harness.mjs';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-lp-'))); made.push(d); return d; };
const put = (dir, rel, content) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), content); };
const toolOf = (dir, name, opts = {}) => codingTools(() => dir, undefined, undefined, undefined, null, opts).find((t) => t.name === name);
const search = (dir, args, opts) => toolOf(dir, 'file.search', opts).handler({ args });
const list = (dir, args = {}, opts) => toolOf(dir, 'file.list', opts).handler({ args });
const pad = (n, w) => String(n).padStart(w, '0');
const fileOf = (hit) => hit.slice(0, hit.indexOf(':'));
/** What the agent hands the model for a successful step (agent.ts -> spillIfLarge): past 24,000 characters it is cut. */
const wrapped = (r) => JSON.stringify({ ok: true, outcome: 'success', value: r });
const RESULT_BUDGET = 24_000;
/** PAGE_CHARS in runtime/coding-tools.ts (OUTPUT_RESULT_BUDGET - 1,000). */
const PAGE = 23_000;
const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;

test('LP-1: 6,000 files, the needle in the LAST file in walk order is found and the search is complete', async () => {
  const dir = mk();
  const all = [];
  for (let d = 0; d < 60; d++) for (let f = 0; f < 100; f++) all.push(`d${pad(d, 2)}/f${pad(f, 3)}.txt`);
  const last = [...all].sort(compareProjectPaths).at(-1);
  for (const rel of all) put(dir, rel, rel === last ? 'the needle-lp1 is here\n' : 'nothing\n');
  const r = await search(dir, { text: 'needle-lp1' });
  assert.deepEqual(r.hits, [`${last}:1: the needle-lp1 is here`]);
  assert.equal(r.complete, true);
  assert.equal(r.truncated, false);
  assert.equal(r.searched, 6000);
  assert.equal(r.files, 6000);
  assert.equal(r.coverage, '1 hit: searched all 6000 files in .');
  assert.equal(r.scope, 'walk: symlinks, node_modules, .git, dist, build, .next, .venv and __pycache__ are not searched');
});

test('LP-2: >5,000 entries in early folders and a decoy the old reverse walk reached first: zz/apps/late.ts is found', async () => {
  const dir = mk();
  for (let d = 0; d < 55; d++) for (let f = 0; f < 100; f++) put(dir, `a${pad(d, 2)}/f${pad(f, 3)}.ts`, 'export const x = 1;\n');
  // The old walk popped the LAST folder first: zz/zzdecoy (5,000 files) filled its cap before zz/apps was read.
  for (let f = 0; f < 5000; f++) put(dir, `zz/zzdecoy/g${pad(f, 4)}.ts`, 'export const y = 2;\n');
  put(dir, 'zz/apps/late.ts', 'export const lateNeedle = 3;\n');
  const r = await search(dir, { text: 'lateNeedle' });
  assert.deepEqual(r.hits, ['zz/apps/late.ts:1: export const lateNeedle = 3;']);
  assert.equal(r.complete, true);
  assert.equal(r.searched, 5500 + 5000 + 1);
  assert.match(r.coverage, /^1 hit: searched all 10501 files in \.$/);
});

test('LP-3: 4,999, 5,000 and 5,001 files in one folder: the needle in the last file is found each time', async () => {
  for (const n of [4999, 5000, 5001]) {
    const dir = mk();
    for (let i = 0; i < n; i++) put(dir, `f${pad(i, 4)}.txt`, i === n - 1 ? 'boundary needle\n' : 'x\n');
    const r = await search(dir, { text: 'boundary needle' });
    assert.deepEqual(r.hits, [`f${pad(n - 1, 4)}.txt:1: boundary needle`], `n=${n}`);
    assert.equal(r.searched, n);
    assert.equal(r.files, n);
    assert.equal(r.complete, true);
  }
});

test('LP-4: the hit cap stops inside the file at the 100th hit; the continuation returns the rest with no duplicate', async () => {
  const dir = mk();
  put(dir, 'a.txt', Array.from({ length: 150 }, (_, i) => `match ${i + 1}`).join('\n') + '\n');
  put(dir, 'b.txt', 'match in b\n');
  const first = await search(dir, { text: 'match' });
  assert.equal(first.hits.length, 100);
  assert.equal(first.truncated, true);
  assert.equal(first.complete, false);
  assert.equal(first.stopped.limit, 'hits');
  assert.equal(first.stopped.after, 'a.txt');
  assert.equal(first.stopped.afterLine, 100);
  assert.deepEqual(first.stopped.continue, { tool: 'file.search', args: { text: 'match', after: 'a.txt', afterLine: 100 } });
  assert.equal(first.coverage, '100 hits in the part searched: searched 1 of 2 files in .; STOPPED at the hit limit (100 hits) after "a.txt" line 100: '
    + '1 files not searched; continue with file.search {"text":"match","after":"a.txt","afterLine":100}');
  const next = await search(dir, first.stopped.continue.args);
  assert.equal(next.hits.length, 51);
  assert.equal(next.hits[0], 'a.txt:101: match 101');
  assert.equal(next.hits.at(-1), 'b.txt:1: match in b');
  assert.equal(new Set([...first.hits, ...next.hits]).size, 151);
  assert.equal(next.complete, true);
  assert.equal(next.coverage, '51 hits: searched all 2 files in . after "a.txt"');
});

test('LP-5: the read budget: exactly enough finds it; one byte less stops before c.txt and the continuation finds it', async () => {
  const dir = mk();
  put(dir, 'a.txt', 'aaaa\n');
  put(dir, 'b.txt', 'bbbbbbbb\n');
  put(dir, 'c.txt', 'here is the needle\n');
  const total = ['a.txt', 'b.txt', 'c.txt'].reduce((k, f) => k + statSync(join(dir, f)).size, 0);
  const exact = await search(dir, { text: 'needle' }, { searchBudget: { bytes: total } });
  assert.equal(exact.hits.length, 1);
  assert.equal(exact.complete, true);
  assert.equal(exact.coverage, '1 hit: searched all 3 files in .');
  const budget = total - 1;
  const short = await search(dir, { text: 'needle' }, { searchBudget: { bytes: budget } });
  assert.deepEqual(short.hits, []);
  assert.equal(short.stopped.limit, 'bytes');
  assert.equal(short.stopped.after, 'b.txt');
  assert.equal(short.complete, false);
  assert.equal(short.coverage, `no hits in the part searched: searched 2 of 3 files in .; STOPPED at the read limit (${budget} bytes) after "b.txt": `
    + '1 files not searched; continue with file.search {"text":"needle","after":"b.txt"}');
  const next = await search(dir, short.stopped.continue.args, { searchBudget: { bytes: budget } });
  assert.deepEqual(next.hits, ['c.txt:1: here is the needle']);
  assert.equal(next.complete, true);
});

test('LP-6: the time budget (injected clock): stops with "time"; the continuations search every file exactly once', async () => {
  const dir = mk();
  const all = Array.from({ length: 30 }, (_, i) => `f${pad(i, 2)}.txt`);
  for (const f of all) put(dir, f, 'tick\n');
  let t = 0;
  const opts = { searchBudget: { ms: 40, now: () => t++ } };
  const seen = [];
  let args = { text: 'tick' };
  let first = null;
  for (let call = 0; call < 50; call++) {
    const r = await search(dir, args, opts);
    first ??= r;
    seen.push(...r.hits.map(fileOf));
    if (!r.stopped) break;
    assert.equal(r.stopped.limit, 'time');
    args = r.stopped.continue.args;
  }
  assert.equal(first.stopped?.limit, 'time');
  assert.match(first.coverage, /STOPPED at the time limit \(0\.04 s\) after "f\d\d\.txt": /);
  assert.deepEqual(seen, all);
});

test('LP-7: secrets, control folders and symlinks never appear; a nested fixture .scarloop IS searched', async () => {
  const dir = mk();
  const outside = mk();
  put(outside, 'leak.txt', 'protneedle outside\n');
  for (const f of ['.env', 'id_rsa', 'x.pem', '.git/config', '.scarloop/state.json', 'src/ok.txt', 'src/fixtures/app/.scarloop/state.json']) put(dir, f, 'protneedle\n');
  symlinkSync(outside, join(dir, 'link'));
  const r = await search(dir, { text: 'protneedle' });
  assert.deepEqual(r.hits.map(fileOf).sort(), ['src/fixtures/app/.scarloop/state.json', 'src/ok.txt']);
  // .env, id_rsa, x.pem and the top-level .scarloop folder (a control folder counts as one; .git is never entered).
  assert.equal(r.skipped.protected, 4);
  assert.match(r.coverage, /; skipped 4 protected/);
  assert.ok(!r.coverage.includes('.env') && !r.coverage.includes('id_rsa'));
  const l = await list(dir);
  for (const bad of ['.env', 'id_rsa', 'x.pem', '.git/', '.git/config', '.scarloop/', '.scarloop/state.json', 'link', 'link/', 'link/leak.txt']) assert.ok(!l.files.includes(bad), bad);
  assert.ok(l.files.includes('src/fixtures/app/.scarloop/state.json'));
});

test('LP-8: the order is fixed: identical calls give identical hits; file.list is sorted by compareProjectPaths', async () => {
  const dir = mk();
  for (const f of ['B.txt', 'a.txt', 'a-b/x.txt', 'a/y.txt', 'a/z/w.txt', '_u.txt', 'Z/q.txt', 'a.b/c.txt']) put(dir, f, 'order needle\n');
  const one = await search(dir, { text: 'order needle' });
  const two = await search(dir, { text: 'order needle' });
  assert.deepEqual(one.hits, two.hits);
  assert.deepEqual(one.hits.map(fileOf), one.hits.map(fileOf).sort(compareProjectPaths));
  const l = await list(dir);
  assert.deepEqual(l.files, [...l.files].sort(compareProjectPaths));
  assert.equal(l.files[0], 'B.txt');
  assert.ok(l.files.indexOf('a/') < l.files.indexOf('a/y.txt') && l.files.indexOf('a/z/w.txt') < l.files.indexOf('a-b/'));
});

test('LP-9: a broken code index cannot affect file.search', async () => {
  const dir = mk();
  put(dir, 'src/x.ts', 'export const indexNeedle = 1;\n');
  put(dir, 'not-an-addon.node', 'this is not a native addon\n');
  const before = await search(dir, { text: 'indexNeedle' });
  const prev = process.env.SCARLOOP_INDEX_ADDON;
  process.env.SCARLOOP_INDEX_ADDON = join(dir, 'not-an-addon.node');
  try {
    const r = await search(dir, { text: 'indexNeedle' });
    assert.deepEqual(r.hits, ['src/x.ts:1: export const indexNeedle = 1;']);
    assert.equal(r.coverage, before.coverage);
  } finally {
    if (prev === undefined) delete process.env.SCARLOOP_INDEX_ADDON; else process.env.SCARLOOP_INDEX_ADDON = prev;
  }
});

test('LP-10: file.list lists 300 per call; 301 says so and the continuations list every entry exactly once', async () => {
  const dir = mk();
  for (let i = 0; i < 300; i++) put(dir, `f${pad(i, 3)}.txt`, 'x');
  const l300 = await list(dir);
  assert.equal(l300.coverage, 'listed all 300 entries in .');
  assert.equal(l300.truncated, false);
  assert.equal(l300.complete, true);
  assert.equal(l300.total, 300);
  put(dir, 'f300.txt', 'x');
  const l301 = await list(dir);
  assert.equal(l301.files.length, 300);
  assert.equal(l301.truncated, true);
  assert.equal(l301.total, 301);
  assert.equal(l301.coverage, 'listed 300 of 301 entries in .; STOPPED at the 300-entry limit after "f299.txt"; continue with file.list {"after":"f299.txt"}');
  const seen = [...l301.files];
  let r = l301;
  for (let k = 0; k < 5 && r.stopped; k++) { r = await list(dir, r.stopped.continue.args); seen.push(...r.files); }
  assert.equal(r.coverage, 'listed all 1 entries in . after "f299.txt"');
  assert.deepEqual(seen, Array.from({ length: 301 }, (_, i) => `f${pad(i, 3)}.txt`));
});

test('LP-11: skipped files are named and counted; a too-large file makes the search not complete', async () => {
  const dir = mk();
  put(dir, 'big.txt', 'a'.repeat(600 * 1024));
  put(dir, 'bin.dat', Buffer.from([0x6e, 0x00, 0x01]));
  put(dir, 'ok.txt', 'hello\n');
  const r = await search(dir, { text: 'nowhere-to-be-found' });
  assert.equal(r.complete, false);
  assert.equal(r.skipped.tooLarge, 1);
  assert.equal(r.skipped.binary, 1);
  assert.deepEqual(r.tooLargePaths, ['big.txt']);
  assert.ok(r.coverage.includes('; skipped 1 over 512 KiB (big.txt)'));
  assert.ok(r.coverage.includes('; skipped 1 binary'));
  assert.equal(r.coverage, 'no hits in the part searched: searched all 3 files in .; skipped 1 over 512 KiB (big.txt); skipped 1 binary');
});

test('LP-12: the person sees the same coverage line under the step, wrapped and never cut', () => {
  assert.deepEqual(coverageSeen({ tool: 'file.search' }, { outcome: 'success', value: { coverage: 'X' } }), { coverage: 'X' });
  assert.equal(coverageSeen({ tool: 'shell.run' }, { outcome: 'success', value: { coverage: 'X' } }), null);
  assert.equal(coverageSeen({ tool: 'file.search' }, { outcome: 'failure', value: { coverage: 'X' } }), null);
  const words = Array.from({ length: 60 }, (_, i) => `cov${pad(i, 2)}`);
  const coverage = words.join(' ').slice(0, 200);
  assert.equal(coverage.length, 200);
  const out = renderRun({ state: 'NO_EFFECTS', answer: 'done', runId: 'r1',
    toolCalls: [{ tool: 'file.search', state: 'READ', ruleId: 'r', ruleVersion: 1, coverage }] }, 'find it', { color: false });
  for (const w of coverage.split(' ')) assert.ok(out.includes(w), w);
  assert.ok(out.split('\n').filter((l) => l.includes('│ cov')).length >= 3);
});

test('LP-13: code.search counts every partial match: 120 -> truncated with matches 120; exactly 100 -> not truncated', async (t) => {
  const run = async (n) => {
    const dir = mk();
    put(dir, 'src/many.ts', Array.from({ length: n }, (_, i) => `export function partialname${i}() { return ${i}; }`).join('\n') + '\n');
    const def = codeTools(() => dir).find((x) => x.name === 'code.search');
    return def.handler({ args: { kind: 'definition', query: 'partialname' } });
  };
  let r120;
  try { r120 = await run(120); } catch { t.skip('index addon not built'); return; }
  assert.equal(r120.match, 'partial');
  assert.equal(r120.hits.length, 100);
  assert.equal(r120.truncated, true);
  assert.equal(r120.matches, 120);
  const r100 = await run(100);
  assert.equal(r100.hits.length, 100);
  assert.equal(r100.truncated, false);
  assert.equal(r100.matches, 100);
});

test('LP-14: the 512 KiB boundary: exactly 524288 bytes is searched; 524289 bytes is skipped and named', async () => {
  const dir = mk();
  const head = 'the needle-lp14\n';
  put(dir, 'at-limit.txt', head + 'a'.repeat(524288 - Buffer.byteLength(head)));
  put(dir, 'over-limit.txt', head + 'a'.repeat(524289 - Buffer.byteLength(head)));
  assert.equal(statSync(join(dir, 'at-limit.txt')).size, 524288);
  assert.equal(statSync(join(dir, 'over-limit.txt')).size, 524289);
  const r = await search(dir, { text: 'needle-lp14' });
  assert.deepEqual(r.hits, ['at-limit.txt:1: the needle-lp14']);
  assert.equal(r.searched, 1);
  assert.equal(r.skipped.tooLarge, 1);
  assert.deepEqual(r.tooLargePaths, ['over-limit.txt']);
  assert.equal(r.complete, false);
  assert.equal(r.coverage, '1 hit in the part searched: searched all 2 files in .; skipped 1 over 512 KiB (over-limit.txt)');
});

test('LP-15: every call makes progress: a clock already past the deadline, and a read budget smaller than one file', async () => {
  const all = Array.from({ length: 30 }, (_, i) => `f${pad(i, 2)}.txt`);
  const chain = async (dir, opts, limit) => {
    const seen = [];
    let args = { text: 'tick' };
    let calls = 0;
    for (;;) {
      assert.ok(calls < 100, 'the chain of continuations must end');
      const r = await search(dir, args, opts);
      calls++;
      assert.equal(r.searched, 1, `call ${calls} searched one file`);
      seen.push(...r.hits.map(fileOf));
      if (!r.stopped) break;
      assert.equal(r.stopped.limit, limit);
      args = r.stopped.continue.args;
    }
    return { seen, calls };
  };
  // (a) ms 1 and a clock that moves 1000 per reading: every deadline is already past when it is first checked.
  const dirA = mk();
  for (const f of all) put(dirA, f, 'tick\n');
  let t = 0;
  const a = await chain(dirA, { searchBudget: { ms: 1, now: () => (t += 1000) } }, 'time');
  assert.deepEqual(a.seen, all);
  assert.equal(a.calls, 30);
  // (b) a read budget of 1 byte: smaller than every file.
  const dirB = mk();
  for (const f of all) put(dirB, f, 'tick\n');
  const b = await chain(dirB, { searchBudget: { bytes: 1 } }, 'bytes');
  assert.deepEqual(b.seen, all);
  assert.equal(b.calls, 30);
});

test('LP-16: a hit-cap stop inside a nested file: the continuation re-enters a/x and returns every hit once, in walk order', async () => {
  const dir = mk();
  const files = [...Array.from({ length: 9 }, (_, i) => `a/x/${i + 1}.txt`), 'a/y/1.txt', 'b/1.txt'];
  const expected = [];
  for (const f of files) {
    const n = f === 'a/x/5.txt' ? 60 : 12;
    const lines = Array.from({ length: n }, (_, i) => `m ${f} ${i + 1}`);
    put(dir, f, lines.join('\n') + '\n');
    lines.forEach((l, i) => expected.push(`${f}:${i + 1}: ${l}`));
  }
  const first = await search(dir, { text: 'm ' });
  assert.equal(first.hits.length, 100);
  assert.equal(first.stopped.limit, 'hits');
  assert.equal(first.stopped.after, 'a/x/5.txt');
  assert.equal(first.stopped.afterLine, 52);
  const seen = [...first.hits];
  let r = first;
  for (let k = 0; k < 5 && r.stopped; k++) { r = await search(dir, r.stopped.continue.args); seen.push(...r.hits); }
  assert.equal(r.stopped, undefined);
  assert.equal(r.complete, true);
  assert.deepEqual(seen, expected);
});

test('LP-17: an unreadable file makes the search not complete and is counted', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) { t.skip('root can read a mode-000 file'); return; }
  const dir = mk();
  put(dir, 'locked.txt', 'the needle-lp17\n');
  put(dir, 'open.txt', 'nothing here\n');
  chmodSync(join(dir, 'locked.txt'), 0o000);
  try {
    const r = await search(dir, { text: 'needle-lp17' });
    assert.deepEqual(r.hits, []);
    assert.equal(r.skipped.unreadable, 1);
    assert.equal(r.complete, false);
    assert.ok(r.coverage.includes('; 1 unreadable'), r.coverage);
    assert.ok(r.coverage.startsWith('no hits in the part searched: '), r.coverage);
  } finally {
    chmodSync(join(dir, 'locked.txt'), 0o644);
  }
});

test('LP-18: the walk deadline: stops with complete false after at least one entry; continuations never repeat and always move', async () => {
  const dir = mk();
  const all = Array.from({ length: 50 }, (_, i) => `f${pad(i, 2)}.txt`);
  for (const f of all) put(dir, f, 'x');
  let t = 0;
  const now = () => t++;
  const w1 = await walkProject(dir, dir, { deadline: 5, now });
  assert.equal(w1.complete, false);
  assert.ok(w1.entries.length >= 1);
  const w2 = await walkProject(dir, dir, { after: w1.entries.at(-1), deadline: 5, now });
  assert.ok(w2.entries.length >= 1, 'a call past its deadline still lists one entry');
  assert.equal(w2.entries.filter((e) => w1.entries.includes(e)).length, 0);
  assert.equal(w2.entries[0], all[w1.entries.length]);
  // The whole chain, every call already past its deadline: each entry exactly once, in order, and it ends.
  const seen = [...w1.entries, ...w2.entries];
  let w = w2;
  for (let k = 0; k < 100 && !w.complete; k++) { w = await walkProject(dir, dir, { after: seen.at(-1), deadline: 5, now }); seen.push(...w.entries); }
  assert.equal(w.complete, true);
  assert.deepEqual(seen, all);
});

test('LP-19: file.list\'s time limit (injected clock): stopped "time", total unknown; the continuations list every entry exactly once', async () => {
  const dir = mk();
  const all = Array.from({ length: 40 }, (_, i) => `f${pad(i, 2)}.txt`);
  for (const f of all) put(dir, f, 'x');
  let t = 0;
  const opts = { listBudget: { ms: 5, now: () => t++ } };
  const first = await list(dir, {}, opts);
  assert.equal(first.stopped?.limit, 'time');
  assert.equal(first.truncated, true);
  assert.equal(first.complete, false);
  assert.equal(first.total, null);
  assert.ok(first.files.length >= 1 && first.files.length < all.length);
  const last = first.files.at(-1);
  assert.equal(first.coverage, `listed ${first.files.length} entries in .; STOPPED at the time limit (0.005 s) while listing, after "${last}": `
    + `more entries exist; continue with file.list {"after":"${last}"}`);
  const seen = [...first.files];
  let r = first;
  for (let k = 0; k < 50 && r.stopped; k++) {
    assert.equal(r.stopped.limit, 'time');
    r = await list(dir, r.stopped.continue.args, opts);
    seen.push(...r.files);
  }
  assert.equal(r.stopped, undefined);
  assert.deepEqual(seen, [...all].sort(compareProjectPaths));
});

test('LP-20: the search loop\'s own time limit: the walk completes (files known), the search runs out of time; every file once', async () => {
  const dir = mk();
  const all = Array.from({ length: 20 }, (_, i) => `f${pad(i, 2)}.txt`);
  for (const f of all) put(dir, f, 'tick\n');
  // A fresh clock per call: its first 20 readings (the deadline and the walk's 19) step by 1, so the walk (half of
  // 100) completes; later readings (the search loop's) step by 30, so the search runs past its deadline.
  const clock = () => { let c = 0; let t = 0; return () => { c++; t += c <= 20 ? 1 : 30; return t; }; };
  const opts = () => ({ searchBudget: { ms: 100, now: clock() } });
  const first = await search(dir, { text: 'tick' }, opts());
  assert.equal(first.stopped?.limit, 'time');
  assert.equal(first.files, 20);
  assert.equal(first.searched, 3);
  assert.equal(first.coverage, '3 hits in the part searched: searched 3 of 20 files in .; STOPPED at the time limit (0.1 s) after "f02.txt": '
    + '17 files not searched; continue with file.search {"text":"tick","after":"f02.txt"}');
  const seen = first.hits.map(fileOf);
  let r = first;
  for (let k = 0; k < 20 && r.stopped; k++) {
    assert.equal(r.stopped.limit, 'time');
    assert.equal(typeof r.files, 'number');
    r = await search(dir, r.stopped.continue.args, opts());
    seen.push(...r.hits.map(fileOf));
  }
  assert.equal(r.stopped, undefined);
  assert.deepEqual(seen, all);
});

test('LP-21: progress through nested folders with every deadline already past; a folder named exactly as `after` is entered', async () => {
  const dir = mk();
  put(dir, 'd1/d2/d3/d4/d5/d6/needle.txt', 'the needle-lp21\n');
  let t = 0;
  const opts = { searchBudget: { ms: 1, now: () => (t += 1000) } };
  const hits = [];
  let args = { text: 'needle-lp21' };
  let prev = null;
  let calls = 0;
  for (;;) {
    assert.ok(calls < 20, 'the chain of continuations must end');
    const r = await search(dir, args, opts);
    calls++;
    hits.push(...r.hits);
    if (!r.stopped) break;
    const next = JSON.stringify(r.stopped.continue.args);
    assert.notEqual(next, prev, `call ${calls} returned the same continuation as the call before it`);
    prev = next;
    args = r.stopped.continue.args;
  }
  assert.deepEqual(hits, ['d1/d2/d3/d4/d5/d6/needle.txt:1: the needle-lp21']);
  const w = await walkProject(dir, dir, { after: 'd1/d2' });
  assert.equal(w.complete, true);
  assert.deepEqual(w.entries, ['d1/d2/d3/', 'd1/d2/d3/d4/', 'd1/d2/d3/d4/d5/', 'd1/d2/d3/d4/d5/d6/', 'd1/d2/d3/d4/d5/d6/needle.txt']);
});

// ---- Round 4 (review attacks): the remaining silent partials --------------------------------------------------------

test('LP-22: file.search: a folder that cannot be listed is named and makes the search not complete', async (t) => {
  if (isRoot()) { t.skip('root can list a mode-000 folder'); return; }
  const dir = mk();
  put(dir, 'ok/a.txt', 'nothing here\n');
  put(dir, 'locked/inner.txt', 'the needle-lp22\n');
  chmodSync(join(dir, 'locked'), 0o000);
  try {
    const r = await search(dir, { text: 'needle-lp22' });
    assert.deepEqual(r.hits, []);
    assert.equal(r.complete, false);
    assert.equal(r.skipped.folders, 1);
    assert.equal(r.coverage, 'no hits in the part searched: searched all 1 files in .; skipped 1 folders that could not be read (locked/)');
  } finally {
    chmodSync(join(dir, 'locked'), 0o755);
  }
});

test('LP-23: file.list: a folder that cannot be listed: never "listed all", named, complete false', async (t) => {
  if (isRoot()) { t.skip('root can list a mode-000 folder'); return; }
  const dir = mk();
  put(dir, 'ok/a.txt', 'nothing here\n');
  put(dir, 'locked/inner.txt', 'the needle-lp23\n');
  chmodSync(join(dir, 'locked'), 0o000);
  try {
    const l = await list(dir);
    assert.deepEqual(l.files, ['locked/', 'ok/', 'ok/a.txt']);
    assert.equal(l.complete, false);
    assert.equal(l.coverage, 'listed 3 entries in .; skipped 1 folders that could not be read (locked/)');
  } finally {
    chmodSync(join(dir, 'locked'), 0o755);
  }
});

test('LP-24: the RLM folder question: a folder that cannot be listed: never "read all", named', async (t) => {
  if (isRoot()) { t.skip('root can list a mode-000 folder'); return; }
  const dir = mk();
  put(dir, 'withlocked/ok/a.txt', 'nothing\n');
  put(dir, 'withlocked/locked/inner.txt', 'the needle-lp24\n');
  chmodSync(join(dir, 'withlocked/locked'), 0o000);
  try {
    const s = await projectSource(dir, 'withlocked');
    const bytes = Buffer.byteLength('=== withlocked/ok/a.txt ===\nnothing\n\n');
    assert.ok(!s.text.includes('needle-lp24'));
    assert.equal(s.coverage, `read 1 of 1 files in withlocked (${bytes} bytes); skipped 1 folders that could not be read (withlocked/locked/)`);
  } finally {
    chmodSync(join(dir, 'withlocked/locked'), 0o755);
  }
});

test('LP-25: ENAMETOOLONG and EACCES from readdir are counted and named; ENOENT (deleted meanwhile) is not', async () => {
  const dir = mk();
  for (const f of ['acc/a.txt', 'gone/b.txt', 'long/c.txt', 'ok.txt']) put(dir, f, 'x\n');
  const fail = { [join(dir, 'acc')]: 'EACCES', [join(dir, 'gone')]: 'ENOENT', [join(dir, 'long')]: 'ENAMETOOLONG' };
  const readdir = async (d) => {
    if (fail[d]) throw Object.assign(new Error('x'), { code: fail[d] });
    return fsp.readdir(d, { withFileTypes: true });
  };
  const w = await walkProject(dir, dir, { readdir });
  assert.deepEqual(w.entries, ['acc/', 'gone/', 'long/', 'ok.txt']);
  assert.deepEqual(w.unreadableDirs, { count: 2, first: ['acc/', 'long/'] });
});

test('LP-26: file.search over the result budget: the page is cut by characters, coverage first, the chain gives every hit once', async () => {
  const dir = mk();
  const name = `${'p'.repeat(60)}.txt`;
  const lines = Array.from({ length: 100 }, (_, i) => `${pad(i, 3)} needle-lp26 ${'y'.repeat(300)}`);
  put(dir, name, lines.join('\n') + '\n');
  const expected = lines.map((l, i) => `${name}:${i + 1}: ${l.slice(0, 200)}…`);
  // The old page: 100 hits, all of it over the budget.
  assert.ok(wrapped({ hits: expected }).length > RESULT_BUDGET);
  const first = await search(dir, { text: 'needle-lp26' });
  assert.ok(wrapped(first).length <= RESULT_BUDGET, String(wrapped(first).length));
  assert.equal(Object.keys(first)[0], 'coverage');
  assert.equal(Object.keys(first).at(-1), 'hits');
  assert.ok(first.hits.length >= 1 && first.hits.length < 100);
  assert.equal(first.stopped.limit, 'hits');
  assert.equal(first.stopped.after, name);
  assert.equal(first.stopped.afterLine, first.hits.length);
  assert.ok(first.coverage.includes(`STOPPED at the hit limit (100 hits or ${PAGE} characters) after "${name}" line ${first.hits.length}: `), first.coverage);
  assert.ok(wrapped(first).includes('continue with file.search'));
  const seen = [...first.hits];
  let r = first;
  for (let k = 0; k < 10 && r.stopped; k++) {
    r = await search(dir, r.stopped.continue.args);
    assert.ok(wrapped(r).length <= RESULT_BUDGET);
    seen.push(...r.hits);
  }
  assert.equal(r.stopped, undefined);
  assert.equal(r.complete, true);
  assert.deepEqual(seen, expected);
});

test('LP-27: file.list over the result budget: the page is cut by characters, coverage first, the chain lists every entry once', async () => {
  const dir = mk();
  const all = Array.from({ length: 130 }, (_, i) => `${'x'.repeat(190)}${pad(i, 3)}.txt`);
  for (const f of all) put(dir, f, 'x');
  assert.ok(wrapped({ files: all }).length > RESULT_BUDGET);
  const first = await list(dir);
  assert.ok(wrapped(first).length <= RESULT_BUDGET, String(wrapped(first).length));
  assert.equal(Object.keys(first)[0], 'coverage');
  assert.equal(Object.keys(first).at(-1), 'files');
  assert.ok(first.files.length >= 1 && first.files.length < 130);
  assert.equal(first.stopped.limit, 'entries');
  const last = first.files.at(-1);
  assert.equal(first.coverage, `listed ${first.files.length} of 130 entries in .; STOPPED at the page limit (300 entries or ${PAGE} characters) `
    + `after "${last}"; continue with file.list {"after":"${last}"}`);
  assert.ok(wrapped(first).includes('continue with file.list'));
  const seen = [...first.files];
  let r = first;
  for (let k = 0; k < 10 && r.stopped; k++) {
    r = await list(dir, r.stopped.continue.args);
    assert.ok(wrapped(r).length <= RESULT_BUDGET);
    seen.push(...r.files);
  }
  assert.equal(r.stopped, undefined);
  assert.deepEqual(seen, all);
});

test('LP-28: a continuation `after` over 400 characters passes its own schema and runs (file.search and file.list)', async () => {
  const dir = mk();
  const deep = `${Array.from({ length: 300 }, () => 'd').join('/')}/f.txt`;
  assert.ok(deep.length > 400);
  const lines = Array.from({ length: 101 }, (_, i) => `match ${i + 1}`);
  put(dir, deep, lines.join('\n') + '\n');
  const sdef = toolOf(dir, 'file.search');
  const first = await sdef.handler({ args: { text: 'match' } });
  assert.equal(first.stopped.limit, 'hits');
  assert.equal(first.stopped.continue.args.after, deep);
  const seen = [...first.hits];
  let r = first;
  for (let k = 0; k < 20 && r.stopped; k++) {
    const parsed = sdef.argsSchema.safeParse(r.stopped.continue.args);
    assert.ok(parsed.success, JSON.stringify(parsed.error?.issues ?? null));
    r = await sdef.handler({ args: r.stopped.continue.args });
    seen.push(...r.hits);
  }
  assert.equal(r.stopped, undefined);
  assert.deepEqual(seen, lines.map((l, i) => `${deep}:${i + 1}: ${l}`));
  const ldef = toolOf(dir, 'file.list');
  let l = await ldef.handler({ args: {} });
  const listed = [...l.files];
  let longest = 0;
  for (let k = 0; k < 50 && l.stopped; k++) {
    longest = Math.max(longest, l.stopped.continue.args.after.length);
    const parsed = ldef.argsSchema.safeParse(l.stopped.continue.args);
    assert.ok(parsed.success, JSON.stringify(parsed.error?.issues ?? null));
    l = await ldef.handler({ args: l.stopped.continue.args });
    listed.push(...l.files);
  }
  assert.equal(l.stopped, undefined);
  assert.ok(longest > 400, String(longest));
  assert.deepEqual(listed, (await walkProject(dir, dir)).entries);
});

test('LP-29: file.list says how many protected entries it left out, and its scope', async () => {
  const dir = mk();
  for (const f of ['.env', 'keys/id_rsa', '.scarloop/state.json', 'src/a.txt']) put(dir, f, 'x\n');
  const l = await list(dir);
  assert.deepEqual(l.files, ['keys/', 'src/', 'src/a.txt']);
  assert.equal(l.coverage, 'listed all 3 entries in .; 3 protected not listed');
  assert.ok(l.coverage.endsWith('; 3 protected not listed'));
  assert.equal(l.complete, true);
  assert.equal(l.scope, 'walk: symlinks, node_modules, .git, dist, build, .next, .venv and __pycache__ are not searched');
});

test('LP-30: protected files after a stop: page 1\'s "N files not searched" equals page 2\'s files', async () => {
  const dir = mk();
  put(dir, '.env', 'x\n');
  put(dir, 'a.txt', 'aaaa\n');
  put(dir, 'b.txt', 'bbbb\n');
  put(dir, 'c.txt', 'cc\n');
  put(dir, 'y.pem', 'x\n');
  put(dir, 'z/.env', 'x\n');
  const opts = { searchBudget: { bytes: 10 } };
  const first = await search(dir, { text: 'needle-lp30' }, opts);
  assert.equal(first.stopped.limit, 'bytes');
  assert.equal(first.stopped.after, 'b.txt');
  assert.equal(first.skipped.protected, 1);
  const left = Number(/: (\d+) files not searched; /.exec(first.coverage)?.[1]);
  const next = await search(dir, first.stopped.continue.args, opts);
  assert.equal(next.stopped, undefined);
  assert.equal(next.files, 3);
  assert.equal(left, next.files, first.coverage);
  assert.equal(next.skipped.protected, 2);
});

test('LP-31: the walk\'s entry limit: the stop is said; file.search and file.list chains cover all 120 once; the RLM says where', async () => {
  const dir = mk();
  const all = Array.from({ length: 120 }, (_, i) => `f${pad(i, 3)}.txt`);
  for (const f of all) put(dir, f, 'tick\n');
  const w = await walkProject(dir, dir, { maxEntries: 50 });
  assert.equal(w.complete, false);
  assert.equal(w.limit, 'entries');
  assert.equal(w.entries.length, 50);
  const opts = { walkMaxEntries: 50 };
  const first = await search(dir, { text: 'tick' }, opts);
  assert.equal(first.stopped.limit, 'listing');
  assert.equal(first.coverage, '50 hits in the part searched: searched 50 files in . (the listing stopped before every file was counted); '
    + 'STOPPED at the listing limit (50 entries) after "f049.txt": more files not searched; continue with file.search {"text":"tick","after":"f049.txt"}');
  const seen = first.hits.map(fileOf);
  let r = first;
  for (let k = 0; k < 10 && r.stopped; k++) { r = await search(dir, r.stopped.continue.args, opts); seen.push(...r.hits.map(fileOf)); }
  assert.equal(r.stopped, undefined);
  assert.deepEqual(seen, all);
  const l1 = await list(dir, {}, opts);
  assert.equal(l1.stopped.limit, 'listing');
  assert.equal(l1.coverage, 'listed 50 entries in .; STOPPED at the listing limit (50 entries) after "f049.txt": more entries exist; continue with file.list {"after":"f049.txt"}');
  const listed = [...l1.files];
  let l = l1;
  for (let k = 0; k < 10 && l.stopped; k++) { l = await list(dir, l.stopped.continue.args, opts); listed.push(...l.files); }
  assert.equal(l.stopped, undefined);
  assert.deepEqual(listed, all);
  mkdirSync(join(dir, 'sub'));
  for (const f of all) put(dir, `sub/${f}`, 'tick\n');
  const s = await projectSource(dir, 'sub', { walkMaxEntries: 50 });
  assert.ok(s.coverage.startsWith('read 50 of 50 files in sub (the listing stopped before every file was counted)'), s.coverage);
  assert.ok(s.coverage.endsWith('; STOPPED at the listing limit (50 entries) after "sub/f049.txt": ask about a sub-folder'), s.coverage);
});

test('LP-32: a folder swapped for an outside symlink between the walk and the read: the outside text never comes back', async () => {
  const dir = mk();
  const outside = mk();
  put(dir, 'm/x.txt', 'nothing\n');
  put(dir, 'z.txt', 'nothing\n');
  put(outside, 'x.txt', 'the needle-lp32 outside\n');
  // The clock is the hook: its 3rd reading is the walk's check before z.txt, after m/x.txt was listed and before any read.
  let calls = 0;
  let swapped = false;
  const now = () => {
    calls++;
    if (calls >= 3 && !swapped) { rmSync(join(dir, 'm'), { recursive: true, force: true }); symlinkSync(outside, join(dir, 'm')); swapped = true; }
    return 0;
  };
  const r = await search(dir, { text: 'needle-lp32' }, { searchBudget: { now } });
  assert.equal(swapped, true);
  assert.deepEqual(r.hits, []);
  assert.equal(r.skipped.unreadable, 1);
  assert.equal(r.complete, false);
});

test('LP-33: a hit line over 200 characters is cut with a mark; one of exactly 200 is not', async () => {
  const dir = mk();
  const long = 'needle-lp33 ' + 'z'.repeat(238);
  const exact = 'needle-lp33 ' + 'q'.repeat(188);
  assert.equal(long.length, 250);
  assert.equal(exact.length, 200);
  put(dir, 'a.txt', `${long}\n${exact}\n`);
  const r = await search(dir, { text: 'needle-lp33' });
  assert.deepEqual(r.hits, [`a.txt:1: ${long.slice(0, 200)}…`, `a.txt:2: ${exact}`]);
});

test('LP-34: a FIFO as the path is refused as not a regular file or folder', async (t) => {
  if (process.platform === 'win32') { t.skip('no FIFOs'); return; }
  const dir = mk();
  execFileSync('mkfifo', [join(dir, 'pipe')]);
  await assert.rejects(search(dir, { text: 'x', path: 'pipe' }), (e) => e.message === 'NOT_FOUND: pipe is not a regular file or folder');
});

test('LP-35: a UTF-16 file (byte-order mark FF FE or FE FF) is counted and named as UTF-16, not as binary', async () => {
  const dir = mk();
  put(dir, 'w.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('needle-lp35', 'utf16le')]));
  put(dir, 'v.txt', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('needle-lp35', 'utf16le').swap16()]));
  put(dir, 'ok.txt', 'nothing\n');
  const r = await search(dir, { text: 'needle-lp35' });
  assert.equal(r.skipped.utf16, 2);
  assert.equal(r.skipped.binary, 0);
  assert.equal(r.complete, false);
  assert.equal(r.coverage, 'no hits in the part searched: searched all 3 files in .; skipped 2 UTF-16 (not searched: v.txt, w.txt)');
});

test('LP-36: a resumed `after` whose path goes through a symlink is not searched through the link', async () => {
  const dir = mk();
  put(dir, 'real/a.txt', 'needle-lp36 one\nneedle-lp36 two\n');
  symlinkSync(join(dir, 'real'), join(dir, 'linkdir'));
  const r = await search(dir, { text: 'needle-lp36', after: 'linkdir/a.txt', afterLine: 1 });
  assert.ok(!r.hits.some((h) => h.startsWith('linkdir/')), JSON.stringify(r.hits));
  assert.deepEqual(r.hits, ['real/a.txt:1: needle-lp36 one', 'real/a.txt:2: needle-lp36 two']);
});

test('LP-37: fitPage keeps at least one item even when the fixed part alone is over PAGE_CHARS, else the largest count that fits', () => {
  // A page: a fixed part (what stands for the coverage line, the stop and the continue call) and n items.
  const pageOf = (fixedChars, itemChars) => {
    const item = 'i'.repeat(itemChars);
    const build = (n) => ({ fixed: 'f'.repeat(fixedChars), items: Array.from({ length: n }, () => item) });
    return { build, itemChars: () => JSON.stringify(item).length };
  };
  // The fixed part alone is over PAGE_CHARS: no count fits, and the page still keeps exactly 1 item (a chain progresses).
  const big = pageOf(PAGE + 100, 10);
  assert.ok(wrapped(big.build(0)).length > PAGE, 'the fixed part alone is over PAGE_CHARS');
  const r1 = fitPage(5, big.build, big.itemChars);
  assert.equal(r1.items.length, 1);
  // A small fixed part and 10,000-character items: 2 fit, 3 do not; fitPage returns the page with 2.
  const wide = pageOf(100, 10_000);
  assert.ok(wrapped(wide.build(2)).length <= PAGE);
  assert.ok(wrapped(wide.build(3)).length > PAGE);
  const r2 = fitPage(5, wide.build, wide.itemChars);
  assert.equal(r2.items.length, 2);
  assert.ok(wrapped(r2).length <= PAGE);
});

test('LP-38: fitPage returns on adversarial pages within the starting n + 1 turns (a lost outer guard fails by FIT_PAGE_BOUND, never a hang)', () => {
  const item = 'i'.repeat(8); // 10 characters as JSON
  const cases = [
    { name: 'the fixed part alone over PAGE_CHARS, items of size 10', fixed: PAGE + 100, n: 50, itemChars: () => 10, items: 1 },
    { name: 'itemChars 0', fixed: 100, n: 3000, itemChars: () => 0 },
    { name: 'itemChars negative', fixed: 100, n: 3000, itemChars: () => -5 },
    { name: 'itemChars NaN', fixed: 100, n: 3000, itemChars: () => NaN },
    { name: 'n = 1, the fixed part over PAGE_CHARS', fixed: PAGE + 100, n: 1, itemChars: () => 10, items: 1 },
    { name: 'n = 0, the fixed part over PAGE_CHARS', fixed: PAGE + 100, n: 0, itemChars: () => 10, items: 0 },
  ];
  for (const c of cases) {
    let builds = 0;
    const build = (k) => { builds++; return { fixed: 'f'.repeat(c.fixed), items: Array.from({ length: Math.max(0, k) }, () => item) }; };
    let r;
    assert.doesNotThrow(() => { r = fitPage(c.n, build, c.itemChars); }, c.name);
    // A turn = one build after the first.
    assert.ok(builds - 1 <= c.n + 1, `${c.name}: ${builds - 1} turns, over ${c.n + 1}`);
    if (c.items !== undefined) assert.equal(r.items.length, c.items, c.name);
    else {
      assert.ok(r.items.length >= 1, c.name);
      assert.ok(wrapped(r).length <= PAGE, `${c.name}: ${wrapped(r).length}`);
    }
  }
});
