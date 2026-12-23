// POST /v1/files: the app's Code page lists, reads and saves files in a project folder through the real harness: the
// folder rules every route uses, the gate, the restore point, the read-back and the signed line. /v1/runs stays note
// tools only and keeps its 8 KiB limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness, FILES_MAX_BODY_BYTES, MAX_BODY_BYTES, ACP_MAX_BODY_BYTES } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
// Text no signed line, log or printed output may ever hold.
const MARK = 'file-text-that-must-never-be-logged-7f3a';

async function setup() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'a.txt'), 'old\n');
  writeFileSync(join(userHome, 'secret.txt'), 'outside the project\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const deps = makeDeps({ ...opts, makeProvider: () => { throw new Error('a file call used a model'); } });
  const h = await startHarness(deps);
  const files = (body) => harnessRequest(h.socketPath, 'POST', '/v1/files', body);
  const audit = () => (existsSync(h.paths.audit) ? readFileSync(h.paths.audit, 'utf8') : '');
  return { h, deps, home, userHome, proj, files, audit };
}

test('FILES-1: a folder outside the home folder, the home folder itself, a relative path or a link out of home is refused; nothing runs', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-outside-')));
  writeFileSync(join(outside, 'x.txt'), 'x\n');
  symlinkSync(outside, join(c.userHome, 'link-out'));
  for (const folder of [outside, c.userHome, 'proj', join(c.userHome, 'link-out'), join(c.userHome, 'missing'), join(c.proj, 'a.txt'), undefined, 42]) {
    for (const tool of ['file.list', 'file.read', 'file.write']) {
      const r = await c.files({ folder, tool, args: tool === 'file.write' ? { path: 'x.txt', content: 'pwned\n' } : { path: 'x.txt' } });
      assert.equal(r.status, 400, `${String(folder)} ${tool}: ${JSON.stringify(r.body)}`);
      assert.match(r.body.error, /folder must be/);
    }
  }
  assert.equal(readFileSync(join(outside, 'x.txt'), 'utf8'), 'x\n');
  assert.equal(existsSync(join(c.userHome, 'x.txt')), false);
  assert.equal(c.audit(), '', 'a refused folder never reaches the gate');
});

