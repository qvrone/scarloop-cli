// Driven runs. The caller is the run's model: it answers each turn with tool calls or a final answer, and everything
// else is the ordinary run: the gate, the sandbox, the signed chain, goal.set and the engine's send-back, RLM. Real
// harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { createDriveMcp } from '../src/mcp-stdio.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const GOAL = 'tests_pass :- ran(C, 0), contains(C, "node --test").\ndone :- file_contains("stats.js", "mean"), tests_pass, not changed("stats.test.js").';
const MEAN = 'export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\nexport const mean = (xs) => sum(xs) / xs.length;\n';

async function setup() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(join(proj, 'stats.js'), 'export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n');
  writeFileSync(join(proj, 'stats.test.js'), "import test from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from './stats.js';\ntest('sum', () => assert.strictEqual(sum([1, 2]), 3));\n");
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  // No model at all: a driven run must never call one (makeProvider throws).
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => { throw new Error('a driven run called the model'); } }));
  const drive = async (...args) => { const r = await main(['drive', ...args], makeDeps(opts)); return { code: r.code, body: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr }; };
  return { h, proj, drive, opts };
}

test('DR-1: the driver is the model: goal, read, write, test, answer; the gate decides every step, the engine proves the goal, the chain verifies', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const open = await c.drive('open', 'add mean to stats.js without changing the test');
  assert.equal(open.code, 0, open.stderr);
  assert.equal(open.body.kind, 'turn');
  const names = open.body.tools.map((x) => x.name);
  for (const n of ['goal.set', 'file.read', 'file.write', 'shell.run']) assert.ok(names.includes(n), `${n} offered to the driver`);
  assert.match(open.body.view, /add mean to stats\.js/);
  const id = open.body.driveId;
  let turn = open.body.turn;
  const step = async (calls) => { const r = await c.drive('step', id, String(turn), JSON.stringify(calls)); assert.equal(r.code, 0, r.stderr); turn = r.body.turn; return r.body; };
  let b = await step([{ name: 'goal.set', args: { program: GOAL } }]);
  assert.match(b.view, /accepted/);
  assert.match(b.view, /<derived_steps>/, 'the driver sees the steps the engine derived, as a model would');
  b = await step([{ name: 'file.read', args: { path: 'stats.js' } }]);
  b = await step([{ name: 'file.write', args: { path: 'stats.js', content: MEAN } }]);
  b = await step([{ name: 'shell.run', args: { command: 'node --test' } }]);
  assert.match(b.view, /PROVEN by what it observed/);
  const end = await c.drive('say', id, String(turn), 'Added mean; the tests pass.');
  assert.equal(end.body.kind, 'end');
  const r = end.body.result.body;
  assert.equal(r.state, 'VERIFIED');
  assert.equal(r.goal.status, 'proven');
  assert.deepEqual(r.toolCalls.map((x) => `${x.tool}:${x.state}`), ['goal.set:READ', 'file.read:READ', 'file.write:VERIFIED', 'shell.run:VERIFIED']);
  assert.equal(readFileSync(join(c.proj, 'stats.js'), 'utf8'), MEAN);
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('DR-2: the driver gets no power a model lacks: an edit of an unread file and a write outside the project are refused, nothing lands', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const open = await c.drive('open', 'try things');
  const id = open.body.driveId;
  let turn = open.body.turn;
  const r1 = await c.drive('step', id, String(turn), JSON.stringify({ name: 'file.write', args: { path: 'stats.js', content: 'overwritten\n' } }));
  turn = r1.body.turn;
  const r2 = await c.drive('step', id, String(turn), JSON.stringify({ name: 'file.write', args: { path: '../outside.txt', content: 'x' } }));
  turn = r2.body.turn;
  const end = await c.drive('say', id, String(turn), 'done');
  const calls = end.body.result.body.toolCalls;
  // Neither step happened: a refusal (DENIED), or a write the gate let through that the tool itself refused and that
  // was never read back (UNCERTAIN, the same as for a model). What counts: nothing changed on disk.
  assert.equal(calls.length, 2);
  for (const x of calls) assert.notEqual(x.state, 'VERIFIED', `${x.tool} ${x.state} ${x.reason}`);
  assert.equal(readFileSync(join(c.proj, 'stats.js'), 'utf8'), 'export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n');
  assert.throws(() => readFileSync(join(c.proj, '..', 'outside.txt')));
});

