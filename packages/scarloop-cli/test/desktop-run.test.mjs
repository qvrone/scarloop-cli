// `drive open --desktop` on a real harness.
//
//   I32   each start check alone fails with 409 {error, code} (error non-empty), no run is opened (the offered-tools
//         probe saw no run, no marker) and makeProvider is never called; and the ORDER: with checks k..n all failing,
//         the code of check k is named, for every k. Mode `ask` stays the existing 400 before any desktop check.
//   I6b   the grant missing is 409 ACCESSIBILITY_NOT_GRANTED, naming the recorded host app or "the app you started scarloop
//         from" (plus the foreground hint for a background harness); a granted (fake) preflight opens the run.
//   I18   SCARLOOP_TRACE_FILE set: 409 DESKTOP_TRACE_ON.   R3-M1: rlm:'model' is 409 DESKTOP_RLM_MODEL, providerFor never
//         reached (makeProvider calls 0); rlm:'driver' opens.
//   I20   the offered list of a desktop run is the coding list of a plain drive plus computer_use.snapshot and
//         computer_use.act (minus DESKTOP_OFFER_DROPS); mode read: snapshot only. The model is the driver (answeredBy
//         driver/..., makeProvider calls 0). The driver's first turn lists both tools (visible, not behind a search).
//   I21   agentRun with desktop and driven false, or a provider not named `driver`, throws DESKTOP_RUN_NOT_DRIVEN before
//         any provider is built; POST /v1/agent-runs {desktop:true} (plain and stream) is 400 DESKTOP_RUN_NOT_DRIVEN.
//   I43   the marker is set by the --desktop drive and cleared on answer, cancel, error, idle end and harness stop, with
//         the runtime's dispose() each time; a snapshot works while the drive is open and a stray gateway.invoke after
//         the end is DESKTOP_NO_RUN with no new call reaching the fake.
//   I8    runs that are not a --desktop drive get no computer_use tool: the non-streamed agent route (through HTTP),
//         and agentRun with the option shapes of the streamed/interactive run, an unattended run (schedule, autonomous)
//         and a practice/replay run (lessonsOverride); the harness's own gateway registers no computer_use tool.
//
// Not claimed here (honest scope): the real schedule-fire, practice/replay and autonomous ROUTES are not driven end to
// end (they are exercised through agentRun with their option shapes only); I48's process listing is U7b/U8; the person's
// real yes through the watcher is U7b (here personAsk is the stub that says no, or absent).
//
// No Scarloop model is ever called: every harness gets makeProvider that throws SCARLOOP_MODEL_FORBIDDEN and asserts zero
// calls. ONE exception, stated: the I8 HTTP case needs a run that reaches its offered list, so that harness's
// makeProvider returns a local in-process STUB (no network, no Scarloop model, it only answers "ok" and records the tool
// names it was shown).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness, DESKTOP_START_CHECKS, parseDesktopPermissions } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { createWatcherHolder, WATCHER_EXPIRY_MS } from '../src/desktop-watcher.mjs';
import { DESKTOP_OFFER_DROPS } from '../src/desktop-offer.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const FAKE = fileURLToPath(new URL('../../../libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BIN = Object.freeze({ binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64) });
// The test's own copy of the contract order (design 2.2 step 1): a reordered export goes red here.
const ORDER = ['DESKTOP_DISABLED', 'DESKTOP_UNSUPPORTED_OS', 'DESKTOP_WORKSPACE_MISMATCH', 'CONFIG_NOT_SIGNED', 'DESKTOP_BINARY_MISSING',
  'DESKTOP_BINARY_CHANGED', 'ACCESSIBILITY_NOT_GRANTED', 'DESKTOP_NO_WATCHER', 'DESKTOP_TRACE_ON', 'DESKTOP_RLM_MODEL'];
const SNAP = 'computer_use.snapshot';
const ACT = 'computer_use.act';

const calcTree = {
  role: 'window', name: 'Calculator', children: [
    { ref_id: '@S:e1', role: 'button', name: '1', states: ['enabled'] },
    { ref_id: '@S:e3', role: 'statictext', name: 'Display', value: '0', states: ['enabled'] },
  ],
};
const snap = (app) => ({ data: { app, window: { id: 'w-1', title: app }, ref_count: 2, complete: true, tree: calcTree } });

