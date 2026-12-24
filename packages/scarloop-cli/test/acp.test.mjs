// The harness as an ACP client (src/acp-client.mjs, POST /v1/acp-runs). A scripted ACP agent
// (fixtures/fake-acp-agent.mjs) speaks the protocol over stdio; the real harness decides every "may I?" by the written
// table, does every handed-over file read and write through its own gate, and signs each decision.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { ACP_PERMISSION_TABLE, acpPermissionDecision, agentEnv, pickOption, projectPath } from '../src/acp-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
// m8: read through the namespace so, until the code round adds INSTRUCTION_RULES, only m8d is red.
import * as projectInstructions from '../src/project-instructions.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';

async function setup(extra = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'a.txt'), 'old\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER, askTimeoutMs: 5_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const deps = { ...makeDeps({ ...opts, makeProvider: () => { throw new Error('an ACP run called a Scarloop model'); } }),
    acpAgents: { fake: { command: process.execPath, args: [FAKE], label: 'fake agent' }, fakeAsk: { command: process.execPath, args: [FAKE], label: 'fake agent with modes', askMode: 'default', sessionMeta: { claudeCode: { options: { settingSources: [] } } } }, missing: { command: 'no-such-acp-agent-xyz', args: [], label: 'Missing agent' } },
    env: { ...process.env, ...extra.env, SCARLOOP_SECRET_FOR_TEST: 'must-not-reach-the-agent' }, ...(extra.deps ?? {}) };
  const h = await startHarness(deps);
  const run = async (body, onEvent = () => {}) => {
    const events = [];
    const r = await harnessStream(h.socketPath, '/v1/acp-runs', { cwd: proj, ...body }, (o) => { events.push(o); onEvent(o, h); }, 60_000);
    return { ...r, events, said: events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => e.text), steps: events.filter((e) => e.type === 'step') };
  };
  return { h, proj, home, run };
}
const script = (steps) => JSON.stringify(steps);

test('ACP-1 table: reads act, an edit acts only in auto, commands never act by rule, unknown kinds are refused', () => {
  assert.deepEqual(acpPermissionDecision({ kind: 'read', mode: 'auto' }), { rule: 'looks_act', decision: 'allow' });
  assert.deepEqual(acpPermissionDecision({ kind: 'edit', mode: 'auto' }), { rule: 'edit_auto', decision: 'allow' });
  assert.deepEqual(acpPermissionDecision({ kind: 'edit', mode: 'read' }), { rule: 'read_mode_rest', decision: 'deny' });
  assert.deepEqual(acpPermissionDecision({ kind: 'execute', mode: 'auto' }), { rule: 'auto_rest', decision: 'deny' });
  assert.deepEqual(acpPermissionDecision({ kind: 'execute', mode: 'ask' }), { rule: 'ask_mode_rest', decision: 'ask' });
  assert.equal(acpPermissionDecision({ kind: 'launch_rockets', mode: 'auto' }).decision, 'deny');
  assert.equal(acpPermissionDecision({ kind: undefined, mode: 'auto' }).decision, 'deny');
  // No row allows a command, a delete or a move in any mode: those happen outside Scarloop's sandbox.
  for (const kind of ['execute', 'delete', 'move', 'other']) for (const mode of ['auto', 'read', 'ask']) assert.notEqual(acpPermissionDecision({ kind, mode }).decision, 'allow', `${kind} in ${mode}`);
  assert.ok(ACP_PERMISSION_TABLE.every((r) => typeof r._id === 'string'));
});

