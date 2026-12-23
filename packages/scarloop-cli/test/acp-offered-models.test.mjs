// t.harness.offered_models (design 3.10.1 (j) change 2): every 200 result of an ACP run carries `offeredModels`, the
// ids of session.models.availableModels the agent sent in session/new, in the agent's order, beside `model`;
// openAcpSession returns the same list. The scripted fake agent offers them; no real agent, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { openAcpSession } from '../src/acp-client.mjs';
import { FAKE, NO_GATE, cleanEnv, fakeAgent, setupHarness } from './acp-codes-helpers.mjs';

// Not sorted on purpose: the order is the agent's own, so a sorted copy would fail.
const OFFERED = Object.freeze(['gem-b-medium', 'gem-a-high', 'gem-a-low']);
const script = (steps) => JSON.stringify(steps);

test('t.harness.offered_models: a run with --model asked returns exactly the three offered ids, in order, as offeredModels', async (t) => {
  const c = await setupHarness({ agents: { three: fakeAgent(['--models', OFFERED.join(',')]) } });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'three', mode: 'auto', model: 'gem-a-high', prompt: script([{ do: 'say', text: 'the meeting note is written' }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.model, 'gem-a-high');
  assert.deepEqual(r.body.offeredModels, [...OFFERED], 'all three, not only the asked one');
});

test('t.harness.offered_models: a run with no model asked returns the same three as offeredModels (model null)', async (t) => {
  const c = await setupHarness({ agents: { three: fakeAgent(['--models', OFFERED.join(',')]) } });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'three', mode: 'auto', prompt: script([{ do: 'say', text: 'the report is ready' }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.model, null);
  assert.deepEqual(r.body.offeredModels, [...OFFERED]);
  // An agent that offers no list gives an empty list, never a guess.
  const plain = await c.run({ agent: 'fake', mode: 'auto', prompt: script([]) });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.deepEqual(plain.body.offeredModels, []);
});

test('t.harness.offered_models: openAcpSession returns offeredModels, with and without a model asked', async () => {
  for (const model of ['gem-a-low', null]) {
    const s = await openAcpSession({ command: process.execPath, args: [FAKE, '--models', OFFERED.join(',')], cwd: tmpdir(), env: cleanEnv(), gate: NO_GATE, model, modelConfirmMs: 2_000, timeoutMs: 10_000 });
    try {
      assert.deepEqual(s.offeredModels, [...OFFERED], 'model ' + model);
    } finally {
      s.close();
    }
  }
});
