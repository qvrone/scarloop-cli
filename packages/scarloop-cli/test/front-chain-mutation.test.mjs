// X6b Z36 Z50 R2-9: mutate the PRINTED program; survivors must equal the committed list both ways.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { killer, mutants } from '../scripts/front-chain-mutants.mjs';
import { oneEngine, bundle, dCases, rCases, mkChain, read, ref, root, runOn, spec } from './front-chain-helpers.mjs';

async function setup() {
  const { datalog, FRONT_PROGRAM, FRONT_OBSERVED } = await bundle(); const R = await ref(); const chain = await mkChain(); const real = chain.evaluate; const cases = [];
  const named = spec.stages.map((c) => [c, [[...c.need, c.by]]]);
  // The doc's D also holds the classes the shared generators lack: a goal with no needs, an unclassified tool.
  const extra = [[{}, []], [{ t: ['weird.tool'] }, [['outside', 'read', true, []]]], [{ tw: ['weird.write'] }, [['device', 'write', false, []]]]];
  for (const [s, list] of [...named, ...(await dCases()), ...extra, ...(await rCases(7, 300))]) { let ctx; chain.evaluate = (c, x) => real(c, (ctx = x)); const { goal, cat } = await runOn(chain, s, list); const chk = R.checkNeeds(goal, cat); cases.push({ ctx, goal, cat, chk, n: list.length, verdict: R.decide(goal, chk, cat) }); }
  const killedBy = killer({ datalog, observed: FRONT_OBSERVED, chain, cases });
  return { datalog, program: datalog.parseProgram(FRONT_PROGRAM), killedBy };
}

test('X6b Z50: the survivors of the program mutants EQUAL the committed list in both directions', async () => {
  const { program, killedBy } = await setup(); const all = mutants(program); const survivors = []; for (const m of all) if (!(await killedBy(m))) survivors.push(m.id); survivors.sort();
  assert.ok(all.length > 150, 'mutants: ' + all.length);
  assert.ok(Array.isArray(spec.equivalentMutants) && spec.mutationGate, 'spec.equivalentMutants and spec.mutationGate are recorded at the first build (survivors: ' + survivors + ')');
  assert.deepEqual(survivors, spec.equivalentMutants.map((e) => e.id).sort());
  assert.equal(`${all.length - survivors.length}/${all.length}`, spec.mutationGate);
});

test('X6b R2-9 equiv-<name>-invariant: each committed equivalent has a reason and a named invariant test', () => {
  const tests = readdirSync(root + 'test').filter((f) => f.endsWith('.test.mjs')).map((f) => read('test/' + f)).join('\n');
  assert.ok(Array.isArray(spec.equivalentMutants), 'the committed list is recorded');
  for (const e of spec.equivalentMutants) { assert.ok(e.reason?.length > 10, e.id + ' reason'); assert.ok(tests.includes(`equiv-${e.id}-invariant`), e.id + ' has no invariant test'); }
});

test('X6b Z36: dropping a negation in s4, s5 or s6 breaks stage exclusion', async () => {
  const { program, killedBy } = await setup();
  for (const [head, neg] of [['s4', 's1'], ['s5', 's4'], ['s6', 's3']]) {
    const i = program.clauses.findIndex((c) => c.head.pred === head && c.body.some((l) => l.kind === 'atom' && l.negated && l.atom.pred === neg)); assert.ok(i >= 0, head + ' has no not ' + neg);
    const m = mutants(program).find((x) => x.id === `drop-lit:${i}:${program.clauses[i].body.findIndex((l) => l.kind === 'atom' && l.negated && l.atom.pred === neg)}`);
    assert.equal(await killedBy(m, true), 'exclusion', `not ${neg} in ${head}`);
  }
});

// Each committed equivalent mutant relies on an invariant of the real catalogue or of the typed facts; assert it on
// every case.
const seen = async () => {
  const chain = await mkChain(); const real = chain.evaluate; const out = []; chain.evaluate = (c, ctx) => { const ev = real(c, ctx); out.push({ ev, ctx }); return ev; };
  const cats = []; for (const [s, list] of [...(await dCases()), ...(await rCases(11, 500))]) { const { cat } = await runOn(chain, s, list); cats.push(cat); }
  return { out, cats };
};
const rel = (ev, p) => ev.db.all(p);
const INV = {
  'equiv-drop-lit:15:2-invariant': ['an MCP row never covers files', ({ cats }) => cats.every((c) => c.rows.filter((r) => r.kind === 'mcp').every((r) => !r.covers.includes('files')))],
  'equiv-drop-lit:17:6-invariant': ['an MCP row never covers files (s5 and s2 are disjoint)', ({ cats }) => cats.every((c) => c.rows.filter((r) => r.kind === 'mcp').every((r) => !r.covers.includes('files')))],
  'equiv-drop-lit:19:2-invariant': ['an off row is an MCP row, which never covers files (s6 and s2 are disjoint)', ({ cats }) => cats.every((c) => c.rows.filter((r) => Array.isArray(r.off) && r.off.length).every((r) => r.kind === 'mcp'))],
  'equiv-drop-lit:16:3-invariant': ['a need has one reach: s4 (outside) and s2 (files) are disjoint', ({ out }) => out.every(({ ctx }) => new Set(ctx.observed.need.map((t) => t[0])).size === ctx.observed.need.length)],
  'equiv-drop-lit:17:2-invariant': ['a files need is always s1 or s2, so s5 (not s1, not s2) never holds for it', ({ out }) => out.every(({ ev, ctx }) => ctx.observed.need.filter((t) => t[1] === 'files').every(([N]) => rel(ev, 's1').concat(rel(ev, 's2')).some((t) => t[0] === N)))],
  'equiv-drop-lit:17:0-invariant': ['an unlisted MCP row means the id list overflowed', ({ cats }) => cats.every((c) => !c.rows.some((r) => r.kind === 'mcp' && !c.listed.includes(r.id)) || c.overflow > 0)],
  'equiv-drop-lit:8:1-invariant': ['an off row is a trusted-write MCP row, which covers every outside or device need', ({ cats }) => cats.every((c) => c.rows.filter((r) => Array.isArray(r.off) && r.off.length).every((r) => r.effect === 'write' && r.covers.join() === 'outside,device'))],
  'equiv-drop-lit:3:1-invariant': ['for a read need every cov_any row is already cov (the write clause adds nothing)', ({ out }) => out.every(({ ev, ctx }) => rel(ev, 'cov_any').filter(([, N]) => ctx.observed.need.some((t) => t[0] === N && t[2] === 'read')).every(([S, N]) => rel(ev, 'cov').some((t) => t[0] === S && t[1] === N)))],
};
for (const [id, [why, ok]] of Object.entries(INV)) test(`X6b ${id}: ${why}`, async () => assert.ok(ok(await (seen.memo ??= seen())), why));

test('P2 one engine: dist/runtime.mjs, the bundle the harness runs, is the engine these tests read (check H of symbolic self-check)', async () => {
  const r = await oneEngine();
  assert.equal(r.status, 'PASS', r.line);
});