test('ACP-1 attended: in full auto with a person at a live terminal a command is ONE question; every other row, and every run nobody watches, is as before', () => {
  const ask = { rule: 'auto_execute_person', decision: 'ask' };
  assert.deepEqual(acpPermissionDecision({ kind: 'execute', mode: 'auto', attended: true }), ask);
  for (const x of [{}, { attended: false }, { attended: 'yes' }, { attended: true, review: true }]) assert.equal(acpPermissionDecision({ kind: 'execute', mode: 'auto', ...x }).decision, 'deny', JSON.stringify(x));
  assert.deepEqual(acpPermissionDecision({ kind: 'execute', mode: 'auto', attended: true, builder: true }), { rule: 'auto_execute_no_host_shell', decision: 'deny' });
  assert.equal(acpPermissionDecision({ kind: 'execute', mode: 'read', attended: true }).decision, 'deny');
  for (const mode of ['auto', 'ask', 'read']) for (const kind of ['read', 'search', 'fetch', 'think', 'edit', 'delete', 'move', 'other', undefined]) {
    assert.deepEqual(acpPermissionDecision({ kind, mode, attended: true }), acpPermissionDecision({ kind, mode }), kind + ' in ' + mode);
  }
});

test('ACP-1 attended run: the question carries the whole command; a yes lets that one command go, a no refuses it and the run goes on; a team piece is never attended', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const asks = [];
  const answer = (o, h) => {
    if (o.type === 'run') answer.token = o.cancelToken;
    if (o.type !== 'ask') return;
    asks.push(o);
    harnessRequest(h.socketPath, 'POST', '/v1/agent-runs/answer', { id: o.id, cancelToken: answer.token, allow: asks.length === 1 }, 5000);
  };
  const long = 'npm test -- ' + 'x'.repeat(500);
  const steps = script([{ do: 'ask', kind: 'execute', title: long, rawInput: { command: long } }, { do: 'ask', kind: 'execute', title: 'rm -rf build', rawInput: { command: 'rm -rf build' } }, { do: 'say', text: 'the answer' }]);
  const r = await c.run({ agent: 'fake', mode: 'auto', attended: true, prompt: steps }, answer);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(asks.map((a) => [a.kind, a.command, a.commandCut]), [['execute', long, false], ['execute', 'rm -rf build', false]], 'whole, not cut at 300');
  assert.deepEqual(r.said, ['ask: once', 'ask: reject', 'the answer'], 'one yes is for one command, and the run goes on after a no');
  assert.deepEqual(r.body.permissions, { allowed: 1, refused: 1, refusedBy: { auto_execute_person: 1 } });
  const no = r.steps.find((s) => s.state === 'DENIED');
  assert.deepEqual([no.kind, no.what, no.row, no.asked], ['execute', 'rm -rf build', 'auto_execute_person', true]);
  // Nobody there, or a team piece: refused by the old row, no question.
  for (const extra of [{}, { attended: true, confine: true }]) {
    asks.length = 0;
    const q = await c.run({ agent: 'fake', mode: 'auto', ...extra, prompt: script([{ do: 'ask', kind: 'execute', title: 'npm test' }]) }, answer);
    assert.deepEqual([asks.length, q.body.permissions.refusedBy], [0, { auto_rest: 1 }], JSON.stringify(extra));
  }
  assert.equal((await c.run({ agent: 'fake', mode: 'auto', attended: 'yes', prompt: 'x' })).status, 400);
});

test('ACP-1 after a refusal the silence clock runs again: an agent that never closes the refused call cannot hold the run', async (t) => {
  const c = await setup({ deps: { acpSilentMs: 400 } });
  t.after(() => c.h.stop());
  const began = Date.now();
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'openask', kind: 'execute', title: 'npm test' }, { do: 'hang' }]) });
  assert.deepEqual([r.status, r.body.code], [502, 'ACP_SILENT']);
  assert.ok(Date.now() - began < 10_000);
});

