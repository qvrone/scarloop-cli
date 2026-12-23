// NeSy step derivation. From the model's goal and what was observed, the rules engine works out what is still missing,
// in order, and what must stay false; a change that would make the goal impossible is refused; a test that passed
// BEFORE a later edit is not evidence. Unit checks, then the real harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessStream } from '../src/harness-client.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-steps-')));

const GOAL = 'tests_pass :- ran(C, 0), contains(C, "node --test").\n'
  + 'done :- file_contains("stats.js", "mean"), tests_pass, not changed("stats.test.js").';

test('DS-1: the engine derives the missing steps in order: changes first, then the checking command', () => {
  const d = runtime.initialSteps(GOAL, ROOT);
  assert.equal(d.status, 'open');
  assert.deepEqual(d.steps.map((s) => s.text), [
    'make file "stats.js" contain "mean"',
    'run a command containing "node --test"; it must exit 0 (after your last change)',
  ]);
  assert.deepEqual(d.steps.map((s) => s.tool), ['file.write / file.edit', 'shell.run']);
  assert.deepEqual(d.mustStayFalse, ['NOT (file "stats.test.js" was changed in this run)']);
});

test('DS-2: several options: the engine picks the one with the fewest missing conditions', () => {
  writeFileSync(join(ROOT, 'ready.txt'), 'ok');
  const d = runtime.initialSteps('done :- file_contains("a.txt", "x"), file_contains("b.txt", "y").\ndone :- exists("ready.txt"), changed("ready.txt").', ROOT);
  assert.equal(d.option, 2);
  assert.deepEqual(d.steps.map((s) => s.text), ['change file "ready.txt"']);
});

test('DS-3: an exact command and a read are derived as exact steps', () => {
  const d = runtime.initialSteps('done :- read("README.md"), ran(C, 0), C = "npm test".', ROOT);
  assert.deepEqual(d.steps.map((s) => s.text), ['read file "README.md"', 'run "npm test"; it must exit 0 (after your last change)']);
});

function scripted(script) {
  let i = 0;
  const requests = [];
  return {
    requests,
    provider: {
      name: 'scripted',
      async chat(request) {
        requests.push(JSON.stringify(request));
        const step = script[Math.min(i++, script.length - 1)];
        const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
        return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
      },
    },
  };
}

async function coding(script) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(join(project, 'stats.js'), 'export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n');
  writeFileSync(join(project, 'stats.test.js'), "import test from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from './stats.js';\ntest('sum', () => assert.strictEqual(sum([1, 2]), 3));\n");
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const model = scripted(script);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => model.provider }));
  return { h, project, model, run: async (p) => JSON.parse((await main(['run', p, '--json'], makeDeps(opts))).stdout) };
}

const MEAN = 'export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\nexport const mean = (xs) => sum(xs) / xs.length;\n';

test('DS-4: the model sees the derived steps every turn; they shrink as the work is observed; proven means stop', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: GOAL }]] },
    { calls: [['file.read', { path: 'stats.js' }]] },
    { calls: [['file.write', { path: 'stats.js', content: MEAN }]] },
    { calls: [['shell.run', { command: 'node --test' }]] },
    { text: 'Added mean.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('add mean to stats.js');
  assert.equal(out.goal.status, 'proven');
  const notes = c.model.requests.map((r) => (/<derived_steps>(.*?)<\/derived_steps>/.exec(r) ?? [])[1] ?? null);
  // after goal.set: both steps; after the write: only the command; after the command: proven, stop.
  assert.match(notes[1], /1\. make file \\"stats.js\\" contain \\"mean\\".*2\. run a command containing \\"node --test\\"/);
  assert.doesNotMatch(notes[3], /make file/);
  assert.match(notes[3], /run a command containing/);
  assert.match(notes[4], /PROVEN by what it observed\. Do not re-check/);
});

test('DS-5: a change that would make the goal impossible is refused, naming the rule; the file is untouched', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: GOAL }]] },
    { calls: [['file.read', { path: 'stats.test.js' }]] },
    { calls: [['file.write', { path: 'stats.test.js', content: 'cheating\n' }]] },
    { text: 'I could not change the test.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('add mean to stats.js without changing the test');
  const refused = out.toolCalls.find((x) => x.tool === 'file.write');
  assert.equal(refused.state, 'DENIED');
  assert.match(refused.reason, /changing "stats.test.js" would make your goal impossible/);
  assert.match(readFileSync(join(c.project, 'stats.test.js'), 'utf8'), /test\('sum'/);
});

test('DS-6: a test that passed BEFORE a later edit is not evidence: the goal is not proven until it runs again', async (t) => {
  // notes.txt is not code, so the older verify-on-stop rule stays quiet: only the goal's freshness rule can catch this.
  const c = await coding([
    { calls: [['goal.set', { program: 'tests_pass :- ran(C, 0), contains(C, "node --test").\ndone :- file_contains("notes.txt", "mean"), tests_pass.' }]] },
    { calls: [['shell.run', { command: 'node --test' }]] },
    { calls: [['file.write', { path: 'notes.txt', content: 'mean added\n' }]] },
    { text: 'Done (tests passed earlier).' },
    { calls: [['shell.run', { command: 'node --test' }]] },
    { text: 'Ran the tests again after the change.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('note that mean was added');
  const back = c.model.requests.find((r) => r.includes('Not done yet: your goal is not proven'));
  assert.ok(back, 'the stale test run did not count');
  assert.match(back, /not true: tests pass holds/);
  assert.equal(out.goal.status, 'proven');
});

test('DS-7: the live view shows the derived steps under the goal', async (t) => {
  const c = await coding([{ calls: [['goal.set', { program: GOAL }]] }, { text: 'ok' }]);
  t.after(() => c.h.stop());
  const events = [];
  await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'add mean', cwd: c.project }, (e) => events.push(e));
  const g = events.find((e) => e.type === 'step' && e.tool === 'goal.set' && e.goalSteps);
  assert.deepEqual(g.goalSteps, ['make file "stats.js" contain "mean"', 'run a command containing "node --test"; it must exit 0 (after your last change)']);
});
