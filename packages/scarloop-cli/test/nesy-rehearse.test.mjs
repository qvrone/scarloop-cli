// Rehearse before acting. file.write and file.edit name the file they change, so the goal engine can refuse a change
// that would make the run's goal impossible. A command does not say what it changes: when the goal can be broken by a
// change (it has a `not`), the command runs first on a copy of the project, and the files that rehearsal changed are
// put to the same engine (wouldBreakGoal). Through the real harness with a scripted model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';

async function project() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  // gen.js changes keep.txt (appends a line) and writes out.txt; safe.js writes out.txt only.
  writeFileSync(join(proj, 'gen.js'), "const fs = require('fs'); fs.appendFileSync('keep.txt', 'gen\\n'); fs.writeFileSync('out.txt', 'x\\n');\n");
  writeFileSync(join(proj, 'safe.js'), "require('fs').writeFileSync('out.txt', 'x\\n');\n");
  writeFileSync(join(proj, 'keep.txt'), 'keep\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  let script = [];
  let i = 0;
  const provider = { name: 's', async chat() {
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider }));
  const run = async (steps) => { script = [...steps, { text: 'done' }]; i = 0; return JSON.parse((await main(['run', 'go', '--json'], makeDeps(opts))).stdout); };
  return { h, proj, run };
}
const states = (out) => out.toolCalls.map((x) => `${x.tool}:${x.state}:${x.ruleId}`);
const KEEP_GOAL = 'done :- file_contains("out.txt", "x"), not changed("keep.txt").';
const keep = (c) => readFileSync(join(c.proj, 'keep.txt'), 'utf8');

test('RH-1: a command whose rehearsal changes a file the goal needs unchanged is refused before it runs; a safe one runs', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  const out = await c.run([
    { calls: [['goal.set', { program: KEEP_GOAL }]] },
    { calls: [['shell.run', { command: 'node gen.js' }]] },
    { calls: [['shell.run', { command: 'node safe.js' }]] },
  ]);
  const s = states(out);
  assert.equal(s[1], 'shell.run:DENIED:gateway.GOAL_WOULD_BE_IMPOSSIBLE');
  assert.match(out.toolCalls[1].reason, /in a rehearsal on a copy, this command changing "keep\.txt" would make your goal impossible.*the real project was not touched/);
  assert.equal(keep(c), 'keep\n', 'the real keep.txt was never touched');
  assert.equal(s[2], 'shell.run:VERIFIED:local_files.allow_shell_run');
  assert.equal(out.goal.status, 'proven');
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true, 'the refusal is in the signed chain');
});

test('RH-2: a LEARNED command shape is still rehearsed when the goal can be broken by a change, and refused', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  // Three real runs with no goal: the effect model learns the shape "node gen.js" (it stops rehearsing it).
  const learn = await c.run([1, 2, 3].map(() => ({ calls: [['shell.run', { command: 'node gen.js' }]] })));
  assert.deepEqual(states(learn), Array(3).fill('shell.run:VERIFIED:local_files.allow_shell_run'));
  assert.equal(keep(c), 'keep\ngen\ngen\ngen\n');
  const out = await c.run([
    { calls: [['goal.set', { program: KEEP_GOAL }]] },
    { calls: [['shell.run', { command: 'node gen.js' }]] },
  ]);
  assert.equal(states(out)[1], 'shell.run:DENIED:gateway.GOAL_WOULD_BE_IMPOSSIBLE');
  assert.equal(keep(c), 'keep\ngen\ngen\ngen\n', 'not run for real');
});

test('RH-3: with a goal no change can break (no `not`), a learned command runs as before', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  await c.run([1, 2, 3].map(() => ({ calls: [['shell.run', { command: 'node gen.js' }]] })));
  const out = await c.run([
    { calls: [['goal.set', { program: 'done :- file_contains("out.txt", "x").' }]] },
    { calls: [['shell.run', { command: 'node gen.js' }]] },
  ]);
  assert.equal(states(out)[1], 'shell.run:VERIFIED:local_files.allow_shell_run');
  assert.equal(out.goal.status, 'proven');
});

test('RH-4: changes that break the goal only together are refused too, naming the files', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  // Neither file alone breaks it; both changed together do.
  const out = await c.run([
    { calls: [['goal.set', { program: 'both :- changed("keep.txt"), changed("out.txt").\ndone :- file_contains("out.txt", "x"), not both.' }]] },
    { calls: [['shell.run', { command: 'node gen.js' }]] },
  ]);
  assert.equal(states(out)[1], 'shell.run:DENIED:gateway.GOAL_WOULD_BE_IMPOSSIBLE');
  assert.match(out.toolCalls[1].reason, /changing "keep\.txt", "out\.txt" together would make your goal impossible|changing "out\.txt", "keep\.txt" together/);
  assert.equal(keep(c), 'keep\n');
});
