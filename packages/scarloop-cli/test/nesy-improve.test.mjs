// One improve loop: kept rules, /refine lessons and learned tools go through ONE admission pipeline (shape -> safety
// -> evidence -> held-out) with ONE frozen held-out scorer (runtime/improve.ts). Every existing check still runs at
// its stage; the scorer is pinned here so changing it is a reviewed change.
import test from 'node:test';
import assert from 'node:assert/strict';

const runtime = await import('../dist/runtime.mjs');

test('IM-1: the held-out scorer is deep-frozen and its digest is pinned', () => {
  assert.equal(runtime.IMPROVE_SCORER_DIGEST, 'ece135dd09c4bd19d35444c9a89d6d5e736fca846dd2e785326976307b16b4ae');
  assert.equal(Object.isFrozen(runtime.IMPROVE_SCORER), true);
  assert.equal(Object.isFrozen(runtime.IMPROVE_SCORER.minHeldOutCases), true);
  assert.throws(() => { runtime.IMPROVE_SCORER.minHeldOutCases.lesson = 1; }, TypeError);
  assert.deepEqual(runtime.IMPROVE_SCORER.minHeldOutCases, { rule: 1, lesson: 2, tool: 1 });
});

test('IM-2: every held-out case must pass, and there must be enough of them', () => {
  const ok = (id) => ({ id, passed: true });
  const bad = (id) => ({ id, passed: false, why: 'worse' });
  assert.equal(runtime.scoreHeldOut('tool', [ok('a')]).ok, true);
  assert.equal(runtime.scoreHeldOut('lesson', [ok('a'), ok('b')]).ok, true);
  assert.equal(runtime.scoreHeldOut('lesson', [ok('a')]).ok, false, 'one replay is not proof for a lesson');
  const lucky = runtime.scoreHeldOut('lesson', [ok('a'), bad('b')]);
  assert.equal(lucky.ok, false, 'one lucky case among failures is never enough');
  assert.match(lucky.why, /held-out case b did not pass: worse/);
  assert.equal(runtime.scoreHeldOut('rule', []).ok, false, 'no case is no proof');
});

test('IM-3: stages run in order and stop at the first refusal; held-out cases (which can cost a model run) run last', async () => {
  const seen = [];
  const cand = (over) => ({ kind: 'lesson', name: 'x', shape: () => (seen.push('shape'), null), safety: () => (seen.push('safety'), null), evidence: () => (seen.push('evidence'), null),
    heldOut: async () => { seen.push('held_out'); return [{ id: '1', passed: true }, { id: '2', passed: true }]; }, ...over });
  const kept = await runtime.admitImprovement(cand({}));
  assert.deepEqual(seen.splice(0), ['shape', 'safety', 'evidence', 'held_out']);
  assert.equal(kept.kept, true);
  assert.equal(kept.scorer, runtime.IMPROVE_SCORER_DIGEST.slice(0, 16));
  const unsafe = await runtime.admitImprovement(cand({ safety: () => (seen.push('safety'), 'it would weaken a check') }));
  assert.deepEqual(seen.splice(0), ['shape', 'safety']);
  assert.deepEqual([unsafe.kept, unsafe.stage, unsafe.why], [false, 'safety', 'it would weaken a check']);
  const thrown = await runtime.admitImprovement(cand({ evidence: () => { throw new Error('boom'); } }));
  assert.deepEqual([thrown.kept, thrown.stage], [false, 'evidence'], 'a check that throws refuses, never keeps');
  const failing = await runtime.admitImprovement(cand({ heldOut: async () => { throw new Error('no replay'); } }));
  assert.deepEqual([failing.kept, failing.stage], [false, 'held_out']);
  // The synchronous form (kept rules) is the same pipeline.
  const now = runtime.admitImprovementNow({ kind: 'rule', name: 'r', shape: () => null, heldOut: () => [{ id: 'run-2', passed: false, why: 'r did not hold' }] });
  assert.deepEqual([now.kept, now.stage], [false, 'held_out']);
});
