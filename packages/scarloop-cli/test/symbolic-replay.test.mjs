// group 6 (replay) with the round 5 and round 6 outcomes. Lines are made by the real chain on a memory sink.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dCases, rCases, runOn } from './front-chain-helpers.mjs';
import { MAIL, dec, drop27, failEval, fc, gold, has, home, need, spec, sym, zenThrows } from './symbolic-helpers.mjs';

const mem = (m, seam = {}) => { const out = []; const c = m.createFrontChain({ sink: { write: (l) => out.push(l) } }); for (const [k, f] of Object.entries(seam)) c[k] = f(c[k], { item: 'x', case: 'x' }); return [c, out]; };
const lineOf = async (c, cs, s = {}, list = [['outside', 'read', true, []]]) => (await runOn(c, s, list)).r.trace;
const put = (lines, raw = false) => { const f = join(home(), 'l.jsonl'); writeFileSync(f, lines.map((l) => (raw ? l : JSON.stringify(l))).join('\n') + '\n'); return f; };
const rp = (args, o) => sym(['replay', ...args], o);
const n = (out, w) => Number((new RegExp('(\\d+)\\s+' + w + '\\b').exec(out) ?? new RegExp('\\b' + w + '\\b\\D{0,14}(\\d+)').exec(out) ?? [])[1] ?? 0);
const good = async () => lineOf((await fc()).createFrontChain());
const withLine = async (f) => { const l = await good(); f(l); return put([l]); };

test('replay-golden-30', async () => {
  need(); const g = [...gold(), ...(has('test/golden/front-chain-family.json') ? gold('front-chain-family.json') : [])]; const facts = g.filter((c) => c.line.facts).length; const r = await rp(['--all', '--golden']);
  assert.equal(n(r.out, 'SAME'), facts, 'every golden line with facts replays SAME (first-sat-wins and dup-id-last-wins included): ' + r.out); assert.equal(n(r.out, 'DIFFERENT'), 0); assert.ok(facts >= 30);
});
test('replay-lm-null-4', async () => { const r = await rp(['--all', '--golden']); assert.equal(n(r.out, 'NOT REPLAYABLE'), 4, r.out); for (const w of ['invalid', 'timeout', 'writer', 'not_run']) assert.match(r.out, new RegExp(w)); });
test('replay-D-R', async () => {
  const m = await fc(); const [c, out] = mem(m); const cases = [...(await dCases()), ...(await rCases(20261117, 3000))]; for (const [s, l] of cases) await runOn(c, s, l);
  const r = await rp(['--all', '--file', put(out)]); assert.equal(n(r.out, 'SAME'), cases.length, r.out.slice(0, 400)); assert.equal(n(r.out, 'DIFFERENT'), 0);
});
test('replay-one-row-per-alias', async () => {
  const [c, out] = mem(await fc()); await runOn(c, { m: [['a', 'write'], ['b', 'write']] }, [['outside', 'write', true, ['a', 'b']]]);
  const r = await rp(['last', '--file', put(out)]); assert.match(r.out, /\bSAME\b/); assert.doesNotMatch(r.out, /DIFFERENT/); assert.match(r.out, /i0/); assert.match(r.out, /i1/);
});
test('replay-s6-alias-excluded', async () => {
  const [c, out] = mem(await fc()); await runOn(c, { m: [['m1', 'write']], cw: false, wr: true, md: 'read' }, [['outside', 'write', true, []]]);
  const r = await rp(['last', '--file', put(out)]); assert.match(r.out, /\bSAME\b/); assert.match(r.out, /not compared: the s6 alias of an unnamed off row/);
});
test('replay-default-source', async () => {
  const h = home(); const a = await dec(MAIL, { home: h }); assert.match((await rp(['last'], { home: h })).out, /console/i, 'no real record: the console record is used');
  mkdirSync(join(h, 'data', 'front-chain'), { recursive: true }); writeFileSync(join(h, 'data', 'front-chain', 'front-chain.jsonl'), JSON.stringify(await good()) + '\n');
  const b = await rp(['last'], { home: h }); assert.match(b.out, /real/i); assert.doesNotMatch(b.out, /source:?\s*console/i); assert.ok(a.code === 0);
});
test('replay-prints-source', async () => {
  const h = home(); await dec(MAIL, { home: h }); assert.match((await rp(['last', '--console'], { home: h })).out, /console/i);
  assert.match((await rp(['last', '--real'], { home: h })).all, /no captured runs yet|no real record/i); const f = put([await good()]); assert.ok((await rp(['last', '--file', f], { home: h })).out.includes(f));
});
test('replay-tampered-verdict-different', async () => { const r = await rp(['last', '--file', await withLine((l) => { l.verdict = 'plan'; l.rule = 'P-some-sat'; l.rule_trace = 'P-some-sat'; l.say = 'none'; })]); assert.match(r.out, /DIFFERENT/); assert.match(r.out, /verdict|input|rule/); });
test('replay-table-sha-stale', async () => { const r = await rp(['last', '--file', await withLine((l) => { l.table.sha = 'f'.repeat(64); })]); assert.match(r.out, /STALE/); assert.ok(r.out.includes('ffffffff') && r.out.includes(spec.pins.jdm.slice(0, 8)), 'both values shown'); });
test('stale-engine-version', async () => { const r = await rp(['last', '--file', await withLine((l) => { l.engine.zen = '2.0.1'; })]); assert.match(r.out, /STALE/); assert.match(r.out, /2\.0\.1/); });
test('stale-engine-object-datalog-change', async () => { const r = await rp(['last', '--file', await withLine((l) => { l.engine.datalog = 'ts2'; })]); assert.match(r.out, /STALE/); assert.doesNotMatch(r.out, /DIFFERENT/); });
test('replay-torn-never-replayed', async () => {
  const bad = []; for (const f of [(l) => { l.v = 2; }, (l) => { l.input.kind = 'weird'; }, (l) => { l.extra = 1; }, (l) => { l.facts.goal.needs[0].reach = 'moon'; }]) { const l = await good(); f(l); bad.push(JSON.stringify(l)); }
  bad.push('{not json'); const r = await rp(['--all', '--file', put(bad, true)]); assert.equal(n(r.out, 'TORN'), 5, r.out); assert.equal(n(r.out, 'SAME'), 0); assert.equal(n(r.out, 'DIFFERENT'), 0);
});
test('replay-same-wording', async () => { assert.match((await rp(['last', '--file', put([await good()])])).out, /same engine, same answer again: this shows the engine is deterministic, not that the answer is right/); });

