// Proof-fix P6: the gate. (1) A write that lands other bytes ends UNCERTAIN, and its signed line now says WHICH bytes
// landed (`landed`: the digest the tool read back), so a forensic reader is not left with a bare UNCERTAIN. (2) A direct
// file.write mismatch test (there was none). (3) The comment in local-runtime.ts claimed "removing its row refuses it";
// the catch-all allow_rest row means it does not, and this test says what really happens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { createVerifier, sealRecord, verifyAudit } from '../src/audit.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const lines = (h) => readFileSync(h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function setup(t, extra = {}, script = null, withProject = true) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  let i = 0;
  const steps = script ?? [{ calls: [['file.write', { path: 'a.txt', content: 'hello\n' }]] }, { text: 'Wrote a.txt.' }];
  const provider = { name: 'scripted', async chat() {
    const step = steps[Math.min(i++, steps.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], k) => ({ id: `c${i}-${k}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
  } };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null, makeProvider: () => provider };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness({ ...makeDeps(opts), ...extra });
  t.after(() => h.stop());
  const r = await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'write a.txt', ...(withProject ? { cwd: project } : {}) }, 60_000);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { h, body: r.body, opts };
}

test('P6: a file.write that lands other bytes ends UNCERTAIN, and its signed line records the digest that landed', async (t) => {
  const landed = 'c'.repeat(64);
  const c = await setup(t, { checkpointWriter: () => ({ seq: null, expectedDigest: 'a'.repeat(64), readbackDigest: landed, match: false }) });
  const w = lines(c.h).filter((l) => l.tool === 'file.write');
  assert.deepEqual(w.map((l) => l.state), ['PENDING', 'UNCERTAIN']);
  assert.equal(w[1].readbackDigest, null, 'no confirmed read-back');
  assert.equal(w[1].landed, landed, 'but it says which bytes landed: ' + JSON.stringify(w[1]));
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
  const forged = readFileSync(c.h.paths.audit, 'utf8').replace(landed, 'd'.repeat(64));
  assert.match(verifyAudit(forged, c.h.publicKey).error ?? '', /bad signature/, 'the digest is signed');
});

test('P6: a note.write that lands other bytes records the digest it read back (sha-256 of the bytes that are on disk)', async (t) => {
  const lying = { ...fsp, writeFile: (p, data, o) => fsp.writeFile(p, String(data).slice(0, -1), o) };
  const c = await setup(t, { fsp: lying }, [{ calls: [['note.write', { name: 'short', text: 'hello' }]] }, { text: 'ok' }], false);
  const u = lines(c.h).find((l) => l.tool === 'note.write' && l.state === 'UNCERTAIN');
  assert.ok(u, JSON.stringify(lines(c.h)));
  assert.equal(u.landed, sha('hell'), 'the digest of what is really in the file');
});

test('P6 control: a write that lands as asked is VERIFIED and carries no `landed`', async (t) => {
  const c = await setup(t);
  const done = lines(c.h).find((l) => l.tool === 'file.write' && l.state === 'VERIFIED');
  assert.ok(done);
  assert.equal(done.landed, undefined);
  assert.match(done.readbackDigest, /^[0-9a-f]{64}$/);
});

test('P6: removing the allow_file_write row does NOT refuse a file.write: the catch-all allow_rest row decides it, and the signed line names that row', async (t) => {
  const named = await setup(t);
  assert.equal(named.body.toolCalls.find((x) => x.tool === 'file.write').ruleId, 'local_files.allow_file_write');
  const jdm = structuredClone(runtime.LOCAL_FILES_JDM);
  const table = jdm.nodes.find((n) => n.type === 'decisionTableNode').content;
  table.rules = table.rules.filter((r) => r._id !== 'allow_file_write');
  const tables = runtime.LOCAL_TABLES.map((x) => (x.name === runtime.LOCAL_FILES_TABLE ? { ...x, jdm } : x));
  const fell = await setup(t, { policyTables: tables });
  const call = fell.body.toolCalls.find((x) => x.tool === 'file.write');
  assert.equal(call.state, 'VERIFIED', 'the write still ran');
  assert.equal(call.ruleId, 'local_files.allow_rest', 'under the catch-all row, which the signed line names');
});

test('P6 (review): the verifier refuses a landed digest that is malformed, or on a line that is not UNCERTAIN', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const base = { runId: 'r1', deviceId: 'd', workspaceId: 'w', tool: 'file.write', ruleId: 'local_files.allow_file_write', ruleVersion: 1,
    decision: 'allow', reason: null, actionDigest: 'a'.repeat(64), at: 1, readbackDigest: null };
  const pending = sealRecord({ ...base, state: 'PENDING' }, null, privateKey);
  const push = (outcome) => {
    const v = createVerifier(publicKey);
    assert.equal(v.push(pending.line), null);
    return v.push(sealRecord(outcome, pending.line, privateKey).line);
  };
  assert.equal(push({ ...base, state: 'UNCERTAIN', landed: 'c'.repeat(64) }), null, 'control: a good landed digest on UNCERTAIN passes');
  assert.match(push({ ...base, state: 'UNCERTAIN', landed: 'not-a-digest' }), /bad landed digest/);
  assert.match(push({ ...base, state: 'VERIFIED', readbackDigest: 'b'.repeat(64), landed: 'c'.repeat(64) }), /bad landed digest/);
});
