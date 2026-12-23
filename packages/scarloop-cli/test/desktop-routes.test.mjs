// The desktop config and rules routes, recordRuleChange and the signedDigest rebuild at boot. A real harness on a
// throwaway home; the watcher is registered through the injectable holder (deps.desktopWatcher; U7 adds POST
// /v1/desktop/watch). No model is ever called: every harness gets a makeProvider that throws SCARLOOP_MODEL_FORBIDDEN,
// and each test asserts it ran zero times. Not claimed here: the 409 of every write route while a real planner session
// is open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, renameSync as renameReal, rmSync as rmReal, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness, ROUTES, routePath, ruleChangeCode, DESKTOP_RULES_TOOL } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { auditChainFiles } from '../src/audit.mjs';
import { appFileId, appKey, desktopStore, sha256Hex } from '../src/desktop-store.mjs';
import { createWatcherHolder, WATCHER_EXPIRY_MS, WATCHER_SECRET_HEADER } from '../src/desktop-watcher.mjs';
import { fakeKeychain, filesUnder, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BIN = Object.freeze({ binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64) });

async function signedIn() {
  const home = tempHome();
  const kc = fakeKeychain();
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 204 }],
  ]);
  let clock = 1_000_000;
  const now = () => clock;
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const model = { calls: 0 };
  const makeProvider = () => { model.calls += 1; throw new Error('SCARLOOP_MODEL_FORBIDDEN'); };
  return { home, now, model, tick: (ms) => { clock += ms; }, deps: (extra = {}) => ({ ...makeDeps({ ...opts, makeProvider }), ...extra }) };
}

// A harness with an injected watcher holder on the harness clock. Returns { h, w, secret } (w.register() already called).
async function boot(s, extra = {}) {
  const w = createWatcherHolder({ now: s.now });
  const h = await startHarness(s.deps({ desktopWatcher: w, desktopFindBinary: () => ({ ...BIN }), ...extra }));
  const { secret } = w.register();
  return { h, w, secret };
}

const post = (h, path, body) => harnessRequest(h.socketPath, 'POST', path, body);
const get = (h, path) => harnessRequest(h.socketPath, 'GET', path);
const rules = (h, body, secret) => post(h, '/v1/desktop/rules', { ...body, ...(secret === undefined ? {} : { watcherSecret: secret }) });
const config = (h, body, secret) => post(h, '/v1/desktop/config', { workspaceId: WS, ...body, ...(secret === undefined ? {} : { watcherSecret: secret }) });

// Every audit line across rotation, parsed.
const auditLines = (h) => auditChainFiles(h.paths.audit).flatMap((f) => readFileSync(f, 'utf8').split('\n').filter(Boolean));
const parsed = (h) => auditLines(h).map((l) => JSON.parse(l));
const ruleLines = (h) => parsed(h).filter((r) => r.tool === DESKTOP_RULES_TOOL);
// A line without its signature (a base64url signature may hold any short string by chance).
const unsigned = (r) => { const { sig: _sig, ...rest } = r; return JSON.stringify(rest); };

// Every file under <home>/desktop with the sha256 of its bytes ({} when there is no folder).
function desktopFiles(home) {
  const dir = join(home, 'desktop');
  if (!existsSync(dir)) return {};
  return Object.fromEntries(filesUnder(dir).sort().map((f) => [f, sha256Hex(readFileSync(f))]));
}
const rulesFileOf = (home, app) => join(home, 'desktop', 'rules', appFileId(app) + '.json');
const configFileOf = (home) => join(home, 'desktop', 'config.json');

// A POST with the secret in the header (the form `scarloop desktop watch` may use).
function postWithHeader(socketPath, path, body, secret) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body);
    const req = request({ socketPath, path, method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), [WATCHER_SECRET_HEADER]: secret } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let b = {}; try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { b = {}; } resolve({ status: res.statusCode, body: b }); });
    });
    req.once('error', () => resolve({ status: 0, body: {} }));
    req.end(payload);
  });
}

