// The watcher routes, the person's asks and answers, the run's binding to its watcher, the clock constants and the
// boot check. A real harness on a throwaway home, the real routes over the unix socket, the library's fake
// agent-desktop MCP server as the OS layer (its log is the independent count of presses).
//
//   I3    the constants are read, never numbers: DESKTOP_ASK_TIMEOUT_MS + ACT_BUDGET_MS < DRIVE_STEP_WAIT_MS, the
//         harness's numbers equal the runtime wrapper's, DESKTOP_APPROVAL_TTL_MS > DESKTOP_ASK_TIMEOUT_MS; a harness
//         whose ask timeout + act budget reaches the step wait does not boot; the worst case (348 s per act) is
//         printed. Through the real route: a no, a throw in personAsk, the drive cancelled, and the ask timeout each
//         give zero presses and one DENIED PERSON_DECLINED line.
//   I3c   the driver is never handed the ask id: every drive answer during a pending ask is scanned for it; `drive
//         next` / a `drive step` that outlives its wait is exactly {kind:'waiting'}. Unknown, spent and expired ids
//         are 404 and press nothing; an id is accepted once.
//   I3d   GET /v1/desktop/asks and POST /v1/desktop/answer without the secret, with a wrong one and with an expired
//         registration's are 403 NOT_THE_WATCHER and the ask stays pending; a second watch while one is live is 409
//         WATCHER_BUSY with no secret; the secret is in no other response and no printed line.
//   I3f   (a) the run's watcher stops polling for WATCHER_EXPIRY_MS (fake clock): the open ask is a no (PERSON_DECLINED,
//         zero presses), the run ends DESKTOP_WATCHER_LOST (marker cleared, OS child disposed); (b) a new watcher B
//         registers but cannot answer A's ask, nor an ask planted for A's binding (403/404, untouched, zero presses);
//         (c) a stray act on the ended run is DESKTOP_NO_RUN; (d) a watcher attached BEFORE a new open binds that run
//         and its yes presses once.
//   I21   agentRun with desktop and a provider not named driver throws DESKTOP_RUN_NOT_DRIVEN (re-pinned here).
//   I22   with the secret, GET /v1/desktop/asks lists the pending ask as {id, card, expiresAt}.
//   I22b  the planner side of each new route, pinned by name (watch and answer refuse; asks safe).
//   I26   the desktop run's first turn shows both desktop tools (not behind a search).
//   I45   the real createDriveMcp against the real bridge and routes, small clocks: (a) an ask that outlives the step
//         wait gives "Still running", the next call posts drive/next (no re-post of the consumed turn, no 409), the
//         yes presses once and run_finish is accepted; (b) an unanswered ask times out before the step wait, so the
//         same step returns the next turn and nothing is pressed.
//
// Not claimed here (stated): the 409 of each refuse route while a REAL job planner session is open (the side is
// pinned by name, as U3c does); `scarloop desktop watch` itself (TTY, NOT_A_TTY, the y-only reader) is the CLI unit;
// "no personAsk at all" is the wrapper's own test (desktop-wrapper.test.mjs), a harness always has one; a watcher
// attached by a driver BEFORE the person's (design 8.13) is the stated limit, exercised only as case (d).
// No Scarloop model is ever called: makeProvider throws SCARLOOP_MODEL_FORBIDDEN and every test asserts zero calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import {
  startHarness, ROUTES, DRIVE_STEP_WAIT_MS, DESKTOP_ASK_TIMEOUT_MS, ACT_BUDGET_MS, DESKTOP_CAPTURE_TIMEOUT_MS,
  DESKTOP_ACT_TIMEOUT_MS, DESKTOP_SETTLE_MS, DESKTOP_WORST_CASE_ACT_MS, DESKTOP_WATCHER_LOST, checkDesktopClock,
} from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { auditChainFiles } from '../src/audit.mjs';
import { createWatcherHolder, WATCHER_EXPIRY_MS, WATCHER_SECRET_HEADER } from '../src/desktop-watcher.mjs';
import { createDriveMcp, DRIVE_STILL_RUNNING } from '../src/mcp-stdio.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const FAKE = fileURLToPath(new URL('../../../libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BIN = Object.freeze({ binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64) });
const SNAP = 'computer_use.snapshot';
const ACT = 'computer_use.act';

