// Part 2 of section 6: the CLI's real input / cachedRead / cachedWrite / output for each model call, from the
// provider's own diffTokens over the run tally (providers.mjs), not the step event's chars/4. Real here: the harness,
// the ACP client, the provider; scripted: the adapter process (test/fixtures/fake-acp-agent.mjs reports a count per
// prompt). No model is called.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACP, answer, callTools, doorGoal, CODE_GOAL, acpSetup } from './acp-model-helpers.mjs';

const COUNT = { totalTokens: 1650, inputTokens: 100, cachedInputTokens: 1000, cachedWriteTokens: 200, outputTokens: 350 };

async function setup(t, count) {
  const got = [];
  const c = await acpSetup({ keys: false, door: 'on', adapterOptions: { replies: [doorGoal(CODE_GOAL), callTools(['file.read', { path: 'notes.txt' }]), answer('done')] }, deps: { spine: { sink: (r) => got.push(r) } } });
  t.after(() => c.stop());
  writeFileSync(join(c.project, 'notes.txt'), 'hello\n');
  const cfg = JSON.parse(readFileSync(c.adapter.configFile, 'utf8'));
  writeFileSync(c.adapter.configFile, JSON.stringify(count ? { ...cfg, tokenCount: count } : cfg));
  return { c, got };
}

test('A1 each model call carries the split of ITS OWN prompt (a diff over the run tally, not the running total), the door too', async (t) => {
  const { c, got } = await setup(t, COUNT);
  const r = await c.post('add a function to stats.js and keep the test passing', { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(got.length, 1);
  const calls = got[0].calls;
  assert.deepEqual(calls.map((x) => x.kind), ['door', 'run', 'run']);
  for (const call of calls) {
    assert.equal(call.usageSource, 'reported', call.kind);
    assert.deepEqual(call.usage, { input: 100, cachedRead: 1000, cachedWrite: 200, output: 350, source: 'quota' }, 'one prompt each: the third call is not 3 x the count');
  }
  // the run's own total is what the run body reports; the calls add up to it
  const sum = (k) => calls.reduce((n, x) => n + x.usage[k], 0);
  assert.equal(sum('input') + sum('cachedRead') + sum('cachedWrite') + sum('output'), r.body.usage.totalTokens);
});

test('A2 with no count reported the call says not_reported: never an invented zero split', async (t) => {
  const { c, got } = await setup(t, null);
  const r = await c.post('add a function to stats.js and keep the test passing', { model: ACP });
  assert.equal(r.status, 200);
  for (const call of got[0].calls) {
    assert.equal(call.usage, null);
    assert.equal(call.usageSource, 'not_reported');
  }
});
