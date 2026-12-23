// groups 2 (same engine) and 3 (same line). Run ONE file at a time; the D+R test is heavy (lockf).
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { dCases, jsonl, mkChain, rCases, runOn, spec } from './front-chain-helpers.mjs';
import { CODE_GOAL, CODE_TASK, M1, M1_GOAL, WEB_GOAL, TALK_GOAL, doorSetup } from './front-helpers.mjs';
import { cli, dec, fc, gold, itemsOf, mustJson, need, pkgCopy, rd, recs, rtm, sc, srcs, strip } from './symbolic-helpers.mjs';

const pair = async () => [(await fc()).createFrontChain(), (await rtm()).createFrontChain()];
const same = (a, b, where) => assert.deepEqual(strip(a.trace), strip(b.trace), where);
const YN = { y: 'yes', n: 'no' };
const hRun = (file) => { need(); const d = pkgCopy({ [file]: (t) => { assert.equal(t.split('state(N,"BLOCKED") :- blocked(N).').length, 2); return t.replace('state(N,"BLOCKED") :- blocked(N).', ''); } });
  const r = cli(['symbolic', 'self-check', '--json'], { dir: d }); return itemsOf(r).H; };

test('no-verdict-literal-outside-display', () => {
  need(); assert.ok(srcs().length >= 2); const re = /(verdict|\.rule|rule)\s*[!=]==?\s*['"](plan|cannot|unavailable|unknown|ask)['"]|case\s+['"](plan|cannot|unavailable)['"]\s*:/;
  for (const f of srcs()) assert.doesNotMatch(rd('src/' + f), re, f + ' decides a verdict itself');
  assert.match("if (r.verdict === 'plan') {", re, 'control');
});

test('bundles-agree-sealed-cases', async () => {
  const [a, b] = await pair(); let n = 0;
  for (const c of gold()) { const [x, y] = c.list ? [(await runOn(a, c.s, c.list, c.lm ?? 'ok')).r, (await runOn(b, c.s, c.list, c.lm ?? 'ok')).r] : [await a.run({ goal: null, cat: null, lm: c.lm }), await b.run({ goal: null, cat: null, lm: c.lm })]; same(x, y, c.case); n++; }
  for (const [u, k, h, s, v] of spec.vectors) { const p = { lm: 'ok', chain: 'ok', unclassified: YN[u], kind: k, has_need: YN[h], any_sat: YN[s], any_unavail: YN[v] }; assert.deepEqual(await a.zen(p), await b.zen(p), JSON.stringify(p)); n++; }
  const H = mustJson(await sc()).H; assert.equal(H.status, 'PASS', H.line); assert.ok(H.detail.compared >= n, 'H compared at least the ' + n + ' sealed cases and vectors');
});

test('bundles-agree-D-R', async () => {
  const [a, b] = await pair(); let n = 0;
  for (const [s, list] of [...(await dCases()), ...(await rCases(20261117, 3000))]) { same((await runOn(a, s, list)).r, (await runOn(b, s, list)).r, JSON.stringify([s, list])); n++; }
  assert.ok(n >= 9000, 'D and 3,000 R were compared (measured 2026-11-18: 6,264 D + 3,002 R = 9,266): ' + n); const H = mustJson(await sc()).H; assert.ok(H.detail.dr >= n, 'H extends to D and R on a checkout');
});

test('h-red-when-runtime-bundle-differs', () => { const H = hRun('dist/runtime.mjs'); assert.equal(H.status, 'FAIL'); assert.match(H.line, /runtime\.mjs/); });
test('h-red-when-front-chain-bundle-differs', () => { const H = hRun('dist/front-chain.mjs'); assert.equal(H.status, 'FAIL'); assert.match(H.line, /front-chain\.mjs/); });
// An INSTALLED layout (bin, src, dist: no scripts, no test): with the pins intact, the sealed-case and the vector comparison are all H has to see glue drift.
const hInstalled = (from, to) => { need(); const d = pkgCopy({ 'dist/runtime.mjs': (t) => { assert.equal(t.split(from).length, 2, 'the edit target is in the bundle once'); return t.replace(from, to); } }, ['scripts', 'test']);
  return itemsOf(cli(['symbolic', 'self-check', '--json'], { dir: d })).H; };
test('h-sealed-comparison-red-on-installed-layout', () => {
  assert.equal(hInstalled('datalog: "ts" }', 'datalog: "ts" }').status, 'PASS', 'control: an unedited installed copy passes H');
  const H = hInstalled('datalog: "ts" }', 'datalog: "ts2" }'); assert.equal(H.status, 'FAIL', 'one engine tag changed in one bundle: ' + H.line);
  assert.match(H.line, /the two bundles differ on/); assert.doesNotMatch(H.line, /differ from the pinned engine/, 'the pins are intact: only the comparison can see this');
});
test('h-vector-comparison-red-on-installed-layout', () => {
  const H = hInstalled('return { ...r.result, rule_trace: matchedRuleId(r.trace) };', 'return { ...r.result, ...(point.kind === "work" && ["unclassified", "has_need", "any_sat", "any_unavail"].every((k) => point[k] === "yes") ? { verdict: "cannot" } : {}), rule_trace: matchedRuleId(r.trace) };');
  assert.equal(H.status, 'FAIL', 'one table point answers differently in one bundle: ' + H.line); assert.match(H.line, /the two bundles differ on/); assert.doesNotMatch(H.line, /differ from the pinned engine/);
});

// minor (proof-fix): the jdm clause of H's pin check was never shown to go red. Edit one table cell the SAME way in
// both bundles (the table node's name: no answer changes, and the two bundles still agree with each other): only the
// pin against the key can see it.
test('h-jdm-pin-clause-red-when-both-bundles-drift-the-same-way', () => {
  need();
  const edit = ['node("table").content.passThrough = false;', 'node("table").content.passThrough = false; node("table").name = "renamed";'];
  const both = { 'dist/runtime.mjs': (t) => t.replace(...edit), 'dist/front-chain.mjs': (t) => t.replace(...edit) };
  const H = itemsOf(cli(['symbolic', 'self-check', '--json'], { dir: pkgCopy(both, ['scripts', 'test']) })).H;
  assert.equal(H.status, 'FAIL', 'a table cell edited in both bundles: ' + H.line);
  assert.match(H.line, /dist\/front-chain\.mjs and dist\/runtime\.mjs differ from the pinned engine/);
  assert.doesNotMatch(H.line, /the two bundles differ on/, 'the bundles agree with each other: only the pin can see it');
  // The control that shows the clause is what catches it: the same edit with the clause removed from the check passes.
  const clause = ' || sha(json(m.FRONT_DOOR_JDM)) !== S.key.pins.jdm';
  const cut = { ...both, 'src/symbolic-check.mjs': (t) => { assert.equal(t.split(clause).length, 2, 'the clause is in H once'); return t.replace(clause, ''); } };
  assert.equal(itemsOf(cli(['symbolic', 'self-check', '--json'], { dir: pkgCopy(cut, ['scripts', 'test']) })).H.status, 'PASS', 'without the jdm clause the drift goes unseen');
});

const WORLDS = [[M1_GOAL, ['need mail_read: outside read account', 'need mail_send: outside write account']], [WEB_GOAL, ['need weather_lookup: outside read']],
  [CODE_GOAL, ['need edit_code: files write']], [TALK_GOAL, ['kind talk']]];
test('same-line-real-door', async (t) => {
  need(); const c = await doorSetup({ door: WORLDS.map((w) => w[0]), deps: { acpAgents: {} } }); t.after(() => c.stop());
  const file = join(c.paths.dataDir, 'front-chain', 'front-chain.jsonl');
  for (const [i, [, typed]] of WORLDS.entries()) {
    await c.stream(CODE_TASK + ' ' + i, { task: CODE_TASK + ' ' + i }); const real = jsonl(file).at(-1); const r = await dec(['base cli', ...typed]);
    assert.equal(r.code, 0, r.all.slice(0, 300)); assert.deepEqual(strip(recs(r.home).at(-1)), strip(real), 'world ' + i + ': the console line equals the line a real door writes (runtime bundle)');
  }
});

test('cli-preset-equals-real-door-line', async (t) => {
  need(); const c = await doorSetup({ door: [WEB_GOAL], deps: { acpAgents: {} } }); t.after(() => c.stop());
  await c.stream(M1, { task: M1 }); const real = jsonl(join(c.paths.dataDir, 'front-chain', 'front-chain.jsonl')).at(-1); const r = await dec(['base cli', 'need weather_lookup: outside read']);
  assert.match(r.out, /verdict: PLAN\s+rule: P-some-sat/); assert.equal(real.rule, 'P-some-sat'); assert.deepEqual(strip(recs(r.home).at(-1)), strip(real));
});

test('cli-coding-equals-harness', () => {
  need('src/symbolic-cases.json'); const key = JSON.parse(rd('src/symbolic-cases.json')); const m = /const CODING = \[([^\]]*)\]/.exec(rd('src/harness.mjs')); const want = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.equal(want.length, 15); assert.deepEqual([...key.coding].sort(), [...want].sort(), 'the key CODING list drifted from the harness');
});

