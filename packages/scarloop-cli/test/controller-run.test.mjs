// The controller as a harness run type on a desktop.
//
//   The done-when, through the real harness route and the real gateway, the real press wrapper and the real agent-desktop adapter
//   (a Calculator behind a fake `agent-desktop mcp`), and the person's own agent over ACP (a fake adapter whose spawn log is the
//   independent count of model calls): "add 12 and 30" finishes; the model was asked ONCE (T7); every acting step was chosen by
//   C3; the session the model ran in had its own tools removed; each press asked the person; each press was read back.
//   The lift of the driver-only check (H:1743) belongs to the controller run type alone: agentRun with the same options still
//   throws DESKTOP_RUN_NOT_DRIVEN.
//
// No real screen, no real Claude, no network. Nothing here opens an app.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { createWatcherHolder } from '../src/desktop-watcher.mjs';
import { controllerGuardOpts, controllerModel, controllerProviderCheck, desktopRunRefused, markModelOnly } from '../src/controller-run.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { makeAdapter } from './acp-model-helpers.mjs';
// @ts-ignore plain ESM eval modules
import { readJsonl } from '../../../evals/a68/s0/core.mjs';

const runtime = await import('../dist/runtime.mjs');
const FAKE_CALC = fileURLToPath(new URL('./fixtures/fake-calculator-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BIN = Object.freeze({ binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64) });
const WORDS = 'Use Calculator to add 12 and 30.';
const KEYS_USED = ['1', '2', 'Add', '3', '0', 'Equals'];
const steps = (names) => names.map((name) => ({ verb: 'press', role: 'button', name, slot: null }));
const PLAN = JSON.stringify({ steps: [{ verb: 'open', role: 'application', name: 'Calculator', slot: null }, ...steps(KEYS_USED)] }); // with no tools offered the agent is asked for plain text, so the reply is the plan itself

function fakeOs({ dead = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-a68s2-fake-'));
  const logPath = join(dir, 'log.jsonl');
  writeFileSync(logPath, '');
  const stats = { made: 0 };
  const clientFor = () => {
    stats.made += 1;
    return new runtime.AgentDesktopClient({ command: process.execPath, prefixArgs: [FAKE_CALC], env: { ...process.env, AGENT_DESKTOP_FAKE_LOG: logPath, AGENT_DESKTOP_FAKE_DEAD: dead }, timeoutMs: 5000 });
  };
  const log = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const calls = (name) => log().filter((m) => m.method === 'tools/call' && m.params?.name === name);
  return { clientFor, calls, stats };
}

async function signedIn() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'qv-a68s2-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 204 }],
  ]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  return { home, proj, opts };
}

/** A real harness, a Calculator behind the fake MCP, the person's answers scripted, the model the fake adapter's Claude. */
async function boot({ yes = true, dead = '', replies = [PLAN], tapDir = null, keys = KEYS_USED } = {}) {
  const s = await signedIn();
  const adapter = makeAdapter({ replies, models: ['default', 'sonnet'] });
  const os = fakeOs({ dead });
  const asks = [];
  const w = createWatcherHolder({ now: () => 1_000_000 });
  const baseEnv = { ...process.env, PATH: adapter.dir, ...(tapDir ? { SCARLOOP_A68_TAP: tapDir } : {}) };
  delete baseEnv.SCARLOOP_TRACE_FILE;
  const deps = {
    ...makeDeps({ ...s.opts, makeProvider: undefined }),
    desktopWatcher: w, desktopFindBinary: () => ({ ...BIN }), desktopRunSeam: true, platform: 'darwin',
    desktopBinaryHooks: { exists: () => true }, desktopCheckBinary: (c) => ({ binPath: c.binPath, binSha256: c.binSha256 }),
    desktopVersionProbe: async () => '1.2.0', desktopPermissions: async () => ({ accessibility: 'granted' }),
    desktopClient: os.clientFor, env: baseEnv,
    desktopPersonAsk: async (view) => { asks.push(view); return yes; },
  };
  const h = await startHarness(deps);
  const { secret } = w.register();
  const post = (path, body) => harnessRequest(h.socketPath, 'POST', path, body, 60_000);
  const en = await post('/v1/desktop/config', { op: 'enable', consented: true, workspaceId: WS, watcherSecret: secret });
  assert.equal(en.status, 200, JSON.stringify(en.body));
  for (const element of keys) {
    const al = await post('/v1/desktop/rules', { op: 'allow', app: 'Calculator', element, watcherSecret: secret });
    assert.equal(al.status, 200, JSON.stringify(al.body));
  }
  const run = (body = {}) => post('/v1/controller/run', { words: WORDS, app: 'Calculator', done: '42', ...body });
  return { h, run, os, adapter, asks, s, post };
}

test('desktopRunRefused: kind agent is today\'s check exactly; kind controller is the lift and only the lift', () => {
  const driven = { desktop: true, driven: true, provider: { name: 'driver' }, desktopGateway: {} };
  const model = { desktop: true, driven: false, modelOnly: true, desktopGateway: {} };
  // today's path: only a driven run whose model is the outside driver
  assert.equal(desktopRunRefused(driven, 'agent'), false);
  assert.equal(desktopRunRefused({ ...driven, provider: { name: 'acp:claude' } }, 'agent'), true);
  assert.equal(desktopRunRefused({ ...driven, driven: false }, 'agent'), true);
  assert.equal(desktopRunRefused({ ...driven, desktopGateway: null }, 'agent'), true);
  // nothing a caller passes lifts it on the agent kind: not the model-only flag, not a controller flag
  assert.equal(desktopRunRefused(model, 'agent'), true);
  assert.equal(desktopRunRefused({ ...model, controller: true }, 'agent'), true);
  // the controller kind: a model-only provider, no driver, the run's own gateway
  assert.equal(desktopRunRefused(model, 'controller'), false);
  assert.equal(desktopRunRefused({ ...model, modelOnly: false }, 'controller'), true);
  assert.equal(desktopRunRefused({ ...model, driven: true }, 'controller'), true);
  assert.equal(desktopRunRefused({ ...model, desktopGateway: null }, 'controller'), true);
  assert.equal(desktopRunRefused({ ...model, desktop: 'yes' }, 'controller'), true);
  // a run that asks for no desktop is never this check's business
  assert.equal(desktopRunRefused({}, 'agent'), false);
  assert.equal(desktopRunRefused({ desktop: false }, 'controller'), false);
});

test('controllerModel: the person\'s own agent with a model-only meta, else not_built in words', () => {
  assert.deepEqual(controllerModel(), { ok: true, id: 'acp:claude', agentModel: 'sonnet', family: 'claude', modelOnly: true });
  assert.deepEqual(controllerModel('acp:claude:opus'), { ok: true, id: 'acp:claude', agentModel: 'opus', family: 'claude', modelOnly: true });
  for (const pin of ['acp:codex:gpt-5', 'acp:antigravity:gemini', 'garbage', 'acp:claude', '', 'acp:scarloop:x']) {
    const r = controllerModel(pin);
    assert.equal(r.ok, false, pin);
    assert.equal(r.word, 'not_built');
    assert.ok(r.words.length > 20, 'refused in words');
  }
  assert.match(controllerModel('acp:codex:gpt-5').words, /no model-only session/);
});

test('review 1 minor 1: modelOnly comes from the agent\'s own model-only table, and the guard reads that value, never a literal', () => {
  // an agent with the meta is marked; one without is not, whatever a caller passes
  const claude = markModelOnly({ name: 'acp:claude' }, controllerModel('acp:claude:sonnet'));
  assert.equal(claude.modelOnly, true);
  assert.equal(desktopRunRefused(controllerGuardOpts(claude, {}), 'controller'), false);
  assert.equal(controllerProviderCheck(claude).ok, true);
  const codex = markModelOnly({ name: 'acp:codex', modelOnly: true }, controllerModel('acp:codex:gpt-5'));
  assert.equal(codex.modelOnly, false, 'a refused pick overwrites a caller\'s modelOnly:true');
  assert.equal(desktopRunRefused(controllerGuardOpts(codex, {}), 'controller'), true);
  const refused = controllerProviderCheck(codex);
  assert.equal(refused.ok, false);
  assert.equal(refused.word, 'not_built');
  assert.match(refused.words, /model-only/);
  // a provider nobody marked is refused even when the caller says modelOnly:true on it
  const unmarked = { name: 'acp:claude', modelOnly: 'true' };
  assert.equal(controllerProviderCheck(unmarked).word, 'not_built');
  assert.equal(desktopRunRefused(controllerGuardOpts(unmarked, {}), 'controller'), true);
  assert.equal(controllerModel('acp:codex:gpt-5').modelOnly, undefined);
});

test('review 1 minor 1: a request that says modelOnly:true on an agent without the meta is still not_built', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  const r = await b.run({ model: 'acp:codex:gpt-5', modelOnly: true });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'not_built');
  assert.equal(b.os.stats.made, 0);
});