// The fake OS layer: the library's fake MCP server; its log is the independent count of what reached "agent-desktop".
function fakeOs() {
  const dir = mkdtempSync(join(tmpdir(), 'qv-u7a-fake-'));
  const scenarioPath = join(dir, 'scenario.json');
  const logPath = join(dir, 'log.jsonl');
  writeFileSync(scenarioPath, JSON.stringify({ snapshots: [snap('Calculator'), snap('Calculator'), snap('Calculator'), snap('Calculator')] }));
  writeFileSync(logPath, '');
  const stats = { made: 0, disposed: 0, bins: [] };
  const clientFor = (binPath) => {
    stats.made += 1;
    stats.bins.push(binPath);
    const c = new runtime.AgentDesktopClient({
      command: process.execPath, prefixArgs: [FAKE],
      env: { ...process.env, AGENT_DESKTOP_FAKE_SCENARIO: scenarioPath, AGENT_DESKTOP_FAKE_LOG: logPath }, timeoutMs: 5000,
    });
    const dispose = c.dispose.bind(c);
    c.dispose = async () => { stats.disposed += 1; return dispose(); };
    return c;
  };
  const log = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const calls = (name) => log().filter((m) => m.method === 'tools/call' && m.params?.name === name);
  return { clientFor, log, calls, stats };
}

async function signedIn() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'qv-u7a-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'README.md'), 'a project\n');
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 204 }],
  ]);
  let clock = 1_000_000;
  const now = () => clock;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now, cwd: proj, homeDir: userHome };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const model = { calls: 0 };
  const makeProvider = () => { model.calls += 1; throw new Error('SCARLOOP_MODEL_FORBIDDEN'); };
  return { home, proj, now, model, opts, makeProvider, tick: (ms) => { clock += ms; } };
}

/**
 * A harness whose every start check passes unless `fail` names it (a Set of codes), with the fake OS layer, the
 * offered-tools probe and the run seams. Config enabled and signed through the real U3c route, rules for Calculator.
 */
async function boot(s, { fail = new Set(), extra = {}, enable = true } = {}) {
  const w = createWatcherHolder({ now: s.now });
  const os = fakeOs();
  const offered = [];
  const perm = [];
  const baseEnv = { ...process.env };
  delete baseEnv.SCARLOOP_TRACE_FILE;
  const deps = {
    ...makeDeps({ ...s.opts, makeProvider: s.makeProvider }),
    desktopWatcher: w, desktopFindBinary: () => ({ ...BIN }), desktopRunSeam: true,
    offeredToolsProbe: (x) => offered.push(x),
    platform: fail.has('DESKTOP_UNSUPPORTED_OS') ? 'linux' : 'darwin',
    desktopBinaryHooks: { exists: () => !fail.has('DESKTOP_BINARY_MISSING') },
    desktopCheckBinary: (c) => {
      if (fail.has('DESKTOP_BINARY_CHANGED')) throw Object.assign(new Error('DESKTOP_BINARY_CHANGED: the binary is not the one enabled'), { code: 'DESKTOP_BINARY_CHANGED' });
      return { binPath: c.binPath, binSha256: c.binSha256 };
    },
    desktopVersionProbe: async () => '1.2.0',
    desktopPermissions: async (bin) => { perm.push(bin); return { accessibility: fail.has('ACCESSIBILITY_NOT_GRANTED') ? 'denied' : 'granted' }; },
    desktopClient: os.clientFor,
    env: fail.has('DESKTOP_TRACE_ON') ? { ...baseEnv, SCARLOOP_TRACE_FILE: join(s.home, 'trace.jsonl') } : baseEnv,
    ...extra,
  };
  const h = await startHarness(deps);
  const { secret } = w.register();
  const post = (path, body) => harnessRequest(h.socketPath, 'POST', path, body);
  if (enable) {
    const en = await post('/v1/desktop/config', { op: 'enable', consented: true, workspaceId: WS, watcherSecret: secret });
    assert.equal(en.status, 200, JSON.stringify(en.body));
    const al = await post('/v1/desktop/rules', { op: 'allow', app: 'Calculator', element: '1', watcherSecret: secret });
    assert.equal(al.status, 200, JSON.stringify(al.body));
    if (fail.has('DESKTOP_DISABLED')) assert.equal((await post('/v1/desktop/config', { op: 'disable', workspaceId: WS, watcherSecret: secret })).status, 200);
  }
  const configFile = join(s.home, 'desktop', 'config.json');
  const handEdit = (change) => {
    const c = JSON.parse(readFileSync(configFile, 'utf8'));
    writeFileSync(configFile, JSON.stringify(change(c), null, 2) + '\n');
  };
  if (fail.has('DESKTOP_WORKSPACE_MISMATCH')) handEdit((c) => ({ ...c, workspaceId: OTHER_WS }));
  else if (fail.has('CONFIG_NOT_SIGNED')) handEdit((c) => ({ ...c, hostApp: 'Notes' }));
  if (fail.has('DESKTOP_NO_WATCHER')) s.tick(WATCHER_EXPIRY_MS);
  const open = (body = {}) => post('/v1/drive/open', { prompt: 'press 1 in Calculator', cwd: s.proj, desktop: true, ...body });
  return { h, w, secret, os, offered, perm, post, open };
}