test('default-base-is-cli', async () => {
  const a = await dec(['need outside read']); assert.match(a.out, /your tools: 26 rows \(base cli\)/); const b = await dec(['base empty', 'need outside read']); assert.match(b.out, /your tools: 0 rows \(base empty\)/);
  assert.match(a.out, /verdict: PLAN\s+rule: P-some-sat/); assert.match(b.out, /verdict: CANNOT\s+rule: C-all-blocked/);
});

test('seam-recipes-go-red-on-the-real-chain', async () => {
  const { drop27, zenThrows, failEval } = await import('./symbolic-helpers.mjs'); const m = await fc(); const run = async (seam, ctx = { item: 'D', case: 'x' }) => {
    const c = m.createFrontChain(); for (const [k, f] of Object.entries(seam)) if (k === 'evaluate' || k === 'zen') c[k] = f(c[k], ctx); return (await runOn(c, {}, [['outside', 'read', true, []]])).r.trace; };
  const f = await run(drop27); assert.deepEqual([f.verdict, f.rule, f.input.chain], ['unknown', 'U-chain-fault', 'fault']);
  const z = await run(zenThrows); assert.deepEqual([z.rule, z.rule_ok, z.input.chain], ['caller:zen-threw', false, 'ok'], 'a zen throw is not input.chain: the fault rules must key on rule_ok too');
  assert.equal((await run(failEval('D', 1))).input.chain, 'ok', 'run retries evaluate once: one failed call is no limit'); assert.equal((await run(failEval('D', 2))).input.chain, 'limit');
  const ok = await mkChain(); assert.ok(ok);
});
