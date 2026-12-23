// walk 2 (2026-12-09): a `scarloop desktop watch` process that was killed must not stay "attached". The window tells the
// harness its process id when it registers; the holder treats a registration whose process is gone as free, at once,
// without waiting for the heartbeat to expire and without a harness restart. A window that never told its pid keeps
// the heartbeat rule only (nothing is freed on a doubt).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { createWatcherHolder, pidAlive, WATCHER_EXPIRY_MS } from '../src/desktop-watcher.mjs';
import { runDesktopWatch } from '../src/desktop-watch.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

test('holder: a registration whose process is gone is free at once; its secret is dead; a new window attaches', () => {
  let t = 0;
  const alive = new Set([4242]);
  const w = createWatcherHolder({ now: () => t, isAlive: (pid) => alive.has(pid) });
  const a = w.register({ pid: 4242 });
  assert.throws(() => w.register({ pid: 4243 }), (e) => e.code === 'WATCHER_BUSY');
  assert.equal(w.current() !== null, true);
  alive.delete(4242); // the window was killed; no time has passed, so the heartbeat has not expired
  assert.equal(w.current(), null, 'the dead window is no longer attached');
  assert.equal(w.verify(a.secret), false);
  assert.equal(w.touch(a.secret), false, 'a dead registration is never revived');
  alive.add(4243);
  const b = w.register({ pid: 4243 });
  assert.notEqual(b.secret, a.secret);
  assert.equal(w.verify(b.secret), true);
});

test('holder: a window that gave no pid keeps the heartbeat rule only (nothing is freed on a doubt)', () => {
  let t = 0;
  const w = createWatcherHolder({ now: () => t, isAlive: () => false });
  const a = w.register();
  assert.equal(w.verify(a.secret), true, 'no pid, so the liveness probe is never asked');
  assert.throws(() => w.register({ pid: 'abc' }), (e) => e.code === 'WATCHER_BUSY');
  t += WATCHER_EXPIRY_MS;
  assert.equal(w.current(), null);
});

test('a real process killed with SIGKILL frees the slot (pidAlive, not a fake)', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    assert.ok(Number.isInteger(child.pid));
    let t = 0;
    const w = createWatcherHolder({ now: () => t });
    w.register({ pid: child.pid });
    assert.equal(w.current() !== null, true, 'alive while the process runs');
    await new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
    assert.equal(pidAlive(child.pid), false);
    assert.equal(w.current(), null, 'freed the moment the process is gone');
    assert.doesNotThrow(() => w.register({ pid: process.pid }));
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});

test('the watch window sends its own pid when it registers', async () => {
  const calls = [];
  const call = async (method, path, body) => { calls.push({ method, path, body }); return { status: 0, body: {} }; };
  const io = { out: () => {}, err: () => {} };
  await runDesktopWatch({ call, input: process.stdin, io, pid: 31337 });
  assert.deepEqual(calls[0], { method: 'POST', path: '/v1/desktop/watch', body: { pid: 31337 } });
});

test('through the real harness: the status says attached, then not attached once the window dies, and a new window registers (no restart)', async (t) => {
  const home = tempHome();
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 204 }],
  ]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const alive = new Set([777]);
  const h = await startHarness({ ...makeDeps(opts), desktopWatcherAlive: (pid) => alive.has(pid) });
  t.after(() => h.stop());
  const post = (body) => harnessRequest(h.socketPath, 'POST', '/v1/desktop/watch', body);
  const status = async () => (await harnessRequest(h.socketPath, 'GET', '/v1/desktop/status')).body.watcher;

  const first = await post({ pid: 777 });
  assert.equal(first.status, 200);
  assert.equal(await status(), true);
  const busy = await post({ pid: 778 });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'WATCHER_BUSY');

  alive.delete(777); // `kill -9` of the window
  assert.equal(await status(), false, 'no longer reported attached');
  alive.add(778);
  const second = await post({ pid: 778 });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.notEqual(second.body.secret, first.body.secret);
});
