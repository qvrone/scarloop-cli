// group 15 (step 0: classOf and the family rows). ALL step 0 tests live here, never in a front-* file (X11 pins 82
// there).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dCases, factsOf, mkChain, rCases, runOn } from './front-chain-helpers.mjs';
import { fd, gold, has, rd, root, spec } from './symbolic-helpers.mjs';

const FAM = 'test/golden/front-chain-family.json';
const lib = async () => fd();
const withClassOf = async () => { const m = await fd(); assert.equal(typeof m.classOf, 'function', 'step 0: src/front-door.mjs exports classOf(table, name)'); return m; };
const cat = async (names, table) => (await fd()).buildCatalogue(factsOf({ tw: names }), table);
const FILES_W = { covers: ['files'], effect: 'write' };

test('family-learned-classified', async () => { const c = await cat(['learned__x']); assert.deepEqual(c.unclassified, []); assert.deepEqual(c.rows.map((r) => [r.id, r.covers, r.effect, r.ready]), [['learned__x', ['files'], 'write', true]]); });
test('family-skill-classified', async () => { const c = await cat(['skill__x']); assert.deepEqual(c.unclassified, []); assert.deepEqual(c.rows.map((r) => [r.id, r.covers, r.effect]), [['skill__x', ['files'], 'write']]); });
test('exact-beats-family', async () => {
  const none = { covers: [], effect: 'read' }; const c = await cat(['learned__kept', 'learned__other'], { 'learned__*': FILES_W, 'learned__kept': none });
  assert.deepEqual(c.rows.map((r) => [r.id, r.covers]), [['learned__kept', []], ['learned__other', ['files']]], 'an exact name wins; another name takes the family row');
});
test('mcp-family-still-skipped', async () => { await withClassOf(); const c = await cat(['mcp__srv__tool']); assert.deepEqual([c.rows, c.unclassified], [[], []], 'the door skips mcp__ names before the lookup'); });
test('bare-prefix-unclassified', async () => { await withClassOf(); const c = await cat(['learned__', 'skill__', 'learnedx', 'skillx']); assert.deepEqual(c.rows, []); assert.equal(c.unclassified.length, 4); });
test('custom-table-no-family', async () => {
  const { TOOL_CLASS } = await withClassOf(); const c = await cat(['learned__x', 'file.read'], { 'file.read': TOOL_CLASS['file.read'] }); assert.deepEqual(c.unclassified, ['learned__x'], 'a table without family rows never falls back to the shipped TOOL_CLASS'); assert.equal(c.rows.length, 1);
});
test('classOf-ignores-prototype-names', async () => {
  const { classOf, TOOL_CLASS } = await withClassOf(); for (const n of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.equal(classOf(TOOL_CLASS, n), undefined, n);
  assert.equal(classOf(TOOL_CLASS, 'file.read'), TOOL_CLASS['file.read']); assert.equal(classOf(TOOL_CLASS, 'learned__a'), TOOL_CLASS['learned__*']); assert.equal(classOf(TOOL_CLASS, 'learned__'), undefined);
});
test('tool-proto-name-is-unclassified-not-crash: buildCatalogue', async () => {
  const { buildCatalogue } = await lib(); for (const n of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) { const c = buildCatalogue(factsOf({ t: [n] })); assert.deepEqual([c.rows.length, c.unclassified], [0, [n]], n); }
});

test('golden-size-headroom', () => {
  const main = rd('test/golden/front-chain.json'); assert.equal(JSON.parse(main).length, 34, 'the main golden stays at 34 cases'); assert.ok(main.length <= 40_000, 'the 40,000 caps of X10 and X15 are unchanged: ' + main.length);
  assert.ok(has(FAM), 'new cases go in ' + FAM + ' (never the main file)'); const fam = rd(FAM); assert.ok(fam.length <= 6000, fam.length); const names = JSON.parse(fam).map((c) => c.case);
  assert.deepEqual(names, ['family-learned-classified', 'family-skill-classified']); for (const n of names) assert.ok(!main.includes('"' + n + '"'), n + ' must not be in the main file');
});
test('family-golden-replays-same', async () => {
  assert.ok(has(FAM)); const chain = await mkChain(); const strip = ({ at, us, runId, case: c, ...l }) => l;
  for (const c of JSON.parse(rd(FAM))) { const got = strip((await runOn(chain, c.s, c.list)).r.trace); const want = strip(c.line); const layer = ['facts', 'derived', 'input', 'verdict', 'rule', 'say'].find((k) => JSON.stringify(got[k]) !== JSON.stringify(want[k])); assert.equal(layer, undefined, `${c.case}: first changed layer ${layer}`); assert.deepEqual(got, want, c.case); assert.equal(c.line.verdict + '/' + c.line.rule, 'cannot/C-all-blocked'); }
});
test('family-golden-scanned-by-x7b', () => {
  const SECRET = /sk-|AKIA|[0-9a-f]{32,}|[A-Za-z0-9+/]{40,}={0,2}|\/(Users|home|tmp|var)\//; const text = (s) => JSON.stringify(JSON.parse(s, (k, v) => (k === 'hash' || k === 'sha' ? undefined : v)));
  assert.ok(readdirSync(root + 'test/golden').includes('front-chain-family.json'), 'X7b reads every file under test/golden'); assert.doesNotMatch(text(rd(FAM)), SECRET);
  const planted = JSON.parse(rd(FAM)); planted[0].s.tw[0] = 'sk-live-abcdefghijklmnop'; assert.match(text(JSON.stringify(planted)), SECRET, 'control: a planted secret goes red');
});
test('helpers-keep-unclassified-cases', async () => {
  const { buildCatalogue } = await fd(); const chain = await mkChain(); const names = (s) => [...(s.t ?? []), ...(s.tw ?? [])];
  for (const [sp, cases] of [['D', await dCases()], ['R', await rCases(20261117, 3000)]]) {
    const un = cases.filter(([s]) => buildCatalogue(factsOf(s)).unclassified.length); assert.ok(un.length >= 20, sp + ' unclassified cases: ' + un.length);
    for (const w of ['weird.tool', 'weird.write']) assert.ok(cases.some(([s]) => names(s).includes(w)), sp + ' holds ' + w + ' (a name outside the census, so P-unclassified stays exercised)');
    const rules = new Set(); for (const c of un.slice(0, 400)) rules.add((await runOn(chain, c[0], c[1])).r.rule); assert.ok(rules.has('P-unclassified'), sp + ': P-unclassified fires');
  }
});
test('symbolic-tests-not-counted-by-x11', () => {
  const files = readdirSync(root + 'test'); assert.ok(files.filter((f) => /^symbolic-.*\.test\.mjs$/.test(f)).length >= 10); assert.ok(files.filter((f) => /^symbolic-/.test(f)).every((f) => !/^front-(?!chain).*\.test\.mjs$/.test(f)));
  const mine = ['family-learned-classified', 'classOf-ignores-prototype-names', 'golden-size-headroom', 'helpers-keep-unclassified-cases', 'bare-prefix-unclassified'];
  for (const f of files.filter((x) => /^front-(?!chain).*\.test\.mjs$/.test(x))) for (const n of mine) assert.ok(!rd('test/' + f).includes("test('" + n), n + ' is in ' + f + ': X11 would count it');
});
test('i1-run-state-empty-at-door', () => {
  const h = rd('src/harness.mjs'); const at = (re) => h.search(re); assert.ok(at(/doorFacts/) > 0 && at(/\n\s+learnedRowsNow = ownRun/) > at(/doorFacts/), 'the door facts are built before the per-run tool lists are assigned');
  assert.match(rd('test/front-door.test.mjs'), /runStateProbe/, 'the existing I1 test is the tripwire for "step 0 changes no live verdict"');
});
