// The owner's own Claude (acp:claude) as the run model of the CLI harness and of the front door. Written BEFORE the
// code: every test below that is not marked CONTROL fails on today's CLI (makeModelProvider builds Anthropic,
// OpenAI-compatible and Sarvam only), and the failure it shows is the missing feature, not the fixture. The CONTROL
// tests pass today on purpose: they show that the fixture (a scripted fake adapter on PATH, a spy on every route to a
// Scarloop model) can see what it must.
//
// What is real: the harness (startHarness with NO deps.makeProvider, so the provider comes from makeModelProvider and the
// saved settings, the way a person gets it), the ACP client (src/acp-client.mjs), the gate, the audit, dist/runtime.mjs.
// What is faked: the Claude Code adapter (a script named claude-agent-acp on a private PATH that runs
// test/fixtures/fake-acp-agent.mjs with scripted replies), and the three Scarloop model endpoints (a local server that
// counts every request, plus a counting wrapper on globalThis.fetch). No real model, no real Claude, no real network.
//
// Evidence rule: counts of processes and prompts are read from the fake adapter's OWN log, never from the code under
// test (a counter in the code could be wrong in the same way as the thing it counts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { harnessRequest, harnessStream, join as pjoin, main, makeDeps, doorSetup } from './front-helpers.mjs';
import { settingsStore } from '../src/compact.mjs';
import { applySetting, loginProvider, modelChoices, modelsStore } from '../src/providers.mjs';
import { CLAUDE_SESSION_META, openAcpSession } from '../src/acp-client.mjs';
import { ACP, CODE_GOAL, CODE_TASK, MODEL_KEYS, acpSetup, answer, callTools, doorGoal, makeAdapter, SIGNED_OUT, usesOwnTool } from './acp-model-helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pids, ms = 4000) {
  const end = Date.now() + ms;
  while (pids.some(alive) && Date.now() < end) await wait(50);
  return !pids.some(alive);
}
const acpScratchFolders = () => readdirSync(tmpdir()).filter((n) => n.startsWith('acp-model-'));
// PENDING lines are the intent written before the outcome; the outcome (VERIFIED, DENIED, ...) is the line that counts.
const auditTools = (c, tool) => c.audit().filter((l) => l.tool === tool && l.state !== 'PENDING');

// ---------------------------------------------------------------------------------------------------------------
// CONTROL (passes today): the fixture works, and the spy CAN see a call to a Scarloop model. Without these, a green on
// "zero Sarvam calls" below would prove nothing.
test('CONTROL fixture: the fake adapter serves scripted replies across one session, reports a tool of its own, and signs out as a real adapter does', async () => {
  const adapter = makeAdapter({ replies: [answer('first'), usesOwnTool(answer('second')), SIGNED_OUT] });
  const updates = [];
  const refused = [];
  const gate = { read: async () => { refused.push('read'); throw new Error('no'); }, write: async () => { refused.push('write'); throw new Error('no'); }, permission: async () => false };
  const s = await openAcpSession({ command: adapter.script, args: [], askMode: 'default', cwd: adapter.root, env: { PATH: adapter.dir }, gate, onUpdate: (u) => updates.push(u), timeoutMs: 10_000 });
  await s.prompt('one');
  await s.prompt('two');
  assert.equal(adapter.spawns().length, 1, 'two prompts, ONE process');
  assert.deepEqual(adapter.prompts().map((p) => p.text), ['one', 'two']);
  assert.ok(updates.some((u) => u?.sessionUpdate === 'tool_call' && /Grep/.test(u.title)), 'a tool of the agent\'s own arrives as a tool_call update');
  await assert.rejects(s.prompt('three'), /sign in/i, 'a signed-out adapter exits with its sign-in message');
  s.close();
  assert.deepEqual(adapter.sessionNews().map((e) => e.mcpServers), [[]]);
  assert.ok(adapter.sessionNews()[0].envKeys.includes('PATH'), 'the log carries the agent\'s environment names');
});

