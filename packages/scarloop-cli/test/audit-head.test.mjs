// Proof-fix P1: `audit verify` used to pass after the last line(s) of audit.jsonl were deleted, because a chain only
// proves what is there, not what is missing. A signed head record (the last line's digest and the line count),
// kept in a file apart from the log and rewritten with every append, closes that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

async function signedIn() {
  const home = tempHome();
  const kc = fakeKeychain();
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }],
    [/\/heartbeat$/, { status: 204 }],
  ]);
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)] };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  return { home, deps: (extra = {}) => makeDeps({ ...opts, ...extra }) };
}
const write = (h, name) => harnessRequest(h.socketPath, 'POST', '/v1/runs', { tool: 'note.write', args: { name, text: name } });
const rows = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean);
const verify = (s) => main(['audit', 'verify'], s.deps());

async function threeRuns(t) {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  for (const n of ['a', 'b', 'c']) assert.equal((await write(h, n)).body.state, 'VERIFIED');
  return { s, h };
}

test('P1: an untouched log with its head verifies, and says the head matched', async (t) => {
  const { s, h } = await threeRuns(t);
  assert.ok(existsSync(h.paths.auditHead), 'the head record is a file of its own');
  assert.notEqual(h.paths.auditHead, h.paths.audit);
  const r = await verify(s);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /6 line\(s\)/);
  assert.match(r.stdout, /head record matches/);
});

test('P1: deleting the last line makes audit verify fail, naming truncation', async (t) => {
  const { s, h } = await threeRuns(t);
  const ls = rows(h.paths.audit);
  writeFileSync(h.paths.audit, ls.slice(0, -1).join('\n') + '\n');
  const r = await verify(s);
  assert.equal(r.code, 10, r.stdout);
  assert.match(r.stderr, /truncated/);
  assert.match(r.stderr, /1 line\(s\) missing/);
});

test('P1: deleting the last intent and outcome pair makes audit verify fail', async (t) => {
  const { s, h } = await threeRuns(t);
  const ls = rows(h.paths.audit);
  writeFileSync(h.paths.audit, ls.slice(0, -2).join('\n') + '\n');
  const r = await verify(s);
  assert.equal(r.code, 10, r.stdout);
  assert.match(r.stderr, /truncated/);
  assert.match(r.stderr, /2 line\(s\) missing/);
});

test('P1: cutting the log back to an earlier point fails (the head names the digest it ended on)', async (t) => {
  const { s, h } = await threeRuns(t);
  const ls = rows(h.paths.audit);
  // Same count, but line 6 is a copy of line 4's text with the chain still unbroken is impossible, so cut and re-pad
  // with the second pair is not a valid chain; the head must still refuse a log that ends elsewhere.
  writeFileSync(h.paths.audit, ls.slice(0, 4).join('\n') + '\n');
  const r = await verify(s);
  assert.equal(r.code, 10);
  assert.match(r.stderr, /truncated/);
});

const deleteHead = (h) => rmSync(h.paths.auditHead);

test('P1 (review M1): deleting the head file is not a way back to "no head yet": verify fails, naming it', async (t) => {
  const { s, h } = await threeRuns(t);
  await h.stop();
  deleteHead(h);
  const r = await verify(s);
  assert.equal(r.code, 10, r.stdout);
  assert.match(r.stderr, /head record is missing/);
});

test('P1 (review M1): delete the head, drop the last 2 lines, restart: nothing is adopted, verify still fails', async (t) => {
  const { s, h } = await threeRuns(t);
  await h.stop();
  deleteHead(h);
  writeFileSync(h.paths.audit, rows(h.paths.audit).slice(0, -2).join('\n') + '\n');
  const h2 = await startHarness(s.deps());
  t.after(() => h2.stop());
  assert.equal((await write(h2, 'd')).body.state, 'VERIFIED');
  assert.equal(existsSync(h.paths.auditHead), false, 'no fresh head was written over the truncated log');
  const r = await verify(s);
  assert.equal(r.code, 10, r.stdout);
  assert.match(r.stderr, /head record is missing/);
});

test('P1 (review M1): a log from before the head record verifies with a warning, is adopted ON THE RECORD at the next start, and then needs its head', async (t) => {
  const s = await signedIn();
  const old = await startHarness(Object.assign(s.deps(), { noAuditHead: true }));
  for (const n of ['a', 'b', 'c']) assert.equal((await write(old, n)).body.state, 'VERIFIED');
  await old.stop();
  assert.equal(existsSync(old.paths.auditHead), false, 'the old harness wrote no head');
  const legacy = await verify(s);
  assert.equal(legacy.code, 0, legacy.stderr);
  assert.match(legacy.stdout, /no head record yet/);
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  const adopted = rows(h.paths.audit).map((l) => JSON.parse(l)).filter((l) => l.tool === 'head.adopted');
  assert.equal(adopted.length, 1, 'first adoption is itself on the record');
  assert.match(adopted[0].reason, /6 line\(s\)/);
  const ok = await verify(s);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /head record matches/);
  await h.stop();
  deleteHead(h);
  assert.equal((await verify(s)).code, 10, 'after the adoption an absent head fails');
});

test('P1 (review M1b): the stated limit is printed: a log and its head rolled back together cannot be told without an off-box copy', async (t) => {
  const { s } = await threeRuns(t);
  assert.match((await verify(s)).stdout, /limit: a log and its head file rolled back TOGETHER/);
});

test('P1: a head record that is not signed by this device is refused', async (t) => {
  const { s, h } = await threeRuns(t);
  const head = JSON.parse(readFileSync(h.paths.auditHead, 'utf8'));
  writeFileSync(h.paths.auditHead, JSON.stringify({ ...head, count: head.count - 2 }));
  const r = await verify(s);
  assert.equal(r.code, 10);
  assert.match(r.stderr, /head record.*signature/);
});

test('P1: a harness restart on a truncated log does not launder it (the head is not rewritten to the shorter log)', async (t) => {
  const { s, h } = await threeRuns(t);
  await h.stop();
  writeFileSync(h.paths.audit, rows(h.paths.audit).slice(0, -2).join('\n') + '\n');
  const h2 = await startHarness(s.deps());
  t.after(() => h2.stop());
  assert.equal((await write(h2, 'd')).body.state, 'VERIFIED');
  const r = await verify(s);
  assert.equal(r.code, 10, r.stdout);
  assert.match(r.stderr, /truncated|rewritten/);
});

test('P1: a head that lags the log by a crashed append does not fail (the log only grew)', async (t) => {
  const { s, h } = await threeRuns(t);
  await h.stop();
  const head = readFileSync(h.paths.auditHead, 'utf8');
  const h2 = await startHarness(s.deps());
  assert.equal((await write(h2, 'd')).body.state, 'VERIFIED');
  await h2.stop();
  writeFileSync(h.paths.auditHead, head); // the old head, as if the last two head updates never landed
  const r = await verify(s);
  assert.equal(r.code, 0, r.stderr);
});
