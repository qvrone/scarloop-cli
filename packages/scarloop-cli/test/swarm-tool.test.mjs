// post-merge (review m8, swarm): a PURE test of agent.swarm's handler with a FAKE helper runner (no Rust sandbox
// binary, no harness, no model). The handler is called the way runtime/local-runtime.ts's gateway calls it: the
// parent's run key comes from the context's idempotencyKey (`${runKey}:${digest}`, coding-tools.ts runKeyOf), the
// parent's goal is the one set for that run key (goal-tool.ts presetGoal, the same store goal.set writes), the root is
// a temp project folder and the facts are empty. Red until runtime/local-runtime.ts exports swarmTool.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doorSetup } from './front-helpers.mjs';

const runtime = await import('../dist/runtime.mjs');

const RULE = 'not given to helpers: a helper gets only the task its parent wrote';
const NONE = { ran: [], changed: [], read: [] };
const GOAL = 'part_1 :- file_contains("src/a.js", "=> 1;").\npart_2 :- file_contains("src/b.js", "=> 2;").\ndone :- part_1, part_2.';

function projectDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-swarm-pure-')));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.js'), 'export const a = () => 0;\n');
  writeFileSync(join(dir, 'src/b.js'), 'export const b = () => 0;\n');
  return dir;
}

/** One swarm call through the handler with the given fake runner result; returns the handler's result and the runner calls. */
async function swarmWith(result, label) {
  assert.equal(typeof runtime.swarmTool, 'function', 'runtime.swarmTool is exported from dist/runtime.mjs');
  const dir = projectDir();
  const parentKey = 'pure-swarm-' + label + '-' + process.pid + '-' + Date.now();
  runtime.presetGoal(parentKey, GOAL, dir);
  assert.ok(runtime.goalOf(parentKey), 'control: the parent goal is set for its run key');
  const calls = [];
  const fake = async (task, opts) => { calls.push({ task, opts }); return structuredClone(result); };
  const tool = runtime.swarmTool(() => fake, () => dir, () => NONE);
  assert.equal(tool.name, 'agent.swarm');
  const args = { helpers: [{ task: 'make a return 1', parts: ['part_1'] }, { task: 'make b return 2', parts: ['part_2'] }] };
  assert.equal(tool.argsSchema.safeParse(args).success, true, 'control: the arguments pass the tool schema');
  const out = await tool.handler({ args, context: { idempotencyKey: parentKey + ':0123456789abcdef' }, signal: new AbortController().signal });
  assert.equal(calls.length, 2, 'control: the fake runner ran both helpers');
  assert.equal(runtime.runKeyOf({ idempotencyKey: parentKey + ':0123456789abcdef' }), parentKey, 'control: the run key is read from the context');
  return { out, calls };
}

const BASE = { answer: 'ok', endReason: 'final_answer', outcome: null, steps: [], goal: { status: 'proven', because: [] } };

test('S1 each swarm helper result carries the runner\'s helper rule as instructions', async () => {
  const { out } = await swarmWith({ ...BASE, instructions: RULE }, 'with');
  assert.equal(out.helpers.length, 2, JSON.stringify(out));
  assert.equal(out.proven, 2, 'control: both fake helpers are proven: ' + JSON.stringify(out));
  for (const h of out.helpers) assert.equal(h.instructions, RULE, JSON.stringify(h));
});

test('S2 a runner result without instructions gives helper results without the key', async () => {
  const { out } = await swarmWith(BASE, 'without');
  assert.equal(out.helpers.length, 2, JSON.stringify(out));
  for (const h of out.helpers) assert.ok(!Object.prototype.hasOwnProperty.call(h, 'instructions'), JSON.stringify(h));
});

// ---- fix round 2 (W1, m2'): the swarm runner through the REAL harness, with no Rust sandbox runner ----
// src/harness.mjs sets swarmRunner for a project run that may write (cwd && canWrite); it runs each helper with
// runLocalAgent and never needs the sandbox binary. The parent sets a goal with named parts (as the SW tests do),
// calls agent.swarm, and every helper answers with NO tool call. The parent's next request carries the agent.swarm
// result, and each helper entry in it carries the helper rule.

/** A string as it sits inside JSON text (escaped once). */
const once = (s) => JSON.stringify(s).slice(1, -1);
const formsOf = (s) => [once(s), once(once(s))];

test('W1 (m2\') the real harness with no sandbox runner: the parent reads the helper rule in the agent.swarm result', async (t) => {
  const c = await doorSetup({ frontDoor: 'off', instructionFiles: false, run: [
    { calls: [['goal.set', { program: GOAL }]] },
    { calls: [['agent.swarm', { helpers: [{ task: 'HELPER-1: make a return 1 in src/a.js', parts: ['part_1'] }, { task: 'HELPER-2: make b return 2 in src/b.js', parts: ['part_2'] }] }]] },
    // every later request (each helper, any send-back, the parent's last step) is a plain answer with no tool call
    { text: 'done.' },
  ] });
  t.after(() => c.stop());
  assert.equal(c.opts.sandboxBinary, null, 'control: this harness has no sandbox runner');
  mkdirSync(join(c.project, 'src'), { recursive: true });
  writeFileSync(join(c.project, 'src/a.js'), 'export const a = () => 0;\n');
  writeFileSync(join(c.project, 'src/b.js'), 'export const b = () => 0;\n');

  const r = await c.post('split the work between two helpers with a swarm');
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const firstUser = (e) => JSON.stringify(e.request.messages?.find((m) => m.role === 'user') ?? '');
  const runs = c.model.runs();
  const helpers = runs.filter((e) => /HELPER-\d/.test(firstUser(e)));
  const parents = runs.filter((e) => !/HELPER-\d/.test(firstUser(e)));
  assert.ok(helpers.length >= 2, 'control: both swarm helpers called the model (' + helpers.length + '); the parent read: ' + (parents.at(-1)?.text ?? '').slice(-1500));

  // The parent's request that carries the agent.swarm result (its "proven" and "of" counts).
  const has = (text, s) => formsOf(s).some((f) => text.includes(f));
  const after = parents.find((e) => has(e.text, '"proven":') && has(e.text, '"of":'));
  assert.ok(after, 'control: a parent request after the swarm call carries the agent.swarm result: ' + (parents.at(-1)?.text ?? '').slice(-1500));
  // The result's helpers array: from the last '"helpers":[' before the last '"proven":' (the call's own arguments come earlier).
  const provenAt = Math.max(...formsOf('"proven":').map((f) => after.text.lastIndexOf(f)));
  const startAt = Math.max(...formsOf('"helpers":[').map((f) => after.text.lastIndexOf(f, provenAt)));
  assert.ok(startAt >= 0 && startAt < provenAt, 'control: the result has a helpers array: ' + after.text.slice(-1500));
  const seg = after.text.slice(startAt, provenAt);
  assert.ok(formsOf(RULE).some((f) => seg.includes(f)), 'the agent.swarm result lacks the helper rule: ' + seg.slice(0, 1500));
});