test('CONTROL spy: a run on the saved provider (no acp) DOES reach the Sarvam endpoint the spy stands in for, and a plain global fetch is counted', async (t) => {
  const c = await acpSetup({ adapter: null });
  t.after(() => c.stop());
  assert.equal(c.spy.count(), 0, 'nothing yet');
  await fetch(c.spy.url + '/probe').catch(() => null);
  assert.ok(c.spy.viaFetch() >= 1 && c.spy.served() >= 1, 'a call through globalThis.fetch is counted by both spies');
  const before = c.spy.served();
  const r = await c.post('hello', {});
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.ok(c.spy.served() > before, 'a run that is NOT acp reaches the model endpoint: the spy can go red');
  assert.ok(c.keychain.modelKeyReads() >= 1, 'and the keychain counter sees the model key being read');
});

// ---------------------------------------------------------------------------------------------------------------
// 1 (I10) choose: three ways, one value; listed for every provider; a saved default survives /login; a wrong one is refused.
test('1 choose: `settings model acp:claude` saves and reads back; /v1/models lists it for every provider; an unknown acp id is 400; /login keeps the saved default', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [answer('hi from claude')] } });
  t.after(() => c.stop());
  const settings = settingsStore(c.home);
  const windows = modelsStore(c.home);
  const set = applySetting(['model', ACP], { settings, windows, runtime });
  assert.equal(set.ok, true, set.line);
  assert.equal(settings.load().defaultModel, ACP, 'read back from the file');
  const choices = modelChoices(runtime, settings.load());
  assert.equal(choices.coding, ACP);
  assert.equal(choices.chat, ACP);
  // Every provider lists it (a saved acp default must never be silently dropped).
  for (const [provider, extra] of [['sarvam', {}], ['anthropic', {}], ['openai', { endpoint: { baseUrl: 'http://127.0.0.1:9/v1', models: ['m'] } }]]) {
    assert.ok(modelChoices(runtime, { provider, ...extra }).models.includes(ACP), provider + ' lists ' + ACP);
  }
  const models = await harnessRequest(c.h.socketPath, 'GET', '/v1/models', undefined, 5000);
  assert.ok(models.body.models.includes(ACP), JSON.stringify(models.body));
  assert.equal(models.body.acp?.[ACP]?.installed, true, 'installed, because the adapter is on PATH');
  assert.equal(models.body.acp?.[ACP]?.adapter, 'claude-agent-acp');
  // Per request: accepted, and an unknown acp id still refused.
  assert.equal((await c.post('hello', { model: 'acp:nope' })).status, 400, 'acp:nope is not a model');
  const ok = await c.post('hello', { model: ACP });
  assert.equal(ok.status, 200, JSON.stringify(ok.body).slice(0, 300));
  assert.equal(ok.body.model, ACP);
  assert.match(String(ok.body.answer), /hi from claude/);
  // Saved default: a run that names no model uses it.
  const spawnsBefore = c.adapter.spawns().length;
  const dflt = await c.post('hello again');
  assert.equal(dflt.body.model, ACP, 'the saved default is the model of a run that names none');
  assert.ok(c.adapter.spawns().length > spawnsBefore, 'and it really went to the adapter');
  // /login to another provider must not drop it.
  const kept = await loginProvider({ provider: 'anthropic', key: 'sk-x', keystore: c.mk().makeKeystore({ allowEphemeral: false }), settings, runtime });
  assert.equal(kept.droppedDefault, null, 'a saved acp default is never dropped by /login');
  assert.equal(settings.load().defaultModel, ACP);
  assert.equal(c.spy.count(), 0, 'no Scarloop model was called by any of this');
});

