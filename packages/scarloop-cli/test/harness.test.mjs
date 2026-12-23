import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { DEVICE_KEY_NAME } from '../src/keystore.mjs';
import { login } from '../src/device-login.mjs';
import { startHarness, harnessPaths, MAX_BODY_BYTES } from '../src/harness.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PLANTED = 'sk-planted-model-key-0123456789';

// A signed-in home. `beat` is the heartbeat status the cloud answers with (mutable through the returned object).
async function signedIn({ beat = 204 } = {}) {
  const home = tempHome();
  const kc = fakeKeychain();
  const cloud = { beat, calls: 0 };
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, () => { cloud.calls += 1; return { status: cloud.beat }; }],
  ]);
  let clock = 1_000_000;
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => clock };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  kc.items.set('SARVAM_API_KEY', PLANTED);
  return { home, kc, cloud, deps: (extra = {}) => makeDeps({ ...opts, ...extra }), tick: (ms) => { clock += ms; } };
}

const run = (h, tool, args) => harnessRequest(h.socketPath, 'POST', '/v1/runs', { tool, args });
const notes = (h) => (existsSync(h.paths.notesDir) ? readdirSync(h.paths.notesDir).sort() : []);
const auditLines = (h) => readFileSync(h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// A sign-in that is there but broken is still refused.
test('S1: start refuses a sign-in that is not valid: no key, or a key that does not match', async () => {
  const a = await signedIn();
  a.kc.items.delete(DEVICE_KEY_NAME);
  assert.equal((await main(['start'], a.deps())).code, 5);
  const b = await signedIn();
  const { privateKey } = generateKeyPairSync('ed25519');
  b.kc.items.set(DEVICE_KEY_NAME, privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'));
  const r = await main(['start'], b.deps());
  assert.equal(r.code, 5);
  assert.match(r.stderr, /does not match/);
});

test('S2: start refuses when the cloud refuses the boot heartbeat (exit 5), or does not answer (exit 9)', async () => {
  const s = await signedIn();
  s.cloud.beat = 401;
  assert.equal((await main(['start'], s.deps())).code, 5);
  s.cloud.beat = 0;
  const down = await main(['start'], s.deps({ fetch: async () => { throw new Error('offline'); } }));
  assert.equal(down.code, 9);
  assert.equal(existsSync(harnessPaths(s.home).socket), false);
});

test('S3: one harness per SCARLOOP_HOME; a stale socket file is recovered', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  const second = await main(['start'], s.deps());
  assert.equal(second.code, 8);
  assert.equal((await harnessRequest(h.socketPath, 'GET', '/v1/health')).status, 200, 'the first harness must survive');
  await h.stop();
  writeFileSync(h.socketPath, '');
  const again = await startHarness(s.deps());
  assert.equal((await harnessRequest(again.socketPath, 'GET', '/v1/health')).status, 200);
  await again.stop();
});

test('S4: the harness listens on a unix socket in a 0700 directory, never TCP', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  assert.equal(typeof h.server.address(), 'string');
  assert.equal(statSync(h.paths.runDir).mode & 0o777, 0o700);
  assert.equal(statSync(h.socketPath).mode & 0o777, 0o600);
});

test('S5: a revoked device is signed out at the next heartbeat; runs stop', async () => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  s.cloud.beat = 401;
  assert.equal(await h.beatNow(), 'SIGNED_OUT');
  assert.equal(await h.done, 5);
  assert.equal(existsSync(h.socketPath), false);
  assert.equal((await run(h, 'note.write', { name: 'after', text: 'x' })).status, 0);
});

test('S6: a stale sign-in (no OK heartbeat for 91 s) denies the run by rule local.session-fresh@1 (S2c r2: the rule is now gateway.SESSION_NOT_FRESH@0, with the not-fresh words; the cloud fails (503), so the one on-demand heartbeat does not help)', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  s.cloud.beat = 503;
  s.tick(91_000);
  const r = await run(h, 'note.write', { name: 'late', text: 'hello' });
  assert.equal(r.body.state, 'DENIED');
  assert.equal(r.body.ruleId, 'gateway.SESSION_NOT_FRESH');
  assert.equal(r.body.ruleVersion, 0);
  assert.equal(r.body.reason, STALE_WORDS);
  assert.deepEqual(notes(h), []);
  s.cloud.beat = 204;
  await h.beatNow();
  assert.equal((await run(h, 'note.write', { name: 'late', text: 'hello' })).body.state, 'VERIFIED');
});