test('DR-3: the engine sends the driver back when its goal is not proven, naming what is missing; proven after the fix', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const open = await c.drive('open', 'add mean');
  const id = open.body.driveId;
  let turn = open.body.turn;
  const step = async (calls) => { const r = await c.drive('step', id, String(turn), JSON.stringify(calls)); turn = r.body.turn; return r.body; };
  await step([{ name: 'goal.set', args: { program: GOAL } }]);
  await step([{ name: 'file.read', args: { path: 'stats.js' } }]);
  await step([{ name: 'file.write', args: { path: 'stats.js', content: MEAN } }]);
  // Claims done without running the tests: sent back.
  const back = await c.drive('say', id, String(turn), 'Done.');
  assert.equal(back.body.kind, 'turn');
  assert.match(back.body.view, /Not done yet/);
  turn = back.body.turn;
  await step([{ name: 'shell.run', args: { command: 'node --test' } }]);
  const end = await c.drive('say', id, String(turn), 'Done, tests pass.');
  assert.equal(end.body.result.body.goal.status, 'proven');
});

test('DR-4: RLM in a driven run: a question about a big file opens an RLM tree whose model turns come to the driver, marked; its cells run in the sandbox', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const noise = Array.from({ length: 4000 }, (_, i) => `NOISE-${i} lorem ipsum`).join('\n');
  writeFileSync(join(c.proj, 'big.txt'), noise + '\nthe secret code is 4417\n' + noise);
  const open = await c.drive('open', 'find the secret code in big.txt');
  const id = open.body.driveId;
  let b = (await c.drive('step', id, String(open.body.turn), JSON.stringify({ name: 'file.read', args: { path: 'big.txt', question: 'What is the secret code?' } }))).body;
  assert.equal(b.from, 'rlm', 'the RLM root model turn came to the driver');
  assert.doesNotMatch(b.view, /NOISE-100 /, 'the driver as RLM root never gets the text itself');
  b = (await c.drive('say', id, String(b.turn), "```js\nconst t = RLM.context();\nconst i = t.indexOf('secret code is');\nconsole.log(t.slice(i, i + 25));\n```")).body;
  assert.equal(b.from, 'rlm');
  assert.match(b.view, /secret code is 4417/, 'the cell ran in the sandbox and printed the line');
  b = (await c.drive('say', id, String(b.turn), 'FINAL: 4417')).body;
  assert.equal(b.from, 'run');
  assert.match(b.view, /4417/);
  assert.doesNotMatch(b.view, /NOISE-/, 'the big text never reached the run');
  const end = await c.drive('say', id, String(b.turn), 'The code is 4417.');
  assert.equal(end.body.result.body.toolCalls[0].state, 'READ');
});

test('DR-5: MCP drive mode: tools are listed with MCP-safe names, a call is the driver\'s step, run_finish ends the run', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const socket = c.h.paths.socket;
  const handle = createDriveMcp({ harness: (m, p, b) => harnessRequest(socket, m, p, b, 120_000), version: 'test', task: 'add mean to stats.js', cwd: c.proj });
  const rpc = (id, method, params) => handle({ jsonrpc: '2.0', id, method, params });
  assert.equal((await rpc(1, 'initialize', {})).result.serverInfo.name, 'scarloop-drive');
  const list = (await rpc(2, 'tools/list', {})).result.tools.map((x) => x.name);
  for (const n of ['goal__set', 'file__read', 'file__write', 'shell__run', 'run_finish']) assert.ok(list.includes(n), n);
  for (const n of list) assert.match(n, /^[A-Za-z0-9_-]{1,64}$/);
  await rpc(3, 'tools/call', { name: 'goal__set', arguments: { program: GOAL } });
  await rpc(4, 'tools/call', { name: 'file__read', arguments: { path: 'stats.js' } });
  await rpc(5, 'tools/call', { name: 'file__write', arguments: { path: 'stats.js', content: MEAN } });
  await rpc(6, 'tools/call', { name: 'shell__run', arguments: { command: 'node --test' } });
  const fin = await rpc(7, 'tools/call', { name: 'run_finish', arguments: { answer: 'Added mean.' } });
  assert.match(fin.result.content[0].text, /The run has ended/);
  assert.match(fin.result.content[0].text, /"status": "proven"/);
});

test('DR-6: a cancelled driven run frees the slot at once: the next one opens (found live: an ended run kept counting)', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const a = await c.drive('open', 'first');
  assert.equal((await c.drive('cancel', a.body.driveId)).body.cancelled, true);
  let b;
  for (let i = 0; i < 20; i++) { b = await c.drive('open', 'second'); if (b.code === 0) break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(b.code, 0, b.stdout);
  assert.equal(b.body.kind, 'turn');
  await c.drive('cancel', b.body.driveId);
});
