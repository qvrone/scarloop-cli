// group 5 (why, what-if, expect).
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAIL, PLAN, dec, script, sym } from './symbolic-helpers.mjs';

const h8 = (s) => /hash ([0-9a-f]{8})/.exec(s)?.[1];
const idx = (s, re) => s.search(re);

test('why-equals-proofwords-plus-whynot', async () => {
  const sat = await script([...PLAN, 'why need_1']); assert.match(sat.out, /s1\("n0"\)/); assert.match(sat.out, /named_sat\("n0",\s?1,\s?"m1"\)/, 'the first recorded derivation, as proofWords prints it');
  const no = await script([...MAIL, 'why need_1']); assert.match(no.out, /0 condition\(s\) held, then stopped at: s1\("n0"\) holds/); assert.match(no.out, /named\("n0", P, Id\)/);
  assert.ok(no.out.split('\n').length <= 24 + 12, 'the why-not part is capped at WHY_LINES = 24 (plus the console\'s own header lines)');
  assert.match(no.out, /option 2/); assert.match(no.out, /s[1-6]/, 'each option is prefixed with its meaning from help stages');
});

test('flag-derivations', async () => {
  const o = (await dec(MAIL)).out; assert.match(o, /flags: has_need=yes \(flag\("has_need"\)/); assert.match(o, /any_sat=no \(no state\(N,"SAT"\) holds: /); assert.match(o, /any_unavail=no/);
  assert.match(o, /ZEN input: lm=ok chain=ok unclassified=no kind=work has_need=yes any_sat=no any_unavail=no\s+-> row C-all-blocked/);
  assert.match(o, /#27 state\(N,"BLOCKED"\) :- blocked\(N\)\./, 'the Datalog clause of each rule that fired, by index');
  const s = (await dec(PLAN)).out; assert.match(s, /any_sat=yes \(flag\("any_sat"\)/, 'a yes flag has a proofTree line');
});

test('what-if-never-mutates-base', async () => {
  const a = await script([...PLAN, 'show']); const b = await script([...PLAN, 'what-if mode read', 'what-if drop need need_1', 'what-if tool file.edit write', 'show']);
  assert.ok(b.out.endsWith(a.out), 'show after what-if prints the same world as before it'); assert.match(b.out, /UNAVAILABLE/);
});

test('what-if-equals-two-decides', async () => {
  const w = await script([...PLAN, 'what-if mode read']); const [a, b] = [await dec(PLAN), await dec([...PLAN, 'mode read'])]; assert.match(w.out, /PLAN/); assert.match(w.out, /UNAVAILABLE/);
  assert.ok(w.out.includes(h8(b.out)) && w.out.includes(h8(a.out)), 'both hashes are those of the two separate decides: ' + w.out.slice(0, 400));
  const r = (await import('./symbolic-helpers.mjs')).recs(w.home); assert.ok(r.some((l) => l.case === 'console:what-if'), 'the second run is recorded as console:what-if');
});

test('what-if-layer-order-fixed', async () => {
  const edit = await script([...PLAN, 'what-if need need_1: files read']); assert.match(edit.out, /first changed layer\W+goal/i);
  const mode = await script([...PLAN, 'what-if mode read']); assert.match(mode.out, /first changed layer\W+facts/i);
  const order = ['goal', 'facts', 'derived', 'input', 'verdict', 'rule', 'say']; const w = await script([...PLAN, 'what-if mode read']);
  const at = order.map((l) => idx(w.out, new RegExp('\\b' + l + '\\b', 'i'))).filter((i) => i >= 0); assert.deepEqual(at, [...at].sort((x, y) => x - y), 'layers are printed in the fixed order');
});

test('what-if-honours-edit-semantics', async () => {
  const w = await script([...PLAN, 'what-if need need_1: files read']); assert.match(w.out, /need_1/); assert.doesNotMatch(w.out, /need_3/, 'a typed label replaces in place');
  assert.match((await script(['need aaa: files read', 'what-if drop need aaa'])).all, /work needs at least one need/);
  assert.match((await script([...PLAN, 'what-if tool mcp__x__y'])).all, /an MCP tool is typed with/);
});

test('expect-is-display-only', async () => {
  const a = await dec([...MAIL, 'expect plan']); assert.match(a.out, /you expected PLAN; the engine says CANNOT: DIFFERENT/); const b = await dec([...MAIL, 'expect cannot']); assert.match(b.out, /MATCH/);
  const c = await dec(MAIL); const { recs, strip } = await import('./symbolic-helpers.mjs'); assert.deepEqual(strip(recs(a.home).at(-1)), strip(recs(c.home).at(-1)), 'expect is never written to the record line');
  assert.doesNotMatch(JSON.stringify(recs(a.home)), /expect/);
});
