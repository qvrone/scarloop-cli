// O11 (flag on does not change what the model sees or what the person gets) and O12 (a fault in the meter never fails
// or changes a run). The flag-off equality with TODAY is test/spine-off-golden.test.mjs (recorded before the meter).
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observe, scenarioSetup } from './spine-helpers.mjs';

const GOLDEN = JSON.parse(readFileSync(new URL('./fixtures/spine-off-golden.json', import.meta.url), 'utf8'));

test('F1 O11: flag on (a sink), the requests, answer, audit rows, events and files equal the flag-off golden: the meter only watches', async (t) => {
  delete process.env.SCARLOOP_SPINE_TRACE;
  const got = [];
  const c = await scenarioSetup({ deps: { spine: { sink: (r) => got.push(r) } } });
  t.after(() => c.stop());
  assert.deepEqual(await observe(c), GOLDEN);
  assert.equal(got.length, 1, 'and the meter did record the run');
});

test('F2 O11: SCARLOOP_SPINE_TRACE=<dir> writes one record file there and changes nothing else', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spine-out-'));
  process.env.SCARLOOP_SPINE_TRACE = dir;
  t.after(() => { delete process.env.SCARLOOP_SPINE_TRACE; });
  const c = await scenarioSetup({});
  t.after(() => c.stop());
  assert.deepEqual(await observe(c), GOLDEN);
  const files = readdirSync(dir);
  assert.equal(files.length, 1, files.join());
  const rec = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
  assert.equal(rec.v, 1);
  assert.deepEqual(rec.calls.map((x) => x.kind), ['door', 'run', 'run', 'run']);
});

test('F3 O11: with the flag unset nothing is written and no meter object exists (the golden already shows the files)', async (t) => {
  delete process.env.SCARLOOP_SPINE_TRACE;
  const c = await scenarioSetup({});
  t.after(() => c.stop());
  await observe(c);
  assert.equal(existsSync(join(c.home, 'spine')), false);
  assert.equal(existsSync(join(c.paths.dataDir, 'spine')), false);
});

test('F4 O12: a sink that throws and a measure that throws never fail or change the run', async (t) => {
  delete process.env.SCARLOOP_SPINE_TRACE;
  const c = await scenarioSetup({ deps: { spine: { sink: () => { throw new Error('sink broke'); }, measure: () => { throw new Error('measure broke'); } } } });
  t.after(() => c.stop());
  assert.deepEqual(await observe(c), GOLDEN, 'the same requests, answer, audit rows and files as with no meter');
});

test('F5 O12: a measure that throws is recorded as a fault in the record, and the sink still gets the record', async (t) => {
  delete process.env.SCARLOOP_SPINE_TRACE;
  const got = [];
  const c = await scenarioSetup({ deps: { spine: { sink: (r) => got.push(r), measure: () => { throw new Error('measure broke'); } } } });
  t.after(() => c.stop());
  assert.deepEqual(await observe(c), GOLDEN);
  assert.equal(got.length, 1);
  assert.ok(got[0].faults.length >= 1);
  assert.ok(got[0].faults.every((f) => typeof f.stage === 'string' && /measure broke/.test(f.message)));
});

test('F6 O12 at the learning hooks: on a run that proves its goal, a meter that throws inside noteDuration leaves the run body (rules, tools, state) equal to the flag-off body, and the fault is recorded', async (t) => {
  delete process.env.SCARLOOP_SPINE_TRACE;
  const { GOAL_SCENARIO, SCENARIO_PROMPT } = await import('./spine-helpers.mjs');
  const bodyOf = async (deps) => {
    const c = await scenarioSetup({ scenario: GOAL_SCENARIO, deps });
    try {
      const out = await c.stream(SCENARIO_PROMPT, { task: SCENARIO_PROMPT });
      const b = out.body;
      return { state: b.state, answer: b.answer, rules: b.rules, tools: b.tools, goal: b.goal?.status, toolCalls: b.toolCalls.map((x) => [x.tool, x.state]) };
    } finally { await c.stop(); }
  };
  const off = await bodyOf({});
  assert.equal(off.tools.recorded, true, 'control: the learning hook ran and recorded');
  const got = [];
  const on = await bodyOf({ spine: { sink: (r) => got.push(r), onDuration: () => { throw new Error('meter broke in noteDuration'); } } });
  assert.deepEqual(on, off);
  assert.ok(got[0].faults.some((f) => f.stage === 'duration'));
});