// ---- the fake OS layer (the trees of desktop-wrapper.test.mjs) -----------------------------------------------------
const calc = (display) => ({
  role: 'window', name: 'Calculator', children: [
    { ref_id: '@S:e1', role: 'button', name: '1', states: ['enabled'] },
    { ref_id: '@S:e2', role: 'button', name: '+', states: ['enabled'] },
    { ref_id: '@S:e3', role: 'statictext', name: 'Display', value: display, states: ['enabled'] },
  ],
});
const snap = (tree) => ({ data: { app: 'Calculator', window: { id: 'w-1', title: 'Calculator' }, ref_count: 3, complete: true, tree } });
const S0 = snap(calc('0'));
const S1 = snap(calc('1'));
// The act's reads: the ref precheck before the card, the precheck before the approved run, the gate, the attempt's
// before, the re-gate the press binds to; then the read-back (the last entry repeats). One fake process per run.
const PRESS_ONE = { snapshots: [S0, S0, S0, S0, S0, S1] };
const press = (over = {}) => ({
  app: 'Calculator', verb: 'click', ref: '@e2', perceivedRole: 'button', perceivedName: '1',
  expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '1' }, ...over,
});

function fakeOs() {
  const dir = mkdtempSync(join(tmpdir(), 'qv-u7b-fake-'));
  const scenarioPath = join(dir, 'scenario.json');
  const logPath = join(dir, 'log.jsonl');
  writeFileSync(scenarioPath, JSON.stringify(PRESS_ONE));
  writeFileSync(logPath, '');
  const stats = { made: 0, disposed: 0 };
  const clientFor = () => {
    stats.made += 1;
    const c = new runtime.AgentDesktopClient({
      command: process.execPath, prefixArgs: [FAKE],
      env: { ...process.env, AGENT_DESKTOP_FAKE_SCENARIO: scenarioPath, AGENT_DESKTOP_FAKE_LOG: logPath }, timeoutMs: 5000,
    });
    const dispose = c.dispose.bind(c);
    c.dispose = async () => { stats.disposed += 1; return dispose(); };
    return c;
  };
  const log = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const clicks = () => log().filter((m) => m.method === 'tools/call' && m.params?.name === 'desktop_click').length;
  return { clientFor, log, clicks, stats };
}

async function signedIn() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'qv-u7b-user-')));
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

function depsFor(s, os, printed, extra = {}) {
  const baseEnv = { ...process.env };
  delete baseEnv.SCARLOOP_TRACE_FILE;
  return {
    ...makeDeps({ ...s.opts, makeProvider: s.makeProvider }),
    desktopWatcher: createWatcherHolder({ now: s.now }),
    desktopFindBinary: () => ({ ...BIN }), desktopRunSeam: true, platform: 'darwin',
    desktopBinaryHooks: { exists: () => true },
    desktopCheckBinary: (c) => ({ binPath: c.binPath, binSha256: c.binSha256 }),
    desktopVersionProbe: async () => '1.2.0',
    desktopPermissions: async () => ({ accessibility: 'granted' }),
    desktopClient: os.clientFor, env: baseEnv, desktopWatchCheckMs: 50,
    print: (text) => { printed.push(String(text)); },
    ...extra,
  };
}

// A GET or POST with the watcher's secret in its header (the form `scarloop desktop watch` uses); no secret: no header.
function withSecret(socketPath, method, path, body, secret) {
  return new Promise((resolve) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...(secret === undefined ? {} : { [WATCHER_SECRET_HEADER]: secret }) };
    const req = request({ socketPath, path, method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let b = {}; try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { b = {}; } resolve({ status: res.statusCode, body: b }); });
    });
    req.once('error', () => resolve({ status: 0, body: {} }));
    req.end(payload);
  });
}

/**
 * A harness with the person's watch A registered through the REAL route, desktop enabled and Calculator's "1" allowed.
 * Every response after the registration is kept in `seen` (the planted-secret and planted-id scans read it).
 */