test('watcher holder: one live registration, WATCHER_BUSY while live, expiry on the injected clock, verify only the live secret', () => {
  let t = 0;
  const w = createWatcherHolder({ now: () => t });
  assert.equal(w.current(), null);
  const a = w.register();
  assert.match(a.secret, /^[0-9a-f]{64}$/);
  assert.throws(() => w.register(), (e) => e.code === 'WATCHER_BUSY');
  assert.equal(w.verify(a.secret), true);
  assert.equal(w.verify('0'.repeat(64)), false);
  assert.equal(w.verify(undefined), false);
  assert.equal(w.verify(''), false);
  assert.equal(JSON.stringify(w.current()).includes(a.secret), false, 'current() never carries the secret');
  t += WATCHER_EXPIRY_MS - 1;
  assert.equal(w.touch(a.secret), true, 'a poll inside the window refreshes it');
  t += WATCHER_EXPIRY_MS - 1;
  assert.equal(w.verify(a.secret), true);
  t += 1;
  assert.equal(w.verify(a.secret), false, 'no poll for 10 s: expired');
  assert.equal(w.touch(a.secret), false, 'an expired registration cannot revive itself');
  assert.equal(w.current(), null);
  const b = w.register();
  assert.notEqual(b.secret, a.secret);
  assert.equal(w.verify(a.secret), false, 'the old secret stays dead after a new registration');
  assert.equal(w.verify(b.secret), true);
});

test('I3e: without the secret, with a wrong one, and with an expired one: 403 NOT_THE_WATCHER, no file written, no signed line', async (t) => {
  const s = await signedIn();
  const { h, secret } = await boot(s);
  t.after(() => h.stop());
  // One signed rule first, so forget and disable have something they could change.
  assert.equal((await rules(h, { op: 'allow', app: 'Mail', element: 'Save' }, secret)).status, 200);
  const files0 = desktopFiles(s.home);
  const lines0 = auditLines(h).length;
  const attempts = [
    ['/v1/desktop/rules', { op: 'allow', app: 'Notes', element: 'Save' }],
    ['/v1/desktop/rules', { op: 'forget', app: 'Mail' }],
    ['/v1/desktop/config', { op: 'enable', consented: true, workspaceId: WS }],
    ['/v1/desktop/config', { op: 'disable', workspaceId: WS }],
  ];
  const check = async (label, s2) => {
    for (const [path, body] of attempts) {
      const r = await post(h, path, { ...body, ...(s2 === undefined ? {} : { watcherSecret: s2 }) });
      assert.equal(r.status, 403, `${label} ${path} ${body.op}`);
      assert.equal(r.body.code, 'NOT_THE_WATCHER');
      assert.equal(JSON.stringify(r.body).includes(secret), false, 'the secret is never echoed');
      assert.deepEqual(desktopFiles(s.home), files0, `${label} ${body.op}: files byte-identical`);
      assert.equal(auditLines(h).length, lines0, `${label} ${body.op}: no signed line`);
    }
  };
  await check('no secret', undefined);
  await check('wrong secret', 'f'.repeat(64));
  // The wrong secret in the header is refused the same way.
  const hdr = await postWithHeader(h.socketPath, '/v1/desktop/rules', { op: 'allow', app: 'Notes', element: 'Save' }, 'f'.repeat(64));
  assert.equal(hdr.status, 403);
  s.tick(WATCHER_EXPIRY_MS);
  await check('expired secret', secret);
  assert.equal(s.model.calls, 0);
});

test('I3e: the secret in the header is accepted like the body field', async (t) => {
  const s = await signedIn();
  const { h, secret } = await boot(s);
  t.after(() => h.stop());
  const r = await postWithHeader(h.socketPath, '/v1/desktop/rules', { op: 'allow', app: 'Mail', element: 'Save' }, secret);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await get(h, '/v1/desktop/rules?app=Mail')).body.allowedElementNames, ['Save']);
  assert.equal(s.model.calls, 0);
});