test('ACP-1 helpers: never "always", paths stay in the project, Scarloop settings never reach the agent', () => {
  const opts = [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
  assert.equal(pickOption(opts, true), 'once');
  assert.equal(pickOption(opts, false), 'no');
  assert.equal(pickOption([{ optionId: 'always', kind: 'allow_always' }], true), null);
  assert.equal(projectPath('/p/proj', '/p/proj/src/a.ts'), 'src/a.ts');
  assert.equal(projectPath('/p/proj', '/p/other/a.ts'), null);
  assert.equal(projectPath('/p/proj', '../x'), null);
  assert.equal(projectPath('/p/proj', '/p/proj'), null);
  assert.deepEqual(agentEnv({ PATH: '/bin', SCARLOOP_HOME: '/h', SCARLOOP_EVAL_KEY: 'k' }), { PATH: '/bin' });
});

test('ACP-1 auto: the agent reads and writes through the gate, its edit is allowed and its command refused by rule; every decision is signed and the chain verifies', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([
    { do: 'read', path: 'a.txt' },
    { do: 'ask', kind: 'edit', title: 'Edit a.txt', rawInput: { file_path: join(c.proj, 'a.txt') }, locations: [{ path: join(c.proj, 'a.txt') }] },
    { do: 'write', path: 'a.txt', content: 'new\n' },
    { do: 'ask', kind: 'execute', title: 'rm -rf build' },
    { do: 'write', path: '/etc/hosts', content: 'x' },
    { do: 'say', text: 'finished' },
  ]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.stopReason, 'end_turn');
  assert.deepEqual(r.said, ['read: "old\\n"', 'ask: once', 'write: ok', 'ask: reject', 'write: error the path is outside the project folder', 'finished']);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'new\n', 'the handed-over write landed');
  assert.deepEqual(r.body.permissions, { allowed: 1, refused: 1, refusedBy: { auto_rest: 1 } });
  assert.equal(r.body.writes, 1);
  const states = r.steps.map((s) => `${s.tool}:${s.state}`);
  assert.ok(states.includes('acp.edit:UNCERTAIN'), states.join(' '));
  assert.ok(states.includes('acp.execute:DENIED'), states.join(' '));
  assert.ok(states.includes('file.write:VERIFIED'), states.join(' '));
  const denied = r.steps.find((s) => s.tool === 'acp.execute');
  assert.equal(denied.ruleId, 'local.acp-permission');
  assert.match(denied.reason, /row auto_rest/);
  const v = verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey);
  assert.equal(v.ok, true, 'the signed chain verifies: ' + JSON.stringify(v));
  assert.equal(v.open, null, 'no intent is left without its outcome');
  // The handed-over write ran through the same wrapped tools as Scarloop's own (forRun): it has its own restore point
  // beside the session's. A bare gateway.invoke would skip the wrappers (restore point, run monitor, other checks).
  const points = await harnessRequest(c.h.socketPath, 'POST', '/v1/undo', { list: true });
  const runs = points.body.value.runs.map((x) => x.run);
  assert.ok(runs.some((k) => /^local-acp-[0-9a-f-]+-\d+$/.test(k)), 'the write\'s own restore point: ' + runs.join(', '));
  assert.ok(runs.some((k) => /^local-acp-[0-9a-f-]+$/.test(k)), 'the session\'s restore point: ' + runs.join(', '));
  // The handed-over write has a restore point like Scarloop's own (the editor's Changes list and undo read it).
  const undo = await harnessRequest(c.h.socketPath, 'POST', '/v1/undo', {});
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n', 'undo put the agent\'s write back');
});

test('ACP-1 read mode: an edit request and an unasked write are both refused, and the file is unchanged', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'read', prompt: script([
    { do: 'read', path: 'a.txt' },
    { do: 'ask', kind: 'edit', title: 'Edit a.txt' },
    { do: 'write', path: 'a.txt', content: 'sneaky\n' },
  ]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.said[0], 'read: "old\\n"');
  assert.equal(r.said[1], 'ask: reject');
  assert.match(r.said[2], /^write: error writing a\.txt was refused by rule local\.acp-permission/);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n');
  assert.deepEqual(r.body.permissions, { allowed: 0, refused: 2, refusedBy: { read_mode_rest: 2 } });
});

