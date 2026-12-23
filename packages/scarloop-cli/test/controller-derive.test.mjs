// -addendum-1 A1b: the derived go wired into the real harness. Written BEFORE the wiring.
//
//   W-A (fakes)  `scarloop controller run` from a terminal (origin terminal, no ref) with a live bound watch window, on a Calculator whose OS
//                identity is Apple's com.apple.calculator: "add 12 and 30" ends done_proven at 42 with NO card (the wrapper's own
//                stats.asked is 0), every press went to the Calculator once, each approval record says rule:act_rule@3, every press has a
//                signed desktop.derive line carrying its act field, the audit chain verifies, and the watch window got a line per press.
//   AI13         the same run with a `ref` (a panel job's shape) even with origin terminal, or with no origin at all: not present, so the
//                seed presses (on probation) are not derived: every press asks as today.
//   AI17         an identity the OS could not read, and a team-signed app that calls itself com.apple.calculator: every press asks.
//   probation    the five clean seed presses are counted in the signed classes file; a second run presses unwatched; a surprise (a sheet
//                appears) stops the run with `surprise` and the key is demoted in the signed audit (the next run asks for it).
//   AI13-grad the same, on a key that has GRADUATED (five clean presses): a ref, or no origin, still asks for every
//   press.
//   surprise-b   a background app appearing during a watched press stops the run and does NOT demote the key (finding 3).
//   AI16         the response carries the wrapper's own count: asked equals the cards the watcher saw.
//   stop         typing `stop` in the watch window ends the run; nothing more is pressed.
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
import { verifyAudit } from '../src/audit.mjs';
import { controllerRunBody } from '../src/controller-run.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { makeAdapter } from './acp-model-helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const { ACT_RULE_ID, ACT_RULE_VERSION } = await import('../dist/act-rule.mjs');
const FAKE_CALC = fileURLToPath(new URL('./fixtures/fake-calculator-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BIN = Object.freeze({ binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64) });
const WORDS = 'Use Calculator to add 12 and 30.';
const KEYS_USED = ['1', '2', 'Add', '3', '0', 'Equals'];
const steps = (names) => names.map((name) => ({ verb: 'press', role: 'button', name, slot: null }));
const PLAN = JSON.stringify({ steps: [{ verb: 'open', role: 'application', name: 'Calculator', slot: null }, ...steps(KEYS_USED)] });
const APPLE = { status: 'read', bundleId: 'com.apple.calculator', appPath: '/System/Applications/Calculator.app', signature: { kind: 'apple' }, adapterBundleId: 'com.apple.calculator' };

function fakeOs({ surprise = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-a1b-os-'));
  const logPath = join(dir, 'log.jsonl');
  writeFileSync(logPath, '');
  const clientFor = () => new runtime.AgentDesktopClient({ command: process.execPath, prefixArgs: [FAKE_CALC], env: { ...process.env, AGENT_DESKTOP_FAKE_LOG: logPath, AGENT_DESKTOP_FAKE_SHAPE: 'real', AGENT_DESKTOP_FAKE_SURPRISE: surprise }, timeoutMs: 5000 });
  const log = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const clicks = () => log().filter((m) => m.method === 'tools/call' && m.params?.name === 'desktop_click');
  return { clientFor, clicks };
}

async function boot({ identity = APPLE, surprise = '', home: given = null, newAppFromCall = null } = {}) {
  let listCalls = 0;
  const home = given ?? tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'qv-a1b-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome };
  if (!given) await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const adapter = makeAdapter({ replies: [PLAN, PLAN, PLAN], models: ['default', 'sonnet'] });
  const os = fakeOs({ surprise });
  const cards = [];
  const w = createWatcherHolder({ now: () => 1_000_000 });
  const env = { ...process.env, PATH: adapter.dir };
  delete env.SCARLOOP_TRACE_FILE;
  const deps = {
    ...makeDeps({ ...opts, makeProvider: undefined }),
    desktopWatcher: w, desktopFindBinary: () => ({ ...BIN }), desktopRunSeam: true, platform: 'darwin',
    desktopBinaryHooks: { exists: () => true }, desktopCheckBinary: (c) => ({ binPath: c.binPath, binSha256: c.binSha256 }),
    desktopVersionProbe: async () => '1.2.0', desktopPermissions: async () => ({ accessibility: 'granted' }),
    desktopClient: os.clientFor, env,
    desktopPersonAsk: async (view) => { cards.push(view); return true; },
    // the OS identity and app list
    desktopAppIdentity: async () => identity,
    desktopListApps: async () => {
      listCalls += 1;
      const apps = [{ name: 'Calculator', pid: 4242, bundle_id: 'com.apple.calculator' }];
      if (newAppFromCall !== null && listCalls >= newAppFromCall) apps.push({ name: 'Backup Helper', pid: 9999, bundle_id: 'com.example.helper' });
      return { ok: true, data: { apps } };
    },
  };
  const h = await startHarness(deps);
  const { secret } = w.register();
  const post = (path, body) => harnessRequest(h.socketPath, 'POST', path, body, 60_000);
  const get = (path) => harnessRequest(h.socketPath, 'GET', path, undefined, 10_000, { 'x-scarloop-watcher-secret': secret });
  const en = await post('/v1/desktop/config', { op: 'enable', consented: true, workspaceId: WS, watcherSecret: secret });
  assert.equal(en.status, 200, JSON.stringify(en.body));
  for (const element of KEYS_USED) {
    const al = await post('/v1/desktop/rules', { op: 'allow', app: 'Calculator', element, watcherSecret: secret });
    assert.equal(al.status, 200, JSON.stringify(al.body));
  }
  const run = (body = {}) => post('/v1/controller/run', { words: WORDS, app: 'Calculator', done: '42', ...body });
  const auditText = () => readFileSync(join(home, 'data', 'audit.jsonl'), 'utf8');
  const auditLines = () => auditText().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { h, run, os, cards, post, get, secret, home, auditLines, auditText };
}

test('the terminal command sends origin terminal and no ref', () => {
  const b = controllerRunBody(WORDS, { app: 'Calculator', done: '42' });
  assert.equal(b.origin, 'terminal');
  assert.equal(Object.hasOwn(b, 'ref'), false);
  assert.equal(b.words, WORDS);
});

test('W-A (fakes): a terminal run with a live bound watcher presses the seed keys with no card; every go is the rule\'s, signed with its facts', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  const r = await b.run({ origin: 'terminal' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.word, 'done_proven', JSON.stringify(r.body).slice(0, 2000));
  assert.deepEqual(r.body.claim, { said: 'done', truth: 'done' });
  assert.equal(b.cards.length, 0, 'no card reached the watch window');
  assert.equal(r.body.asks.asked, 0, 'the wrapper\'s own count says 0');
  assert.equal(r.body.asks.derived, KEYS_USED.length);
  assert.equal(b.os.clicks().length, KEYS_USED.length, 'each key reached the Calculator once');
  const lines = b.auditLines();
  const derives = lines.filter((l) => l.tool === 'desktop.derive');
  assert.equal(derives.length, KEYS_USED.length, 'one signed derive line per press');
  for (const d of derives) {
    assert.equal(d.ruleId, 'act_rule.desktop_undoable');
    assert.equal(d.act.ruleId, 'act_rule');
    assert.ok(d.act.facts.some((f) => f[0] === 'app_identity' && f[1] === 'com.apple.calculator'));
    assert.ok(d.act.facts.length <= 16);
  }
  const v = verifyAudit(b.auditText(), b.h.publicKey);
  assert.equal(v.ok, true, JSON.stringify(v));
  // the five clean seed presses were counted in the signed classes file: graduated
  assert.ok(lines.some((l) => l.tool === 'desktop.classes' && /^desktop\.classes_write:[0-9a-f]{12}$/.test(l.ruleId) && l.state === 'VERIFIED'));
  assert.equal(r.body.approvals.length, KEYS_USED.length);
  assert.equal(r.body.approvals.every((a) => a === 'rule:' + ACT_RULE_ID + '@' + ACT_RULE_VERSION), true, JSON.stringify(r.body.approvals));
  // the watch window was told each press
  const notes = await b.get('/v1/desktop/asks');
  assert.ok(Array.isArray(notes.body.notes) && notes.body.notes.length >= KEYS_USED.length, JSON.stringify(notes.body));
  assert.ok(notes.body.notes.some((n) => /pressing button "1" in Calculator/.test(n.text)));
  // probation: the first five seed presses were watched and clean; the app then graduated, so the last presses were not watched
  assert.equal(notes.body.notes.filter((n) => /nothing unexpected \(\d of 5 watched presses\)/.test(n.text)).length, 5, JSON.stringify(notes.body.notes.map((n) => n.text)));
  assert.ok(notes.body.notes.some((n) => /^pressed button "Equals" in Calculator: read back verified$/.test(n.text)));
  // a second run on the graduated app: still no card, nothing watched
  const again = await b.run({ origin: 'terminal' });
  assert.equal(again.body.asks.asked, 0);
  assert.equal(b.cards.length, 0);
  const notes2 = (await b.get('/v1/desktop/asks')).body.notes;
  assert.equal(notes2.filter((n) => /watched presses/.test(n.text)).length, 0, 'graduated: nothing watched on the second run');
});

test('AI13: a ref (a panel job\'s shape), even with origin terminal, or no origin at all, is not present: the seed presses ask as today', async (t) => {
  for (const body of [{ origin: 'terminal', ref: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f' }, {}]) {
    const b = await boot();
    const r = await b.run(body);
    await b.h.stop();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(b.cards.length, KEYS_USED.length, JSON.stringify(body));
    assert.equal(r.body.asks.asked, b.cards.length, 'AI16: the wrapper\'s count equals the cards seen');
    assert.equal(r.body.asks.derived, 0);
  }
});

test('AI13-grad: a GRADUATED key with a ref (a panel job), or no origin, is not pressed by itself: every press asks as today', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  const first = await b.run({ origin: 'terminal' });
  assert.equal(first.body.word, 'done_proven', JSON.stringify(first.body).slice(0, 600));
  assert.equal(b.cards.length, 0, 'graduated by a present, watched run');
  let expectedCards = 0;
  for (const body of [{ origin: 'terminal', ref: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f' }, {}]) {
    const r = await b.run(body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    expectedCards += KEYS_USED.length;
    assert.equal(b.cards.length, expectedCards, JSON.stringify(body));
    assert.equal(r.body.asks.derived, 0, JSON.stringify(body));
  }
});

test('surprise (b): a background app appearing during a watched press stops the run and the key is not demoted', async (t) => {
  const b = await boot({ newAppFromCall: 4 });
  t.after(() => b.h.stop());
  const r = await b.run({ origin: 'terminal' });
  assert.equal(r.body.word, 'surprise', JSON.stringify(r.body).slice(0, 1500));
  assert.equal(b.os.clicks().length, 2, 'pressed 1 and 2, then stopped');
  assert.equal(b.auditLines().filter((l) => l.tool === 'desktop.classes' && /^desktop\.class_demote:/.test(l.ruleId)).length, 0, 'no demotion line');
  const notes = (await b.get('/v1/desktop/asks')).body.notes.map((n) => n.text);
  assert.ok(notes.some((x) => /new app/.test(x)), notes.join(' | '));
  const again = await b.run({ origin: 'terminal' });
  assert.equal(b.cards.length, 0, 'the next run still derives the key: it was not demoted');
  assert.equal(again.body.asks.asked, 0);
});

test('AI17: an unreadable identity, or a team-signed com.apple.calculator, gets no seed row: every press asks', async (t) => {
  for (const identity of [{ status: 'unreadable', reason: 'x' }, { ...APPLE, signature: { kind: 'team', teamId: 'ABCDE12345' } }]) {
    const b = await boot({ identity });
    const r = await b.run({ origin: 'terminal' });
    await b.h.stop();
    assert.equal(b.cards.length, KEYS_USED.length, JSON.stringify(identity));
    assert.equal(r.body.asks.derived, 0);
  }
});

test('probation: a surprise (a sheet appears after a key) stops the run with `surprise`, demotes the key in the signed audit, and nothing more is pressed', async (t) => {
  const b = await boot({ surprise: '2' });
  t.after(() => b.h.stop());
  const r = await b.run({ origin: 'terminal' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.word, 'surprise', JSON.stringify(r.body).slice(0, 1500));
  assert.equal(b.os.clicks().length, 2, 'pressed 1 and 2, then stopped');
  const demotes = b.auditLines().filter((l) => l.tool === 'desktop.classes' && /^desktop\.class_demote:/.test(l.ruleId));
  assert.equal(demotes.length, 1);
});

test('stop: typing stop in the watch window ends the run and nothing more is pressed', async (t) => {
  const b = await boot();
  t.after(() => b.h.stop());
  let stopped = null;
  const running = b.run({ origin: 'terminal' });
  // stop as soon as the first press was announced
  for (let i = 0; i < 400 && stopped === null; i += 1) {
    const n = await b.get('/v1/desktop/asks');
    if ((n.body.notes ?? []).length > 0) stopped = await b.post('/v1/desktop/stop', { watcherSecret: b.secret });
    else await new Promise((res) => setTimeout(res, 10));
  }
  assert.equal(stopped?.status, 200, JSON.stringify(stopped?.body));
  const r = await running;
  assert.notEqual(r.body.word, 'done_proven');
  assert.ok(b.os.clicks().length < KEYS_USED.length, `stopped before the end (${b.os.clicks().length} presses)`);
});