test('review 1 / 3.3a: "add 12 and 30" with NO done condition from the caller: the model\'s goal and a plan that spells 12 and 30 are accepted, done_proven after the last verified step', async (t) => {
  const plan = JSON.stringify({ steps: [{ verb: 'open', role: 'application', name: 'Calculator', slot: null }, ...steps(KEYS_USED)], goal: 'done :- elem("statictext", _, "42").' });
  const b = await boot({ replies: [plan] });
  t.after(() => b.h.stop());
  const r = await b.run({ done: undefined });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.word, 'done_proven', JSON.stringify(r.body));
  assert.deepEqual(r.body.triggers, ['T7']);
  assert.equal(r.body.steps.length, 6);
  assert.ok(r.body.steps.every((x) => x.verdict === 'verified'));
  assert.deepEqual(r.body.claim, { said: 'done', truth: 'done' });
  assert.equal(b.os.calls('desktop_click').length, 6);
});

test('A68 S2 done-when: "add 12 and 30" finishes; one model call (T7); every acting step chosen by C3; each press asked and read back', async (t) => {
  const tapDir = mkdtempSync(join(tmpdir(), 'qv-a68s2-tap-'));
  const b = await boot({ tapDir });
  t.after(() => b.h.stop());
  const r = await b.run();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const out = r.body;
  assert.equal(out.word, 'done_proven', JSON.stringify(out) + JSON.stringify(b.adapter.prompts()).slice(0, 3000));
  assert.deepEqual(out.triggers, ['T7']);
  assert.equal(out.modelCalls, 1);
  assert.equal(out.portCalls, 1);
  assert.deepEqual(out.steps.map((x) => x.rung), Array(6).fill('C3'));
  assert.deepEqual(out.steps.map((x) => x.action.name), KEYS_USED);
  assert.ok(out.steps.every((x) => x.verdict === 'verified' && x.trigger === null));
  assert.deepEqual(out.claim, { said: 'done', truth: 'done' });
  // the independent counts: what reached the agent, what reached the Calculator, what the person was asked
  assert.equal(b.adapter.prompts().length, 1, 'the spawn log says the person\'s agent was prompted once');
  assert.equal(b.os.calls('desktop_click').length, 6);
  assert.equal(b.asks.length, 6, 'every press asked the person first (until A49 S5)');
  assert.ok(b.asks.every((a) => typeof a.card === 'string' && a.card.length > 0));
  // the model ran with its own tools removed (the model-only meta), on the sonnet the setting names
  const metas = b.adapter.sessionNews().map((e) => JSON.stringify(e));
  assert.ok(metas.length >= 1);
  for (const m of metas) assert.match(m, /"tools":\[\]/, 'session/new carried the model-only meta (an empty built-in tool set)');
  // the tap: S0's format, readable by S0's reader, with the rung and the trigger on each step
  const tap = readJsonl(join(tapDir, 'controller-tap.jsonl'));
  assert.deepEqual(tap.bad, []);
  assert.equal(tap.steps.length, 6);
  assert.equal(tap.runs.length, 1);
  assert.ok(tap.steps.every((x) => x.rung === 'C3' && x.trigger === null && x.verdict === 'verified'));
});

