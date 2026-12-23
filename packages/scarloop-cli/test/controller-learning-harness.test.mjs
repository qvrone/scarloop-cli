// B1: the surfaces a person uses, through the REAL harness (route, controller run, device memory, panel job wiring).
// The earlier tests drove controller-memory.mjs and computer-use-jobs.mjs on their own, so three edits to harness.mjs
// (drop the panel's `forgetLearned`, run with no memory, answer the forget route with a fixed count) left every test
// green. Here the same Calculator (a fake `agent-desktop mcp`), the same fake ACP model and the real harness are used,
// `SCARLOOP_SITES=on`, and the model calls are counted from the fake adapter (a model call is a prompt that reached it),
// never from a counter inside the code under test.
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
import { main } from '../src/cli.mjs';
import { createWatcherHolder } from '../src/desktop-watcher.mjs';
import { createComputerUseJobs, FORGET_GOAL, writeJobSwitch } from '../src/computer-use-jobs.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { makeAdapter } from './acp-model-helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const FAKE_CALC = fileURLToPath(new URL('./fixtures/fake-calculator-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BIN = Object.freeze({ binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64) });
const WORDS = 'Use Calculator to add 12 and 30.';
const KEYS_USED = ['1', '2', 'Add', '3', '0', 'Equals'];
const steps = (names) => names.map((name) => ({ verb: 'press', role: 'button', name, slot: null }));
const PLAN = JSON.stringify({ steps: [{ verb: 'open', role: 'application', name: 'Calculator', slot: null }, ...steps(KEYS_USED)] });

function fakeOs() {
  const dir = mkdtempSync(join(tmpdir(), 'qv-a68s3h-fake-'));
  const logPath = join(dir, 'log.jsonl');
  writeFileSync(logPath, '');
  const clientFor = () => new runtime.AgentDesktopClient({ command: process.execPath, prefixArgs: [FAKE_CALC], env: { ...process.env, AGENT_DESKTOP_FAKE_LOG: logPath, AGENT_DESKTOP_FAKE_DEAD: '' }, timeoutMs: 5000 });
  const calls = (name) => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.method === 'tools/call' && m.params?.name === name);
  return { clientFor, calls };
}

async function signedIn() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'qv-a68s3h-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 204 }],
  ]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  return { home, opts };
}

/** A cloud for the panel job: it serves one forget brief and records the closed result. It does not judge signatures (computer-use-jobs.test.mjs does). */
function panelCloud() {
  const RUN = '22222222-2222-4222-8222-222222222222';
  const TICKET = '33333333-3333-4333-8333-333333333333';
  const results = [];
  const res = (status, body) => ({ status, json: async () => body, headers: { get: () => null } });
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    if (path.endsWith('/work/poll')) return res(200, { workIds: [TICKET] });
    if (path.endsWith('/job-runs/claim')) return res(200, { runId: RUN, leaseExpiresAt: 9e12, brief: { runId: RUN, kind: 'computer_use_run', goal: FORGET_GOAL, settings: null, leaseMs: 180000, renewEveryMs: 60000, deadlineAt: 1_000_000 + 3_600_000 } });
    if (/\/lease$/.test(path)) return res(200, { stop: false, reason: null, leaseExpiresAt: 0 });
    if (/\/result$/.test(path)) { results.push(body.outcome); return res(200, { status: 'done', words: 'x' }); }
    return res(404, {});
  };
  return { fetch, results };
}

/** The real harness with SCARLOOP_SITES on, the real panel-jobs module (given the harness's own options, with the fake cloud as its fetch). */
async function boot({ sites = 'on' } = {}) {
  const s = await signedIn();
  const adapter = makeAdapter({ replies: [PLAN, PLAN, PLAN, PLAN, PLAN], models: ['default', 'sonnet'] });
  const os = fakeOs();
  const cloud = panelCloud();
  const w = createWatcherHolder({ now: () => 1_000_000 });
  const env = { ...process.env, PATH: adapter.dir, SCARLOOP_SITES: sites };
  delete env.SCARLOOP_TRACE_FILE;
  let jobs = null;
  const deps = {
    ...makeDeps({ ...s.opts, makeProvider: undefined }),
    desktopWatcher: w, desktopFindBinary: () => ({ ...BIN }), desktopRunSeam: true, platform: 'darwin',
    desktopBinaryHooks: { exists: () => true }, desktopCheckBinary: (c) => ({ binPath: c.binPath, binSha256: c.binSha256 }),
    desktopVersionProbe: async () => '1.2.0', desktopPermissions: async () => ({ accessibility: 'granted' }),
    desktopClient: os.clientFor, env,
    desktopPersonAsk: async () => true,
    controllerMemoryOs: { platform: 'linux' }, // Time Machine exclusion is a macOS call; never run here
    createComputerUseJobs: (o) => { jobs = createComputerUseJobs({ ...o, fetch: cloud.fetch, sleep: async () => {} }); return jobs; },
  };
  const h = await startHarness(deps);
  const { secret } = w.register();
  const post = (path, body) => harnessRequest(h.socketPath, 'POST', path, body, 60_000);
  const en = await post('/v1/desktop/config', { op: 'enable', consented: true, workspaceId: WS, watcherSecret: secret });
  assert.equal(en.status, 200, JSON.stringify(en.body));
  for (const element of KEYS_USED) assert.equal((await post('/v1/desktop/rules', { op: 'allow', app: 'Calculator', element, watcherSecret: secret })).status, 200);
  const run = () => post('/v1/controller/run', { words: WORDS, app: 'Calculator', done: '42' });
  const modelCalls = () => adapter.prompts().length;
  const panelForget = async () => {
    writeJobSwitch(deps.scarloopHome, 'computer-use-jobs', true);
    await jobs.tick(); await jobs.whenIdle();
    return cloud.results.at(-1);
  };
  return { h, run, post, modelCalls, os, panelForget, cloud, deps };
}