async function boot(s, extra = {}) {
  const os = fakeOs();
  const printed = [];
  const gateways = [];
  const h = await startHarness(depsFor(s, os, printed, { desktopGatewaySeen: (g) => gateways.push(g), ...extra }));
  const seen = [];
  const keep = (r) => { seen.push(r); return r; };
  const post = async (path, body) => keep(await harnessRequest(h.socketPath, 'POST', path, body));
  const reg = await harnessRequest(h.socketPath, 'POST', '/v1/desktop/watch', {});
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.match(reg.body.secret, /^[0-9a-f]{64}$/);
  const A = { watchId: reg.body.watchId, secret: reg.body.secret };
  assert.equal((await post('/v1/desktop/config', { op: 'enable', consented: true, workspaceId: WS, watcherSecret: A.secret })).status, 200);
  assert.equal((await post('/v1/desktop/rules', { op: 'allow', app: 'Calculator', element: '1', watcherSecret: A.secret })).status, 200);
  const asks = async (secret) => keep(await withSecret(h.socketPath, 'GET', '/v1/desktop/asks', undefined, secret));
  const answer = async (body, secret) => keep(await withSecret(h.socketPath, 'POST', '/v1/desktop/answer', body, secret));
  const open = (body = {}) => post('/v1/drive/open', { prompt: 'press 1 in Calculator', cwd: s.proj, desktop: true, ...body });
  return { h, os, printed, gateways, seen, post, asks, answer, open, A };
}

const auditLines = (h) => auditChainFiles(h.paths.audit).flatMap((f) => readFileSync(f, 'utf8').split('\n').filter(Boolean)).map((l) => JSON.parse(l));
const declined = (h) => auditLines(h).filter((l) => l.tool === ACT && l.state === 'DENIED' && JSON.stringify(l).includes('PERSON_DECLINED')).length;

async function until(pred, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return true; await new Promise((r) => setTimeout(r, 25)); }
  return pred();
}
/** Polls the bound watcher's list until `n` asks are open; returns them. */
async function asksOpen(b, n, secret = b.A.secret) {
  let last = null;
  await until(async () => { last = await b.asks(secret); return last.status === 200 && last.body.asks.length === n; });
  assert.equal(last.status, 200, JSON.stringify(last.body));
  assert.equal(last.body.asks.length, n, JSON.stringify(last.body));
  return last.body.asks;
}
/** Answers every turn with a final text until the run ends; returns the end. */
async function finish(b, driveId, first) {
  let cur = first;
  for (let i = 0; i < 12 && cur?.kind !== 'end'; i += 1) {
    cur = cur?.kind === 'turn'
      ? (await b.post('/v1/drive/step', { driveId, turn: cur.turn, text: 'done' })).body
      : (await b.post('/v1/drive/next', { driveId, waitMs: 2000 })).body;
  }
  return cur;
}
/** The next turn after a step that returned waiting. */
async function nextTurn(b, driveId) {
  for (let i = 0; i < 20; i += 1) {
    const r = (await b.post('/v1/drive/next', { driveId, waitMs: 1000 })).body;
    if (r.kind !== 'waiting') return r;
  }
  return { kind: 'waiting' };
}

test('I3 (unit): checkDesktopClock refuses equal, greater and non-finite or non-positive clocks; accepts strictly below; the defaults pass', { timeout: 20000 }, () => {
  const refuses = (c, label) => assert.throws(() => checkDesktopClock(c), /DESKTOP_CLOCK/, label);
  refuses({ askMs: 400, actBudgetMs: 100, stepWaitMs: 500 }, 'ask + budget === step wait');
  refuses({ askMs: 401, actBudgetMs: 100, stepWaitMs: 500 }, 'ask + budget > step wait');
  refuses({ askMs: 1000, actBudgetMs: 1000, stepWaitMs: 500 }, 'far above');
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, null, '100']) {
    refuses({ askMs: bad, actBudgetMs: 100, stepWaitMs: 500 }, `askMs ${String(bad)}`);
    refuses({ askMs: 100, actBudgetMs: bad, stepWaitMs: 500 }, `actBudgetMs ${String(bad)}`);
    refuses({ askMs: 100, actBudgetMs: 100, stepWaitMs: bad }, `stepWaitMs ${String(bad)}`);
  }
  assert.deepEqual(checkDesktopClock({ askMs: 399, actBudgetMs: 100, stepWaitMs: 500 }), { askMs: 399, actBudgetMs: 100, stepWaitMs: 500 }, 'strictly below: accepted');
  assert.ok(DESKTOP_ASK_TIMEOUT_MS + ACT_BUDGET_MS < DRIVE_STEP_WAIT_MS, 'the default constants fit');
  assert.doesNotThrow(() => checkDesktopClock({ askMs: DESKTOP_ASK_TIMEOUT_MS, actBudgetMs: ACT_BUDGET_MS, stepWaitMs: DRIVE_STEP_WAIT_MS }), 'the defaults pass the check');
});