test('I3e/I39b: Send is RISKY_NAME (nothing written, nothing signed); with allowRiskyName it is written and signed allow_risky', async (t) => {
  const s = await signedIn();
  const { h, secret } = await boot(s);
  t.after(() => h.stop());
  const files0 = desktopFiles(s.home);
  const lines0 = auditLines(h).length;
  const refused = await rules(h, { op: 'allow', app: 'Mail', element: 'Send' }, secret);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'RISKY_NAME');
  assert.deepEqual(desktopFiles(s.home), files0);
  assert.equal(auditLines(h).length, lines0);
  // A word that only contains a risky word is not refused.
  assert.equal((await rules(h, { op: 'allow', app: 'Mail', element: 'Sender' }, secret)).status, 200);
  const ok = await rules(h, { op: 'allow', app: 'Mail', element: 'Send', allowRiskyName: true }, secret);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.op, 'allow_risky');
  const pair = ruleLines(h).slice(-2);
  assert.deepEqual(pair.map((r) => r.state), ['PENDING', 'VERIFIED']);
  for (const r of pair) {
    assert.equal(r.ruleId, 'ask_or_act.rules_allow_risky:' + appKey('Mail'));
    assert.equal(r.ruleVersion, 1);
    for (const planted of ['Mail', 'Send', 'Sender']) assert.equal(unsigned(r).includes(planted), false, `${planted} in a signed line`);
  }
  assert.equal(pair[1].readbackDigest, sha256Hex(readFileSync(rulesFileOf(s.home, 'Mail'))));
  assert.deepEqual((await get(h, '/v1/desktop/rules?app=Mail')).body.allowedElementNames, ['Sender', 'Send']);
  assert.equal(s.model.calls, 0);
});

test('I3e/I39b: consent words are CONSENT_NAME even with allowRiskyName; deny-listed app and empty name are refused; each writes and signs nothing', async (t) => {
  const s = await signedIn();
  const { h, secret } = await boot(s);
  t.after(() => h.stop());
  const files0 = desktopFiles(s.home);
  const lines0 = auditLines(h).length;
  const cases = [
    [{ op: 'allow', app: 'Mail', element: 'Accept' }, 409, 'CONSENT_NAME'],
    [{ op: 'allow', app: 'Mail', element: 'Accept', allowRiskyName: true }, 409, 'CONSENT_NAME'],
    [{ op: 'allow', app: 'Mail', element: 'I Agree', allowRiskyName: true }, 409, 'CONSENT_NAME'],
    [{ op: 'allow', app: 'Mail', element: 'OK' }, 409, 'CONSENT_NAME'],
    [{ op: 'allow', app: 'Terminal', element: 'Save' }, 409, 'DESKTOP_APP_DENIED'],
    [{ op: 'allow', app: 'Safari.app', element: 'Save' }, 409, 'DESKTOP_APP_DENIED'],
    [{ op: 'allow', app: 'Mail', element: '' }, 400, 'EMPTY_NAME'],
    [{ op: 'allow', app: 'Mail', element: '   ' }, 400, 'EMPTY_NAME'],
    [{ op: 'allow', app: 'Mail', element: 'Save', workspaceId: OTHER_WS }, 409, 'DESKTOP_WORKSPACE_MISMATCH'],
  ];
  for (const [body, status, code] of cases) {
    const r = await rules(h, body, secret);
    assert.equal(r.status, status, JSON.stringify(body) + ' ' + JSON.stringify(r.body));
    assert.equal(r.body.code, code, JSON.stringify(body));
    assert.deepEqual(desktopFiles(s.home), files0, JSON.stringify(body));
    assert.equal(auditLines(h).length, lines0, JSON.stringify(body));
  }
  // Words that only contain a consent word are written.
  for (const name of ['Accepted', 'Okayama', 'Yesterday']) assert.equal((await rules(h, { op: 'allow', app: 'Mail', element: name }, secret)).status, 200, name);
  assert.equal(s.model.calls, 0);
});