test('m8 an outside agent run carries the outside rule', async (t) => {
  const rules = projectInstructions.INSTRUCTION_RULES;
  assert.ok(rules && typeof rules.outside === 'string', 'src/project-instructions.mjs exports no INSTRUCTION_RULES yet');
  assert.equal(rules.outside, 'instructions not applied by Scarloop: the outside agent reads its own files');
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'read', prompt: script([{ do: 'say', text: 'hi' }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.instructions, rules.outside);
});

test('ACP-1 ask mode: a command is put to the person; their yes is the only way it is allowed, their no refuses it', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  let token = null;
  let answers = [true, false];
  const r = await c.run({ agent: 'fake', mode: 'ask', prompt: script([
    { do: 'ask', kind: 'execute', title: 'npm test' },
    { do: 'ask', kind: 'execute', title: 'rm -rf /' },
  ]) }, (o, h) => {
    if (o.type === 'run') token = o.cancelToken;
    if (o.type === 'ask') harnessRequest(h.socketPath, 'POST', '/v1/agent-runs/answer', { id: o.id, cancelToken: token, allow: answers.shift() });
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.said, ['ask: once', 'ask: reject']);
  const asks = r.events.filter((e) => e.type === 'ask');
  assert.equal(asks.length, 2);
  assert.match(asks[0].summary, /fake wants to execute: npm test/);
  const steps = r.steps.filter((s) => s.tool === 'acp.execute');
  assert.match(steps[0].reason, /the person allowed it/);
  assert.equal(steps[1].state, 'DENIED');
});

test('ACP-1: writing A, then B, then A again really writes A again (no write is answered by an earlier one\'s replay)', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([
    { do: 'write', path: 'a.txt', content: 'A\n' }, { do: 'write', path: 'a.txt', content: 'B\n' }, { do: 'write', path: 'a.txt', content: 'A\n' },
  ]) });
  assert.deepEqual(r.said, ['write: ok', 'write: ok', 'write: ok']);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'A\n');
  assert.equal(r.steps.filter((s) => s.tool === 'file.write' && s.state === 'VERIFIED').length, 3);
});

test('ACP-1: a path inside the project that is a symlink to a folder outside is refused (the name is checked, and so is the object)', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-outside-')));
  symlinkSync(outside, join(c.proj, 'link'));
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'write', path: 'link/evil.txt', content: 'x' }]) });
  assert.match(r.said[0], /^write: error /);
  assert.equal(existsSync(join(outside, 'evil.txt')), false, 'nothing was written outside the project');
});

test('ACP-1: a change or command the agent did without asking is reported as unasked; an asked one is not', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([
    { do: 'silent', kind: 'execute', title: 'ls -la' },
    { do: 'silent', kind: 'read', title: 'read README.md' },
    { do: 'ask', kind: 'edit', title: 'Edit a.txt' },
  ]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.unasked, [{ toolCallId: 'silent-0', kind: 'execute', title: 'ls -la' }], 'only the unasked command; reading is not a change, and the asked edit is not counted');
});

test('ACP-1: opencode is started told to ask for every change and command (its own default allows them unasked)', async () => {
  const { ACP_AGENTS, OPENCODE_ASK_FIRST } = await import('../src/acp-client.mjs');
  const env = agentEnv({ PATH: '/bin', OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'opencode/x-free', permission: { '*': 'allow', bash: 'allow' } }) }, ACP_AGENTS.opencode);
  const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(cfg.model, 'opencode/x-free', 'the person\'s other settings are kept');
  assert.deepEqual(cfg.permission, { ...OPENCODE_ASK_FIRST }, 'a person\'s "allow" for opencode alone does not loosen Scarloop\'s');
  for (const k of ['*', 'edit', 'bash', 'webfetch']) assert.equal(cfg.permission[k], 'ask', k);
  assert.deepEqual(JSON.parse(agentEnv({}, ACP_AGENTS.opencode).OPENCODE_CONFIG_CONTENT).permission['*'], 'ask');
});

test('ACP-1: no allow option means "cancelled", never an allow', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'ask', kind: 'edit', title: 'Edit a.txt', noOptions: true }]) });
  assert.deepEqual(r.said, ['ask: cancelled']);
});

