// H7: kill -9 between an asked call's PENDING line and its tool. In ask mode (entry 'acp-server') every signed line of
// an asked call carries `asked: {id, via}`, and the verifier refuses an outcome whose `asked` differs from its
// intent's. So boot recovery must copy `asked` (and shell.run's `sandbox`) from the orphaned PENDING line into its
// UNCERTAIN line, or the chain breaks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness, RECOVERY_REASON } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { verifyAuditFiles } from '../src/audit.mjs';
import { makeDeps, scriptedFetch } from './helpers.mjs';
import { fileKeychain } from './job-helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const CHILD = fileURLToPath(new URL('./fixtures/ask-child.mjs', import.meta.url));
const TEMP_ROOT = fileURLToPath(new URL('./temp-root.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const done = { name: 's', chat: async () => ({ content: 'done', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' }) };

async function crashAsked(t, { tool, script }) {
  const home = mkdtempSync(join(tmpdir(), 'qv-a47h7-'));
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const keychainFile = join(mkdtempSync(join(tmpdir(), 'scarloop-keys-')), 'keychain.json');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fileKeychain(keychainFile), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));

  const cfg = { home, userHome, project, keychainFile, killTool: tool, script };
  const child = spawn(process.execPath, ['--import', TEMP_ROOT, CHILD], { env: { ...process.env, ASK_CHILD: JSON.stringify(cfg) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const closed = new Promise((res) => child.once('close', (code, signal) => res({ code, signal })));
  try {
    const ready = await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (d) => { buf += d; const nl = buf.indexOf('\n'); if (nl >= 0) { try { resolve(JSON.parse(buf.slice(0, nl))); } catch (e) { reject(e); } } });
      child.once('close', () => reject(new Error('the child exited before it was ready: ' + err.slice(-500))));
      setTimeout(() => reject(new Error('the child never became ready: ' + err.slice(-500))), 20_000);
    });
    assert.equal(ready.boot, 'ok', 'the child booted: ' + JSON.stringify(ready));
    let token = null;
    try {
      await harnessStream(ready.socket, '/v1/agent-runs', { prompt: 'do it', cwd: project, mode: 'ask', entry: 'acp-server' }, (e) => {
        if (e.type === 'run') token = e.cancelToken;
        if (e.type === 'ask') harnessRequest(ready.socket, 'POST', '/v1/agent-runs/answer', { cancelToken: token, id: e.id, allow: true }).catch(() => {});
      }, 20_000);
    } catch { /* the child is killed mid-run: no result */ }
    const exit = await Promise.race([closed, new Promise((res) => setTimeout(() => res({ alive: true }), 20_000))]);
    assert.equal(exit.signal, 'SIGKILL', `the child died at audit:afterIntent@${tool}, not cleanly: ${JSON.stringify(exit)} ${err.slice(-300)}`);
  } finally {
    child.kill('SIGKILL');
  }

  const h = await startHarness(makeDeps({ ...opts, sandboxBinary: RUNNER, makeProvider: () => done }));
  t.after(() => h.stop());
  const lines = readFileSync(h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { h, lines };
}

function assertRecovered(h, lines, tool) {
  const pending = lines.find((l) => l.tool === tool && l.state === 'PENDING');
  assert.ok(pending, 'the PENDING line of ' + tool + ' is on disk');
  assert.equal(pending.asked?.via, 'acp-server', 'the intent says it was asked through acp-server: ' + JSON.stringify(pending));
  assert.match(String(pending.asked?.id), UUID);
  const last = lines.at(-1);
  assert.equal(last.state, 'UNCERTAIN');
  assert.equal(last.reason, RECOVERY_REASON);
  assert.equal(last.tool, tool);
  assert.equal(last.runId, pending.runId);
  assert.deepEqual(last.asked, pending.asked, 'boot recovery copies asked from the orphaned intent');
  const v = verifyAuditFiles(h.paths.audit, h.publicKey);
  assert.equal(v.ok, true, 'the chain verifies after recovery: ' + v.error);
  return { pending, last };
}

test('H7-write: kill -9 after an asked file.write intent; the recovered UNCERTAIN line keeps asked and the chain verifies', async (t) => {
  const { h, lines } = await crashAsked(t, { tool: 'file.write', script: [{ calls: [['file.write', { path: 'w.txt', content: 'x\n' }]] }, { text: 'done' }] });
  assertRecovered(h, lines, 'file.write');
});

test('H7-shell: kill -9 after an asked shell.run intent; the recovered UNCERTAIN line keeps asked and sandbox and the chain verifies', async (t) => {
  const { h, lines } = await crashAsked(t, { tool: 'shell.run', script: [{ calls: [['shell.run', { command: 'touch made.txt' }]] }, { text: 'done' }] });
  const { pending, last } = assertRecovered(h, lines, 'shell.run');
  assert.deepEqual(last.sandbox, pending.sandbox, 'boot recovery copies the sandbox route from the orphaned intent');
});