test('I3: the constants are read, not numbers; the harness and the runtime agree; the approval outlives the ask; worst case printed', (t) => {
  assert.ok(DESKTOP_ASK_TIMEOUT_MS + ACT_BUDGET_MS < DRIVE_STEP_WAIT_MS, 'DESKTOP_ASK_TIMEOUT_MS + ACT_BUDGET_MS < DRIVE_STEP_WAIT_MS');
  assert.equal(DESKTOP_ASK_TIMEOUT_MS, runtime.DESKTOP_ASK_TIMEOUT_MS, 'the harness and the wrapper time asks alike');
  assert.equal(ACT_BUDGET_MS, runtime.ACT_BUDGET_MS);
  assert.ok(runtime.DESKTOP_APPROVAL_TTL_MS > DESKTOP_ASK_TIMEOUT_MS, 'DESKTOP_APPROVAL_TTL_MS > DESKTOP_ASK_TIMEOUT_MS');
  const worst = DESKTOP_CAPTURE_TIMEOUT_MS + DESKTOP_ASK_TIMEOUT_MS + DESKTOP_CAPTURE_TIMEOUT_MS + DESKTOP_ACT_TIMEOUT_MS + DESKTOP_SETTLE_MS + DESKTOP_CAPTURE_TIMEOUT_MS;
  assert.equal(DESKTOP_WORST_CASE_ACT_MS, worst);
  t.diagnostic(`worst case of ONE act: ${worst / 1000} s (captures ${DESKTOP_CAPTURE_TIMEOUT_MS / 1000} x3, ask ${DESKTOP_ASK_TIMEOUT_MS / 1000}, act ${DESKTOP_ACT_TIMEOUT_MS / 1000}, settle ${DESKTOP_SETTLE_MS / 1000}); `
    + `step wait ${DRIVE_STEP_WAIT_MS / 1000} s; a step of N acts takes up to N times that. Not claimed: that the no always arrives before the step returns.`);
  assert.throws(() => checkDesktopClock({ askMs: DRIVE_STEP_WAIT_MS - ACT_BUDGET_MS, actBudgetMs: ACT_BUDGET_MS, stepWaitMs: DRIVE_STEP_WAIT_MS }), /DESKTOP_CLOCK/);
  assert.doesNotThrow(() => checkDesktopClock({ askMs: DESKTOP_ASK_TIMEOUT_MS, actBudgetMs: ACT_BUDGET_MS, stepWaitMs: DRIVE_STEP_WAIT_MS }));
});

async function refusedAtBoot(deps, label) {
  await assert.rejects(async () => {
    const booted = await startHarness(deps);
    await booted.stop();
  }, /DESKTOP_CLOCK/, label);
}

test('I3: a harness whose ask timeout plus act budget reaches the step wait throws at boot', { timeout: 20000 }, async () => {
  const s = await signedIn();
  const os = fakeOs();
  await refusedAtBoot(depsFor(s, os, [], { desktopAskTimeoutMs: DRIVE_STEP_WAIT_MS - ACT_BUDGET_MS }), 'equal: refused');
  await refusedAtBoot(depsFor(s, os, [], { desktopAskTimeoutMs: 400, actBudgetMs: 100, driveStepWaitMs: 500 }), 'small clocks, equal: refused');
  const h = await startHarness(depsFor(s, os, [], { desktopAskTimeoutMs: 399, actBudgetMs: 100, driveStepWaitMs: 500 }));
  await h.stop();
  assert.equal(s.model.calls, 0);
});