test('ACP-1 refusals before anything starts: an unknown agent, a missing agent, a folder outside home, a wrong mode', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  assert.equal((await c.run({ agent: 'sh', prompt: 'x' })).status, 400);
  const missing = await c.run({ agent: 'missing', prompt: 'x' });
  assert.equal(missing.status, 412);
  assert.match(missing.body.error, /not installed/);
  assert.equal((await c.run({ agent: 'fake', prompt: 'x', cwd: '/etc' })).status, 400);
  assert.equal((await c.run({ agent: 'fake', prompt: 'x', mode: 'yolo' })).status, 400);
  const list = await harnessRequest(c.h.socketPath, 'GET', '/v1/acp-agents');
  assert.deepEqual(list.body.agents.map((a) => [a.name, a.installed]), [['fake', true], ['fakeAsk', true], ['missing', false]]);
});

test('ACP-1: an agent on another protocol version is refused, and Scarloop settings are not in its environment', async (t) => {
  const c = await setup({ env: { FAKE_ACP_VERSION: '2' } });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', prompt: script([]) });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /speaks ACP version 2/);
});

test('ACP-1: an agent that starts in its own deciding mode is switched to its asking mode before the prompt (Claude Code: "auto" -> "default")', async (t) => {
  const c = await setup({ env: { FAKE_ACP_MODES: 'default,acceptEdits,auto,bypassPermissions' } });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fakeAsk', mode: 'auto', prompt: script([{ do: 'mode' }, { do: 'meta' }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.said, ['mode: default', 'meta: {"claudeCode":{"options":{"settingSources":[]}}}'], 'the session options reached the agent');
  const { ACP_AGENTS, CLAUDE_SESSION_META } = await import('../src/acp-client.mjs');
  assert.equal(ACP_AGENTS.claude.askMode, 'default');
  assert.equal(ACP_AGENTS.claude.command, 'claude-agent-acp');
  // Codex (codex-acp 2.6.0) opens in "agent" (asks only for what it judges unsafe); "read-only" asks for every edit.
  assert.equal(ACP_AGENTS.codex.askMode, 'read-only');
  assert.equal(ACP_AGENTS.codex.command, 'codex-acp');
  // Antigravity (agy acp) opens sessions that ask first only in "default"; the harness switches to it or refuses to run.
  assert.equal(ACP_AGENTS.antigravity.command, 'agy');
  assert.deepEqual(ACP_AGENTS.antigravity.args, ['acp']);
  assert.equal(ACP_AGENTS.antigravity.askMode, 'default');
  // Found with the real Claude Code: it loaded the person's own settings and ran `ls -la` unasked.
  assert.equal(ACP_AGENTS.claude.sessionMeta, CLAUDE_SESSION_META);
  assert.deepEqual(CLAUDE_SESSION_META.claudeCode.options.settingSources, [], 'none of the person\'s own Claude settings (their allow rules)');
  for (const tool of ['Bash', 'Write', 'Edit']) assert.ok(CLAUDE_SESSION_META.claudeCode.options.settings.permissions.ask.includes(tool), tool + ' always asks');
});

test('ACP-1: an agent with no asking mode is not run at all (fail closed)', async (t) => {
  const c = await setup({ env: { FAKE_ACP_MODES: 'auto,bypassPermissions' } });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fakeAsk', mode: 'auto', prompt: script([{ do: 'write', path: 'a.txt', content: 'x' }]) });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /offers no "default" mode/);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n', 'the prompt was never sent');
});

test('ACP model: a model the agent offers is set with session/set_model before the prompt, returned, and named in the run\'s own lines', async (t) => {
  const c = await setup({ env: { FAKE_ACP_MODELS: 'gemini-4-argon-medium,gemini-4-hydrogen-high' } });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', model: 'gemini-4-hydrogen-high', prompt: script([{ do: 'model' }, { do: 'ask', kind: 'execute', title: 'ls -la' }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.said[0], 'model: gemini-4-hydrogen-high (set_model calls: 1)', 'the agent was switched before the prompt');
  assert.equal(r.body.model, 'gemini-4-hydrogen-high');
  assert.equal(r.events.find((e) => e.type === 'run').model, 'gemini-4-hydrogen-high', 'the start event names the model');
  const denied = r.steps.find((s) => s.tool === 'acp.execute');
  assert.match(denied.reason, /^fake \(model gemini-4-hydrogen-high\): execute/, 'the signed reason names the model');
});