test('I3e/I37: enable needs consented:true and the signed-in workspace; it writes the found binary and signs rules_enable:config', async (t) => {
  const s = await signedIn();
  const { h, secret } = await boot(s);
  t.after(() => h.stop());
  const lines0 = auditLines(h).length;
  for (const [body, code] of [
    [{ op: 'enable' }, 'CONSENT_REQUIRED'],
    [{ op: 'enable', consented: 'yes' }, 'CONSENT_REQUIRED'],
    [{ op: 'enable', consented: true, workspaceId: OTHER_WS }, 'DESKTOP_WORKSPACE_MISMATCH'],
  ]) {
    const r = await config(h, body, secret);
    assert.equal(r.status, 409, JSON.stringify(body));
    assert.equal(r.body.code, code);
    assert.equal(existsSync(configFileOf(s.home)), false);
    assert.equal(auditLines(h).length, lines0);
  }
  const ok = await config(h, { op: 'enable', consented: true }, secret);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const c = JSON.parse(readFileSync(configFileOf(s.home), 'utf8'));
  assert.deepEqual(c, { v: 1, enabled: true, workspaceId: WS, binPath: BIN.binPath, binSha256: BIN.binSha256, hostApp: null });
  const pair = ruleLines(h).slice(-2);
  assert.deepEqual(pair.map((r) => [r.state, r.ruleId, r.ruleVersion]), [['PENDING', 'ask_or_act.rules_enable:config', 1], ['VERIFIED', 'ask_or_act.rules_enable:config', 1]]);
  assert.equal(pair[1].readbackDigest, sha256Hex(readFileSync(configFileOf(s.home))));
  // host then disable keep each other's fields; each is one signed pair.
  assert.equal((await config(h, { op: 'host', hostApp: 'Notes' }, secret)).status, 200);
  assert.equal((await config(h, { op: 'disable' }, secret)).status, 200);
  const d = JSON.parse(readFileSync(configFileOf(s.home), 'utf8'));
  assert.deepEqual(d, { v: 1, enabled: false, workspaceId: WS, binPath: BIN.binPath, binSha256: BIN.binSha256, hostApp: 'Notes' });
  assert.deepEqual(ruleLines(h).slice(-4).map((r) => r.ruleId), ['ask_or_act.rules_host:config', 'ask_or_act.rules_host:config', 'ask_or_act.rules_disable:config', 'ask_or_act.rules_disable:config']);
  const status = await get(h, '/v1/desktop/status');
  assert.equal(status.body.enabled, false);
  assert.equal(status.body.configSigned, true);
  assert.equal(status.body.hostApp, 'Notes');
  assert.equal(status.body.watcher, true);
  assert.equal(JSON.stringify(status.body).includes(secret), false);
  // The recorded host app is denied (I9b at the route).
  assert.equal((await rules(h, { op: 'allow', app: 'Notes', element: 'Save' }, secret)).body.code, 'DESKTOP_APP_DENIED');
  assert.equal(s.model.calls, 0);
});

test('I3e: a binary the search refuses is refused at enable with its code; nothing written, nothing signed', async (t) => {
  const s = await signedIn();
  const unsafe = () => { const e = new Error('DESKTOP_BINARY_UNSAFE: a directory above the binary is writable by others'); e.code = 'DESKTOP_BINARY_UNSAFE'; throw e; };
  const { h, secret } = await boot(s, { desktopFindBinary: unsafe });
  t.after(() => h.stop());
  const lines0 = auditLines(h).length;
  const r = await config(h, { op: 'enable', consented: true }, secret);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'DESKTOP_BINARY_UNSAFE');
  assert.equal(existsSync(configFileOf(s.home)), false);
  assert.equal(auditLines(h).length, lines0);
});