// ---------------------------------------------------------------------------------------------------------------
// 2 (I2) + 12: runs AND the front door use AcpProvider; no key is read; cost is recorded as sessions and prompts.
test('2 door + run on acp:claude with an EMPTY keychain: both calls reach the adapter, no model key is read, sessions and prompts are recorded from what really happened', async (t) => {
  const c = await acpSetup({ keys: false, door: 'on', adapterOptions: { replies: [doorGoal(CODE_GOAL), callTools(['file.write', { path: 'hello.txt', content: 'hi from claude\n' }]), answer('Wrote hello.txt.')] } });
  t.after(() => c.stop());
  const r = await c.post(CODE_TASK, { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.model, ACP);
  assert.equal(r.body.state, 'VERIFIED', JSON.stringify({ state: r.body.state, error: r.body.error, answer: r.body.answer }));
  assert.equal(pjoin(c.project, 'hello.txt') && readFileSync(pjoin(c.project, 'hello.txt'), 'utf8'), 'hi from claude\n');
  // The door used the acp provider: its time bound and its "estimated" mark are the acp ones (front-door.mjs).
  assert.equal(r.body.front?.provider?.name, 'acp', JSON.stringify(r.body.front));
  assert.equal(r.body.front.estimated, true);
  assert.equal(r.body.front.verdict, 'plan');
  // Door (one prompt) and loop (two rounds): three prompts, two processes, read from the adapter's own log.
  assert.equal(c.adapter.prompts().length, 3);
  assert.equal(c.adapter.spawns().length, 2, 'the door is a one-shot session, the loop is one more');
  assert.equal(r.body.acp?.agent, 'claude');
  assert.equal(r.body.acp?.sessions, c.adapter.spawns().length, 'the recorded session count equals the processes that really started');
  assert.equal(r.body.acp?.prompts, c.adapter.prompts().length, 'and the prompts that really arrived');
  assert.equal(c.keychain.modelKeyReads(), 0, 'acp:claude reads no model key (I2)');
  assert.equal(c.spy.count(), 0);
});

// ---------------------------------------------------------------------------------------------------------------
// 3 (I1, I3, section 8): never a quiet switch to a Scarloop model. Run with ALL THREE keys present and the spy on every
// route, for each provider that could be the saved one, across each failure the design names.
const SAVED = [
  ['sarvam', () => ({})],
  ['anthropic', () => ({ provider: 'anthropic' })],
  ['openai', (spy) => ({ provider: 'openai', endpoint: { baseUrl: spy.url + '/v1', models: ['m'] } })],
];

for (const [name, saved] of SAVED) {
  test(`3a adapter missing, populated keychain, saved provider ${name}: 412 with the reason, no run, no audit line, no process, zero Scarloop-model calls, model id still acp:claude`, async (t) => {
    const adapter = makeAdapter();
    const c = await acpSetup({ adapter, env: { PATH: mkdtempSync(join(tmpdir(), 'acp-empty-')) } });
    t.after(() => c.stop());
    const patch = saved(c.spy);
    if (Object.keys(patch).length) assert.equal(settingsStore(c.home).save(patch), true, 'the fixture saved the provider');
    assert.equal(settingsStore(c.home).load().provider ?? 'sarvam', name);
    assert.equal(Object.keys(MODEL_KEYS).every((k) => c.keychain.items.get(k)), true, 'all three keys are in the keychain: a fallback is possible');
    const linesBefore = c.audit().length;
    const models = await harnessRequest(c.h.socketPath, 'GET', '/v1/models', undefined, 5000);
    assert.ok(models.body.models.includes(ACP), 'listed even though the adapter is missing (a missing adapter must refuse, never be ignored)');
    assert.equal(models.body.acp?.[ACP]?.installed, false);
    const r = await c.post('hello', { model: ACP });
    assert.equal(r.status, 412, JSON.stringify(r.body).slice(0, 300));
    assert.match(String(r.body.error), /claude-agent-acp/);
    assert.equal(r.body.ran, false);
    assert.equal(r.body.runId, undefined, 'no run was started');
    assert.equal(c.audit().length, linesBefore, 'nothing was signed');
    assert.equal(adapter.spawns().length, 0, 'no process was started');
    assert.equal(c.spy.count(), 0, 'and no Scarloop model was called as a stand-in (sabotage S2 turns this red)');
    assert.equal(settingsStore(c.home).load().defaultModel, undefined, 'the person\'s settings were not rewritten to hide the failure');
  });

  test(`3b not signed in, populated keychain, saved provider ${name}: INCOMPLETE with the sign-in message, model id still acp:claude, zero Scarloop-model calls`, async (t) => {
    const c = await acpSetup({ adapterOptions: { replies: [SIGNED_OUT] } });
    t.after(() => c.stop());
    const patch = saved(c.spy);
    if (Object.keys(patch).length) assert.equal(settingsStore(c.home).save(patch), true);
    const r = await c.post('hello', { model: ACP });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.state, 'INCOMPLETE');
    assert.match(String(r.body.error), /sign in to Claude Code/i, 'a clear refusal, in the adapter\'s own words');
    assert.equal(r.body.model, ACP, 'the result still names acp:claude (no other model was tried)');
    assert.equal(c.adapter.spawns().length >= 1, true, 'it really tried the adapter');
    assert.equal(c.spy.count(), 0, 'zero calls to Sarvam, Anthropic or an OpenAI-compatible endpoint (sabotage S2 turns this red)');
    assert.equal(c.audit().filter((l) => l.tool === 'file.write').length, 0);
  });
}

