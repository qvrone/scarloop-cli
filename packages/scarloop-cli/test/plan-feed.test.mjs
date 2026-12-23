// The plan on this computer. Each test goes red when its rule breaks.
// Sabotage to try: write the signature or an unknown field into plan.json; chmod 0644; sign the heartbeat prefix;
// drop the "offline" line; print the cached plan as if fresh; skip the 10-minute refresh.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLAN_REFRESH_MS, cleanPlan, createPlanFeed, devicePlanMessage, planFile, planLines, planStatusLine, readPlanCache, readPlanView } from '../src/plan-feed.mjs';
import { tempHome } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const signIn = { apiOrigin: 'https://api.example.test', workspaceId: WS, deviceId: DEVICE };
const T0 = Date.UTC(2026, 10, 15, 21, 40);
const CLOUD = { planId: 'conversa-free', planName: 'Free', status: 'active', renewsAt: '2026-12-01T00:00:00.000Z', limits: { conversations: null, messages: 500 }, budget: { unit: 'messages', spent: 40, limit: 500 }, stripeSecret: 'sk_live_LEAK', signature: 'SIG' };

function setup(answer) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const home = tempHome();
  let clock = T0;
  const calls = [];
  const timers = [];
  const deps = {
    scarloopHome: home, now: () => clock,
    fetch: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); const a = await answer(); if (a === 'down') throw new Error('network'); return new Response(JSON.stringify(a.body ?? {}), { status: a.status }); },
    setInterval: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; }, clearInterval: (t) => { t.cleared = true; },
  };
  return { home, deps, calls, timers, privateKey, publicKey, feed: createPlanFeed({ signIn, privateKey, deps }), tick: (ms) => { clock += ms; } };
}

test('the request is signed over the plan prefix, never the heartbeat prefix', async () => {
  const s = setup(async () => ({ status: 200, body: CLOUD }));
  await s.feed.refresh();
  const c = s.calls[0];
  assert.equal(c.url, `https://api.example.test/api/computers/devices/${DEVICE}/plan`);
  const ok = (msg) => verify(null, Buffer.from(msg), s.publicKey, Buffer.from(c.body.signature, 'base64url'));
  assert.equal(ok(devicePlanMessage(DEVICE, WS, c.body.timestamp)), true);
  assert.equal(ok(`qvrone.device-heartbeat.v1\n${DEVICE}\n${WS}\n${c.body.timestamp}`), false);
  assert.equal(devicePlanMessage('d', 'w', 5), 'qvrone.device-plan.v1\nd\nw\n5');
});

test('the saved file is mode 0600, holds only the plan fields, and no secret, even if the cloud sends extras', async () => {
  const s = setup(async () => ({ status: 200, body: CLOUD }));
  assert.equal(await s.feed.refresh(), true);
  const path = planFile(s.home);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const raw = readFileSync(path, 'utf8');
  for (const bad of ['sk_live_LEAK', 'SIG', 'stripeSecret', 'signature', 'PRIVATE']) assert.equal(raw.includes(bad), false, bad);
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['fetchedAt', 'plan', 'v']);
  assert.deepEqual(readPlanCache(s.home).plan, cleanPlan(CLOUD));
});

test('offline: the saved plan is shown with its age and the line says so; a fresh plan does not say it', async () => {
  let up = true;
  const s = setup(async () => (up ? { status: 200, body: CLOUD } : 'down'));
  await s.feed.refresh();
  assert.equal(s.feed.view().offline, false);
  assert.equal(planLines(s.feed.view(), s.deps.now()).some((l) => l.startsWith('Offline')), false);
  up = false; s.tick(2 * 3_600_000);
  assert.equal(await s.feed.refresh(), false);
  const v = s.feed.view();
  assert.equal(v.offline, true);
  assert.equal(v.plan.planName, 'Free', 'the saved plan is kept');
  const lines = planLines(v, s.deps.now());
  assert.ok(lines.some((l) => /^Offline: .*saved plan, 2 hours old/.test(l)), lines.join('\n'));
  assert.ok(lines.includes('As of 21:40 UTC'));
  assert.match(planStatusLine(v, s.deps.now()), /saved 2 hours ago; the cloud did not answer/);
});

test('plain words: name, state, renewal, what is left, as-of, and the outside-agents note', () => {
  const lines = planLines({ plan: cleanPlan(CLOUD), fetchedAt: T0, offline: false }, T0);
  assert.deepEqual(lines.slice(0, 4), ['Plan: Free (active)', 'Renews: 1 Dec 2026', 'Budget: 40 of 500 messages used, 460 left', 'As of 21:40 UTC']);
  assert.match(lines.at(-1), /own subscription.*Scarloop does not charge for it/);
  const unl = planLines({ plan: cleanPlan({ ...CLOUD, budget: { unit: 'messages', spent: 3, limit: null } }), fetchedAt: T0, offline: false }, T0);
  assert.equal(unl[2], 'Budget: 3 messages used, no limit on this plan');
  assert.match(planLines({ plan: null, offline: true, reason: 'the Qvrone cloud did not answer' }, T0)[0], /No plan is known yet/);
});