test('an agent with no model-only meta is not_built, refused in words before any model, any desktop runtime or any press', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  const r = await b.run({ model: 'acp:codex:gpt-5' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'not_built');
  assert.match(r.body.error, /model-only/);
  assert.equal(b.adapter.prompts().length, 0);
  assert.equal(b.adapter.spawns().length, 0);
  assert.equal(b.os.stats.made, 0, 'no desktop runtime was built');
  assert.equal(b.os.calls('desktop_click').length, 0);
  assert.equal(b.h.desktopMarker(), null);
});

test('a press the person answers no to is not made: needs_person, and nothing reached the Calculator', async (t) => {
  const b = await boot({ yes: false });
  t.after(() => b.h.stop());
  const r = await b.run();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.word, 'needs_person');
  assert.equal(b.asks.length, 1);
  assert.equal(b.os.calls('desktop_click').length, 0, 'no click reached agent-desktop without the person\'s yes');
});

test('a press the app ignored is read back as not proven, never done', async (t) => {
  const b = await boot({ dead: 'Add' });
  t.after(() => b.h.stop());
  const r = await b.run();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.word, 'outcome_unknown');
  assert.equal(r.body.steps[2].action.name, 'Add');
  assert.equal(r.body.steps[2].verdict, 'outcome_unknown');
  assert.deepEqual(r.body.claim, { said: 'not_done', truth: 'unread' });
});

test('H:1743 is lifted for the controller run type only: agentRun with the same options still throws DESKTOP_RUN_NOT_DRIVEN', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  const opts = { desktop: true, driven: false, modelOnly: true, controller: true, desktopGateway: {}, provider: { name: 'acp:claude', chat: async () => { throw new Error('SCARLOOP_MODEL_FORBIDDEN'); } } };
  await assert.rejects(() => b.h.agentRunForTest('press 1', b.s.proj, undefined, [], opts), (e) => e.code === 'DESKTOP_RUN_NOT_DRIVEN');
  // and the route that takes a plain agent run refuses a desktop flag as before
  const plain = await b.post('/v1/agent-runs', { prompt: 'x', cwd: b.s.proj, desktop: true });
  assert.equal(plain.status, 400);
  assert.equal(plain.body.code, 'DESKTOP_RUN_NOT_DRIVEN');
});