test('S7: model key values never reach the output or health; only presence does', async (t) => {
  const s = await signedIn();
  const deps = s.deps();
  const h = await startHarness(deps);
  t.after(() => h.stop());
  const health = await harnessRequest(h.socketPath, 'GET', '/v1/health');
  assert.deepEqual(health.body.keys, { SARVAM_API_KEY: true, ANTHROPIC_API_KEY: false, OPENAI_COMPAT_API_KEY: false });
  assert.equal(JSON.stringify(health.body).includes(PLANTED), false);
  assert.equal(deps.printed.join('').includes(PLANTED), false);
  assert.match(deps.printed.join(''), /SARVAM_API_KEY: present/);
});

test('R1: no write without the gate: every denied input writes nothing and records a DENIED line', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  const denied = [
    ['note.write', { name: '../escape', text: 'x' }],
    ['note.write', { name: 'big', text: 'x'.repeat(4097) }],
    ['note.write', { name: 'ctl', text: 'a\x07b' }],
    ['note.write', { name: 'extra', text: 'x', path: '/tmp/x' }],
    ['shell.exec', { cmd: 'touch /tmp/pwned' }],
  ];
  for (const [tool, args] of denied) {
    const r = await run(h, tool, args);
    assert.equal(r.body.state, 'DENIED', JSON.stringify(args));
  }
  assert.deepEqual(notes(h), []);
  assert.equal(existsSync(join(h.paths.dataDir, 'escape.txt')), false);
  const lines = auditLines(h);
  assert.equal(lines.length, denied.length);
  assert.ok(lines.every((l) => l.decision === 'deny' && l.state === 'DENIED' && l.readbackDigest === null));
  // Invalid arguments are refused by the gateway's schema, an unknown tool by the gateway itself.
  assert.deepEqual(lines.map((l) => l.ruleId), ['gateway.ARGS_INVALID', 'gateway.ARGS_INVALID', 'gateway.ARGS_INVALID', 'gateway.ARGS_INVALID', 'gateway.UNKNOWN_TOOL']);
});

test('R1b: no allowing rule, no write: without the local_files table the gateway refuses note.write and records it', async (t) => {
  const s = await signedIn();
  const { DEFAULT_DECISION_TABLES } = await import('../dist/runtime.mjs').then((m) => ({ DEFAULT_DECISION_TABLES: m.LOCAL_TABLES.filter((x) => x.name !== m.LOCAL_FILES_TABLE) }));
  const h = await startHarness(s.deps({ policyTables: DEFAULT_DECISION_TABLES }));
  t.after(() => h.stop());
  const r = await run(h, 'note.write', { name: 'unruled', text: 'x' });
  assert.equal(r.body.state, 'DENIED');
  assert.equal(r.body.ruleId, 'gateway.POLICY_TABLE_MISSING');
  assert.deepEqual(notes(h), []);
  const lines = auditLines(h);
  assert.deepEqual(lines.map((l) => l.state + ':' + l.ruleId), ['DENIED:gateway.POLICY_TABLE_MISSING']);
  assert.equal(verifyAudit(readFileSync(h.paths.audit, 'utf8'), h.publicKey).ok, true);
});