test('boot fetch, then a refresh every 10 minutes; stop clears the timer; a refused answer keeps the old plan', async () => {
  let answer = { status: 200, body: CLOUD };
  const s = setup(async () => answer);
  s.feed.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(s.calls.length, 1);
  assert.equal(s.timers[0].ms, PLAN_REFRESH_MS);
  assert.equal(PLAN_REFRESH_MS, 600_000);
  answer = { status: 401, body: {} };
  await s.timers[0].fn(); await new Promise((r) => setImmediate(r));
  assert.equal(s.calls.length, 2);
  assert.equal(s.feed.view().plan.planName, 'Free');
  assert.equal(s.feed.view().offline, true);
  s.feed.stop();
  assert.equal(s.timers[0].cleared, true);
});

test('GET /v1/plan answers the view; other paths and methods are not its', () => {
  const s = setup(async () => ({ status: 200, body: CLOUD }));
  const sent = [];
  const send = (_r, status, body) => sent.push({ status, body });
  assert.equal(s.feed.handle({ method: 'GET', url: '/v1/plan' }, {}, send), true);
  assert.equal(sent[0].status, 200);
  assert.equal(s.feed.handle({ method: 'POST', url: '/v1/plan' }, {}, send), false);
  assert.equal(s.feed.handle({ method: 'GET', url: '/v1/planet' }, {}, send), false);
});

test('with no harness running the saved file answers, marked offline; nothing saved says no plan is known', async () => {
  const s = setup(async () => ({ status: 200, body: CLOUD }));
  await s.feed.refresh();
  const down = async () => ({ status: 0, body: {} });
  const v = await readPlanView({ home: s.home, socket: '/nope', request: down, now: T0 });
  assert.equal(v.offline, true);
  assert.equal(v.plan.planName, 'Free');
  assert.equal(v.reason, 'the harness is not running');
  const empty = tempHome(); mkdirSync(empty, { recursive: true });
  assert.equal((await readPlanView({ home: empty, socket: '/nope', request: down, now: T0 })).plan, null);
  writeFileSync(join(empty, 'plan.json'), '{not json');
  assert.equal((await readPlanView({ home: empty, socket: '/nope', request: down, now: T0 })).plan, null);
});

// Through the real harness: boot fetch, GET /v1/plan, `scarloop plan`, `scarloop status`, then the cloud goes away.
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { login } from '../src/device-login.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, scriptedFetch } from './helpers.mjs';

test('the real harness serves /v1/plan; scarloop plan and status say it in words; offline still shows it with its age', async () => {
  let planUp = true;
  const { fetch, calls } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }],
    [/\/plan$/, () => (planUp ? { status: 200, body: CLOUD } : { status: 503, body: {} })],
  ]);
  const home = tempHome();
  let clock = T0;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, homeDir: realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-'))), sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const hd = makeDeps(opts);
  const h = await startHarness(hd);
  try {
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.filter((c) => /\/plan$/.test(c.url)).length, 1, 'fetched at boot');
    const r = await harnessRequest(h.socketPath, 'GET', '/v1/plan');
    assert.equal(r.status, 200);
    assert.equal(r.body.plan.planName, 'Free');
    assert.equal(JSON.stringify(r.body).includes('sk_live_LEAK'), false);
    const cli = () => ({ ...makeDeps(opts), version: 'test', pathEnv: '', fsOps: { realpath: realpathSync, isExecutable: () => false }, pretty: null, terminal: null });
    const plan = await main(['plan'], cli());
    assert.equal(plan.code, 0);
    assert.match(plan.stdout, /Plan: Free \(active\)\nRenews: 1 Dec 2026\nBudget: 40 of 500 messages used, 460 left\nAs of 21:40 UTC/);
    assert.match(plan.stdout, /Scarloop does not charge for it/);
    assert.match((await main(['status'], cli())).stdout, /  plan: Free, active, renews 1 Dec 2026, as of 21:40 UTC/);
    planUp = false; clock += 3 * 3_600_000;
    await hd.timers.find((t) => t.ms === PLAN_REFRESH_MS).fn();
    const off = await main(['plan'], cli());
    assert.match(off.stdout, /Offline: the cloud answered 503\. This is the saved plan, 3 hours old\./);
    assert.match((await main(['status'], cli())).stdout, /saved 3 hours ago/);
  } finally { await h.stop(); }
  // harness gone: the saved file still answers
  const after = await main(['plan'], { ...makeDeps(opts), version: 'test', pathEnv: '', fsOps: { realpath: realpathSync, isExecutable: () => false }, pretty: null, terminal: null });
  assert.match(after.stdout, /Plan: Free \(active\)/);
  assert.match(after.stdout, /Offline: the harness is not running\./);
});