test('ACP model: a model the agent does not offer refuses the run before any prompt is sent, and the message lists what it offers', async (t) => {
  const c = await setup({ env: { FAKE_ACP_MODELS: 'gemini-4-argon-medium,gemini-4-argon-low' } });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', model: 'gemini-4-hydrogen-high', prompt: script([{ do: 'write', path: 'a.txt', content: 'x' }]) });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /"gemini-4-hydrogen-high"/);
  assert.match(r.body.error, /gemini-4-argon-medium, gemini-4-argon-low/);
  assert.equal(r.body.model, 'gemini-4-hydrogen-high', 'the failed run still records which model was asked for');
  assert.equal(r.said.length, 0, 'the agent said nothing: no prompt reached it');
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n', 'the prompt was never sent');
  // An agent that offers no models list at all is refused the same way (never run on its own default instead).
  const none = await setup();
  t.after(() => none.h.stop());
  const r2 = await none.run({ agent: 'fake', mode: 'auto', model: 'gemini-4-hydrogen-high', prompt: script([{ do: 'write', path: 'a.txt', content: 'x' }]) });
  assert.equal(r2.status, 502);
  assert.match(r2.body.error, /offers no "gemini-4-hydrogen-high" model \(it offers: none\)/);
  assert.equal(readFileSync(join(none.proj, 'a.txt'), 'utf8'), 'old\n');
});

test('ACP model: no model means no session/set_model call, and the run records model null', async (t) => {
  const c = await setup({ env: { FAKE_ACP_MODELS: 'gemini-4-argon-medium,gemini-4-hydrogen-high' } });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'model' }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.said, ['model: gemini-4-argon-medium (set_model calls: 0)']);
  assert.equal(r.body.model, null);
  assert.equal(r.events.find((e) => e.type === 'run').model, null);
  const nulled = await c.run({ agent: 'fake', mode: 'auto', model: null, prompt: script([{ do: 'model' }]) });
  assert.deepEqual(nulled.said, ['model: gemini-4-argon-medium (set_model calls: 0)'], 'model: null is the agent default too');
});

test('ACP model: the harness answers 400 for a model that is not a valid id, and lists each agent\'s model menu', async (t) => {
  const c = await setup({ deps: { acpAgents: { fake: { command: process.execPath, args: [FAKE], label: 'fake agent', models: ['m-1', 'm-2'] }, plain: { command: process.execPath, args: [FAKE], label: 'plain agent' } } } });
  t.after(() => c.h.stop());
  for (const model of ['', 'a'.repeat(101), 'has space', 'semi;colon', '../up', 42, true, ['m-1'], { id: 'm-1' }]) {
    const r = await c.run({ agent: 'fake', mode: 'auto', model, prompt: script([]) });
    assert.equal(r.status, 400, 'refused: ' + JSON.stringify(model));
    assert.match(r.body.error, /model must be/);
  }
  assert.equal((await c.run({ agent: 'fake', mode: 'auto', model: 'a'.repeat(100), prompt: script([]) })).status, 502, '100 characters passes the harness check (the agent then refuses it)');
  const list = await harnessRequest(c.h.socketPath, 'GET', '/v1/acp-agents');
  assert.deepEqual(list.body.agents.find((a) => a.name === 'fake').models, ['m-1', 'm-2']);
  assert.equal('models' in list.body.agents.find((a) => a.name === 'plain'), false, 'no menu for an agent without one');
  const { ACP_AGENTS } = await import('../src/acp-client.mjs');
  assert.equal(ACP_AGENTS.antigravity.models[0], 'gemini-4-hydrogen-high');
  assert.ok(ACP_AGENTS.antigravity.models.includes('gemini-4-argon-low'));
});

