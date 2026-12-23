// group 13 (the bench stamp). Heavy: one real bench run (about 45 s) per process, then copies. Run ONE file at a time
// (lockf).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, itemsOf, keyEdit, need, nodeRun, pkgCopy, rd, root, spec, srcs, stamped } from './symbolic-helpers.mjs';

const G = (d) => { const r = cli(['symbolic', 'self-check', '--json'], { dir: d }); return { r, g: itemsOf(r).G, code: r.code }; };
const stale = (edits, what) => { const { g, code } = G(stamped(edits)); assert.equal(g.status, 'FAIL', what + ': a stale stamp must fail G: ' + g.line); assert.match(g.line, /STALE/); assert.match(g.line, /npm run stamp-bench/); assert.equal(code, 7); };
const sha = (d, f) => createHash('sha256').update(readFileSync(join(d, f))).digest('hex');
const FAKE = (o) => `process.stdout.write(JSON.stringify(${JSON.stringify(o)}) + '\\n');`;

test('stamp-written-only-on-pass', () => {
  need('scripts/stamp-bench.mjs');
  const d = pkgCopy({ 'scripts/front-chain-bench.mjs': FAKE({ failures: ['T: 1 point differs'], mutation: { survivors: [] } }) + '\nprocess.exitCode = 1;\n' }); const r = nodeRun(d, 'scripts/stamp-bench.mjs');
  assert.notEqual(r.code, 0); assert.ok(!existsSync(join(d, 'dist/front-chain-bench.json')), 'no stamp when the bench fails');
  const e = pkgCopy({ 'scripts/front-chain-bench.mjs': FAKE({ failures: [], mutation: { survivors: spec.equivalentMutants.map((x) => x.id) } }) + '\nprocess.exitCode = 1;\n' }); nodeRun(e, 'scripts/stamp-bench.mjs'); assert.ok(!existsSync(join(e, 'dist/front-chain-bench.json')), 'and none on a non-zero exit even with an empty failures list');
});
test('stamp-fields', () => {
  const d = stamped(); const s = JSON.parse(readFileSync(join(d, 'dist/front-chain-bench.json'), 'utf8'));
  for (const k of ['v', 'bundle', 'runtime', 'catalogue', 'bench', 'table', 'program', 'engine', 'at', 'summary']) assert.ok(k in s, 'missing ' + k);
  assert.equal(s.bundle, sha(d, 'dist/front-chain.mjs')); assert.equal(s.runtime, sha(d, 'dist/runtime.mjs')); assert.equal(s.catalogue, sha(d, 'src/front-door.mjs'), 'the WHOLE text of front-door.mjs');
  assert.match(s.at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/); for (const k of ['T', 'V', 'D', 'R', 'mutation', 'counters', 'lm', 'osDeny', 'gaps', 'wallMs']) assert.ok(k in s.summary, 'summary.' + k);
  assert.ok(Object.values(s.summary.counters).every((n) => n === 0) && Object.keys(s.summary.counters).length === 16); assert.equal(s.summary.lm.calls, 0);
});
test('g-stamp-numbers-are-checked', () => { // the hashes stay intact (FRESH); only what the stamp SAYS was found is edited
  for (const [what, f] of [['T found 7 of 480', (s) => { s.summary.T.o1 = 7; }], ['R found 12 of 30,000 on the second pass', (s) => { s.summary.R.o2 = 12; }], ['D limited 3', (s) => { s.summary.D.limited = 3; }],
    ['a counter tripped', (s) => { s.summary.counters.fetch = 1; }], ['fewer than 15 counters', (s) => { delete s.summary.counters.provider; }], ['99 model calls', (s) => { s.summary.lm.calls = 99; }]]) {
    const { g, code } = G(stamped({ 'dist/front-chain-bench.json': keyEdit(f) })); assert.equal(g.status, 'FAIL', what + ': ' + g.line); assert.match(g.line, /not clean/); assert.match(g.line, /npm run stamp-bench/); assert.equal(code, 7, what);
  }
  const ok = G(stamped()); assert.equal(ok.g.status, 'PASS', 'control: the real stamp is clean: ' + ok.g.line);
});
test('bench-stamp-printed', () => {
  const d = stamped({ 'dist/front-chain-bench.json': (t) => { const s = JSON.parse(t); s.summary.D.cases = s.summary.D.o1 = s.summary.D.o2 = 4242; return JSON.stringify(s); } }); const r = cli(['symbolic', 'self-check'], { dir: d }); assert.match(r.out, /4,?242/, 'G prints what the stamp says');
  for (const f of srcs()) assert.doesNotMatch(rd('src/' + f), /8,?772|30,?000|219\/227|484/, f + ' types a bench number');
});
test('gap-line-printed', () => {
  assert.match(cli(['symbolic', 'self-check'], { dir: stamped() }).out, /its own stated gap: A-feasibility-key = GAP/);
  const d = stamped({ 'dist/front-chain-bench.json': (t) => { const s = JSON.parse(t); s.summary.gaps = [{ name: 'X-other-gap', status: 'GAP' }]; return JSON.stringify(s); } }); assert.match(cli(['symbolic', 'self-check'], { dir: d }).out, /X-other-gap = GAP/);
});
test('bench-stamp-stale-red', () => stale({ 'dist/front-chain.mjs': (t) => t + '\n// edited after stamping\n' }, 'bundle'));
test('stamp-stale-when-bundle-edited', () => stale({ 'dist/runtime.mjs': (t) => t + '\n// edited after stamping\n' }, 'runtime bundle'));
test('g-missing-is-not-run', () => { const { g, code } = G(pkgCopy()); assert.equal(g.status, 'NOT RUN'); assert.match(g.line, /npm run stamp-bench/); assert.equal(code, 1); });
test('stamp-stale-when-tool-class-edited', () => stale({ 'src/front-door.mjs': (t) => { const u = t.replace("'file.read': FILES_R", "'file.read': FILES_W"); assert.notEqual(u, t); return u; } }, 'TOOL_CLASS'));
test('stamp-stale-when-classOf-edited', () => stale({ 'src/front-door.mjs': (t) => { assert.match(t, /function classOf/, 'step 0 puts the lookup in classOf'); return t.replace(/function classOf\(([^)]*)\) \{/, 'function classOf($1) { /* edited after stamping */'); } }, 'classOf'));
test('stamp-stale-when-constant-edited', () => stale({ 'src/front-door.mjs': (t) => { const u = t.replace('MAX_IDS_CHARS = 2400', 'MAX_IDS_CHARS = 2401'); assert.notEqual(u, t); return u; } }, 'MAX_IDS_CHARS'));
test('stamp-stale-when-mutant-list-edited', () => stale({ 'scripts/front-chain-mutants.mjs': (t) => t + '\n// edited after stamping\n' }, 'mutant list'));
test('stamp-stale-when-spec-edited', () => stale({ 'test/front-chain-spec.json': (t) => { const s = JSON.parse(t); s.codeCap += 1; return JSON.stringify(s, null, 1); } }, 'spec'));
test('stamp-refuses-when-survivors-differ-from-spec', () => {
  need('scripts/stamp-bench.mjs');
  const ids = spec.equivalentMutants.map((x) => x.id); const d = pkgCopy({ 'scripts/front-chain-bench.mjs': FAKE({ failures: [], mutation: { score: '219/227', survivors: [...ids.slice(1), 'drop-lit:99:9'] } }) + '\nprocess.exitCode = 0;\n' });
  const r = nodeRun(d, 'scripts/stamp-bench.mjs'); assert.notEqual(r.code, 0); assert.ok(!existsSync(join(d, 'dist/front-chain-bench.json'))); assert.match(r.all, /survivors|equivalentMutants/);
});
test('package-has-stamp-bench-script', () => { const p = JSON.parse(rd('package.json')); assert.match(p.scripts['stamp-bench'] ?? '', /scripts\/stamp-bench\.mjs/); assert.ok(existsSync(root + 'scripts/stamp-bench.mjs')); });
test('release-refuses-without-fresh-stamp', () => {
  const d = pkgCopy(); const r = nodeRun(d, 'scripts/release.mjs', ['--out', join(d, 'rel'), '--skip-build']); assert.notEqual(r.code, 0); assert.match(r.err, /stamp/i); assert.ok(!existsSync(join(d, 'rel/latest.json')), 'nothing was released');
  const s = stamped({ 'dist/front-chain.mjs': (t) => t + '\n// x\n' }); const q = nodeRun(s, 'scripts/release.mjs', ['--out', join(s, 'rel'), '--skip-build']); assert.notEqual(q.code, 0); assert.match(q.err, /stamp/i);
});
test('stamp-bench-returns-when-child-hangs', () => {
  need('scripts/stamp-bench.mjs');
  const d = pkgCopy({ 'scripts/front-chain-bench.mjs': FAKE({ failures: [], mutation: { survivors: spec.equivalentMutants.map((x) => x.id) } }) + '\nsetInterval(() => {}, 1000);\n' });
  const r = nodeRun(d, 'scripts/stamp-bench.mjs', [], '', { timeout: 90_000, env: { ...process.env, STAMP_BENCH_TIMEOUT_MS: '3000' } });
  assert.ok(r.code > 0, 'stamp-bench returned by itself (not killed by the test) and failed: ' + r.code); assert.match(r.all, /the bench child did not exit/); assert.ok(!existsSync(join(d, 'dist/front-chain-bench.json')), 'a stamp needs the child\'s own exit 0');
  for (const f of ['scripts/stamp-bench.mjs', 'scripts/project-key.mjs']) { const t = rd(f); assert.match(t, /process\.exitCode/); assert.ok(t.lastIndexOf('process.exit(') > t.lastIndexOf('finally'), f + ' ends with an explicit exit after its finally'); }
});