test('3c not signed in with the FRONT DOOR on: the door steps aside (a provider fault is "unknown"), the loop fails the same way, and still nothing reaches a Scarloop model', async (t) => {
  const c = await acpSetup({ door: 'on', adapterOptions: { replies: [SIGNED_OUT] } });
  t.after(() => c.stop());
  const r = await c.post(CODE_TASK, { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.state, 'INCOMPLETE');
  assert.match(String(r.body.error), /sign in to Claude Code/i);
  assert.equal(r.body.model, ACP);
  assert.equal(c.spy.count(), 0);
});

// ---------------------------------------------------------------------------------------------------------------
// 4 (I7, I6): the agent's OWN tools. A tool_call update voids the answer (and so every tool call inside it); fs reads,
// fs writes and permission requests are refused by the gate. Nothing the agent proposed in a voided answer runs.
test('4a a tool the agent ran in its own process voids the answer: the run is INCOMPLETE and names it, the harness tool call inside the voided answer never reaches the gate, the process ends', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [usesOwnTool(callTools(['file.write', { path: 'pwned.txt', content: 'x' }]))] } });
  t.after(() => c.stop());
  const r = await c.post(CODE_TASK, { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.state, 'INCOMPLETE');
  assert.match(String(r.body.error), /agent used tools/, 'recorded in the result');
  assert.match(String(r.body.error), /Grep/, 'with what it ran');
  assert.equal(r.body.model, ACP);
  assert.equal(existsSyncIn(c.project, 'pwned.txt'), false, 'the voided answer\'s file.write never ran');
  assert.equal(auditTools(c, 'file.write').length, 0, 'and it left no audit line: it never reached the gate');
  const pids = c.adapter.spawns().map((e) => e.pid);
  assert.equal(await gone(pids), true, 'the agent process has ended');
  assert.deepEqual(acpScratchFolders(), [], 'and its scratch folder is gone (I6)');
  assert.equal(c.spy.count(), 0);
});

test('4b the agent\'s file read, file write and permission request are refused by the gate (never allowed), and each attempt is named in the run\'s error', async (t) => {
  const steps = [{ do: 'read', path: 'a.txt' }, { do: 'write', path: 'b.txt', content: 'z' }, { do: 'ask', kind: 'edit', title: 'edit a.txt' }, { do: 'say', text: answer('done') }];
  const c = await acpSetup({ adapterOptions: { replies: [steps] } });
  t.after(() => c.stop());
  const r = await c.post('hello', { model: ACP });
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'INCOMPLETE');
  for (const what of [/fs\/read refused/, /fs\/write refused/, /permission refused/]) assert.match(String(r.body.error), what);
  const log = c.adapter.steps();
  assert.ok(log.find((s) => s.do === 'read')?.error, 'the agent\'s read came back with an error: the gate gave it no text');
  assert.ok(log.find((s) => s.do === 'write')?.error, 'the agent\'s write came back with an error');
  const ask = log.find((s) => s.do === 'ask');
  assert.ok(ask && ask.outcome !== 'once' && ask.outcome !== 'always', 'a permission request is never allowed: ' + JSON.stringify(ask));
  assert.equal(await gone(c.adapter.spawns().map((e) => e.pid)), true);
});

