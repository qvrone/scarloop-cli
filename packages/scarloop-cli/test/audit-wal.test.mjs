// SDK-1c attempt 2 (VERDICT-1 finding 1): the run audit is write-ahead. No tool effect may exist without a
// durable signed intent naming its rule, and once an audit write fails no further effect may happen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { login } from '../src/device-login.mjs';
import { startHarness, RECOVERY_REASON, sha256Hex } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { canonical, sealRecord, verifyAudit } from '../src/audit.mjs';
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

const run = (h, args) => harnessRequest(h.socketPath, 'POST', '/v1/runs', { tool: 'note.write', args });
const notes = (h) => (existsSync(h.paths.notesDir) ? readdirSync(h.paths.notesDir).filter((f) => f.endsWith('.txt')).sort() : []);
const lines = (h) => (existsSync(h.paths.audit) ? readFileSync(h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
// The digest is over the arguments the gateway ran with, which carry the run's workspace.
const digestOf = (args) => sha256Hex(canonical({ tool: 'note.write', args: { ...args, workspaceId: WS, workspace_id: WS } }));

// An fs whose `failAt`-th audit open (1-based) fails once, a transient fault: later audit writes would succeed,
// so only the harness's own latch can stop later runs. Every call is logged in order.
function faultyFs(auditPath, { failAt = Infinity, log = [] } = {}) {
  let opens = 0;
  const logged = (name, fn) => async (...a) => { log.push(name + ' ' + a[0]); return fn(...a); };
  return {
    ...fsp,
    log,
    mkdir: logged('mkdir', fsp.mkdir),
    writeFile: logged('writeFile', fsp.writeFile),
    rename: logged('rename', fsp.rename),
    readFile: logged('readFile', fsp.readFile),
    open: async (path, flags, mode) => {
      if (path === auditPath) {
        opens += 1;
        log.push('open ' + path);
        if (opens === failAt) { const e = new Error('injected audit failure'); e.code = 'EIO'; throw e; }
        const fh = await fsp.open(path, flags, mode);
        return {
          appendFile: (d) => { log.push('append'); return fh.appendFile(d); },
          datasync: () => { log.push('datasync'); return fh.datasync(); },
          close: () => fh.close(),
        };
      }
      return fsp.open(path, flags, mode);
    },
  };
}

test('W1: an allowed run makes its intent durable (append + datasync) before the tool touches the filesystem', async (t) => {
  const s = await signedIn();
  const probe = await startHarness(s.deps());
  const auditPath = probe.paths.audit;
  await probe.stop();
  const fs = faultyFs(auditPath);
  const h = await startHarness(s.deps({ fsp: fs }));
  t.after(() => h.stop());
  assert.equal((await run(h, { name: 'w1', text: 'hello' })).body.state, 'VERIFIED');
  const kinds = fs.log.map((l) => l.split(' ')[0]);
  const firstTool = kinds.findIndex((k) => ['mkdir', 'writeFile', 'rename'].includes(k));
  assert.deepEqual(kinds.slice(0, 3), ['open', 'append', 'datasync'], fs.log.join('\n'));
  assert.ok(firstTool > 2, 'the tool ran before its intent was durable:\n' + fs.log.join('\n'));
  assert.deepEqual(kinds.slice(-3), ['open', 'append', 'datasync'], 'the outcome is durable too');
  assert.deepEqual(lines(h).map((l) => l.state), ['PENDING', 'VERIFIED']);
});

test('W2: unavailable audit storage (real fs: audit.jsonl is a directory) runs nothing, answers 503 and refuses later runs', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  mkdirSync(h.paths.audit);
  for (const name of ['first', 'second']) {
    const r = await run(h, { name, text: 'effect without audit' });
    assert.equal(r.status, 503, name);
    assert.equal(r.body.ran, false, name);
    assert.equal(existsSync(`${h.paths.notesDir}/${name}.txt`), false, name + ': the tool ran without a durable intent');
  }
  assert.equal(h.status().name, 'AUDIT_FAILED');
  assert.equal((await harnessRequest(h.socketPath, 'GET', '/v1/health')).body.state, 'AUDIT_FAILED');
  const cli = await main(['run', 'note.write', 'third'], { ...s.deps(), readStdin: async () => 'x' });
  assert.equal(cli.code, 7);
  assert.match(cli.stderr, /refused the run \(503\)/);
});

test('W3: an outcome that cannot be recorded after the effect landed keeps the intent, latches, and is closed UNCERTAIN at the next boot', async (t) => {
  const s = await signedIn();
  const probe = await startHarness(s.deps());
  const auditPath = probe.paths.audit;
  await probe.stop();
  const h = await startHarness(s.deps({ fsp: faultyFs(auditPath, { failAt: 2 }) }));
  const r = await run(h, { name: 'landed', text: 'effect' });
  assert.equal(r.status, 503);
  assert.equal(r.body.ran, true);
  assert.equal(readFileSync(`${h.paths.notesDir}/landed.txt`, 'utf8'), 'effect');
  const [intent] = lines(h);
  assert.equal(lines(h).length, 1);
  assert.equal(intent.state, 'PENDING');
  assert.equal(intent.runId, r.body.runId);
  assert.equal(intent.actionDigest, digestOf({ name: 'landed', text: 'effect' }));
  assert.equal(verifyAudit(readFileSync(auditPath, 'utf8'), h.publicKey).open, intent.runId);
  const after = await run(h, { name: 'later', text: 'x' });
  assert.equal(after.status, 503);
  assert.equal(after.body.ran, false);
  assert.deepEqual(notes(h), ['landed.txt']);
  await h.stop();

  const deps = s.deps();
  const again = await startHarness(deps);
  t.after(() => again.stop());
  const all = lines(again);
  assert.equal(all.length, 2);
  assert.deepEqual([all[1].runId, all[1].state, all[1].reason], [intent.runId, 'UNCERTAIN', RECOVERY_REASON]);
  assert.match(deps.printed.join(''), /recorded it as UNCERTAIN/);
  assert.deepEqual(verifyAudit(readFileSync(auditPath, 'utf8'), again.publicKey), { ok: true, count: 2, error: null, open: null, writes: 1, verified: 0 });
  assert.equal((await run(again, { name: 'fresh', text: 'ok' })).body.state, 'VERIFIED');
});

test('W4: class sweep: whichever audit write fails, no effect exists without its durable intent and nothing lands afterwards', async () => {
  const script = [
    { name: 'one', text: '1' },
    { name: 'BAD', text: 'denied' },
    { name: 'two', text: '2' },
    { name: 'three', text: '3' },
  ];
  // The script writes 2 + 1 + 2 + 2 = 7 audit lines; fail each one in turn.
  for (let k = 1; k <= 7; k += 1) {
    const s = await signedIn();
    const probe = await startHarness(s.deps());
    const auditPath = probe.paths.audit;
    await probe.stop();
    const h = await startHarness(s.deps({ fsp: faultyFs(auditPath, { failAt: k }) }));
    let failedAt = null;
    for (const [i, args] of script.entries()) {
      const before = notes(h);
      const r = await run(h, args);
      if (failedAt !== null) {
        assert.equal(r.status, 503, `k=${k}: run ${i} after the failure was not refused`);
        assert.deepEqual(notes(h), before, `k=${k}: run ${i} landed an effect after the audit failed`);
      } else if (r.status === 503) {
        failedAt = i;
      }
    }
    assert.notEqual(failedAt, null, `k=${k}: the injected failure never surfaced`);
    const intents = new Set(lines(h).filter((l) => l.state === 'PENDING').map((l) => l.actionDigest));
    for (const file of notes(h)) {
      const args = script.find((a) => a.name + '.txt' === file);
      assert.ok(intents.has(digestOf(args)), `k=${k}: ${file} exists with no durable intent`);
    }
    assert.equal(h.status().name, 'AUDIT_FAILED', `k=${k}`);
    await h.stop();
    const again = await startHarness(s.deps());
    const text = existsSync(auditPath) ? readFileSync(auditPath, 'utf8') : ''; // k=1: the first intent failed, no file
    assert.equal(verifyAudit(text, again.publicKey).ok, true, `k=${k}: audit invalid after recovery`);
    await again.stop();
  }
});

test('W5: verifyAudit rejects an outcome without its intent and an intent that is not followed by its outcome', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  await run(h, { name: 'a', text: 'a' });
  await run(h, { name: 'b', text: 'b' });
  const raw = readFileSync(h.paths.audit, 'utf8').split('\n').filter(Boolean);
  assert.equal(verifyAudit(raw.join('\n'), h.publicKey).ok, true);
  // Re-sign a forged file with the device key so only the pairing rule can catch it.
  const { privateKey } = await (await import('../src/device-login.mjs')).loadSignIn(s.deps());
  const reseal = (records) => {
    let prev = null;
    return records.map((r) => { const { line } = sealRecord(r, prev, privateKey); prev = line; return line; }).join('\n');
  };
  const recs = raw.map((l) => JSON.parse(l));
  assert.equal(verifyAudit(reseal(recs), h.publicKey).ok, true, 'the reseal itself is sound');
  assert.match(verifyAudit(reseal([recs[1]]), h.publicKey).error, /outcome without its intent/);
  assert.match(verifyAudit(reseal([recs[0], recs[2], recs[3]]), h.publicKey).error, /has no outcome/);
  assert.match(verifyAudit(reseal([recs[0], { ...recs[1], actionDigest: '0'.repeat(64) }]), h.publicKey).error, /has no outcome/);
  assert.match(verifyAudit(reseal([{ ...recs[0], state: 'DONE' }]), h.publicKey).error, /unknown state/);
});

