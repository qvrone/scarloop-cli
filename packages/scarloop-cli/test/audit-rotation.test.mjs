// r1 review M2: the local audit chain had a cliff at MAX_AUDIT_BYTES (10 MB). Every write's read-back re-verified the
// whole file, and over the cap verifyAudit refused it, so every later write read back unauthenticated and
// `scarloop audit verify` failed. Now the live file is rotated (closed files chain to the next by their last line's
// digest), the read-back check verifies only new lines (the checked prefix pinned by length + SHA-256), and
// `audit verify` streams every file in order with no size cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { login, loadSignIn } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { MAX_AUDIT_BYTES, sealRecord } from '../src/audit.mjs';
import { createHash } from 'node:crypto';

const lineDigest = (line) => createHash('sha256').update(line).digest('hex');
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

function scripted(script) {
  let i = 0;
  return {
    name: 'scripted',
    async chat() {
      const step = script[Math.min(i++, script.length - 1)];
      const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
      return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
    },
  };
}
const ONE_WRITE = [{ calls: [['note.write', { name: 'plan', text: 'ship r1' }]] }, { text: 'Wrote the plan note.' }];

const write = (h, name) => harnessRequest(h.socketPath, 'POST', '/v1/runs', { tool: 'note.write', args: { name, text: name } });
const auditFiles = (h) => readdirSync(dirname(h.paths.audit)).filter((n) => /^audit\.\d+\.jsonl$/.test(n)).sort().map((n) => join(dirname(h.paths.audit), n));
const linesOf = (f) => readFileSync(f, 'utf8').split('\n').filter(Boolean);

// A valid signed chain of READ lines, `bytes` long or more, sealed with the device key.
async function seedChain(s, file, bytes) {
  const { privateKey } = await loadSignIn(s.deps());
  const out = [];
  let prev = null;
  let size = 0;
  for (let i = 0; size <= bytes; i += 1) {
    const { line } = sealRecord({ runId: 'seed-' + i, deviceId: DEVICE, workspaceId: WS, tool: 'note.list', ruleId: 'tables.allow_rest', ruleVersion: 1,
      decision: 'allow', reason: 'r'.repeat(1900), state: 'READ', actionDigest: '0'.repeat(64), readbackDigest: null, at: i }, prev, privateKey);
    out.push(line);
    prev = line;
    size += Buffer.byteLength(line) + 1;
  }
  writeFileSync(file, out.join('\n') + '\n', { mode: 0o600 });
  return { count: out.length, last: prev };
}

test('M2: a chain over MAX_AUDIT_BYTES still verifies, and a write made after it reads back VERIFIED from its signed row', async (t) => {
  const s = await signedIn();
  const probe = await startHarness(s.deps());
  await probe.stop();
  const seeded = await seedChain(s, probe.paths.audit, MAX_AUDIT_BYTES + 512 * 1024);
  const h = await startHarness(s.deps({ makeProvider: () => scripted(ONE_WRITE) }));
  t.after(() => h.stop());
  const r = await main(['run', 'write the plan note', '--json'], s.deps());
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.runOutcome, { state: 'verified', effects: 1, verified: 1, unverified: 0, notDone: 0 }, r.stdout);
  assert.equal(out.state, 'VERIFIED');
  // The over-cap file was closed, and the new live file chains to its last line.
  const closed = auditFiles(h);
  assert.equal(closed.length, 1, 'the oversized live file was rotated');
  assert.equal(JSON.parse(linesOf(h.paths.audit)[0]).prev, lineDigest(seeded.last));
  const v = await main(['audit', 'verify'], s.deps());
  assert.equal(v.code, 0, v.stderr);
  // +3: the head.adopted line (a log without a head is adopted on the record), then the run's two lines
  assert.match(v.stdout, new RegExp(`^audit: ${seeded.count + 3} line\\(s\\) in 2 files, .*1 write\\(s\\), 1 verified by its read-back`), v.stdout);
});

test('M2: the live file rotates between runs; audit verify checks the files in order and catches an edited, missing or reordered file', async (t) => {
  const s = await signedIn();
  const h = await startHarness({ ...s.deps(), auditRotateBytes: 1500 });
  for (let i = 0; i < 6; i += 1) assert.equal((await write(h, 'n' + i)).body.state, 'VERIFIED');
  await h.stop();
  const closed = auditFiles(h);
  assert.ok(closed.length >= 2, `rotated into ${closed.length} closed file(s)`);
  for (const f of closed) assert.notEqual(JSON.parse(linesOf(f).at(-1)).state, 'PENDING', 'an intent and its outcome were split across files');
  assert.equal(JSON.parse(linesOf(closed[0])[0]).prev, '0'.repeat(64));
  const good = await main(['audit', 'verify'], s.deps());
  assert.equal(good.code, 0, good.stderr);
  assert.match(good.stdout, new RegExp(`12 line\\(s\\) in ${closed.length + 1} files, .*6 write\\(s\\), 6 verified`));

  const bad = async (why) => {
    const r = await main(['audit', 'verify'], s.deps());
    assert.equal(r.code, 10, why + ': ' + r.stdout);
    return r.stderr;
  };
  const tamper = (f) => {
    const keep = readFileSync(f);
    const ls = linesOf(f);
    const rec = JSON.parse(ls[0]);
    ls[0] = JSON.stringify({ ...rec, at: rec.at + 1 });
    writeFileSync(f, ls.join('\n') + '\n');
    return () => writeFileSync(f, keep);
  };
  // An edited line in the oldest closed file, then in the live one.
  let undo = tamper(closed[0]);
  assert.match(await bad('old file edited'), /audit\.000001\.jsonl line 1: bad signature/);
  undo();
  undo = tamper(h.paths.audit);
  assert.match(await bad('live file edited'), /audit\.jsonl line 1: bad signature/);
  undo();
  // A missing oldest file: the next one no longer starts at GENESIS.
  const aside = closed[0] + '.aside';
  renameSync(closed[0], aside);
  assert.match(await bad('oldest file removed'), /chain broken/);
  renameSync(aside, closed[0]);
  // Two closed files swapped.
  const [a, b] = [readFileSync(closed[0]), readFileSync(closed[1])];
  writeFileSync(closed[0], b);
  writeFileSync(closed[1], a);
  assert.match(await bad('files reordered'), /chain broken/);
  writeFileSync(closed[0], a);
  writeFileSync(closed[1], b);
  assert.equal((await main(['audit', 'verify'], s.deps())).code, 0, 'restored');
  assert.ok(existsSync(h.paths.audit));
});

test('M2: the incremental read-back check still sees an edit anywhere in the live file (the checked prefix is pinned)', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps({ makeProvider: () => scripted(ONE_WRITE) }));
  t.after(() => h.stop());
  for (const n of ['a', 'b', 'c']) assert.equal((await write(h, n)).body.state, 'VERIFIED');
  const clean = JSON.parse((await main(['run', 'write the plan note', '--json'], s.deps())).stdout);
  assert.equal(clean.runOutcome.verified, 1, 'the check has now cached the prefix');
  // Edit the first line (inside the cached prefix) while the harness runs: the next write must not read back as signed.
  const ls = linesOf(h.paths.audit);
  const rec = JSON.parse(ls[0]);
  ls[0] = JSON.stringify({ ...rec, at: rec.at + 1 });
  writeFileSync(h.paths.audit, ls.join('\n') + '\n');
  const after = JSON.parse((await main(['run', 'write the plan note', '--json'], s.deps())).stdout);
  assert.equal(after.runOutcome.verified, 0, JSON.stringify(after.runOutcome));
  assert.notEqual(after.runOutcome.state, 'verified');
});