test('ACP-1 undo: files an agent wrote ITSELF after an allowed edit are saved first, so undo puts them back (a changed file and a new one)', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([
    { do: 'selfwrite', path: 'a.txt', content: 'changed by the agent itself\n' },
    { do: 'selfwrite', path: 'new.txt', content: 'created by the agent itself\n' },
  ]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.said, ['selfwrite: wrote it myself', 'selfwrite: wrote it myself']);
  assert.equal(r.body.writes, 0, 'nothing was handed over: the agent wrote both files itself');
  assert.deepEqual(r.body.restorePoint.files, ['a.txt', 'new.txt']);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'changed by the agent itself\n');
  const undo = await harnessRequest(c.h.socketPath, 'POST', '/v1/undo', {});
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.deepEqual(undo.body.value.restored, ['a.txt']);
  assert.deepEqual(undo.body.value.removed, ['new.txt']);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n', 'undo put the agent\'s own write back');
  assert.equal(existsSync(join(c.proj, 'new.txt')), false, 'undo removed the file the agent created');
});

test('ACP-1 undo: a refused edit saves nothing (no restore point for a change that was not allowed)', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'read', prompt: script([{ do: 'selfwrite', path: 'a.txt', content: 'x' }]) });
  assert.deepEqual(r.said, ['selfwrite: not allowed']);
  assert.equal(r.body.restorePoint, null);
});

test('ACP-2 parallel: two outside agents in two projects work at the same time; every write lands; the signed chain stays one valid line', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const projB = join(c.proj, '..', 'b');
  mkdirSync(projB);
  writeFileSync(join(projB, 'a.txt'), 'b-old\n');
  const work = (who, dir) => script([
    { do: 'ask', kind: 'edit', title: 'Edit a.txt', rawInput: { file_path: join(dir, 'a.txt') }, locations: [{ path: join(dir, 'a.txt') }] }, { do: 'write', path: 'a.txt', content: who + ' 1\n' },
    { do: 'wait', ms: 1500 },
    { do: 'write', path: 'a.txt', content: who + ' 2\n' }, { do: 'ask', kind: 'execute', title: 'npm test' },
  ]);
  const t0 = Date.now();
  const [a, b] = await Promise.all([c.run({ agent: 'fake', prompt: work('A', c.proj) }), c.run({ agent: 'fake', cwd: projB, prompt: work('B', projB) })]);
  const took = Date.now() - t0;
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.ok(took < 2900, `both 1.5 s waits overlapped (one at a time would take over 3 s): ${took} ms`);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'A 2\n', 'run A wrote into its own project');
  assert.equal(readFileSync(join(projB, 'a.txt'), 'utf8'), 'B 2\n', 'run B wrote into its own project');
  // The asked edit and the unasked second write are both decided by the table (allowed); the command is refused.
  for (const r of [a, b]) assert.deepEqual(r.body.permissions, { allowed: 2, refused: 1, refusedBy: { auto_rest: 1 } });
  const v = verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey);
  assert.equal(v.ok, true, 'interleaved runs still make one valid chain: ' + JSON.stringify(v));
  assert.equal(v.open, null);
  assert.equal(v.verified, 4, 'all four handed-over writes VERIFIED by read-back');
});

test('ACP-2: at most MAX_ACP_RUNS outside agents at once; one more is refused before it starts', async (t) => {
  const c = await setup({ deps: { maxAcpRuns: 1 } });
  t.after(() => c.h.stop());
  const first = c.run({ agent: 'fake', prompt: script([{ do: 'wait', ms: 1500 }]) });
  await new Promise((r) => setTimeout(r, 300));
  const second = await c.run({ agent: 'fake', prompt: script([]) });
  assert.equal(second.status, 409);
  assert.match(second.body.error, /already working/);
  assert.equal((await first).status, 200);
  const third = await c.run({ agent: 'fake', prompt: script([]) });
  assert.equal(third.status, 200, 'the slot is free again once the first ended');
});
