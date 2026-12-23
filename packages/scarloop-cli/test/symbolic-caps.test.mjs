// group 16 (caps). The console is counted by its OWN caps; X15 stays a cap on the front-chain product.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { rd, root, spec } from './symbolic-helpers.mjs';
import { featureRows } from './front-chain-helpers.mjs';

const EX = JSON.parse(rd('test/symbolic-x15-exempt.json')); const exempt = (f) => EX.some((s) => new RegExp(s).test(f));
const cols = (f) => readFileSync(root + f, 'utf8').split('\n').reduce((n, l) => n + Math.ceil(l.length / 100), 0);
const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' });

test('x15-exempt-list-exact', () => {
  assert.deepEqual(EX, ['^src/symbolic[^/]*\\.mjs$', '^src/symbolic-cases\\.json$', '^scripts/stamp-bench\\.mjs$', '^scripts/project-key\\.mjs$', '^test/symbolic-'], 'adding any other path is a separately reviewed edit');
  assert.match(rd('test/front-chain-meta.test.mjs'), /symbolic-x15-exempt\.json/, 'X15 reads the list');
  for (const f of ['src/symbolic.mjs', 'src/symbolic-ab.mjs', 'src/symbolic-cases.json', 'scripts/stamp-bench.mjs', 'scripts/project-key.mjs', 'test/symbolic-world.test.mjs']) assert.ok(exempt(f), f);
});
test('x15-still-counts-chain-files', () => {
  for (const f of ['runtime/front-chain.ts', 'src/front-door.mjs', 'src/front-chain.mjs', 'scripts/front-chain-bench.mjs', 'scripts/front-chain-mutants.mjs', 'test/front-chain-helpers.mjs', 'src/symbolic/evil.mjs']) assert.ok(!exempt(f), f + ' must stay counted');
});
test('x15-headroom-after-edits', () => {
  const files = [...featureRows(exempt).entries()]; const added = files.reduce((n, [, r]) => n + r.length, 0); assert.ok(files.some(([f]) => f === 'runtime/front-chain.ts'));
  assert.ok(added <= spec.codeCap, 'counted lines, as X15 counts them: ' + added + ' vs ' + spec.codeCap);
  const g = readFileSync(root + 'test/golden/front-chain.json', 'utf8'); assert.ok(JSON.parse(g).length <= 40 && g.length <= 40_000, 'X10 and X15 golden cap, unchanged');
});
test('symbolic-code-cap', () => {
  const list = (d, re) => readdirSync(root + d).filter((f) => re.test(f)).map((f) => d + '/' + f); const lines = (fs) => fs.reduce((n, f) => n + cols(f), 0);
  const tests = lines([...list('test', /^symbolic-/)]); const core = lines(list('src', /^symbolic(?!-ab).*\.mjs$/)); const ab = lines(list('src', /^symbolic-ab\.mjs$/));
  let key = 0; try { key = statSync(root + 'src/symbolic-cases.json').size; } catch { /* not built */ }
  assert.ok(tests <= 1700, 'tests: ' + tests + ' lines of 100 columns (cap 1,700)'); assert.ok(core <= 1110, 'core: ' + core + ' (cap 1,110: raised by hand from 1,100 for the proof-fix console minors)'); assert.ok(ab <= 260, 'with-model: ' + ab + ' (over: move it to A10-min-2)'); assert.ok(key <= 30_000, 'key: ' + key + ' bytes');
});