test('I51: a change that fails after its intent signs PENDING then UNCERTAIN with a code token only; the person still gets the full text', async (t) => {
  const s = await signedIn();
  const fail = { msg: null };
  const PLANTED = 'Failed writing Quarterly salary 2026.xlsx for Mail';
  const hooks = {
    renameSync: (a, b) => { if (fail.msg) throw new Error(fail.msg); return renameReal(a, b); },
    rmSync: (p, o) => { if (fail.msg && !String(p).endsWith('.tmp')) throw new Error(fail.msg); return rmReal(p, o); },
  };
  const { h, secret } = await boot(s, { desktopFs: hooks });
  t.after(() => h.stop());
  // A signed rule and config first, so forget and disable reach their write.
  assert.equal((await rules(h, { op: 'allow', app: 'Mail', element: 'Save' }, secret)).status, 200);
  assert.equal((await config(h, { op: 'enable', consented: true }, secret)).status, 200);
  const attempts = [
    ['rules allow', () => rules(h, { op: 'allow', app: 'Mail', element: 'Quarterly salary 2026.xlsx' }, secret), 'ask_or_act.rules_allow:' + appKey('Mail')],
    ['rules allow_risky', () => rules(h, { op: 'allow', app: 'Mail', element: 'Delete', allowRiskyName: true }, secret), 'ask_or_act.rules_allow_risky:' + appKey('Mail')],
    ['rules forget', () => rules(h, { op: 'forget', app: 'Mail' }, secret), 'ask_or_act.rules_forget:' + appKey('Mail')],
    ['config enable', () => config(h, { op: 'enable', consented: true }, secret), 'ask_or_act.rules_enable:config'],
    ['config disable', () => config(h, { op: 'disable' }, secret), 'ask_or_act.rules_disable:config'],
    ['config host', () => config(h, { op: 'host', hostApp: 'Calendar' }, secret), 'ask_or_act.rules_host:config'],
  ];
  fail.msg = PLANTED;
  for (const [label, go, ruleId] of attempts) {
    const r = await go();
    assert.equal(r.status, 500, label + ' ' + JSON.stringify(r.body));
    assert.equal(r.body.code, 'RULE_CHANGE_FAILED', label);
    assert.match(r.body.error, /Quarterly salary 2026\.xlsx/, label + ': the person sees the full text');
    const pair = ruleLines(h).slice(-2);
    assert.deepEqual(pair.map((x) => x.state), ['PENDING', 'UNCERTAIN'], label);
    assert.deepEqual(pair.map((x) => x.ruleId), [ruleId, ruleId], label);
    assert.equal(pair[1].reason, 'RULE_CHANGE_FAILED', label);
  }
  // A message that starts with a code token keeps the token and loses the rest.
  fail.msg = 'DESKTOP_APP_DENIED: Mail is not allowed (Quarterly salary 2026.xlsx)';
  const coded = await rules(h, { op: 'allow', app: 'Mail', element: 'Archive' }, secret);
  assert.equal(coded.body.code, 'DESKTOP_APP_DENIED');
  assert.equal(ruleLines(h).at(-1).reason, 'DESKTOP_APP_DENIED');
  fail.msg = null;
  // The planted text is in no line of any audit file (live and rotated), the signature aside.
  for (const r of parsed(h)) {
    for (const planted of ['Quarterly salary', 'Mail', 'Calendar', 'Archive']) assert.equal(unsigned(r).includes(planted), false, `${planted} signed`);
  }
  for (const f of readdirSync(h.paths.dataDir).filter((n) => /^audit.*\.jsonl$/.test(n))) {
    assert.equal(readFileSync(join(h.paths.dataDir, f), 'utf8').includes('Quarterly salary'), false, f);
  }
  assert.equal(s.model.calls, 0);
});

test('ruleChangeCode: the error code, else the leading token of the message, else RULE_CHANGE_FAILED', () => {
  assert.equal(ruleChangeCode(new Error('Failed writing Quarterly salary 2026.xlsx for Mail')), 'RULE_CHANGE_FAILED');
  assert.equal(ruleChangeCode(new Error('DESKTOP_APP_DENIED: Mail ...')), 'DESKTOP_APP_DENIED');
  assert.equal(ruleChangeCode(Object.assign(new Error('no such file: /x/Mail.json'), { code: 'ENOENT' })), 'ENOENT');
  assert.equal(ruleChangeCode(new Error('OK fine')), 'RULE_CHANGE_FAILED', 'two letters are not a token');
  assert.equal(ruleChangeCode(new Error('NOTESapp failed')), 'RULE_CHANGE_FAILED', 'a token must end at a word boundary');
  assert.equal(ruleChangeCode('plain string'), 'RULE_CHANGE_FAILED');
});

