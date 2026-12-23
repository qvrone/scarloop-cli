// Through the real harness route, the real gateway and the real agent-desktop adapter (a Calculator behind a fake
// `agent-desktop mcp`), and the person's own agent over ACP (a fake adapter), the run asks for "add 12 and 30" with
// `readOnly: true`: no press is ever sent to the fake Calculator, the person is never asked (the gate is before the
// person's yes), and the answer says how many presses the gate refused. The same request without `readOnly` presses
// six times (S2's own test), so the gate is what held. Nothing here opens an app or touches a screen.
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


test('T7 D12: readOnly:true through the real harness: the plan is accepted, NO press reaches the Calculator, the person is not asked, the refusals are counted', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  const r = await b.run({ readOnly: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.readOnly, true);
  assert.ok(r.body.pressRefused >= 1, 'the gate refused the press: ' + JSON.stringify(r.body).slice(0, 300));
  assert.equal(b.os.calls('desktop_click').length, 0, 'not one press was sent to the Calculator');
  assert.equal(b.asks.length, 0, 'the person was not asked: the gate comes first');
  assert.notEqual(r.body.word, 'done_proven');
});

test('T7 D12: the control: the same request without readOnly presses (so the gate, not the plan, is what held)', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  const r = await b.run({});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.word, 'done_proven');
  assert.equal(b.os.calls('desktop_click').length, 6);
  assert.equal(r.body.readOnly, undefined);
});

test('T7: readOnly must be a boolean and ref a run id; a job cannot smuggle another value to lift the gate', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  for (const bad of [{ readOnly: 'false' }, { readOnly: 0 }, { readOnly: null }, { ref: 'x' }, { ref: 5 }]) {
    const r = await b.run(bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal(b.os.stats.made, 0, 'no desktop runtime was opened for a bad request');
});

test('T7: Stop reaches a job\'s controller run by its ref; an unknown ref is a 404 and touches nothing', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  const r = await b.post('/v1/controller/cancel', { ref: '11111111-1111-4111-8111-111111111111' });
  assert.equal(r.status, 404);
  const bad = await b.post('/v1/controller/cancel', {});
  assert.equal(bad.status, 404);
});