const desktopRuns = (offered) => offered.filter((x) => x.desktop === true);
// Answers every turn with a final text until the run ends (a run may send the driver back, e.g. no goal was set).
async function finish(b, driveId, first) {
  let cur = first;
  for (let i = 0; i < 8 && cur?.kind !== 'end'; i += 1) {
    cur = cur?.kind === 'turn'
      ? (await b.post('/v1/drive/step', { driveId, turn: cur.turn, text: 'done' })).body
      : (await b.post('/v1/drive/next', { driveId })).body;
  }
  return cur;
}
async function until(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return true; await new Promise((r) => setTimeout(r, 25)); }
  return pred();
}
function assertRefused(r, code, b, s) {
  assert.equal(r.status, 409, `${code}: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.code, code);
  assert.equal(typeof r.body.error, 'string');
  assert.ok(r.body.error.length > 0, 'error is readable text, not empty (R4-m2)');
  assert.equal(b.offered.length, 0, `${code}: no run was opened`);
  assert.equal(b.h.desktopMarker(), null, `${code}: no marker`);
  assert.equal(b.os.stats.made, 0, `${code}: no desktop runtime built`);
  assert.equal(s.model.calls, 0);
}

// The exact line `agent-desktop permissions` 1.2.0 printed on the owner's Mac, measured 2026-11-23.
const MEASURED_PERMISSIONS = '{"version":"2.6","ok":true,"command":"permissions","data":{"accessibility":{"state":"granted"},"automation":{"state":"unknown"},"screen_recording":{"state":"granted"}}}';
const withAccessibility = (state, ok = true) => JSON.stringify({
  version: '2.6', ok, command: 'permissions',
  data: { accessibility: { state }, automation: { state: 'unknown' }, screen_recording: { state: 'granted' } },
});
const granted = (stdout) => parseDesktopPermissions(stdout).accessibility === 'granted';

test('FIX-U7a: the measured 1.2.0 permissions line (accessibility.state granted) is granted', () => {
  assert.deepEqual(parseDesktopPermissions(MEASURED_PERMISSIONS), { accessibility: 'granted' });
  assert.equal(granted(MEASURED_PERMISSIONS + '\n'), true, 'a trailing newline changes nothing');
});

test('FIX-U7a: accessibility.state other than granted is not granted (denied, unknown, other case)', () => {
  assert.equal(granted(withAccessibility('denied')), false);
  assert.equal(parseDesktopPermissions(withAccessibility('denied')).accessibility, 'denied');
  assert.equal(granted(withAccessibility('unknown')), false);
  assert.equal(granted(withAccessibility('GRANTED')), false, 'only the exact string granted');
  assert.equal(granted(withAccessibility(true)), false, 'state must be the string, not true');
});

test('FIX-U7a: ok other than true is never granted, even with accessibility.state granted', () => {
  assert.equal(granted(withAccessibility('granted', false)), false);
  assert.equal(granted(withAccessibility('granted', 'true')), false);
  assert.equal(granted(withAccessibility('granted', null)), false);
});

test('FIX-U7a: garbage and shapes with no state are not granted', () => {
  for (const out of ['', 'garbage', 'state', '{', 'null', '"granted"', 'true', '[]', '{}',
    '{"ok":true,"data":{"accessibility":{}}}', '{"ok":true,"data":{"accessibility":{"status":"granted"}}}',
    '{"ok":true,"data":{"note":"accessibility granted"}}', 'accessibility: denied', 'accessibility: unknown']) {
    assert.equal(granted(out), false, `not granted: ${JSON.stringify(out)}`);
  }
});

test('FIX-U7a: the older shapes stay read as fallbacks', () => {
  assert.equal(granted('{"ok":true,"data":{"accessibility":"granted"}}'), true);
  assert.equal(granted('{"accessibility":"granted"}'), true, 'no ok key at all: the old flat shape');
  assert.equal(granted('{"accessibility":true}'), true);
  assert.equal(granted('accessibility: granted\n'), true, 'the plain-text line');
});

test('I32: the exported order is the contract order', () => {
  assert.deepEqual([...DESKTOP_START_CHECKS], ORDER);
});

test('I32: each start check alone is 409 {error, code}, no run, no model', async (t) => {
  for (const code of ORDER) {
    const s = await signedIn();
    const b = await boot(s, { fail: new Set(code === 'DESKTOP_RLM_MODEL' ? [] : [code]) });
    t.after(() => b.h.stop());
    const r = await b.open(code === 'DESKTOP_RLM_MODEL' ? { rlm: 'model' } : {});
    assertRefused(r, code, b, s);
  }
});

test('I32: DESKTOP_DISABLED with no config.json at all', async (t) => {
  const s = await signedIn();
  const b = await boot(s, { enable: false });
  t.after(() => b.h.stop());
  assertRefused(await b.open(), 'DESKTOP_DISABLED', b, s);
});

test('I32: the binary probe: throws, 1.1.0, 1.3.1 and null are DESKTOP_BINARY_MISSING; only 1.2.0 opens', async (t) => {
  for (const probe of [async () => { throw new Error('ENOENT'); }, async () => '1.1.0', async () => '1.3.1', async () => null]) {
    const s = await signedIn();
    const b = await boot(s, { extra: { desktopVersionProbe: probe } });
    t.after(() => b.h.stop());
    assertRefused(await b.open(), 'DESKTOP_BINARY_MISSING', b, s);
  }
  const s = await signedIn();
  const seen = [];
  const b = await boot(s, { extra: { desktopVersionProbe: async (bin) => { seen.push(bin); return '1.2.0'; } } });
  t.after(() => b.h.stop());
  const r = await b.open();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(seen, [BIN.binPath], 'the probe runs the binary config.json names');
  await b.post('/v1/drive/cancel', { driveId: r.body.driveId });
});

test('I32: the order: with checks k..n all failing, check k is named, for every k', async (t) => {
  for (let k = 0; k < ORDER.length; k += 1) {
    const failing = ORDER.slice(k);
    const s = await signedIn();
    const b = await boot(s, { fail: new Set(failing) });
    t.after(() => b.h.stop());
    const r = await b.open({ rlm: 'model' });
    assertRefused(r, ORDER[k], b, s);
  }
});

test('I32/R4-M1: mode ask is the existing 400 before any desktop check; mode read opens', async (t) => {
  const s = await signedIn();
  const b = await boot(s, { fail: new Set(['DESKTOP_UNSUPPORTED_OS']) });
  t.after(() => b.h.stop());
  const r = await b.open({ mode: 'ask' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /a driven run takes mode auto or read/);
  // desktop must be a boolean
  assert.equal((await b.open({ desktop: 'yes' })).status, 400);
  assert.equal(s.model.calls, 0);
});

test('I6b: ACCESSIBILITY_NOT_GRANTED names the recorded host app, else the app scarloop was started from; a failing preflight is not granted; background adds the foreground hint', async (t) => {
  {
    const s = await signedIn();
    const b = await boot(s, { fail: new Set(['ACCESSIBILITY_NOT_GRANTED']) });
    t.after(() => b.h.stop());
    const r = await b.open();
    assertRefused(r, 'ACCESSIBILITY_NOT_GRANTED', b, s);
    assert.match(r.body.error, /the app you started scarloop from/);
    assert.doesNotMatch(r.body.error, /foreground/);
    assert.deepEqual(b.perm, [BIN.binPath], 'the preflight asks the enabled binary, once');
    // The recorded host app is named.
    assert.equal((await b.post('/v1/desktop/config', { op: 'host', hostApp: 'iTerm', workspaceId: WS, watcherSecret: b.secret })).status, 200);
    const r2 = await b.open();
    assertRefused(r2, 'ACCESSIBILITY_NOT_GRANTED', b, s);
    assert.match(r2.body.error, /Accessibility for iTerm/);
  }
  {
    const s = await signedIn();
    const b = await boot(s, { extra: { desktopPermissions: async () => { throw new Error('spawn failed'); }, background: true } });
    t.after(() => b.h.stop());
    const r = await b.open();
    assertRefused(r, 'ACCESSIBILITY_NOT_GRANTED', b, s);
    assert.match(r.body.error, /foreground \(`scarloop start`\)/);
  }
});

test('R3-M1: rlm model is refused before providerFor; rlm driver and no rlm open', async (t) => {
  const s = await signedIn();
  const b = await boot(s);
  t.after(() => b.h.stop());
  assertRefused(await b.open({ rlm: 'model' }), 'DESKTOP_RLM_MODEL', b, s);
  for (const body of [{ rlm: 'driver' }, {}]) {
    const r = await b.open(body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.rlm, 'driver');
    await b.post('/v1/drive/cancel', { driveId: r.body.driveId });
    assert.equal(b.h.desktopMarker(), null);
    // Wait for the cancelled run to end, so the next open is not "a driven run is already open".
    assert.equal((await finish(b, r.body.driveId, { kind: 'waiting' })).kind, 'end');
  }
  assert.equal(s.model.calls, 0);
});

test('I20/I26: the offered list is the plain drive list plus snapshot and act; mode read offers snapshot only; the driver is the model', async (t) => {
  const s = await signedIn();
  const b = await boot(s);
  t.after(() => b.h.stop());
  // A plain drive first: its offered list is the coding list of this harness.
  const plain = await b.post('/v1/drive/open', { prompt: 'look around', cwd: s.proj });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  const plainEnd = await finish(b, plain.body.driveId, plain.body);
  assert.equal(plainEnd.kind, 'end');
  const plainTools = b.offered.at(-1).tools;
  assert.equal(b.offered.at(-1).desktop, false);
  assert.equal(plainTools.some((n) => n.startsWith('computer_use.')), false, 'a plain drive offers no desktop tool');

  const r = await b.open();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.kind, 'turn');
  const run = desktopRuns(b.offered).at(-1);
  assert.ok(run, 'the desktop run reached its offered list');
  const expected = [...plainTools.filter((n) => !DESKTOP_OFFER_DROPS.includes(n)), SNAP, ACT].sort();
  assert.deepEqual([...run.tools].sort(), expected, 'exactly the coding list plus the two desktop tools');
  assert.equal(run.driven, true);
  // Both are on the driver's first turn (visible, not behind a tool search).
  const firstTurn = r.body.tools.map((x) => x.name);
  for (const n of [SNAP, ACT]) assert.ok(firstTurn.includes(n), `${n} is shown on the first turn`);
  const end = await finish(b, r.body.driveId, r.body);
  assert.equal(end.kind, 'end');
  assert.match(String(end.result.body.answeredBy ?? ''), /^driver\//, 'the run was answered by the driver');

  const ro = await b.open({ mode: 'read' });
  assert.equal(ro.status, 200, JSON.stringify(ro.body));
  const readRun = desktopRuns(b.offered).at(-1);
  assert.ok(readRun.tools.includes(SNAP), 'read mode offers the snapshot');
  assert.equal(readRun.tools.includes(ACT), false, 'read mode never offers the act');
  await b.post('/v1/drive/cancel', { driveId: ro.body.driveId });
  assert.equal(s.model.calls, 0, 'makeProvider was never called');
});

test('I21: agentRun with desktop and not driven, or not the driver, throws DESKTOP_RUN_NOT_DRIVEN before any provider', async (t) => {
  const s = await signedIn();
  const b = await boot(s);
  t.after(() => b.h.stop());
  const driver = { name: 'driver', chat: async () => { throw new Error('the driver was asked'); } };
  const cases = [
    { desktop: true, driven: false, provider: driver, desktopGateway: {} },
    { desktop: true, driven: true, provider: { name: 'sarvam', chat: driver.chat }, desktopGateway: {} },
    { desktop: true, driven: true },
    { desktop: true, driven: true, provider: driver },
    { desktop: 'yes', driven: true, provider: driver, desktopGateway: {} },
  ];
  for (const opts of cases) {
    await assert.rejects(b.h.agentRunForTest('press 1', s.proj, undefined, [], opts), (e) => e.code === 'DESKTOP_RUN_NOT_DRIVEN', JSON.stringify(Object.keys(opts)));
  }
  assert.equal(b.offered.length, 0, 'no run reached its offered list');
  assert.equal(s.model.calls, 0, 'no provider was built');
});

test('I21/I8: POST /v1/agent-runs with desktop:true is 400 DESKTOP_RUN_NOT_DRIVEN before anything runs (plain and stream)', async (t) => {
  const s = await signedIn();
  const b = await boot(s);
  t.after(() => b.h.stop());
  for (const extra of [{}, { stream: true }]) {
    const r = await b.post('/v1/agent-runs', { prompt: 'press 1', cwd: s.proj, desktop: true, ...extra });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'DESKTOP_RUN_NOT_DRIVEN');
  }
  assert.equal(b.offered.length, 0);
  assert.equal(s.model.calls, 0);
});

test('I8: runs that are not a --desktop drive get no computer_use tool (agentRun with each caller\'s option shape)', async (t) => {
  const s = await signedIn();
  const b = await boot(s);
  t.after(() => b.h.stop());
  const shown = [];
  // A local stub that ends the run at once and records what it was shown (not a Scarloop model, no network).
  const stub = { name: 'stub', chat: async (req) => {
    shown.push((req.tools ?? []).map((x) => x.name));
    return { content: 'ok', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, usageEstimated: true, model: 'stub' };
  } };
  const shapes = [
    { entry: 'sdk' },                       // the non-streamed run
    { entry: 'interactive' },               // the streamed run
    { unattended: true },                   // schedule fire, autonomous turn
    { lessons: [] },                        // practice / replay (lessonsOverride)
  ];
  for (const shape of shapes) {
    const { lessons, ...opts } = shape;
    await b.h.agentRunForTest('say ok', s.proj, lessons, [], { ...opts, provider: stub });
    const last = b.offered.at(-1);
    assert.ok(last, JSON.stringify(shape));
    assert.equal(last.desktop, false, JSON.stringify(shape));
    assert.equal(last.tools.some((n) => n.startsWith('computer_use.')), false, `${JSON.stringify(shape)}: no desktop tool offered`);
    assert.equal(last.gatewayTools.some((n) => n.startsWith('computer_use.')), false, 'the harness gateway registers no desktop tool');
  }
  for (const names of shown) assert.equal(names.some((n) => n.startsWith('computer_use.')), false, 'the model was never shown a desktop tool');
  assert.equal(b.os.stats.made, 0, 'no desktop runtime was ever built');
  assert.equal(s.model.calls, 0);
});

test('I8: the non-streamed agent route offers no desktop tool (HTTP, a local stub model)', async (t) => {
  const s = await signedIn();
  const shown = [];
  let stubCalls = 0;
  const stub = { name: 'stub', chat: async (req) => {
    stubCalls += 1;
    shown.push((req.tools ?? []).map((x) => x.name));
    return { content: 'ok', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, usageEstimated: true, model: 'stub' };
  } };
  const b = await boot(s, { extra: { makeProvider: () => stub } });
  t.after(() => b.h.stop());
  const r = await b.post('/v1/agent-runs', { prompt: 'say ok', cwd: s.proj });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const last = b.offered.at(-1);
  assert.ok(last, 'the run reached its offered list');
  assert.equal(last.desktop, false);
  assert.equal(last.entry, 'sdk');
  assert.equal(last.tools.some((n) => n.startsWith('computer_use.')), false);
  assert.ok(stubCalls >= 1);
  for (const names of shown) assert.equal(names.some((n) => n.startsWith('computer_use.')), false);
});

test('I43: the marker is set by the --desktop drive; a snapshot works while open; a stray invoke after the end is DESKTOP_NO_RUN; cleared on answer', async (t) => {
  const s = await signedIn();
  const seen = [];
  const b = await boot(s, { extra: { desktopGatewaySeen: (g) => seen.push(g) } });
  t.after(() => b.h.stop());
  assert.equal(b.h.desktopMarker(), null);
  const r = await b.open();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(b.h.desktopMarker(), r.body.driveId, 'the marker is the drive id');
  assert.equal(b.os.stats.made, 1);
  assert.equal(b.os.stats.bins[0], BIN.binPath, 'the runtime is built on the verified binPath');
  const step = await b.post('/v1/drive/step', { driveId: r.body.driveId, turn: r.body.turn, calls: [{ name: SNAP, args: { app: 'Calculator' } }] });
  assert.equal(step.status, 200, JSON.stringify(step.body));
  assert.ok(b.os.calls('desktop_snapshot').length >= 1, 'the snapshot reached the fake while the drive was open');
  const end = await finish(b, r.body.driveId, step.body);
  assert.equal(end.kind, 'end');
  assert.equal(b.h.desktopMarker(), null, 'cleared on answer, before the end was visible');
  assert.ok(b.os.stats.disposed >= 1, 'the OS child was disposed at the end');
  // A stray invoke on the ended run's gateway: DESKTOP_NO_RUN, nothing new reaches the fake.
  const before = b.os.log().length;
  for (const [tool, args] of [[SNAP, { app: 'Calculator' }], [ACT, { app: 'Calculator', verb: 'click', ref: '@S:e1', perceivedRole: 'button', perceivedName: '1', expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '1' } }]]) {
    let text;
    try { text = JSON.stringify(await seen[0].invoke(tool, { ...args, workspaceId: WS }, { workspaceId: WS, sessionId: 'device-x', idempotencyKey: 'stray-' + tool })); } catch (error) { text = String(error?.message ?? error); }
    assert.match(text, /DESKTOP_NO_RUN/, `${tool}: ${text.slice(0, 300)}`);
  }
  assert.equal(b.os.log().length, before, 'nothing reached agent-desktop after the end');
  // A second drive after the first ended sets its own marker.
  const r2 = await b.open();
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(b.h.desktopMarker(), r2.body.driveId);
  await b.post('/v1/drive/cancel', { driveId: r2.body.driveId });
  assert.equal(s.model.calls, 0);
});

test('I43: the marker is cleared on cancel (at once), on an error end, on an idle end and on harness stop, with dispose each time', async (t) => {
  {
    const s = await signedIn();
    const b = await boot(s);
    t.after(() => b.h.stop());
    const r = await b.open();
    assert.equal(b.h.desktopMarker(), r.body.driveId);
    const c = await b.post('/v1/drive/cancel', { driveId: r.body.driveId });
    assert.equal(c.status, 200);
    assert.equal(b.h.desktopMarker(), null, 'cleared by the cancel itself');
    assert.ok(b.os.stats.disposed >= 1);
  }
  {
    // Error: the run throws after its offered list (a planted error in the probe).
    const s = await signedIn();
    let plant = false;
    const offered = [];
    const b = await boot(s, { extra: { offeredToolsProbe: (x) => { offered.push(x); if (plant && x.desktop) throw new Error('PLANTED_RUN_ERROR'); } } });
    t.after(() => b.h.stop());
    plant = true;
    const r = await b.open();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.kind, 'end', 'the run ended in error');
    assert.equal(r.body.result.status, 500);
    assert.equal(b.h.desktopMarker(), null, 'cleared on an error end');
    assert.ok(b.os.stats.disposed >= 1);
  }
  {
    const s = await signedIn();
    const b = await boot(s, { extra: { driveIdleMs: 300 } });
    t.after(() => b.h.stop());
    const r = await b.open();
    assert.equal(b.h.desktopMarker(), r.body.driveId);
    assert.ok(await until(() => b.h.desktopMarker() === null), 'cleared on an idle end');
    assert.ok(await until(() => b.os.stats.disposed >= 1));
  }
  {
    const s = await signedIn();
    const b = await boot(s);
    const r = await b.open();
    assert.equal(b.h.desktopMarker(), r.body.driveId);
    await b.h.stop();
    assert.equal(b.h.desktopMarker(), null, 'cleared on harness stop');
    assert.ok(b.os.stats.disposed >= 1);
    assert.equal(s.model.calls, 0);
  }
});