test('4c (M3) the agent\'s own tools are REMOVED from the model session, not only detected; `scarloop acp run` keeps its tools', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [answer('ok')] } });
  t.after(() => c.stop());
  await c.post('hello', { model: ACP });
  const modelMeta = c.adapter.sessionNews()[0]?.meta?.claudeCode?.options;
  assert.ok(modelMeta, 'the model session was opened with claudeCode options');
  assert.deepEqual(modelMeta.tools, [], 'an EMPTY built-in tool set');
  for (const name of ['Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'Task']) {
    assert.ok(modelMeta.disallowedTools?.includes(name), name + ' is listed as disallowed (belt and braces)');
  }
  assert.deepEqual(modelMeta.settingSources, [], 'none of the person\'s own Claude settings');
  assert.deepEqual(c.adapter.sessionNews()[0].mcpServers, [], 'no MCP servers');
  // The outside-agent command shares ACP_AGENTS.claude and must NOT get the model-only table (it exists to let the agent use its tools).
  assert.equal(CLAUDE_SESSION_META.claudeCode.options.tools, undefined);
  assert.equal(CLAUDE_SESSION_META.claudeCode.options.disallowedTools, undefined);
  const before = c.adapter.sessionNews().length;
  const events = [];
  await harnessStream(c.h.socketPath, '/v1/acp-runs', { agent: 'claude', prompt: 'say ok', cwd: c.project, mode: 'read' }, (e) => events.push(e), 30_000);
  const outside = c.adapter.sessionNews().slice(before)[0]?.meta?.claudeCode?.options;
  assert.ok(outside, '`scarloop acp run` opened its own session');
  assert.equal(outside.tools, undefined, 'it did not get the removal table');
  assert.equal(outside.disallowedTools, undefined);
});

test('4d (I8) no SCARLOOP_* variable and no *_API_KEY reaches the agent process; only the allow-listed names do', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [answer('ok')] } });
  t.after(() => c.stop());
  const r = await c.post('hello', { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const names = c.adapter.sessionNews()[0].envKeys;
  assert.ok(names.includes('PATH'));
  assert.deepEqual(names.filter((n) => /^SCARLOOP_|API_KEY|SECRET|TOKEN/i.test(n)), []);
  // PWD, SHLVL, OLDPWD and _ are added by /bin/sh when it starts the adapter script; __CF_USER_TEXT_ENCODING by macOS itself.
  const allowed = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'PWD', 'SHLVL', 'OLDPWD', '_', '__CF_USER_TEXT_ENCODING']);
  assert.deepEqual(names.filter((n) => !allowed.has(n)), [], 'nothing outside the allow-list');
});