test('I37 restart: a new harness on the same home (rotated audit) accepts the untouched files, the latest change wins, a forget is honoured; a hand edit or an unsigned file is refused', async () => {
  const s = await signedIn();
  // Harness A, with a small rotation size so the signed changes span closed files.
  const a = await boot(s, { auditRotateBytes: 1500 });
  const ok = async (p) => { const r = await p; assert.equal(r.status, 200, JSON.stringify(r.body)); };
  await ok(config(a.h, { op: 'enable', consented: true }, a.secret));
  await ok(rules(a.h, { op: 'allow', app: 'Mail', element: 'Save' }, a.secret));
  await ok(rules(a.h, { op: 'allow', app: 'Notes', element: 'Save' }, a.secret));
  await ok(rules(a.h, { op: 'allow', app: 'Notes', element: 'Edit' }, a.secret));
  await ok(rules(a.h, { op: 'allow', app: 'Calendar', element: 'Today' }, a.secret));
  await ok(rules(a.h, { op: 'forget', app: 'Calendar' }, a.secret));
  assert.ok(readdirSync(a.h.paths.dataDir).some((n) => /^audit\.\d+\.jsonl$/.test(n)), 'the audit rotated');
  await a.h.stop();

  const b = await boot(s);
  try {
    assert.deepEqual((await get(b.h, '/v1/desktop/rules?app=Mail')).body.allowedElementNames, ['Save']);
    assert.deepEqual((await get(b.h, '/v1/desktop/rules?app=Notes')).body.allowedElementNames, ['Save', 'Edit'], 'the latest signed digest wins');
    const cal = await get(b.h, '/v1/desktop/rules?app=Calendar');
    assert.equal(cal.status, 409);
    assert.equal(cal.body.code, 'POLICY_UNREADABLE', 'forgotten: no file');
    const st = await get(b.h, '/v1/desktop/status');
    assert.equal(st.body.enabled, true);
    assert.equal(st.body.configSigned, true);
  } finally { await b.h.stop(); }

  // A hand edit of one byte, a hand edit of the config, and a rules file no harness signed.
  const mail = rulesFileOf(s.home, 'Mail');
  writeFileSync(mail, readFileSync(mail, 'utf8').replace('"Save"', '"Sava"'));
  const cfg = configFileOf(s.home);
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('"hostApp": null', '"hostApp": "Calendar"'));
  desktopStore({ home: s.home, signedDigest: () => undefined }).writeRules({ app: 'Maps', workspaceId: WS, allowedElementNames: ['Zoom In'] });

  const c = await boot(s);
  try {
    for (const app of ['Mail', 'Maps']) {
      const r = await get(c.h, '/v1/desktop/rules?app=' + encodeURIComponent(app));
      assert.equal(r.status, 409, app);
      assert.equal(r.body.code, 'RULES_NOT_SIGNED', app);
    }
    assert.deepEqual((await get(c.h, '/v1/desktop/rules?app=Notes')).body.allowedElementNames, ['Save', 'Edit'], 'the untouched file is still accepted');
    const st = await get(c.h, '/v1/desktop/status');
    assert.equal(st.body.configSigned, false, 'a hand-edited config is not believed');
    assert.equal(st.body.enabled, false);
    // A change on top of an unsigned rules file is refused, nothing signed.
    const before = ruleLines(c.h).length;
    const r = await rules(c.h, { op: 'allow', app: 'Mail', element: 'Open' }, c.secret);
    assert.equal(r.body.code, 'RULES_NOT_SIGNED');
    assert.equal(ruleLines(c.h).length, before);
    // forget then allow makes it the person's again.
    await ok(rules(c.h, { op: 'forget', app: 'Mail' }, c.secret));
    await ok(rules(c.h, { op: 'allow', app: 'Mail', element: 'Open' }, c.secret));
    assert.deepEqual((await get(c.h, '/v1/desktop/rules?app=Mail')).body.allowedElementNames, ['Open']);
  } finally { await c.h.stop(); }
  assert.equal(s.model.calls, 0);
});

test('I22b: the desktop routes are in ROUTES with their planner sides pinned by name', () => {
  // The test's own table (design I22b): the writes are refuse, the reads safe. Flipping a write to safe goes red.
  const OWN = [
    ['POST', '/v1/desktop/config', 'refuse'],
    ['POST', '/v1/desktop/rules', 'refuse'],
    ['GET', '/v1/desktop/status', 'safe'],
    ['GET', '/v1/desktop/rules', 'safe'],
  ];
  for (const [method, path, side] of OWN) {
    const r = ROUTES.find((x) => x.method === method && x.path === path);
    assert.ok(r, `${method} ${path} is in ROUTES`);
    assert.equal(r.planner, side, `${method} ${path} planner side`);
  }
  assert.equal(routePath('/v1/desktop/rules?app=Mail'), '/v1/desktop/rules', 'the planner check matches a route without its query');
  assert.equal(routePath('/v1/desktop/config'), '/v1/desktop/config');
});