test('R2: VERIFIED only when the read-back matches; a write that lands other bytes is UNCERTAIN (exit 7)', async (t) => {
  const s = await signedIn();
  const lying = { ...fsp, writeFile: (p, data, o) => fsp.writeFile(p, String(data).slice(0, -1), o) };
  const h = await startHarness(s.deps({ fsp: lying }));
  t.after(() => h.stop());
  const r = await run(h, 'note.write', { name: 'short', text: 'hello' });
  assert.equal(r.body.state, 'UNCERTAIN');
  // The audit line carries only a confirmed read-back; the mismatching one is reported in the tool's value.
  assert.equal(r.body.readbackDigest, null);
  assert.notEqual(r.body.value.readbackDigest, null);
  assert.notEqual(r.body.value.readbackDigest, r.body.value.expectedDigest);
  await h.stop();
  const good = await startHarness(s.deps());
  t.after(() => good.stop());
  const ok = await main(['run', 'note.write', 'hello'], { ...s.deps(), readStdin: async () => 'hello world' });
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /VERIFIED[\s\S]*rule local_files\.allow_note_write@1 allowed[\s\S]*\(matches\)/);
  assert.equal(readFileSync(join(good.paths.notesDir, 'hello.txt'), 'utf8'), 'hello world');
  await good.stop();
  const bad = await startHarness(s.deps({ fsp: lying }));
  t.after(() => bad.stop());
  const unverified = await main(['run', 'note.write', 'again'], { ...s.deps(), readStdin: async () => 'hello' });
  assert.equal(unverified.code, 7);
});

test('R3: the audit is signed and chained; an edited or deleted line is detected (exit 10)', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  for (const name of ['a', 'b', 'c']) await run(h, 'note.write', { name, text: name });
  await run(h, 'note.write', { name: '../d', text: 'd' });
  const text = readFileSync(h.paths.audit, 'utf8');
  // Three allowed runs write intent + outcome each, the denied run one line: 7.
  assert.deepEqual(verifyAudit(text, h.publicKey), { ok: true, count: 7, error: null, open: null, writes: 3, verified: 3 });
  assert.equal((await main(['audit', 'verify'], s.deps())).code, 0);
  const lines = text.split('\n').filter(Boolean);
  const edited = lines.map((l, i) => (i === 1 ? l.replace('"VERIFIED"', '"DENIED"') : l)).join('\n');
  assert.equal(verifyAudit(edited, h.publicKey).ok, false);
  const deleted = [lines[0], lines[2], lines[3]].join('\n');
  assert.match(verifyAudit(deleted, h.publicKey).error, /chain broken/);
  // A re-signed line with a wrong prev must still fail on the chain.
  writeFileSync(h.paths.audit, deleted + '\n');
  assert.equal((await main(['audit', 'verify'], s.deps())).code, 10);
});

test('R4: every run names the rule that decided it, allow and deny alike', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  await run(h, 'note.write', { name: 'ok', text: 'fine' });
  await run(h, 'note.write', { name: 'BAD', text: 'x' });
  await run(h, 'nope', {});
  const lines = auditLines(h);
  assert.deepEqual(lines.map((l) => `${l.ruleId}@${l.ruleVersion}:${l.decision}:${l.state}`), [
    'local_files.allow_note_write@1:allow:PENDING', 'local_files.allow_note_write@1:allow:VERIFIED', 'gateway.ARGS_INVALID@0:deny:DENIED', 'gateway.UNKNOWN_TOOL@0:deny:DENIED',
  ]);
});

test('R5: a body over 8 KiB is refused with 413 and writes nothing', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  const r = await run(h, 'note.write', { name: 'huge', text: 'x'.repeat(MAX_BODY_BYTES) });
  assert.equal(r.status, 413);
  assert.deepEqual(notes(h), []);
  assert.equal(existsSync(h.paths.audit), false);
});

test('R6: concurrent runs keep the audit chain linear', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  await Promise.all([1, 2, 3, 4, 5].map((n) => run(h, 'note.write', { name: 'n' + n, text: 'v' + n })));
  const v = verifyAudit(readFileSync(h.paths.audit, 'utf8'), h.publicKey);
  assert.deepEqual(v, { ok: true, count: 10, error: null, open: null, writes: 5, verified: 5 });
});

test('run with no harness running exits 6', async () => {
  const s = await signedIn();
  const r = await main(['run', 'note.write', 'x'], { ...s.deps(), readStdin: async () => 'x' });
  assert.equal(r.code, 6);
});