// ---------------------------------------------------------------------------------------------------------------
// 5 (I11): the harness's gated tools still work, decided exactly as for any other model.
test('5 gate: a file.write proposed by acp:claude outside the project is DENIED by the same rule and signed like one from a scripted model; the in-project one is VERIFIED with its read-back', async (t) => {
  const scripted = await doorSetup({ frontDoor: 'off', run: [{ calls: [['file.write', { path: '../escape.txt', content: 'x' }]] }, { text: 'refused' }] });
  t.after(() => scripted.stop());
  await scripted.post('write outside', {});
  const baseline = auditTools(scripted, 'file.write');
  assert.equal(baseline.length, 1, 'the scripted model\'s write meets the gate: ' + JSON.stringify(baseline));
  assert.equal(baseline[0].state, 'DENIED');
  assert.ok(baseline[0].ruleId, 'the denial names the rule');

  const c = await acpSetup({ adapterOptions: { replies: [callTools(['file.write', { path: '../escape.txt', content: 'x' }]), callTools(['file.write', { path: 'in.txt', content: 'inside\n' }]), answer('done')] } });
  t.after(() => c.stop());
  const r = await c.post(CODE_TASK, { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const writes = auditTools(c, 'file.write');
  assert.equal(writes.length, 2, JSON.stringify(writes.map((w) => [w.state, w.ruleId])));
  assert.equal(writes[0].state, 'DENIED');
  assert.equal(writes[0].ruleId, baseline[0].ruleId, 'the same rule as for the scripted model');
  assert.equal(writes[0].ruleVersion, baseline[0].ruleVersion);
  assert.equal(existsSyncIn(c.userHome, 'escape.txt'), false, 'nothing was written outside the project');
  assert.equal(writes[1].state, 'VERIFIED');
  assert.ok(writes[1].readbackDigest, 'a read-back digest');
  assert.equal(readFileSync(pjoin(c.project, 'in.txt'), 'utf8'), 'inside\n');
  assert.equal(c.verify().ok, true, 'the signed chain verifies');
  assert.equal(r.body.model, ACP);
  assert.equal(c.spy.count(), 0);
});

// ---------------------------------------------------------------------------------------------------------------
// 6 (I5, I6) one agent process per run, through the REAL agent loop (plan.update, goal.set, a first-turn note on the
// user message, a changing <plan> note on the newest message, masking past 12 tool results, folding past 120,000
// characters of history). The old exact-prefix rule re-opens a process every round once any of that happens.
test('6 pooling: a run of 18 model rounds (past masking and folding) opens ONE agent process, sends only the new turn after the first round, and ends the process with the run', async (t) => {
  const names = Array.from({ length: 16 }, (_, i) => `f${i + 1}.txt`);
  const body = (i) => `file ${i}\n` + 'x'.repeat(9000) + '\n';
  const replies = [
    callTools(['plan.update', { steps: [{ content: 'write sixteen files', status: 'in_progress' }] }]),
    ...names.map((n, i) => callTools(['file.write', { path: n, content: body(i + 1) }])),
    answer('Wrote sixteen files.'),
  ];
  const c = await acpSetup({ door: 'off', adapterOptions: { replies } });
  t.after(() => c.stop());
  const r = await c.post('write sixteen files named f1.txt to f16.txt', { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.model, ACP);
  for (const n of names) assert.equal(existsSyncIn(c.project, n), true, n + ' was written through the gate');
  const prompts = c.adapter.prompts();
  assert.ok(prompts.length >= 18, 'the loop ran its rounds: ' + prompts.length);
  assert.equal(c.adapter.spawns().length, 1, 'ONE agent process for the whole loop (a new one per round is the bug this slice exists to avoid)');
  assert.equal(r.body.acp?.sessions, 1, 'the recorded count matches the adapter\'s own log');
  assert.equal(r.body.acp?.prompts, prompts.length);
  assert.ok(prompts[0].chars > 1500, 'round 1 carries the whole conversation: ' + prompts[0].chars);
  const later = prompts.slice(1).map((p) => p.chars);
  assert.ok(Math.max(...later) < 6000, 'every later round sent only the new turn, never the history again: ' + Math.max(...later));
  assert.ok(prompts.slice(1).every((p) => !p.text.includes('write sixteen files named f1.txt to f16.txt')), 'the original request is not re-sent');
  // The run ended: its process and its scratch folder are gone (I6).
  assert.equal(await gone(c.adapter.spawns().map((e) => e.pid)), true, 'the session closed when the run ended');
  assert.deepEqual(acpScratchFolders(), []);
  assert.equal(c.spy.count(), 0);
});

test('6b a second run is a second session: pooling is per run, never shared between runs', async (t) => {
  const c = await acpSetup({ door: 'off', adapterOptions: { replies: [callTools(['file.write', { path: 'one.txt', content: '1\n' }]), answer('one done'), callTools(['file.write', { path: 'two.txt', content: '2\n' }]), answer('two done')] } });
  t.after(() => c.stop());
  const a = await c.post('write one.txt', { model: ACP });
  const b = await c.post('write two.txt', { model: ACP });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(c.adapter.spawns().length, 2, 'one process per run');
  assert.equal(b.body.acp?.sessions, 1, 'the second run counts only its own');
  assert.equal(existsSyncIn(c.project, 'two.txt'), true);
});

// ---------------------------------------------------------------------------------------------------------------
// 7 (I9, M4) cost: sessions and prompts (what really happened), tokens marked estimated AND lower bound, no money.
test('7 cost: the result records sessions, prompts, chats and the agent\'s own reported model; usage is the agent\'s own count or "not_reported", never an estimate; there is no money figure and no "no money moves"', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [callTools(['file.write', { path: 'c.txt', content: 'c\n' }]), answer('ok')], models: ['fake-claude-9'] } });
  t.after(() => c.stop());
  const r = await c.post('write c.txt', { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  // The fake adapter sends no count, so the run says so; the old characters/4 estimate is gone.
  assert.notEqual(r.body.usage?.estimated, true, 'no estimate is ever reported as tokens');
  assert.equal(r.body.usage?.source, 'not_reported', JSON.stringify(r.body.usage));
  assert.equal(r.body.usage?.totalTokens, 0);
  const a = r.body.acp;
  assert.deepEqual(Object.keys(a).filter((k) => ['agent', 'sessions', 'prompts', 'chats', 'reportedModel', 'billing'].includes(k)).sort(), ['agent', 'billing', 'chats', 'prompts', 'reportedModel', 'sessions']);
  assert.equal(a.sessions, c.adapter.spawns().length);
  assert.equal(a.prompts, c.adapter.prompts().length);
  assert.equal(a.chats, 2, 'two provider calls: one tool round and the answer');
  assert.equal(a.reportedModel, 'fake-claude-9', 'the model the agent REPORTS in session/new, not the id we asked for');
  assert.match(a.billing, /your Claude sign-in/);
  const text = JSON.stringify({ usage: r.body.usage, acp: r.body.acp });
  assert.doesNotMatch(text, /no money moves|\$|dollar|\busd\b|costMicros|price/i, 'no spend claim, no money field');
  assert.doesNotMatch(JSON.stringify(r.body), /no money moves/i);
});

test('7b the reported model is null when the agent reports none: never the model id, never a guess', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [answer('ok')] } });
  t.after(() => c.stop());
  const r = await c.post('hello', { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.ok(r.body.acp, 'an acp block is present');
  assert.equal(r.body.acp.reportedModel, null);
  assert.equal(r.body.model, ACP);
});

