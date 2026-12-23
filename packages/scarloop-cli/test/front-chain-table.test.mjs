// X2, X3, X4: the ZEN table `front_door`. Sabotage rows Z2-Z12, Z35, Z45.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DOM, cell, mkChain, oneEngine, points, read, ref, rowHits, rt, spec, tableRows } from './front-chain-helpers.mjs';

const IDS = ['U-lm-invalid', 'U-lm-timeout', 'U-lm-writer', 'U-lm-not-run', 'U-chain-limit', 'U-chain-fault',
  'P-unclassified', 'P-talk', 'P-no-needs', 'P-some-sat', 'C-all-blocked', 'A-unavailable', 'U-outside-domain'];
const twelve = (t) => ({ ...t, rules: t.rules.slice(0, 12) });
const schemaOf = (n) => { const s = n.content?.schema ?? n.content; return typeof s === 'string' ? JSON.parse(s) : s; };
const nodeOf = async (type) => (await rt()).FRONT_DOOR_JDM.nodes.find((n) => n.type === type);

test('X2 Z2 Z3 Z12: the 13 rows are exactly the doc rows (no ask row, none missing)', async () => {
  const t = await tableRows();
  assert.deepEqual(t.rules.map((r) => r._id), IDS);
  assert.deepEqual(t.inputs.map((i) => i.field), Object.keys(DOM));
  const props = schemaOf(await nodeOf('inputNode')).properties;
  for (const [k, v] of Object.entries(DOM)) assert.deepEqual(props[k].enum, v, k);
});

test('X2 Z2 Z3 Z7: each of the 480 points matches exactly one of the 12 rows', async () => {
  const t = await tableRows(); const chain = await mkChain(); const ps = points(); const fired = new Set(); const rev = { ...t, rules: t.rules.slice(0, 12).reverse() };
  assert.equal(ps.length, 480);
  for (const p of ps) {
    const h = rowHits(twelve(t), p); assert.equal(h.length, 1, JSON.stringify(p) + ' matched ' + h.map((r) => r._id));
    const z = await chain.zen(p); fired.add(h[0]._id);
    assert.deepEqual([z.rule, z.rule_trace, z.verdict, z.say], [h[0]._id, h[0]._id, cell(t, h[0], 'verdict'), cell(t, h[0], 'say')], JSON.stringify(p));
    assert.equal(rowHits(rev, p)[0]._id, h[0]._id, 'reversing the 12 rows changes nothing');
    assert.notEqual(z.verdict, 'ask'); assert.notEqual(z.rule, 'U-outside-domain');
  }
  assert.equal(fired.size, 12, '12 of 13 rows fire; the last is the open-domain guard');
});

test('X2 Z6 Z7: the 32 reachable points (lm ok, chain ok) equal the person-written spec', async () => {
  const chain = await mkChain(); const yn = (v) => (v === 'y' ? 'yes' : 'no'); const mix = {};
  for (const [u, kind, n, s, a, verdict, rule] of spec.vectors) {
    const z = await chain.zen({ lm: 'ok', chain: 'ok', unclassified: yn(u), kind, has_need: yn(n), any_sat: yn(s), any_unavail: yn(a) });
    assert.deepEqual([z.verdict, z.rule], [verdict, rule], [u, kind, n, s, a].join()); mix[verdict] = (mix[verdict] ?? 0) + 1;
  }
  assert.deepEqual(mix, { plan: 30, cannot: 1, unavailable: 1 });
  const unknown = (await Promise.all(points().filter((p) => p.lm !== 'ok' || p.chain !== 'ok').map((p) => chain.zen(p)))).filter((z) => z.verdict === 'unknown');
  assert.equal(unknown.length, 448);
});

test('X2 R2-1 Z35 Z45: scarloop rules check lists front_door and finds nothing: uncovered unreachable', async () => {
  const m = await rt(); const t = await tableRows(); const vid = t.outputs.find((o) => o.field === 'verdict').id;
  const rep = m.checkLocalTables().tables.find((x) => x.name === 'front_door');
  assert.ok(rep, 'front_door is one of the checked tables'); assert.deepEqual(rep.findings, []);
  assert.equal(m.uncovered(t).verdict, 'unreachable');
  const d = m.deadRows(t); assert.deepEqual([d.live.length, d.dead.length], [13, 0]);
  assert.equal(m.canReach(t, (o) => o[vid] === '"ask"').verdict, 'unreachable');
});