// ---- I3 through the real route: no, throw, cancel, timeout ---------------------------------------------------------
test('I3: a no, a throw in personAsk, the drive cancelled, and the ask timeout each give zero presses and one PERSON_DECLINED line', async (t) => {
  const cases = [
    ['no', {}, async (b) => {
      const [ask] = await asksOpen(b, 1);
      assert.equal((await b.answer({ id: ask.id, allow: false }, b.A.secret)).status, 200);
    }],
    ['throw', { desktopPersonAsk: async () => { throw new Error('the window crashed'); } }, async () => {}],
    ['cancel', {}, async (b, driveId) => {
      await asksOpen(b, 1);
      assert.equal((await b.post('/v1/drive/cancel', { driveId })).status, 200);
    }],
    ['timeout', { desktopAskTimeoutMs: 600 }, async (b) => { await asksOpen(b, 1); }],
  ];
  for (const [label, extra, act] of cases) {
    const s = await signedIn();
    const b = await boot(s, extra);
    t.after(() => b.h.stop());
    const r = await b.open();
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.body)}`);
    const driveId = r.body.driveId;
    const step = b.post('/v1/drive/step', { driveId, turn: r.body.turn, calls: [{ name: ACT, args: press() }], waitMs: 300 });
    await act(b, driveId);
    await step;
    assert.ok(await until(() => declined(b.h) === 1), `${label}: one DENIED PERSON_DECLINED line (got ${declined(b.h)})`);
    assert.ok(await until(async () => (await b.asks(b.A.secret)).body.asks?.length === 0), `${label}: no ask left open`);
    assert.equal(b.os.clicks(), 0, `${label}: nothing pressed`);
    if (label !== 'cancel') await b.post('/v1/drive/cancel', { driveId });
    assert.equal(s.model.calls, 0);
  }
});

// ---- I3c / I22: the id never reaches the driver; unknown, spent, expired ------------------------------------------
test('I3c/I22: drive answers while an ask is pending are exactly {kind:"waiting"} and carry no id; unknown, spent and expired ids are 404', async (t) => {
  const s = await signedIn();
  const b = await boot(s, { desktopAskTimeoutMs: 1500 });
  t.after(() => b.h.stop());
  const r = await b.open();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const driveId = r.body.driveId;
  // The first turn shows both desktop tools.
  const firstTurn = r.body.tools.map((x) => x.name);
  for (const n of [SNAP, ACT]) assert.ok(firstTurn.includes(n), `${n} is on the first turn`);

  const driverSaw = [];
  const step = await b.post('/v1/drive/step', { driveId, turn: r.body.turn, calls: [{ name: ACT, args: press() }], waitMs: 300 });
  driverSaw.push(step);
  assert.equal(step.status, 200);
  assert.deepEqual(step.body, { kind: 'waiting' }, 'a step that outlives its wait is exactly waiting');
  const [ask] = await asksOpen(b, 1);
  // The ask as the watcher sees it.
  assert.deepEqual(Object.keys(ask).sort(), ['card', 'expiresAt', 'id']);
  assert.match(ask.card, /^Press: click\nElement: role "button", name "1"\nApp: "Calculator"/);
  const next = await b.post('/v1/drive/next', { driveId, waitMs: 200 });
  driverSaw.push(next);
  assert.deepEqual(next.body, { kind: 'waiting' }, 'drive next during a pending ask is exactly waiting');

  // Unknown id: 404, the ask stays.
  const unknown = await b.answer({ id: randomUUID(), allow: true }, b.A.secret);
  assert.equal(unknown.status, 404);
  assert.equal((await b.asks(b.A.secret)).body.asks.length, 1, 'the real ask is untouched');
  // The real id, once: no.
  assert.equal((await b.answer({ id: ask.id, allow: false }, b.A.secret)).status, 200);
  const spent = await b.answer({ id: ask.id, allow: true }, b.A.secret);
  assert.equal(spent.status, 404, 'a spent id is 404');
  const turn2 = await nextTurn(b, driveId);
  driverSaw.push({ body: turn2 });
  assert.equal(turn2.kind, 'turn', JSON.stringify(turn2).slice(0, 300));

  // Expired: a second act nobody answers; once its timeout passed the id is 404.
  const step2 = await b.post('/v1/drive/step', { driveId, turn: turn2.turn, calls: [{ name: ACT, args: press({ expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '11' } }) }], waitMs: 300 });
  driverSaw.push(step2);
  const [ask2] = await asksOpen(b, 1);
  assert.ok(await until(async () => (await b.asks(b.A.secret)).body.asks.length === 0, 5000), 'the ask timed out');
  const expired = await b.answer({ id: ask2.id, allow: true }, b.A.secret);
  assert.equal(expired.status, 404, 'an expired id is 404');
  const turn3 = await nextTurn(b, driveId);
  driverSaw.push({ body: turn3 });

  // The planted-id scan: neither id appears in anything the driver received.
  for (const id of [ask.id, ask2.id]) {
    for (const x of driverSaw) assert.equal(JSON.stringify(x.body).includes(id), false, `the ask id reached the driver: ${JSON.stringify(x.body).slice(0, 200)}`);
  }
  assert.equal(b.os.clicks(), 0, 'nothing was pressed');
  await b.post('/v1/drive/cancel', { driveId });
  assert.equal(s.model.calls, 0);
});

// ---- I3d: the secret --------------------------------------------------------------------------------------------
test('I3d: asks and answer without the secret, with a wrong one and with an expired one are 403; a second watch is WATCHER_BUSY; the secret is never echoed', async (t) => {
  const s = await signedIn();
  const b = await boot(s);
  t.after(() => b.h.stop());
  const r = await b.open();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const driveId = r.body.driveId;
  const step = b.post('/v1/drive/step', { driveId, turn: r.body.turn, calls: [{ name: ACT, args: press() }], waitMs: 300 });
  const [ask] = await asksOpen(b, 1);
  for (const [label, secret] of [['no secret', undefined], ['wrong secret', 'f'.repeat(64)], ['empty secret', '']]) {
    const l = await b.asks(secret);
    assert.equal(l.status, 403, `${label}: asks`);
    assert.equal(l.body.code, 'NOT_THE_WATCHER');
    const a = await b.answer({ id: ask.id, allow: true }, secret);
    assert.equal(a.status, 403, `${label}: answer`);
    assert.equal(a.body.code, 'NOT_THE_WATCHER');
    // The body form of the secret is read the same way.
    const a2 = await b.answer({ id: ask.id, allow: true, ...(secret === undefined ? {} : { watcherSecret: secret }) });
    assert.equal(a2.status, 403, `${label}: answer (body form)`);
    assert.equal((await b.asks(b.A.secret)).body.asks.length, 1, `${label}: the ask stays pending`);
  }
  // A second watch while A is live: 409 WATCHER_BUSY, no secret.
  const busy = await b.post('/v1/desktop/watch', {});
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'WATCHER_BUSY');
  assert.equal('secret' in busy.body, false);
  assert.equal(b.os.clicks(), 0);
  // The planted-secret scan: no response after the registration and no printed line carries it.
  for (const x of b.seen) assert.equal(JSON.stringify(x.body).includes(b.A.secret), false, `the secret was echoed: ${JSON.stringify(x.body).slice(0, 200)}`);
  assert.equal(b.printed.join('').includes(b.A.secret), false, 'the secret was printed');
  // Expired: no poll for WATCHER_EXPIRY_MS; the old secret is refused on both routes.
  s.tick(WATCHER_EXPIRY_MS);
  assert.equal((await b.asks(b.A.secret)).status, 403, 'expired: asks');
  assert.equal((await b.answer({ id: ask.id, allow: true }, b.A.secret)).status, 403, 'expired: answer');
  await step;
  assert.ok(await until(() => declined(b.h) === 1), 'the expired watcher\'s ask was a no');
  // The slot is free: a new watch registers.
  const again = await b.post('/v1/desktop/watch', {});
  assert.equal(again.status, 200);
  assert.notEqual(again.body.secret, b.A.secret);
  assert.equal(b.os.clicks(), 0, 'nothing was pressed');
  assert.equal(s.model.calls, 0);
});

// ---- I3f: the run is bound to its watcher ---------------------------------------------------------------------------
test('I3f: watcher A expires mid-ask: the ask is a no, the run ends DESKTOP_WATCHER_LOST; watcher B cannot answer A\'s asks; a stray act is DESKTOP_NO_RUN; a new run binds to B', async (t) => {
  const s = await signedIn();
  const b = await boot(s);
  t.after(() => b.h.stop());
  const r = await b.open();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const driveId = r.body.driveId;
  assert.equal(b.h.desktopMarker(), driveId);
  const step = b.post('/v1/drive/step', { driveId, turn: r.body.turn, calls: [{ name: ACT, args: press() }], waitMs: 300 });
  const [askA] = await asksOpen(b, 1);

  // (a) A stops polling; the harness clock passes the expiry. Nobody calls the harness: its own check ends the run.
  s.tick(WATCHER_EXPIRY_MS);
  assert.ok(await until(() => b.h.desktopAskCount() === 0), 'the open ask was settled');
  assert.ok(await until(() => b.h.desktopMarker() === null), 'the marker was cleared');
  assert.ok(await until(() => b.os.stats.disposed >= 1), 'the OS child was disposed');
  await step;
  const end = await finish(b, driveId, { kind: 'waiting' });
  assert.equal(end?.kind, 'end', JSON.stringify(end).slice(0, 300));
  assert.equal(end.result.status, 409);
  assert.equal(end.result.body.code, DESKTOP_WATCHER_LOST, 'the run ended DESKTOP_WATCHER_LOST');
  assert.ok(await until(() => declined(b.h) === 1), 'one PERSON_DECLINED line');
  assert.equal(b.os.clicks(), 0);

  // (b) B registers (the slot is free) and tries to answer A's ask, and an ask planted for A's binding.
  const regB = await b.post('/v1/desktop/watch', {});
  assert.equal(regB.status, 200, JSON.stringify(regB.body));
  const B = { watchId: regB.body.watchId, secret: regB.body.secret };
  const oldA = await b.answer({ id: askA.id, allow: true }, B.secret);
  assert.ok([403, 404].includes(oldA.status), `A's ask: ${oldA.status}`);
  const planted = b.h.plantDesktopAsk({ driveId, watchId: b.A.watchId });
  const byB = await b.answer({ id: planted.id, allow: true }, B.secret);
  assert.equal(byB.status, 403, 'an answer from another watcher is refused');
  assert.equal(byB.body.code, 'NOT_THE_WATCHER');
  assert.equal(planted.open(), true, 'the planted ask is untouched');
  assert.equal(planted.settled(), null);
  assert.equal((await b.asks(B.secret)).body.asks.length, 0, 'B is not shown A\'s asks');

  // (c) A stray act on the ended run's gateway: DESKTOP_NO_RUN, nothing reaches agent-desktop.
  const before = b.os.log().length;
  let text;
  try { text = JSON.stringify(await b.gateways[0].invoke(ACT, { ...press(), workspaceId: WS }, { workspaceId: WS, sessionId: 'device-x', idempotencyKey: 'stray-act' })); } catch (error) { text = String(error?.message ?? error); }
  assert.match(text, /DESKTOP_NO_RUN/);
  assert.equal(b.os.log().length, before);

  // (d) B was attached BEFORE this open: the new run is bound to B, and B's yes presses once.
  const r2 = await b.open();
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const step2 = await b.post('/v1/drive/step', { driveId: r2.body.driveId, turn: r2.body.turn, calls: [{ name: ACT, args: press() }], waitMs: 300 });
  assert.equal(step2.status, 200);
  const [askB] = await asksOpen(b, 1, B.secret);
  assert.equal((await b.answer({ id: askB.id, allow: true }, B.secret)).status, 200);
  const after = await nextTurn(b, r2.body.driveId);
  assert.notEqual(after.kind, 'waiting');
  assert.ok(await until(() => b.os.clicks() === 1), `one press after B's yes (got ${b.os.clicks()})`);
  await b.post('/v1/drive/cancel', { driveId: r2.body.driveId });
  assert.equal(b.os.clicks(), 1, 'one yes, one press');
  assert.equal(s.model.calls, 0);
});