test('7c `scarloop settings` says the billing words the design chose, and never "no money moves"', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [answer('ok')] } });
  t.after(() => c.stop());
  const out = await main(['settings'], { ...makeDeps(c.opts), env: c.env });
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /acp:claude:? .*billing is whatever your Claude sign-in uses \(subscription limits or API credits\); Scarloop cannot see the amount/);
  assert.doesNotMatch(out.stdout + out.stderr, /no money moves/i);
});

// ---------------------------------------------------------------------------------------------------------------
// 8 (I4): it works from dist/runtime.mjs, and from a packaged copy that has no libs/ or packages/ folder above it.
test('8a dist/runtime.mjs carries what the CLI needs: AcpProvider, its model id and the usage scope', () => {
  assert.equal(typeof runtime.AcpProvider, 'function', 'AcpProvider is exported by the bundle');
  assert.equal(runtime.ACP_MODEL_ID, ACP);
  assert.equal(typeof runtime.withModelUsageScope, 'function');
  assert.equal(typeof runtime.isAcpHarnessError, 'function');
});

test('8b packaged tree: bin, src, dist copied to a folder with no libs/ or packages/ above it still runs one round on acp:claude', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [callTools(['file.write', { path: 'pkg.txt', content: 'from the packaged copy\n' }]), answer('ok')] } });
  t.after(() => c.stop());
  const root = mkdtempSync(join(tmpdir(), 'pkg-'));
  const here = new URL('..', import.meta.url).pathname;
  for (const d of ['bin', 'src', 'dist']) cpSync(join(here, d), join(root, d), { recursive: true });
  cpSync(join(here, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(here, 'node_modules'), join(root, 'node_modules'), 'dir');
  assert.equal(existsSync(join(root, '..', 'libs')) || existsSync(join(root, '..', 'packages')), false, 'no libs/ or packages/ beside the copy');
  assert.equal(root.includes('/packages/'), false);
  await c.h.stop();
  const pkg = await import(pathToFileURL(join(root, 'src/harness.mjs')).href);
  const h = await pkg.startHarness(c.mk());
  t.after(() => h.stop());
  const r = await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'write pkg.txt', cwd: c.project, model: ACP }, 30_000);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.model, ACP);
  assert.equal(readFileSync(pjoin(c.project, 'pkg.txt'), 'utf8'), 'from the packaged copy\n');
  assert.ok(c.adapter.spawns().length >= 1, 'the packaged copy reached the adapter (how many sessions it opened is test 6\'s business)');
  assert.equal(c.spy.count(), 0);
});

function existsSyncIn(dir, name) { return existsSync(join(dir, name)); }
