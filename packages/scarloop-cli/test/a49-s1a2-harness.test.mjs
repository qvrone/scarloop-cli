// through a REAL harness, gateway, ZEN tables and signed chain (the model is scripted):
//   R11-e2e  SCARLOOP_ACT_RULE=shadow runs the same steps with the same outcomes and the same files as off; only the report differs
//   -e2e `scarloop run` (no session) and a REPL-sourced run: only the REPL one carries interactive_session; a pipe never
//   does
//   CLI      `scarloop rules shadow` prints the table from the lines; /status names the switch
// No shell command is used (no sandbox runner is needed): file.write, file.read and note.write.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { startRepl } from '../src/repl.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const STEPS = [
  { calls: [['file.write', { path: 'a.txt', content: 'hello\n' }]] },
  { calls: [['file.read', { path: 'a.txt' }]] },
  { calls: [['file.write', { path: 'a.txt', content: 'hello again\n' }]] },
];

async function rig(mode) {
  const saved = process.env.SCARLOOP_ACT_RULE, ci = process.env.CI;
  if (mode === 'shadow') process.env.SCARLOOP_ACT_RULE = 'shadow'; else delete process.env.SCARLOOP_ACT_RULE;
  delete process.env.CI; delete process.env.GITHUB_ACTIONS;
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  let script = [], i = 0;
  const provider = { name: 's', async chat() {
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  } };
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider }));
  const load = (steps) => { script = [...steps, { text: 'done' }]; i = 0; };
  return {
    h, proj, home, opts, load,
    run: async (steps) => { load(steps); return JSON.parse((await main(['run', 'go', '--json'], makeDeps(opts))).stdout); },
    asRepl: async (steps) => { load(steps); return harnessStream(h.socketPath, '/v1/agent-runs', { prompt: 'go', cwd: proj, session: 'repl' }, () => {}, 30_000); },
    shadowLines: () => (existsSync(h.paths.actShadow) ? readFileSync(h.paths.actShadow, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    stop: async () => { await h.stop(); if (saved === undefined) delete process.env.SCARLOOP_ACT_RULE; else process.env.SCARLOOP_ACT_RULE = saved; if (ci !== undefined) process.env.CI = ci; },
  };
}
const states = (out) => out.toolCalls.map((x) => `${x.tool}:${x.state}:${x.ruleId}`);

test('R11-e2e: shadow runs the same steps with the same outcomes, files and signed chain as off; only shadow writes a report', async (t) => {
  const off = await rig('off');
  t.after(() => off.stop());
  const offOut = await off.run(STEPS);
  const offFile = readFileSync(join(off.proj, 'a.txt'), 'utf8');
  const offLines = off.shadowLines();
  await off.stop();
  const on = await rig('shadow');
  t.after(() => on.stop());
  const onOut = await on.run(STEPS);
  assert.deepEqual(states(onOut), states(offOut));
  assert.equal(readFileSync(join(on.proj, 'a.txt'), 'utf8'), offFile);
  assert.equal(offLines.length, 0, 'off writes no report');
  const lines = on.shadowLines();
  assert.equal(lines.length, 3, 'one line per step: ' + lines.map((l) => l.tool));
  assert.deepEqual(lines.map((l) => l.tool), ['file.write', 'file.read', 'file.write']);
  assert.deepEqual(lines.map((l) => l.kind), ['change', 'read', 'change']);
  assert.deepEqual(lines.map((l) => l.today), ['success', 'success', 'success']);
  assert.ok(states(onOut).filter((x) => x.startsWith('file.write')).every((x) => x.includes(':VERIFIED:')), 'the gate read each write back: ' + states(onOut));
  assert.equal(lines[1].rule, 'act', 'a project read acts (clause 1)');
  assert.equal(lines[0].rule, 'guide');
  assert.ok(lines[0].unbuilt.includes('undoable'), 'a change is missing undoable: no builder in this slice');
  assert.deepEqual(lines[0].false, ['has_goal'], 'path inside the project and read back hold; only the goal and the restore point are missing');
  assert.ok(lines.every((l) => l.runId.startsWith('local-run-') && /^[0-9a-f]{16}$/.test(l.digest)));
  assert.equal(lines.every((l) => l.interactive === false), true, '`scarloop run` is not an interactive session (A1)');
  assert.equal(verifyAudit(readFileSync(on.h.paths.audit, 'utf8'), on.h.publicKey).ok, true);
  assert.equal(JSON.stringify(lines).includes('hello again'), false, 'no file text in the report');
});

test('A1-e2e: a run that came from a terminal REPL is interactive; `scarloop run` is not; CI turns it off again', async (t) => {
  const c = await rig('shadow');
  t.after(() => c.stop());
  await c.run([{ calls: [['file.read', { path: 'a.txt' }]] }]);
  await c.asRepl([{ calls: [['file.read', { path: 'a.txt' }]] }]);
  const l = c.shadowLines();
  assert.deepEqual(l.map((x) => [x.tool, x.interactive]), [['file.read', false], ['file.read', true]]);
  process.env.CI = 'true';
  try {
    await c.asRepl([{ calls: [['file.read', { path: 'a.txt' }]] }]);
  } finally { delete process.env.CI; }
  assert.equal(c.shadowLines().at(-1).interactive, false, 'a CI pseudo-terminal is not a person');
  await c.run([{ calls: [['file.read', { path: 'a.txt' }]] }]);
  assert.equal(c.shadowLines().at(-1).interactive, false, 'the flag does not stick to the next run');
});

test('CLI: `scarloop rules shadow` prints the table from the recorded lines; with none it says how to start', async (t) => {
  const c = await rig('shadow');
  t.after(() => c.stop());
  const none = await main(['rules', 'shadow'], makeDeps(c.opts));
  assert.match(none.stdout, /0 step\(s\)/);
  assert.match(none.stdout, /nothing recorded yet: start the harness with SCARLOOP_ACT_RULE=shadow/);
  await c.run(STEPS);
  const out = await main(['rules', 'shadow'], makeDeps(c.opts));
  assert.equal(out.code, 0);
  assert.match(out.stdout, /rules shadow: 3 step\(s\): act 1, guide 2, person 0, rule_error 0/);
  assert.match(out.stdout, /file\.write \/ change \/ success \/ guide:explain/);
  assert.match(out.stdout, /missing \(unbuilt\): .*undoable/);
  assert.match(out.stdout, /where the rule would ACT and today refuses: 0/);
});

test('CLI: /status names the act rule switch in force (shadow only when SCARLOOP_ACT_RULE says exactly shadow)', async () => {
  const status = async (env) => {
    const input = new PassThrough(), output = new PassThrough();
    let text = '';
    output.on('data', (x) => { text += x; });
    const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam', project: '/tmp/qv-a49' },
      runTask: async () => ({ status: 200, body: {} }), audit: async () => ({ stdout: '', stderr: '' }), acpRun: null, acpAgents: async () => ({ status: 0, body: null }), session: null, models: null, env });
    input.write('/status\n');
    await new Promise((r) => setTimeout(r, 60));
    input.end();
    await done;
    return text;
  };
  assert.match(await status({ SCARLOOP_ACT_RULE: 'shadow' }), /act rule {4}shadow \(SCARLOOP_ACT_RULE\): watches, changes nothing/);
  assert.match(await status({}), /act rule {4}off/);
  assert.match(await status({ SCARLOOP_ACT_RULE: 'on' }), /act rule {4}off/, '"on" is not available in this slice');
});