test('X2 R2-1 Z45: guard-matches-zero: the last row has every input cell empty', async () => {
  const t = await tableRows(); const g = t.rules.at(-1);
  assert.equal(g._id, 'U-outside-domain'); assert.ok(t.inputs.every((i) => (g[i.id] ?? '') === ''));
  assert.deepEqual([cell(t, g, 'verdict'), cell(t, g, 'say'), cell(t, g, 'rule')], ['unknown', 'unknown_fault', 'U-outside-domain']);
});

test('X3 Z4 Z5 Z7: every input cell is empty or ONE string literal', async () => {
  const t = await tableRows();
  for (const r of t.rules) {
    for (const i of t.inputs) assert.match(r[i.id] ?? '', /^("[a-z_]+")?$/, r._id + ' ' + i.id);
    for (const o of t.outputs) assert.match(r[o.id], /^"[A-Za-z_-]+"$/, r._id + ' ' + o.id);
    assert.equal(cell(t, r, 'rule'), r._id, 'the rule output is the row _id');
  }
});

test('X3 Z8 Z9 Z10: passThrough false, closed schemas, smuggled or out-of-domain facts throw', async () => {
  const t = await tableRows(); const chain = await mkChain(); const p = points()[0]; assert.equal(t.passThrough, false, 'Z8');
  const i = schemaOf(await nodeOf('inputNode')); assert.equal(i.additionalProperties, false); assert.deepEqual([...i.required].sort(), Object.keys(DOM).sort());
  const o = schemaOf(await nodeOf('outputNode')); assert.deepEqual([...o.required].sort(), ['rule', 'say', 'verdict']); assert.ok(o.properties.verdict.enum.includes('ask'));
  await assert.rejects(() => chain.zen({ ...p, smuggled: 'plan' }), 'a smuggled fact (Z8)');
  await assert.rejects(() => chain.zen({ ...p, lm: 'bogus' }), 'an out-of-domain value (Z9)');
  await assert.rejects(() => chain.zen({ ...p, kind: undefined }), 'a missing value');
});

test('X4 Z11: no verdict is chosen in code: no verdict literal outside the table module', async () => {
  // ONE named exemption: settleChainFailure, the refusal when the chain itself failed (the table has no verdict for
  // that, only 'unknown'); it holds the one literal the signed receipt needs. Every other place stays clean.
  const stripFail = (t) => { const a = t.indexOf('export function settleChainFailure'); const b = t.indexOf('// ---- the request'); return a < 0 || b < a ? t : t.slice(0, a) + t.slice(b); };
  for (const f of ['src/front-chain.mjs', 'src/front-door.mjs']) assert.doesNotMatch(stripFail(read(f)), /verdict\s*[:=]\s*['"](plan|cannot|unavailable)['"]/, f);
  const { decide } = await ref(); const chain = await mkChain(); let n = 0;
  const seqs = [[]]; for (const len of [1, 2, 3, 4]) for (let i = 0; i < 3 ** len; i++) seqs.push(Array.from({ length: len }, (_, k) => ['SAT', 'UNAVAILABLE', 'BLOCKED'][Math.floor(i / 3 ** k) % 3]));
  for (const states of seqs) for (const kind of ['work', 'talk']) for (const un of [[], ['x']]) {
    const chk = { states: states.map((s) => ({ s })) }; const yn = (b) => (b ? 'yes' : 'no'); n++;
    const z = await chain.zen({ lm: 'ok', chain: 'ok', unclassified: yn(un.length), kind, has_need: yn(states.length), any_sat: yn(states.includes('SAT')), any_unavail: yn(states.includes('UNAVAILABLE')) });
    assert.equal(z.verdict, decide({ kind }, chk, { unclassified: un }), JSON.stringify([states, kind, un]));
  }
  assert.equal(n, 484);
});

test('P2 one engine: dist/runtime.mjs, the bundle the harness runs, is the engine these tests read (check H of symbolic self-check)', async () => {
  const r = await oneEngine();
  assert.equal(r.status, 'PASS', r.line);
});