const HF = /HARNESS FAULT RECORDED/; const notCmp = /now: [A-Z]+ \/ [\w-]+.*not a comparison|not a comparison/s;
const recorded = async (seam) => { const [c, out] = mem(await fc(), seam); await runOn(c, {}, [['outside', 'read', true, []]]); return put(out); };
test('replay-recorded-fault-line-is-harness-fault', async () => { const r = await rp(['last', '--file', await recorded(drop27)]); assert.match(r.out, HF); assert.match(r.out, /fault/); assert.match(r.out, notCmp); assert.doesNotMatch(r.out, /DIFFERENT/); });
test('replay-recorded-limit-line-is-harness-fault', async () => { const r = await rp(['last', '--file', await recorded(failEval('x', 2))]); assert.match(r.out, HF); assert.match(r.out, /limit/); assert.doesNotMatch(r.out, /DIFFERENT/); });
test('replay-recorded-zen-throw-is-harness-fault', async () => { const r = await rp(['last', '--file', await recorded(zenThrows)]); assert.match(r.out, HF, 'rule caller:zen-threw, rule_ok false, input.chain ok: still a harness fault'); assert.match(r.out, /zen/i); assert.doesNotMatch(r.out, /DIFFERENT/); assert.match(r.out, notCmp); });
test('replay-recorded-rule-ok-false-is-harness-fault', async () => {
  const f = await recorded({ zen: (o) => async (p) => ({ ...(await o(p)), rule: 'P-talk' }) }); const r = await rp(['last', '--file', f]); assert.match(r.out, HF, 'rule_ok false (caller:rule-mismatch)'); assert.doesNotMatch(r.out, /DIFFERENT|\bSAME\b/);
  const l = await good(); l.rule_ok = false; assert.match((await rp(['last', '--file', put([l])])).out, HF, 'a line with rule_ok:false alone is never compared');
});
test('replay-rederive-limit-is-not-run', async () => {
  const f = put([await good()]); const once = await rp(['last', '--file', f], { seams: failEval('replay', 2) }); assert.match(once.out, /\bSAME\b/, 'a limit on the first re-derive is re-run alone');
  const twice = await rp(['last', '--file', f], { seams: failEval('replay', 4) }); assert.match(twice.out, /NOT RUN \(engine limit while replaying\)/); assert.doesNotMatch(twice.out, /DIFFERENT/); assert.match(twice.out, /idle/i);
});
test('replay-rederive-fault-is-engine-fault', async () => { const r = await rp(['last', '--file', put([await good()])], { seams: drop27 }); assert.match(r.out, /ENGINE FAULT/); assert.equal(r.code, 7); assert.doesNotMatch(r.out, /NOT RUN/); });
test('replay-all-counts-harness-buckets', async () => {
  const t = await good(); const tam = await good(); tam.verdict = 'plan'; tam.rule = 'P-some-sat'; tam.rule_trace = 'P-some-sat'; const lines = [t, tam, ...JSON.parse(JSON.stringify([await readLine(drop27), await readLine(failEval('x', 2)), await readLine(zenThrows)]))];
  const r = await rp(['--all', '--file', put(lines)]); assert.equal(n(r.out, 'SAME'), 1, r.out); assert.equal(n(r.out, 'DIFFERENT'), 1, r.out); assert.equal(n(r.out, 'HARNESS FAULT RECORDED'), 3, 'fault, limit and zen throw each land in their own bucket'); assert.equal(n(r.out, 'TORN'), 0);
});
async function readLine(seam) { const [c, out] = mem(await fc(), seam); await runOn(c, {}, [['outside', 'read', true, []]]); return out[0]; }
