// X1 (zero LM, five guard layers, one red control per stub) and X18 (coverage, baselines discriminate).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { bench, join, load, read, root, spec, summary, tmpdir } from './front-chain-helpers.mjs';

// Summary keys read: lm{calls,nonNullLines} counters childEnv[] osDeny stale spaces{T,V,D,R:{cases,o1,o2}} coverage{D,R:{stages,rows,classes},twoNeed,fixtures,
// perNeedIndependence{checked,violations}} baselines{B1..B3:{plan,cannot,unavailable:{falseCannot,falsePlan}},B3.disagreeD} scope mix{reachable,all} proofs proofCost gaps linesWritten asks
const STAGES = ['s1', 's2', 's3', 's4', 's5', 's6', 'blocked'];
const ROWS = ['P-unclassified', 'P-talk', 'P-no-needs', 'P-some-sat', 'C-all-blocked', 'A-unavailable'];
const BAD_IMPORT = /from\s+['"]node:(net|dns|http|https|http2|tls|child_process|worker_threads)['"]|\bfetch\(|WebSocket|providers?\/|acp-client|sarvam|anthropic/i;

// Every module a text names: static (bare, from, export-from, export-star) and dynamic import() / require() calls (raw
// argument). Doc (a).
const strip = (m) => m.replace(/^node:/, '');
export function scanImports(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); const found = [];
  for (const m of code.matchAll(/(?:^|[;}\s])(?:import|export)\b(?:[^'"`;()]*?\bfrom\b)?\s*(['"])([^'"\n]+)\1/g)) found.push({ kind: 'static', spec: m[2] });
  for (const m of code.matchAll(/(?<![\w$.])(?:import|require|__require)\s*\(/g)) { let depth = 1; let i = m.index + m[0].length; const at = i; for (; i < code.length && depth; i++) depth += code[i] === '(' ? 1 : code[i] === ')' ? -1 : 0; found.push({ kind: 'call', spec: code.slice(at, i - 1).trim() }); }
  return found;
}
// Violations of an allow-list: a static module outside `allow` (relative paths only where `rel`), a call whose argument is not one of `calls` (or a relative literal where `rel`).
export function badImports(text, { allow, calls = [], rel = false }) {
  return scanImports(text).filter((f) => (f.kind === 'static' ? !(allow.includes(strip(f.spec)) || (rel && /^\.\.?\//.test(f.spec))) : !(calls.includes(f.spec) || (rel && /^(['"])\.\.?\//.test(f.spec))))).map((f) => f.kind + ' ' + f.spec);
}
const BUNDLE_OK = { allow: ['crypto', 'module', '@gorules/zen-engine'], calls: ['ZEN_PKG'] };
// The metafile lists every import of every input and output; any EXTERNAL one, of any kind, with or without `node:`, must be on the list.
export function badMeta(meta) {
  const ok = ['crypto', '@gorules/zen-engine', '<runtime>'];
  return [...Object.values(meta.inputs), ...Object.values(meta.outputs)].flatMap((x) => x.imports ?? []).filter((i) => i.external && !ok.includes(strip(i.path))).map((i) => i.kind + ' ' + i.path);
}
const SELF = { 'src/front-chain.mjs': { allow: ['fs/promises', 'path'] }, 'scripts/no-net.mjs': { allow: ['module'] },
  'scripts/front-chain-bench.mjs': { allow: ['child_process', 'crypto', 'fs', 'os', 'path', 'url', 'util'], rel: true, calls: ["pathToFileURL(join(dist, 'front-chain.mjs'))"] } };

test('X1 Z1a Z51 closed-bundle: one entry, no provider, ACP or network module', async () => {
  const meta = JSON.parse(read('dist/front-chain.meta.json')); const inputs = Object.keys(meta.inputs);
  assert.ok(inputs.some((i) => i.endsWith('runtime/front-chain.ts')), 'the entry is runtime/front-chain.ts'); assert.equal(Object.values(meta.outputs).filter((o) => o.entryPoint).length, 1);
  for (const i of inputs) assert.doesNotMatch(i, /provider|acp|sarvam|anthropic|openai|web-tools|mcp-/i, i);
  assert.doesNotMatch(read('dist/front-chain.mjs'), BAD_IMPORT, 'the bundle text');
  for (const f of ['runtime/front-chain.ts', 'src/front-chain.mjs']) assert.doesNotMatch(read(f), BAD_IMPORT, f);
  assert.doesNotMatch(read('scripts/front-chain-bench.mjs'), /from\s+['"]node:(net|dns|http|https|http2|tls|worker_threads)['"]|providers?\/|acp-client|sarvam|anthropic/i, 'the runner');
  // The scan proper (review MAJOR 2): the metafile imports of every kind, and the bundle's own static and dynamic forms.
  assert.deepEqual(badMeta(meta), [], 'an external import outside the allow-list in the metafile'); assert.deepEqual(badImports(read('dist/front-chain.mjs'), BUNDLE_OK), [], 'the bundle names a module outside the allow-list');
  assert.ok(scanImports(read('dist/front-chain.mjs')).length >= 4, 'the scanner sees the real imports (it is not blind)');
  for (const [f, o] of Object.entries(SELF)) assert.deepEqual(badImports(read(f), o), [], f);
});

test('X1 Z1a Z51 scan-forms (review MAJOR 2): bare, from, export-from, export-star, dynamic, require, with or without node: are all found; the real files are clean', () => {
  const real = read('dist/front-chain.mjs'); const meta = JSON.parse(read('dist/front-chain.meta.json'));
  const forms = ["void import('node:net');", "import 'node:child_process';", "import {request} from 'https';", "export * from 'node:dns';", "export { x } from \"http2\";", "import tls from 'node:tls';", "const z = require('node:net');", "const y = __require('net');", "await import(`node:http`);", "import(\n  'worker_threads'\n);", 'import {\n a,\n b } from "node:vm";'];
  for (const f of forms) assert.notDeepEqual(badImports(real + '\n' + f + '\n', BUNDLE_OK), [], 'not found: ' + f);
  for (const kind of ['import-statement', 'dynamic-import', 'require-call', 'require-resolve', 'import-rule']) for (const path of ['node:net', 'https', 'http2', 'node:child_process']) {
    const m = structuredClone(meta); Object.values(m.outputs)[0].imports.push({ path, kind, external: true }); assert.notDeepEqual(badMeta(m), [], kind + ' ' + path);
    const n = structuredClone(meta); Object.values(n.inputs)[0].imports.push({ path, kind, external: true }); assert.notDeepEqual(badMeta(n), [], 'input ' + kind + ' ' + path);
  }
  assert.deepEqual(badImports(real, BUNDLE_OK), [], 'control: the real bundle is clean'); assert.deepEqual(badMeta(meta), [], 'control: the real metafile is clean');
  assert.notDeepEqual(badImports(read('src/front-chain.mjs') + "\nvoid import('node:net');", SELF['src/front-chain.mjs']), []); assert.notDeepEqual(badImports(read('scripts/front-chain-bench.mjs') + "\nimport 'node:net';", SELF['scripts/front-chain-bench.mjs']), []);
});

// A copy of dist/ whose bundle is edited AND re-stamped (so only the guard under test can object), or whose spec is edited.
const patched = (edit) => { const d = mkdtempSync(join(tmpdir(), 'fcp-')); cpSync(root + 'dist', d, { recursive: true }); symlinkSync(root + 'node_modules', join(d, 'node_modules')); const f = join(d, 'front-chain.mjs'); writeFileSync(f, edit(readFileSync(f, 'utf8')));
  const sf = join(d, 'runtime.sources.json'); const st = JSON.parse(readFileSync(sf, 'utf8')); st.bundle = createHash('sha256').update(readFileSync(f)).digest('hex'); writeFileSync(sf, JSON.stringify(st)); return d; };
const intoRun = (code) => (t) => t.replace(/(async run\(\{[^}]*\}\) \{\n)/, `$1${code}\n`);

test('X1 A0b: 0 model calls, no key, counters 0, lm:null lines, env allowlist; on the FULL D, V and R run', () => {
  const j = summary(); assert.deepEqual(Object.keys(j.spaces).sort(), ['D', 'R', 'T', 'V']);
  assert.equal(j.lm.calls, 0); assert.equal(j.lm.nonNullLines, 0); assert.ok(Object.keys(j.counters).length >= 10, 'the stubs are loaded: ' + JSON.stringify(j.counters)); assert.ok(Object.values(j.counters).every((n) => n === 0), JSON.stringify(j.counters));
  assert.ok(j.childEnv.includes('PATH')); assert.deepEqual(j.childEnv.filter((k) => /KEY|TOKEN|SECRET|SARVAM|ANTHROPIC|OPENAI/i.test(k)), []);
  assert.equal(j.osDeny, process.platform === 'darwin' ? 'ON' : 'ABSENT', 'os-deny is never printed green where it cannot run');
  const planted = bench(['--space', 'T'], { SARVAM_API_KEY: 'sk-planted-1234567890', ANTHROPIC_API_KEY: 'sk-ant-planted' }); assert.deepEqual(planted.j.childEnv.filter((k) => /KEY/.test(k)), []);
});

test('X1 A0b red (review MAJOR 1): a swallowed provider call inside chain.run fails the bench in every space that runs the chain', () => {
  const d = patched(intoRun('try { await globalThis.__provider.chat({}); } catch {}'));
  for (const sp of ['D', 'R']) { const b = bench(['--space', sp, '--dist', d]); assert.notEqual(b.code, 0, sp + ': a model call inside the chain must be red'); assert.match(b.err, /lm\.calls [1-9]\d* > 0|counter provider = [1-9]/, b.err); }
  const named = bench(['--space', 'D', '--dist', patched(intoRun("try { await fetch('http://127.0.0.1:1'); } catch {}"))]); assert.notEqual(named.code, 0); assert.match(named.err, /counter fetch = [1-9]/);
  const clean = bench(['--space', 'D', '--dist', patched((t) => t)]); assert.equal(clean.code, 0, 'the control: a re-stamped, unedited copy is green: ' + clean.err);
});

test('X1 A0b red (review MAJOR 1): an O1 mismatch in any space fails the bench', () => {
  const sp = JSON.parse(readFileSync(root + 'test/front-chain-spec.json', 'utf8')); const f = join(mkdtempSync(join(tmpdir(), 'fcs-')), 'spec.json');
  for (const v of sp.vectors) v[5] = v[5] === 'plan' ? 'cannot' : 'plan'; writeFileSync(f, JSON.stringify(sp));
  for (const space of ['T', 'V', 'D']) { const b = bench(['--space', space, '--spec', f]); assert.notEqual(b.code, 0, space + ': O1 differs, the bench must say so'); assert.match(b.err, /differ from O1/, b.err); }
});

// A copy of the runner (in a temp dir, its relative imports made absolute) with one edit; the child it starts is the copy too.
const runnerCopy = (from, to) => {
  const src = read('scripts/front-chain-bench.mjs'); assert.ok(src.includes(from), 'the edited text is where the test expects it: ' + from); const f = join(mkdtempSync(join(tmpdir(), 'fcr-')), 'runner.mjs');
  writeFileSync(f, src.replace(from, to).replace("new URL('..', import.meta.url).pathname", JSON.stringify(root)).replace(/'\.\.\/(src|test)\//g, `'${root}$1/`).replace("'./front-chain-mutants.mjs'", JSON.stringify(root + 'scripts/front-chain-mutants.mjs')));
  return (...args) => spawnSync(process.execPath, [f, '--json', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }, maxBuffer: 64e6 });
};

test('X18 Z48 fixtures (review minor): a space without the sized-61 fixture, the ID-invalid MCP name or a family tool name fails, read from its cases', () => {
  const j = summary(); assert.ok(j.coverage.fixtures.R.includes('sized-61'));
  // R without its fixed fixtures: the random cases never reach 61 rows.
  const go = runnerCopy('[...fixed, ...Array.from({ length: 29998 }, rCase)]', 'Array.from({ length: 30000 }, rCase)');
  const r = go('--space', 'R'); assert.notEqual(r.status, 0, 'a space without a fixture is red: ' + r.stderr.slice(-300)); assert.match(r.stderr, /fixture sized-61 missing from R/, r.stderr.slice(-300));
  const ok = go('--space', 'D'); assert.equal(ok.status, 0, 'control: the copy is green where the fixtures exist (D): ' + ok.stderr.slice(-300));
  // No learned__ or skill__ name in the generators (review minor 5): both spaces say so.
  const nofam = runnerCopy('...Object.keys(TOOL_CLASS).filter((k) => !k.endsWith(\'*\')), ...fam]', '...Object.keys(TOOL_CLASS).filter((k) => !k.endsWith(\'*\'))]');
  for (const sp of ['D', 'R']) { const x = nofam('--space', sp); assert.notEqual(x.status, 0, sp); assert.match(x.stderr, new RegExp('fixture family-tool missing from ' + sp), x.stderr.slice(-300)); }
});

test('X18 R2-4 B3-bar (review minor 2): the RUNNER fails when B3 disagrees with the key on under 5% of D', () => {
  const j = summary(); assert.ok(j.baselines.B3.disagreeD / j.spaces.D.cases >= 0.05, 'control: the real run is over the bar');
  const x = runnerCopy('const B3_BAR = 0.05;', 'const B3_BAR = 1;')('--space', 'D'); assert.notEqual(x.status, 0, 'the bar is read by the runner: ' + x.stderr.slice(-200)); assert.match(x.stderr, /B3 disagrees on \d+ of \d+ D cases, under 1/, x.stderr.slice(-300));
});

test('X6b Z50 mutation-in-runner (review minor 2): the runner prints killed/total and fails on a new survivor, a listed equivalent that dies, or another score', () => {
  const m = summary().mutation; assert.equal(`${m.killed}/${m.total}`, spec.mutationGate); assert.deepEqual(m.survivors, spec.equivalentMutants.map((e) => e.id).sort()); assert.deepEqual(m.bad, []);
  const sp = structuredClone(spec); const gone = sp.equivalentMutants.shift(); sp.mutationGate = '1/2'; sp.equivalentMutants.push({ id: 'drop-clause:0', reason: 'a mutant that dies' });
  const f = join(mkdtempSync(join(tmpdir(), 'fcm-')), 'spec.json'); writeFileSync(f, JSON.stringify(sp));
  const b = bench(['--space', 'M', '--spec', f]); assert.notEqual(b.code, 0, 'a spec that differs from the mutation result is red'); assert.match(b.err, /new survivors .*/, b.err); assert.ok(b.err.includes(gone.id), b.err);
  assert.match(b.err, /listed equivalents now killed drop-clause:0/, b.err); assert.match(b.err, /score \d+\/\d+, committed 1\/2/, b.err);
});

test('X1 A0b nonnull-all-lines (review minor 1a): a model named on ONE early trace line fails the bench, not only on the last 20', () => {
  // The first chain.run of the child names a model; 8,000 more lines follow, so the sink's last 20 are all clean.
  const d = patched(intoRun("lmInfo = (globalThis.__first = (globalThis.__first ?? 0) + 1) === 1 ? { status: 'ok', model: 'x' } : lmInfo;"));
  const b = bench(['--space', 'D', '--dist', d]); assert.notEqual(b.code, 0, 'a model name on line 1 is red'); assert.match(b.err, /1 trace lines name a model/, b.err);
});

test('X6 X13 Z46 double-limit-is-harness (review minor): a limit twice is a named HARNESS fault, not a reference difference', () => {
  const d = patched((t) => t.replace('evaluate: (c, ctx) => evaluate(c, ctx),', "evaluate: () => ({ complete: false, limit: 'steps' }),"));
  const b = bench(['--space', 'D', '--dist', d]); assert.notEqual(b.code, 0); assert.match(b.err, /harness fault: double engine limit in D/, b.err); assert.doesNotMatch(b.err, /differs from the reference|differ from O[12]/, 'it is not scored as a table or model difference');
  assert.ok(b.j === null || b.j.doubleLimit > 0);
});

for (const [name, tag] of [['http.request', 'control-named-import-request Z44'], ['child_process.spawn', 'control-named-import-spawn Z44'], ['net.connect', 'Z1b'], ['dns.lookup', 'Z1b'], ['fetch', 'Z1b'], ['provider', 'Z1b']]) {
  test(`X1 A0c ${tag} control-per-stub: the ${name} control child trips`, () => {
    const b = bench(['--space', 'T', '--control', name]);
    assert.notEqual(b.code, 0, 'the guard cannot go red for ' + name); assert.match(b.out + b.err, new RegExp('tripped.*' + name.replace('.', '\\.'), 'i'));
  });
}

test('X1 A0d os-deny-red: on darwin a loopback connect under the OS network deny fails; elsewhere ABSENT', () => {
  if (process.platform !== 'darwin') return assert.equal(summary(['--space', 'T']).osDeny, 'ABSENT', 'never printed green');
  const b = bench(['--space', 'T', '--control', 'loopback']); assert.notEqual(b.code, 0); assert.match(b.out + b.err, /tripped.*loopback|EPERM/i);
});

test('X1 A0e Z34 Z52 bundle-sha: an edited bundle or a changed source is stale', () => {
  const stale = (edit) => { const d = mkdtempSync(join(tmpdir(), 'fcd-')); cpSync(root + 'dist', d, { recursive: true }); edit(d); return bench(['--space', 'T', '--dist', d]); };
  const a = stale((d) => writeFileSync(join(d, 'front-chain.mjs'), readFileSync(join(d, 'front-chain.mjs'), 'utf8') + '\n// edited after the stamp\n')); assert.notEqual(a.code, 0); assert.match(a.out + a.err, /stale bundle/);
  const b = stale((d) => { const f = join(d, 'runtime.sources.json'); const s = JSON.parse(readFileSync(f, 'utf8')); const k = Object.keys(s.sources ?? s).find((x) => /datalog/.test(x)); (s.sources ?? s)[k] = '0'.repeat(64); writeFileSync(f, JSON.stringify(s)); });
  assert.notEqual(b.code, 0); assert.match(b.out + b.err, /stale bundle/);
  assert.equal(summary(['--space', 'T']).stale, false);
});

test('X18 R2-5 Z48 coverage: every stage and table row has >= 20 cases in D and >= 50 in R', () => {
  const j = summary();
  for (const [sp, min] of [['D', 20], ['R', 50]]) {
    for (const s of STAGES) assert.ok(j.coverage[sp].stages[s] >= min, `${sp} stage ${s}: ${j.coverage[sp].stages[s]}`);
    for (const r of ROWS) assert.ok(j.coverage[sp].rows[r] >= min, `${sp} row ${r}: ${j.coverage[sp].rows[r]}`);
  }
  assert.ok(j.coverage.twoNeed > 0 && j.coverage.perNeedIndependence.checked > 0 && j.coverage.perNeedIndependence.violations === 0);
  for (const sp of ['D', 'R']) assert.deepEqual([...j.coverage.fixtures[sp]].sort(), ['family-tool', 'id-invalid-mcp', 'sized-61'], sp + ' holds both fixtures (doc 6) and a learned__ or skill__ name');
});

test('X18 R2-4 Z49 baselines-discriminate: each verdict class has >= 20 cases in D and >= 50 in R', () => {
  const j = summary();
  for (const [sp, min] of [['D', 20], ['R', 50]]) for (const v of ['plan', 'cannot', 'unavailable']) assert.ok(j.coverage[sp].classes[v] >= min, `${sp} ${v}: ${j.coverage[sp].classes[v]}`);
  assert.ok(j.baselines.B3.disagreeD / j.spaces.D.cases >= 0.05);
  for (const b of ['B1', 'B2', 'B3']) for (const v of ['plan', 'cannot', 'unavailable']) assert.deepEqual(Object.keys(j.baselines[b][v]).sort(), ['falseCannot', 'falsePlan'], `${b} ${v}`);
  assert.doesNotMatch(JSON.stringify(j.baselines), /pct|percent|overall|rate/i);
  assert.match(j.scope, /exhaustive.*T.*V.*D.*sampled.*R/i);
});

test('X5 X6 R2-4 equivalence: chain = O1 = O2 on T, V, D, R; the feasibility gap is named', () => {
  const j = summary();
  for (const sp of ['T', 'V', 'D', 'R']) assert.deepEqual([j.spaces[sp].o1, j.spaces[sp].o2], [j.spaces[sp].cases, j.spaces[sp].cases], sp);
  assert.equal(j.spaces.T.cases, 480); assert.equal(j.spaces.V.cases, 484); assert.equal(j.spaces.R.cases, 30_000);
  assert.deepEqual(j.mix.reachable, { plan: 30, cannot: 1, unavailable: 1 }); assert.equal(j.mix.all.unknown, 448);
  assert.ok(j.proofs.checked >= j.spaces.D.cases && j.proofs.failed === 0);
  assert.deepEqual(j.gaps.find((g) => g.name === 'A-feasibility-key'), { name: 'A-feasibility-key', status: 'GAP' });
  assert.ok(j.linesWritten > 0 && j.asks === 0);
});

test('X6 R2-8 proof-cost-printed: the door-path cost and the proof cost are printed apart', () => {
  const j = summary();
  assert.ok(j.proofCost.evalUsPerCase > 0 && j.proofCost.proofUsPerCase > j.proofCost.evalUsPerCase, JSON.stringify(j.proofCost));
  assert.ok(Number.isInteger(j.retried) && j.doubleLimit === 0 && j.wallMs > 0);
});