test('I21: agentRun with desktop and a provider not named driver throws DESKTOP_RUN_NOT_DRIVEN', async (t) => {
  const s = await signedIn();
  const b = await boot(s);
  t.after(() => b.h.stop());
  const notDriver = { name: 'sarvam', chat: async () => { throw new Error('asked'); } };
  await assert.rejects(b.h.agentRunForTest('press 1', s.proj, undefined, [], { desktop: true, driven: true, provider: notDriver, desktopGateway: {} }), (e) => e.code === 'DESKTOP_RUN_NOT_DRIVEN');
  await assert.rejects(b.h.agentRunForTest('press 1', s.proj, undefined, [], { desktop: true, driven: false, provider: { ...notDriver, name: 'driver' }, desktopGateway: {} }), (e) => e.code === 'DESKTOP_RUN_NOT_DRIVEN');
  assert.equal(s.model.calls, 0);
});

test('I22b: the planner side of each desktop route, pinned by name', () => {
  // The test's own table: flipping any refuse route to safe goes red here.
  const expected = {
    'POST /v1/desktop/watch': 'refuse',
    'POST /v1/desktop/answer': 'refuse',
    'POST /v1/desktop/config': 'refuse',
    'POST /v1/desktop/rules': 'refuse',
    'GET /v1/desktop/asks': 'safe',
  };
  for (const [key, side] of Object.entries(expected)) {
    const [method, path] = key.split(' ');
    const entry = ROUTES.find((r) => r.method === method && r.path === path);
    assert.ok(entry, `${key} is in ROUTES`);
    assert.equal(entry.planner, side, `${key} is ${side}`);
  }
});