/** One run through the real route; its answer and how many model calls it made. */
async function runCounted(b) {
  const before = b.modelCalls();
  const r = await b.run();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { body: r.body, calls: b.modelCalls() - before };
}

test('B1 (a): the same task twice through the harness: run 1 asks the model, run 2 replays with ZERO model calls; the forget route forgets, its count is real, and the next run asks the model again', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  const r1 = await runCounted(b);
  assert.equal(r1.body.word, 'done_proven', JSON.stringify(r1.body).slice(0, 400));
  assert.ok(r1.calls >= 1, 'run 1 reached the model: the spy sees a call (the control that makes "0" below mean something)');
  assert.equal(r1.body.learned?.learned, true, 'run 1 learned a path: ' + JSON.stringify(r1.body.learned));
  const r2 = await runCounted(b);
  assert.equal(r2.body.word, 'done_proven', JSON.stringify(r2.body).slice(0, 400));
  assert.equal(r2.calls, 0, 'run 2 made no model call: the learned path replaced the plan');
  assert.ok(r2.body.steps.every((s) => s.rung === 'C2' || s.rung === 'C4'), 'by rungs C2 (and C4 for the app): ' + r2.body.steps.map((s) => s.rung));
  // the forget route: a real count, read back
  const f1 = await b.post('/v1/controller/forget', { app: 'Calculator' });
  assert.equal(f1.status, 200, JSON.stringify(f1.body));
  assert.equal(f1.body.off, false);
  assert.equal(f1.body.apps, 1);
  assert.ok(f1.body.retired > 5, 'a path is a path fact, its steps, its goal, its uses and its edges: the count is the real one, not a constant (' + f1.body.retired + ')');
  assert.equal(f1.body.live, 0);
  const f2 = await b.post('/v1/controller/forget', { app: 'Calculator' });
  assert.equal(f2.body.retired, 0, 'a second forget finds nothing to retire: the first count was the real count');
  assert.equal(f2.body.live, 0);
  const r3 = await runCounted(b);
  assert.equal(r3.body.word, 'done_proven', JSON.stringify(r3.body).slice(0, 400));
  assert.ok(r3.calls >= 1, 'after the forget the run asks the model again');
});

test('B1 (b): the panel Forget job, through the harness\'s own wiring, forgets and answers done_proven; a later run does not replay', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  assert.equal((await runCounted(b)).body.word, 'done_proven');
  assert.equal((await runCounted(b)).calls, 0, 'learned, and replayed (so there is something for the job to forget)');
  const out = await b.panelForget();
  assert.ok(out, 'the job sent a result');
  assert.equal(out.stopWord, 'done_proven', 'the panel forget retired the learned facts and read back none live: ' + JSON.stringify(out));
  const after = await runCounted(b);
  assert.equal(after.body.word, 'done_proven');
  assert.ok(after.calls >= 1, 'a run after the panel forget does not replay: it asks the model');
});

test('B1: with the switch off the harness learns nothing: the second run asks the model, and the forget route says it is off', async (t) => {
  const b = await boot({ sites: '' });
  t.after(() => b.h.stop());
  assert.ok((await runCounted(b)).calls >= 1);
  assert.ok((await runCounted(b)).calls >= 1, 'no memory, no replay');
  const f = await b.post('/v1/controller/forget', { all: true });
  assert.deepEqual(f.body, { off: true, apps: 0, retired: 0, live: 0 });
  assert.equal((await b.panelForget()).stopWord, 'nothing_learned');
});

test('B1 (c): `scarloop controller forget --app Calculator` reaches the harness and forgets: it prints the real count, and the next run asks the model', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  await runCounted(b);
  assert.equal((await runCounted(b)).calls, 0, 'learned and replayed');
  const out = await main(['controller', 'forget', '--app', 'Calculator'], b.deps);
  assert.equal(out.code, 0, JSON.stringify(out));
  const m = /forgot (\d+) learned facts for 1 app\(s\); 0 still live/.exec(out.stdout);
  assert.ok(m, out.stdout);
  assert.ok(Number(m[1]) > 5, 'the real count, not a constant: ' + out.stdout);
  const again = await main(['controller', 'forget', '--app', 'Calculator'], b.deps);
  assert.match(again.stdout, /forgot 0 learned facts/, 'nothing left the second time');
  assert.ok((await runCounted(b)).calls >= 1, 'the run after the CLI forget asks the model');
});
