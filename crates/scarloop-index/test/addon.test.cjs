// (fixture parity) and G4 (missing addon throws). The expected symbols were produced by X4's TypeScript path at CE-1's
// pinned commit (see fixture-expected.json `_source`), not by this crate.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { load, toCodeMap } = require('../index.cjs');

const fixture = path.join(__dirname, 'fixture');
const expected = require('./fixture-expected.json').symbols;
const key = (s) => `${s.name}|${s.kind}|${s.line}|${s.exported}`;

test('G1: every fixture file has exactly the TypeScript path symbols', () => {
  const index = load().indexRepo(fixture);
  const got = new Map(index.files.map((f) => [f.path, f.symbols.map(key).sort()]));
  assert.deepEqual([...got.keys()].sort(), Object.keys(expected).sort());
  for (const [p, syms] of Object.entries(expected)) assert.deepEqual(got.get(p), syms.map(key).sort(), p);
});

test('G1: a Python file ast rejects (syntax error, Python 2) has no symbols and says so', () => {
  const index = load().indexRepo(fixture);
  for (const p of ['pkg/bad.py', 'pkg/py2.py']) {
    const f = index.files.find((x) => x.path === p);
    assert.deepEqual(f.symbols, []);
    assert.equal(f.error, 'SyntaxError');
  }
});

test('G4: a missing addon throws SCARLOOP_INDEX_UNAVAILABLE, never an empty index', () => {
  assert.throws(() => load(path.join(__dirname, 'no-such-addon.node')), (e) => e.code === 'SCARLOOP_INDEX_UNAVAILABLE');
});

test('toCodeMap keys files by path with symbols and isTest, edges into importedBy', () => {
  const index = load().indexRepo(fixture);
  const map = toCodeMap(index, [{ from: 'a.ts', to: 'b.ts', line: 1, specifier: './b.js' }]);
  assert.equal(map.files.size, index.files.length);
  assert.deepEqual(map.files.get('b.ts').symbols.map((s) => s.name), ['b', 'InB', 'afterCr']);
  assert.equal(map.importedBy.get('b.ts').length, 1);
  assert.equal(map.files.get('a.ts').imports[0].to, 'b.ts');
});

test('repoMap ranks the imported file first and stays within its budget', () => {
  const m = load().repoMap(fixture, 10_000);
  assert.equal(m.files[0].path, 'b.ts');
  assert.equal(m.files[0].importedBy, 1);
  assert.equal(m.omitted, 0);
  const small = load().repoMap(fixture, 80);
  assert.ok(small.files.length < m.files.length && small.files.length > 0);
  assert.ok(small.tokensUsed <= 80);
});

test('RS-4 indexFiles: files in memory give the same symbols as the file walk, plus resolved edges', () => {
  const fs = require('node:fs');
  const idx = load();
  const walked = idx.indexRepo(fixture);
  const texts = walked.files.map((f) => ({ path: f.path, text: fs.readFileSync(path.join(fixture, f.path), 'utf8') }));
  const got = idx.indexFiles(texts);
  assert.deepEqual(got.files.map((f) => [f.path, f.symbols.map(key)]), walked.files.map((f) => [f.path, f.symbols.map(key)]));
  assert.deepEqual(got.edges.map((e) => [e.from, e.to]), [['a.ts', 'b.ts']]);
  assert.equal(got.edges[0].specifier, './b.js');
});

test('RS-4 an addon without indexFiles is unavailable, never an empty index', () => {
  const stub = path.join(require('node:os').tmpdir(), 'rs4-old-addon.cjs');
  require('node:fs').writeFileSync(stub, 'module.exports = { indexRepo() {}, repoMap() {} };');
  assert.throws(() => load(stub).indexFiles([]), (e) => e.code === 'SCARLOOP_INDEX_UNAVAILABLE');
});

test('RS-6 bm25Windows: totals, document frequencies and the windows that hold a term', () => {
  const idx = load();
  const out = idx.bm25Windows(['getUserName here\nnothing\n', 'needle needle\n'], ['user', 'needle'], 12, 6);
  assert.equal(out.docCount, 2);
  assert.deepEqual(out.df, [1, 1]);
  // file 0: "get", "user", "name", "getusername", "here" and "nothing" = 6 terms; file 1: needle twice = 2
  assert.equal(out.totalLen, 8);
  assert.deepEqual(out.windows, [[0, 1, 2, 6, 1, 0], [1, 1, 1, 2, 0, 2]]);
  assert.throws(() => idx.bm25Windows(['x'], ['Not-A-Term'], 12, 6), /lower-case/);
});

test('RS-6 communityGroups: two cliques joined by a bridge are two communities, with their inside edges', () => {
  const idx = load();
  const pairs = [];
  for (const base of [0, 4]) for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) pairs.push(base + a, base + b);
  pairs.push(3, 4);
  const out = Array.from(idx.communityGroups(8, new Uint32Array(pairs), 5, 200));
  // [groups, (members, ...ids, inside, ...edges)*]
  assert.deepEqual(out, [2, 4, 0, 1, 2, 3, 6, 0, 1, 2, 3, 4, 5, 4, 4, 5, 6, 7, 6, 6, 7, 8, 9, 10, 11]);
});

test('RS-6 an addon without bm25Windows or communityGroups is unavailable, never an empty answer', () => {
  const stub = path.join(require('node:os').tmpdir(), 'rs6-old-addon.cjs');
  require('node:fs').writeFileSync(stub, 'module.exports = { indexRepo() {}, repoMap() {}, indexFiles() {} };');
  assert.throws(() => load(stub).bm25Windows([], [], 12, 6), (e) => e.code === 'SCARLOOP_INDEX_UNAVAILABLE');
  assert.throws(() => load(stub).communityGroups(0, new Uint32Array(0), 5, 200), (e) => e.code === 'SCARLOOP_INDEX_UNAVAILABLE');
});
