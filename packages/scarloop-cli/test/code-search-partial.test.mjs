// code.search answered "no hits" for a name that was in a big file, because the index keeps only the first 200 symbols
// of a file, does not parse a file over 1 MiB, and skips a file it cannot parse. Every definition and importers result
// now says what the index did not hold (`coverage`, first key), and a "no hits" over a partial index says `complete:
// false`. Hits, match, truncated and matches are unchanged. The index is injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeTools } from '../dist/runtime.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-csp-')));
test.after(() => rmSync(root, { recursive: true, force: true }));

const fn = (name, line = 1) => ({ name, kind: 'function', line, exported: true });
const file = (path, extra = {}) => ({ path, isTest: false, symbols: [], imports: [], ...extra });
/** codeTools over a fake index holding `files`. */
const searchOver = (files) => {
  const index = { indexRepo: () => ({ files }), repoMap: () => ({ files: [], omitted: 0, totalFiles: 0, tokensUsed: 0 }) };
  const tool = codeTools(() => root, () => index).find((t) => t.name === 'code.search');
  return (args) => tool.handler({ args });
};

const mixed = [
  file('src/plain.ts', { symbols: [fn('alpha')], imports: [{ specifier: './lib.js', line: 1 }] }),
  file('src/cut.ts', { symbols: [fn('beta')], symbolsTruncated: true }),
  file('src/huge.ts', { error: 'too_large' }),
  file('src/bad.py', { error: 'parse error at line 3' }),
  file('src/lib.ts', { symbols: [fn('libFn')] }),
];
const MIXED_DEF = 'searched the symbols of 3 code files; 1 files list only their first 200 symbols (src/cut.ts); '
  + '1 code files over 1 MiB are not parsed (src/huge.ts); 1 files could not be parsed (src/bad.py)';

test('CSP-1: no definition found over a partial index: the coverage says what it does not hold, complete false', async () => {
  const r = await searchOver(mixed)({ kind: 'definition', query: 'gamma' });
  assert.deepEqual(r, {
    coverage: `no definition found in what the index holds: ${MIXED_DEF}`, complete: false,
    kind: 'definition', query: 'gamma', match: 'partial', hits: [], truncated: false, matches: 0,
  });
  assert.equal(Object.keys(r)[0], 'coverage');
});

test('CSP-2: a hit over a partial index: the hits as before, the coverage without the "no definition" lead, no complete key', async () => {
  const r = await searchOver(mixed)({ kind: 'definition', query: 'alpha' });
  assert.deepEqual(r, {
    coverage: MIXED_DEF,
    kind: 'definition', query: 'alpha', match: 'exact',
    hits: [{ path: 'src/plain.ts', line: 1, name: 'alpha', kind: 'function', exported: true, test: false }], truncated: false, matches: 1,
  });
  // A partial match is a hit too.
  const p = await searchOver(mixed)({ kind: 'definition', query: 'bet' });
  assert.equal(p.match, 'partial');
  assert.deepEqual(p.hits.map((h) => h.name), ['beta']);
  assert.equal(p.coverage, MIXED_DEF);
  assert.equal('complete' in p, false);
});

test('CSP-3: an index that holds every file: plain coverage, and "no hits" is not marked incomplete', async () => {
  const r = await searchOver([file('a.ts', { symbols: [fn('one')] }), file('b.go', { symbols: [fn('two')] })])({ kind: 'definition', query: 'gamma' });
  assert.deepEqual(r, { coverage: 'searched the symbols of 2 code files', kind: 'definition', query: 'gamma', match: 'partial', hits: [], truncated: false, matches: 0 });
});

test('CSP-4: importers: the imports of files not parsed are said; a "no importer" over them is complete false', async () => {
  const search = searchOver(mixed);
  const r = await search({ kind: 'importers', path: 'src/lib.ts' });
  const IMPORTS = 'searched the imports of 3 code files; 1 code files over 1 MiB are not parsed (src/huge.ts); 1 files could not be parsed (src/bad.py)';
  assert.deepEqual(r, { coverage: IMPORTS, kind: 'importers', path: 'src/lib.ts', hits: [{ path: 'src/plain.ts', line: 1, specifier: './lib.js' }], truncated: false });
  const none = await search({ kind: 'importers', path: 'src/none.ts' });
  assert.deepEqual(none, { coverage: `no importer found in what the index holds: ${IMPORTS}`, complete: false, kind: 'importers', path: 'src/none.ts', hits: [], truncated: false });
});

test('CSP-5: more than five files of a kind: the first five named, then how many more', async () => {
  const cut = Array.from({ length: 7 }, (_, i) => file(`c${i + 1}.ts`, { symbols: [fn(`s${i}`)], symbolsTruncated: true }));
  const r = await searchOver(cut)({ kind: 'definition', query: 'zzz' });
  assert.equal(r.coverage, 'no definition found in what the index holds: searched the symbols of 7 code files; '
    + '7 files list only their first 200 symbols (c1.ts, c2.ts, c3.ts, c4.ts, c5.ts, … and 2 more)');
  assert.equal(r.complete, false);
});

test('CSP-6: a protected file the index holds is neither searched nor counted', async () => {
  const r = await searchOver([file('.env.ts', { symbols: [fn('secretFn')], symbolsTruncated: true }), file('ok.ts', { symbols: [fn('fine')] })])({ kind: 'definition', query: 'secretFn' });
  assert.deepEqual(r, { coverage: 'searched the symbols of 1 code files', kind: 'definition', query: 'secretFn', match: 'partial', hits: [], truncated: false, matches: 0 });
});

test('CSP-7: a file the index does not parse (language null) is not a code file; N counts only the parsed code files', async () => {
  const files = [
    file('a.ts', { language: 'typescript', symbols: [fn('one')] }),
    file('b.ts', { language: 'typescript', symbols: [fn('two')] }),
    file('README.md', { language: null }),
    file('big.ts', { language: 'typescript', error: 'too_large' }),
  ];
  const r = await searchOver(files)({ kind: 'definition', query: 'gamma' });
  assert.equal(r.coverage, 'no definition found in what the index holds: searched the symbols of 2 code files; 1 code files over 1 MiB are not parsed (big.ts)');
  assert.equal(r.complete, false);
  // Without the too-large file, the .md alone does not make the search partial.
  const full = await searchOver(files.slice(0, 3))({ kind: 'definition', query: 'gamma' });
  assert.equal(full.coverage, 'searched the symbols of 2 code files');
  assert.equal('complete' in full, false);
});