// ---- I45: the MCP stall --------------------------------------------------------------------------------------------
function mcpFor(b, s, { stepWaitMs = null } = {}) {
  const posts = [];
  const harness = async (method, path, body) => {
    const sent = path === '/v1/drive/step' && stepWaitMs !== null ? { ...body, waitMs: stepWaitMs } : body;
    posts.push({ path, turn: body?.turn ?? null });
    return b.post(path, sent);
  };
  const handle = createDriveMcp({ harness, version: '0.0.0-test', task: 'press 1 in Calculator', cwd: s.proj, desktop: true });
  let n = 0;
  const call = async (method, params) => {
    n += 1;
    const r = await handle({ jsonrpc: '2.0', id: n, method, params });
    return r;
  };
  const textOf = (r) => String(r?.result?.content?.[0]?.text ?? r?.error?.message ?? '');
  return { call, posts, textOf };
}

test('I45 (a): an ask that outlives the step wait: "Still running", then drive/next (no re-post, no 409); the yes presses once; run_finish is accepted', async (t) => {
  const s = await signedIn();
  const b = await boot(s, { desktopAskTimeoutMs: 3000, actBudgetMs: 500, driveStepWaitMs: 5000 });
  t.after(() => b.h.stop());
  // The step wait seen by this step is shorter than the ask (a slow person), set on the step itself.
  const m = mcpFor(b, s, { stepWaitMs: 300 });
  const list = await m.call('tools/list', {});
  const names = (list.result?.tools ?? []).map((x) => x.name);
  assert.ok(names.includes('computer_use__act'), JSON.stringify(names));
  const replies = [];
  const c1 = await m.call('tools/call', { name: 'computer_use__act', arguments: press() });
  replies.push(m.textOf(c1));
  assert.equal(m.textOf(c1), DRIVE_STILL_RUNNING, 'call 1: still running');
  const [ask] = await asksOpen(b, 1);
  assert.equal((await b.answer({ id: ask.id, allow: true }, b.A.secret)).status, 200);
  const c2 = await m.call('tools/call', { name: 'computer_use__snapshot', arguments: { app: 'Calculator' } });
  replies.push(m.textOf(c2));
  assert.equal(m.posts.at(-1).path, '/v1/drive/next', 'call 2 posted drive/next');
  assert.notEqual(m.textOf(c2), DRIVE_STILL_RUNNING, 'call 2 returned the new turn');
  assert.ok(await until(() => b.os.clicks() === 1), 'the yes pressed once');
  const c3 = await m.call('tools/call', { name: 'run_finish', arguments: { answer: 'pressed 1' } });
  replies.push(m.textOf(c3));
  assert.notEqual(c3.result?.isError, true, `run_finish accepted: ${m.textOf(c3).slice(0, 200)}`);
  // No consumed turn was posted twice, and no reply anywhere was a 409.
  const steps = m.posts.filter((p) => p.path === '/v1/drive/step').map((p) => p.turn);
  assert.equal(new Set(steps).size, steps.length, `a turn was re-posted: ${JSON.stringify(steps)}`);
  for (const x of replies) assert.doesNotMatch(x, /409|DRIVE_NO_SUCH_TURN/);
  for (const x of b.seen) assert.notEqual(x.status, 409, JSON.stringify(x.body).slice(0, 200));
  assert.equal(b.os.clicks(), 1);
  assert.equal(s.model.calls, 0);
});

test('I45 (b): an unanswered ask times out before the step wait, so the same step returns the next turn; nothing pressed', async (t) => {
  const s = await signedIn();
  const b = await boot(s, { desktopAskTimeoutMs: 800, actBudgetMs: 500, driveStepWaitMs: 8000 });
  t.after(() => b.h.stop());
  const m = mcpFor(b, s);
  await m.call('tools/list', {});
  const c1 = await m.call('tools/call', { name: 'computer_use__act', arguments: press() });
  assert.notEqual(m.textOf(c1), DRIVE_STILL_RUNNING, 'no waiting: the no came before the step wait');
  assert.equal(c1.result?.isError, undefined, m.textOf(c1).slice(0, 200));
  assert.match(m.textOf(c1), /PERSON_DECLINED/, 'the turn carries the act\'s refusal');
  assert.equal(b.os.clicks(), 0);
  assert.ok(await until(() => declined(b.h) === 1));
  assert.equal(s.model.calls, 0);
});