test('W8: audit verify refuses a VERIFIED write without its read-back, and a read that closes an intent', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  await run(h, { name: 'a', text: 'a' });
  await harnessRequest(h.socketPath, 'POST', '/v1/runs', { tool: 'note.list', args: {} });
  const raw = readFileSync(h.paths.audit, 'utf8').split('\n').filter(Boolean);
  const recs = raw.map((l) => JSON.parse(l));
  assert.deepEqual(recs.map((r) => r.state), ['PENDING', 'VERIFIED', 'READ']);
  assert.deepEqual(verifyAudit(raw.join('\n'), h.publicKey), { ok: true, count: 3, error: null, open: null, writes: 1, verified: 1 });
  const { privateKey } = await (await import('../src/device-login.mjs')).loadSignIn(s.deps());
  const reseal = (records) => {
    let prev = null;
    return records.map((r) => { const { line } = sealRecord(r, prev, privateKey); prev = line; return line; }).join('\n');
  };
  assert.match(verifyAudit(reseal([recs[0], { ...recs[1], readbackDigest: null }]), h.publicKey).error, /VERIFIED without a read-back/);
  assert.match(verifyAudit(reseal([recs[0], { ...recs[2], runId: recs[0].runId, tool: recs[0].tool, ruleId: recs[0].ruleId, ruleVersion: recs[0].ruleVersion, actionDigest: recs[0].actionDigest }]), h.publicKey).error, /closed by a read/);
  assert.match(verifyAudit(reseal([{ ...recs[2], decision: 'deny' }]), h.publicKey).error, /decision and state disagree|read line/);
  const verify = await main(['audit', 'verify'], s.deps());
  assert.match(verify.stdout, /3 line\(s\).*1 write\(s\), 1 verified by its read-back/);
});

test('W6: start refuses an audit it cannot read, or whose last line is damaged (exit 10)', async () => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  await h.stop();
  mkdirSync(h.paths.audit);
  const r = await main(['start'], s.deps());
  assert.equal(r.code, 10);
  assert.match(r.stderr, /cannot be read/);
  await fsp.rm(h.paths.audit, { recursive: true });
  writeFileSync(h.paths.audit, '{"half":');
  const damaged = await main(['start'], s.deps());
  assert.equal(damaged.code, 10);
  assert.match(damaged.stderr, /damaged/);
});

test('W7: a good heartbeat does not clear AUDIT_FAILED; only a restart does', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  mkdirSync(h.paths.audit);
  assert.equal((await run(h, { name: 'x', text: 'x' })).status, 503);
  await fsp.rm(h.paths.audit, { recursive: true });
  assert.equal(await h.beatNow(), 'AUDIT_FAILED');
  const r = await run(h, { name: 'y', text: 'y' });
  assert.equal(r.status, 503);
  assert.deepEqual(notes(h), []);
});