test('FILES-2: only file.list, file.read and file.write: any other tool is 400 and runs nothing', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  for (const tool of ['file.edit', 'file.patch', 'shell.run', 'note.write', 'checkpoint.restore', 'agent.delegate', 'File.Write', '', undefined, ['file.read']]) {
    const r = await c.files({ folder: c.proj, tool, args: { path: 'a.txt', content: 'changed\n', oldText: 'old', newText: 'new', command: 'touch pwned' } });
    assert.equal(r.status, 400, `${JSON.stringify(tool)}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, /tool must be one of: file\.list, file\.read, file\.write/);
  }
  assert.equal((await c.files({ folder: c.proj, tool: 'file.read', args: ['a.txt'] })).status, 400, 'args must be an object');
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n');
  assert.equal(existsSync(join(c.proj, 'pwned')), false);
  assert.equal(c.audit(), '');
});

test('FILES-3: list and read go through the gate and answer like /v1/runs (outcome, value, the signed line)', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const list = await c.files({ folder: c.proj, tool: 'file.list', args: { path: '.' } });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.outcome, 'success');
  assert.deepEqual(list.body.value.files, ['a.txt']);
  assert.equal(list.body.state, 'READ');
  const read = await c.files({ folder: c.proj, tool: 'file.read', args: { path: 'a.txt' } });
  assert.equal(read.status, 200);
  assert.equal(read.body.outcome, 'success');
  assert.equal(read.body.value.text, 'old\n');
  assert.equal(read.body.value.truncated, false);
  assert.equal(read.body.tool, 'file.read');
  assert.equal(typeof read.body.auditDigest, 'string');
  assert.equal(verifyAudit(c.audit(), c.h.publicKey).ok, true);
});

test('FILES-4: file.write gets a confirmed read-back and a restore point that POST /v1/undo lists and can put back; the text is never logged', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const content = 'new\n' + MARK + '\n';
  const r = await c.files({ folder: c.proj, tool: 'file.write', args: { path: 'a.txt', content } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // Exactly what apps/web/src/lib/local-files.ts confirmedWrite needs before it says "saved".
  assert.equal(r.body.outcome, 'success');
  assert.equal(r.body.state, 'VERIFIED');
  assert.equal(r.body.readbackDigest, sha256(content));
  assert.equal(r.body.value.match, true);
  assert.equal(r.body.value.readbackDigest, sha256(content));
  assert.equal(r.body.value.expectedDigest, sha256(content));
  assert.equal(r.body.value.verification.status, 'confirmed');
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), content);

  const run = r.body.restorePoint?.run;
  assert.match(run, /^local-files-/);
  const list = await harnessRequest(c.h.socketPath, 'POST', '/v1/undo', { list: true });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const point = list.body.value.runs.find((x) => x.run === run);
  assert.ok(point, 'the write is listed as a restore point: ' + JSON.stringify(list.body.value.runs));
  assert.equal(point.root, realpathSync(c.proj));
  assert.deepEqual(point.files, ['a.txt']);

  const undo = await harnessRequest(c.h.socketPath, 'POST', '/v1/undo', { run });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.deepEqual(undo.body.value.restored, ['a.txt']);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n');

  // A new file needs no read first, and is its own restore point.
  const created = await c.files({ folder: c.proj, tool: 'file.write', args: { path: 'src/new.txt', content: MARK } });
  assert.equal(created.body.state, 'VERIFIED');
  assert.equal(created.body.value.created, true);
  assert.notEqual(created.body.restorePoint.run, run);

  const text = c.audit();
  assert.equal(verifyAudit(text, c.h.publicKey).ok, true);
  assert.equal(text.includes(MARK), false, 'the signed record holds digests, never the file text');
  assert.equal(c.deps.printed.join('').includes(MARK), false, 'nothing printed holds the file text');
  const checkpoints = join(c.h.paths.dataDir, 'checkpoints', 'runs');
  for (const f of readdirSync(checkpoints)) assert.equal(readFileSync(join(checkpoints, f), 'utf8').includes(MARK), false, 'manifests hold digests only');
});

test('FILES-5: a body over 8 KiB is accepted on /v1/files but still refused on /v1/runs; over 2 MiB is refused here too', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const big = 'line of a bigger source file\n'.repeat(Math.ceil((MAX_BODY_BYTES * 3) / 29));
  assert.ok(Buffer.byteLength(big) > MAX_BODY_BYTES * 2);
  const r = await c.files({ folder: c.proj, tool: 'file.write', args: { path: 'big.txt', content: big } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.state, 'VERIFIED');
  assert.equal(r.body.value.readbackDigest, sha256(big));
  assert.equal(readFileSync(join(c.proj, 'big.txt'), 'utf8'), big);

  // The same size on /v1/runs: refused before it is read (413, or the socket closed on the sender).
  const runs = await harnessRequest(c.h.socketPath, 'POST', '/v1/runs', { tool: 'note.write', args: { name: 'big', text: big } });
  assert.notEqual(runs.status, 200);
  if (runs.status !== 0) assert.equal(runs.status, 413);
  assert.equal(existsSync(join(c.h.paths.notesDir, 'big.txt')), false);

  const huge = 'x'.repeat(FILES_MAX_BODY_BYTES + 1);
  const over = await c.files({ folder: c.proj, tool: 'file.write', args: { path: 'huge.txt', content: huge } });
  assert.notEqual(over.status, 200);
  if (over.status !== 0) assert.equal(over.status, 413);
  assert.equal(existsSync(join(c.proj, 'huge.txt')), false);
});

test("FILES-6: a path with '..' (or a full path) is refused by the file tool itself; nothing outside the project is read or written", async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const read = await c.files({ folder: c.proj, tool: 'file.read', args: { path: '../secret.txt' } });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.notEqual(read.body.outcome, 'success');
  assert.equal(read.body.value, undefined, 'no text comes back');
  assert.match(JSON.stringify(read.body), /OUTSIDE_PROJECT|outside the project/);
  assert.equal(JSON.stringify(read.body).includes('outside the project\\n'), false);

  for (const path of ['../escape.txt', 'src/../../escape.txt', join(c.userHome, 'escape.txt')]) {
    const w = await c.files({ folder: c.proj, tool: 'file.write', args: { path, content: 'pwned\n' } });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.notEqual(w.body.outcome, 'success', path);
    assert.equal(w.body.state, 'DENIED', path);
    assert.equal(w.body.restorePoint, undefined);
  }
  assert.equal(existsSync(join(c.userHome, 'escape.txt')), false);
  const list = await c.files({ folder: c.proj, tool: 'file.list', args: { path: '..' } });
  assert.notEqual(list.body.outcome, 'success');
  assert.equal(verifyAudit(c.audit(), c.h.publicKey).ok, true);
});

test('ACP-BODY: an agent-dock task of 20,000 three-byte characters is not refused for size on /v1/acp-runs; over 64 KiB is', async (t) => {
  // Owner 2026-11-15: the dock lets a person type up to 20,000 characters.
  const c = await setup();
  t.after(() => c.h.stop());
  const task = 'अ'.repeat(20_000);
  assert.ok(Buffer.byteLength(task) > MAX_BODY_BYTES * 7);
  // An agent name that does not exist: a body that was READ is refused for its agent (400) and no agent starts; a body
  // refused for size never gets that far (413, or the socket closed on the sender: status 0).
  const ok = await harnessRequest(c.h.socketPath, 'POST', '/v1/acp-runs', { agent: 'no-such-agent', prompt: task, cwd: c.proj, mode: 'ask' });
  assert.equal(ok.status, 400, `a 60 KB task is read, then refused only for its agent: ${JSON.stringify(ok.body)}`);
  const over = await harnessRequest(c.h.socketPath, 'POST', '/v1/acp-runs', { agent: 'no-such-agent', prompt: 'x'.repeat(ACP_MAX_BODY_BYTES + 1), cwd: c.proj, mode: 'ask' });
  assert.notEqual(over.status, 200);
  if (over.status !== 0) assert.equal(over.status, 413);
});
