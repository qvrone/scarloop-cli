// group 14 (table proofs) with the round 6 comparison rules. The table is edited through
// deps.symbolicSeams.table(jdm).
import test from 'node:test';
import assert from 'node:assert/strict';
import { rulesReport } from '../src/cli.mjs';
import { rd, rtm, srcs, sym } from './symbolic-helpers.mjs';

const tbl = (j) => j.nodes.find((n) => n.type === 'decisionTableNode').content;
const edit = (f) => ({ table: (j) => { const c = structuredClone(j); f(tbl(c), c); return c; } });
const T = (f) => sym(['table'], f ? { seams: edit(f) } : {});
const row = (t, id) => t.rules.find((r) => r._id === id);
const out = (t, f) => t.outputs.find((o) => o.field === f).id;

test('table-no-cloud-names', async () => {
  const m = await rtm(); const all = m.checkLocalTables().tables.map((t) => t.name); const mine = ['front_door', 'local_files', 'ask_or_act']; const o = (await T()).out;
  for (const n of mine) assert.ok(o.includes(n), n + ' is listed'); for (const n of all.filter((x) => !mine.includes(x))) assert.ok(!o.includes(n), 'cloud table ' + n + ' must never be printed');
});
test('table-prove-agrees-with-matcher', async () => {
  const o = (await T()).out; assert.match(o, /480-point domain: 12 of 13 rows fire; the guard row U-outside-domain never fires/);
  assert.match(o, /table-prove: 13 of 13 rows live, 0 dead/, 'the live set is a superset of the rows C fires: the guard row is live outside the domain'); assert.match(o, /the set the 480-point sweep fires is a subset of the live set/);
  assert.match(o, /guard row[^\n]*outside the 480-point (enum )?domain/i, 'the guard row\'s effective region lies wholly outside the enum domain');
  assert.doesNotMatch(o, /disagree/i, 'a healthy table is not a disagreement');
});
test('table-guard-makes-uncovered-zero-by-construction', async () => {
  const o = (await T()).out; assert.match(o, /uncovered: 0[^\n]*by construction[^\n]*guard row/i); assert.match(o, /without the guard row[^\n]*: 0 inputs (inside|in) the 480-point domain get no row/);
});
test('table-removes-firing-row-goes-red', async () => {
  const r = await T((t) => { t.rules.splice(t.rules.findIndex((x) => x._id === 'C-all-blocked'), 1); });
  assert.equal(r.code, 7); assert.match(r.out, /uncovered: 0[^\n]*by construction/, 'plain uncovered stays 0: the guard hides the gap, that is the vacuity being fixed');
  assert.match(r.out, /without the guard row[^\n]*: [1-9]\d* inputs (inside|in) the 480-point domain get no row/); assert.match(r.out, /11 of 12|11 of 13/, 'C and table-prove both see one firing row fewer');
});
test('table-prove-ask-unreachable', async () => {
  assert.match((await T()).out, /ask: unreachable/); const r = await T((t) => { row(t, 'A-unavailable')[out(t, 'verdict')] = '"ask"'; });
  assert.match(r.out, /ask: reachable/); assert.doesNotMatch(r.out, /ask: unreachable/);
});
test('table-prove-dead-row-red', async () => {
  const r = await T((t) => { const g = row(t, 'P-talk'); const d = row(t, 'P-no-needs'); for (const i of t.inputs) d[i.id] = g[i.id]; });
  assert.match(r.out, /table-prove: 12 of 13 rows live, 1 dead/); assert.match(r.out, /P-no-needs/); assert.equal(r.code, 7);
});
test('table-prove-plan-reachable-control', async () => {
  assert.match((await T()).out, /plan: reachable \(control\)/, 'a predicate that answers unreachable for every word cannot pass this line');
  const src = srcs().map((f) => rd('src/' + f)).join('\n'); assert.match(src, /JSON\.stringify\(/, 'the predicate is built from the quoted cell text');
});
test('table-uses-rulesReport-words', async () => {
  const m = await rtm(); const rep = m.checkLocalTables([]); rep.tables = rep.tables.filter((t) => ['front_door', 'local_files', 'ask_or_act'].includes(t.name)); const want = rulesReport(rep); const r = await T();
  for (const l of want.stdout.trim().split('\n')) assert.ok(r.out.includes(l.trim()), 'the rules check line is reused verbatim: ' + l); assert.equal(r.code, want.code, 'exit codes follow rules check');
});
test('table-cannot-prove-never-says-unreachable', async () => {
  const r = await T((t) => { row(t, 'P-talk')[t.inputs[3].id] = 'kind startsWith "t"'; }); assert.match(r.out, /NOT PROVEN \(/); assert.doesNotMatch(r.out, /ask: unreachable|uncovered: 0\b(?![^\n]*NOT)/);
  assert.match(r.out, /NOT PROVEN/, 'cannot_prove is printed as NOT PROVEN with its reason, never as unreachable and never as 0 uncovered');
});
