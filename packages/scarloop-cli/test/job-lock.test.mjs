// I1, M8, Z1 (doc E7): ONE harness per home. `run/harness.lock` is created by L3 (a temp file holding {pid, lstart}
// from `ps -o lstart= -p`, then `link`), so its content is whole when the name appears. Boot, before the audit
// recovery: a socket that accepts a connection means ALREADY_RUNNING, answering or not; a lock whose pid is alive with
// the same lstart means ALREADY_RUNNING; an unparsable lock, or any ps error, means ALREADY_RUNNING (fail closed); a
// dead pid or another lstart is stale and is taken over by an atomic `rename`, then RE-READ; two booters may both
// refuse (safety over liveness). REAL second processes (test/fixtures/job-child.mjs): a lock proven in one process
// proves nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { childWorld } from './job-helpers.mjs';

const lockOf = (c) => join(c.home, 'run', 'harness.lock');
const lstartOf = (pid) => execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const readLock = (c) => JSON.parse(readFileSync(lockOf(c), 'utf8'));

test('E7 lock: the lock holds {pid, lstart} of the running harness (the ps start time), and a clean stop removes it', async () => {
  const c = await childWorld();
  try {
    const p = await c.start();
    assert.equal(p.boot.boot, 'ok', JSON.stringify(p.boot) + p.stderr());
    const lock = readLock(c);
    assert.equal(lock.pid, p.child.pid);
    assert.equal(lock.lstart, lstartOf(p.child.pid));
    await p.stopClean();
    assert.equal(existsSync(lockOf(c)), false, 'removed on clean stop');
  } finally { await c.cleanup(); }
});

test('I1/E7 lock: a second harness on the same home refuses with ALREADY_RUNNING and the first keeps answering', async () => {
  const c = await childWorld();
  try {
    const a = await c.start();
    assert.equal(a.boot.boot, 'ok');
    const b = await c.start();
    assert.equal(b.boot.boot, 'error');
    assert.equal(b.boot.code, 'ALREADY_RUNNING');
    assert.match(String(b.boot.message), new RegExp(String(a.child.pid)), 'the second refuses naming the pid of the first');
    assert.equal((await a.req('GET', '/v1/health')).status, 200);
  } finally { await c.cleanup(); }
});

test('Z1 lock: with the socket file UNLINKED (the lock is the only evidence left) and the first harness SIGSTOPped, a second harness still refuses', async () => {
  const c = await childWorld();
  try {
    const a = await c.start();
    assert.equal(a.boot.boot, 'ok');
    unlinkSync(join(c.home, 'run', 'harness.sock'));
    process.kill(a.child.pid, 'SIGSTOP');
    try {
      const b = await c.start();
      assert.equal(b.boot.boot, 'error', 'a stopped harness is not a dead one');
      assert.equal(b.boot.code, 'ALREADY_RUNNING');
    } finally { process.kill(a.child.pid, 'SIGCONT'); }
  } finally { await c.cleanup(); }
});

test('Z1 lock: a hung listener (SIGSTOP with the socket intact: it accepts a connection but never answers) counts as alive: ALREADY_RUNNING', async () => {
  const c = await childWorld();
  try {
    const a = await c.start();
    assert.equal(a.boot.boot, 'ok');
    process.kill(a.child.pid, 'SIGSTOP');
    try {
      const b = await c.start();
      assert.equal(b.boot.boot, 'error');
      assert.equal(b.boot.code, 'ALREADY_RUNNING');
    } finally { process.kill(a.child.pid, 'SIGCONT'); }
  } finally { await c.cleanup(); }
});

test('E7 lock: a stale lock with a DEAD pid is replaced and the new harness boots; its lock names the new pid', async () => {
  const c = await childWorld();
  try {
    const first = await c.start();
    assert.equal(first.boot.boot, 'ok', JSON.stringify(first.boot));
    await first.kill9();
    writeFileSync(lockOf(c), JSON.stringify({ pid: deadPid(), lstart: 'Mon Jan  1 00:00:00 2001' }));
    const p = await c.start();
    assert.equal(p.boot.boot, 'ok', 'a dead pid is stale: ' + JSON.stringify(p.boot) + p.stderr());
    assert.equal(readLock(c).pid, p.child.pid);
  } finally { await c.cleanup(); }
});

test('E7 lock: a REUSED pid (alive, but another start time) is stale and replaced; kill -9 leaves a stale lock the next boot takes over', async () => {
  const c = await childWorld();
  try {
    const first = await c.start();
    await first.kill9();
    assert.ok(existsSync(lockOf(c)), 'kill -9 leaves the lock behind');
    const second = await c.start();
    assert.equal(second.boot.boot, 'ok', 'the dead harness\'s lock is taken over: ' + JSON.stringify(second.boot));
    await second.kill9();
    writeFileSync(lockOf(c), JSON.stringify({ pid: process.pid, lstart: 'Thu Jan  1 00:00:00 1970' }));
    const third = await c.start();
    assert.equal(third.boot.boot, 'ok', 'a live pid with another lstart is a reused pid: ' + JSON.stringify(third.boot));
    assert.equal(readLock(c).pid, third.child.pid);
  } finally { await c.cleanup(); }
});

test('E7 lock: an unreadable (torn) lock counts as ALREADY_RUNNING: fail closed; a live pid with the SAME lstart is ALREADY_RUNNING', async () => {
  const c = await childWorld();
  try {
    const first = await c.start();
    await first.kill9();
    writeFileSync(lockOf(c), '{"pid": 12');
    const torn = await c.start();
    assert.equal(torn.boot.boot, 'error');
    assert.equal(torn.boot.code, 'ALREADY_RUNNING');
    writeFileSync(lockOf(c), JSON.stringify({ pid: process.pid, lstart: lstartOf(process.pid) }));
    const live = await c.start();
    assert.equal(live.boot.boot, 'error');
    assert.equal(live.boot.code, 'ALREADY_RUNNING');
    assert.match(String(live.boot.message), new RegExp(String(process.pid)), 'the refusal names the pid');
  } finally { await c.cleanup(); }
});

test('M8 lock: 20 rounds of two real booters over one stale lock: at most one harness listens each round (both may refuse)', async () => {
  const c = await childWorld();
  try {
    const seed = await c.start();
    await seed.kill9();
    for (let round = 0; round < 20; round += 1) {
      writeFileSync(lockOf(c), JSON.stringify({ pid: deadPid(), lstart: 'Mon Jan  1 00:00:00 2001' }));
      const [x, y] = await Promise.all([c.start(), c.start()]);
      const ok = [x, y].filter((p) => p.boot.boot === 'ok');
      assert.ok(ok.length <= 1, `round ${round}: both booted (${ok.length}): ${JSON.stringify([x.boot, y.boot])}`);
      for (const p of [x, y]) if (p.boot.boot === 'error') assert.equal(p.boot.code, 'ALREADY_RUNNING', `round ${round}: ${JSON.stringify(p.boot)}`);
      await Promise.all([x.kill9(), y.kill9()]);
    }
  } finally { await c.cleanup(); }
});

test('M8 lock: a booter whose rename finds a live replacement (made after it judged the lock stale) links it back and refuses: the live lock is still there', async () => {
  const c = await childWorld();
  try {
    const seed = await c.start();
    await seed.kill9();
    const live = JSON.stringify({ pid: process.pid, lstart: lstartOf(process.pid), nonce: 'someone-else' });
    writeFileSync(lockOf(c), JSON.stringify({ pid: deadPid(), lstart: 'Mon Jan  1 00:00:00 2001', nonce: 'stale' }));
    const b = await c.start({ hooks: [{ point: 'lock:judged:after', writeFile: { path: lockOf(c), content: live } }] });
    assert.equal(b.boot.boot, 'error', JSON.stringify(b.boot));
    assert.equal(b.boot.code, 'ALREADY_RUNNING');
    assert.equal(readLock(c).nonce, 'someone-else', 'the live lock was linked back, not destroyed');
    assert.equal(readdirTaken(c).length, 0, 'no taken file is left behind');
  } finally { await c.cleanup(); }
});
function readdirTaken(c) { return execFileSync('ls', [join(c.home, 'run')], { encoding: 'utf8' }).split('\n').filter((f) => f.startsWith('harness.lock.taken')); }

// ---- round 6: the `ps` error guard reached alone (a real harness cannot make `ps` fail for one pid)
test('Z1 lock (in process): `ps` failing for the pid in the lock means ALREADY_RUNNING (fail closed); the same lock with a working `ps` and another start time is stale and is taken over', async () => {
  const { mkdtempSync, mkdirSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { acquireLock, AlreadyRunning } = await import('../src/run-lock.mjs');
  const root = mkdtempSync(join(tmpdir(), 'scarloop-lockps-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\nif [ "$4" = "$QV_FAIL_PID" ]; then exit 3; fi\nexec /bin/ps "$@"\n');
  chmodSync(join(bin, 'ps'), 0o755);
  const livePid = process.ppid; // alive, and not ours
  const prepare = (name) => { const dir = join(root, name, 'run'); mkdirSync(dir, { recursive: true }); const file = join(dir, 'harness.lock'); writeFileSync(file, JSON.stringify({ pid: livePid, lstart: 'Thu Jan  1 00:00:00 1970', nonce: 'old' })); return file; };
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = bin + ':' + oldPath;
    process.env.QV_FAIL_PID = String(livePid);
    await assert.rejects(() => acquireLock(prepare('failing')), (e) => e instanceof AlreadyRunning, 'a ps error is "alive": refuse');
    delete process.env.QV_FAIL_PID;
    const taken = await acquireLock(prepare('working'));
    assert.equal(taken.mine.pid, process.pid, 'a lock with another start time is stale: taken over');
    taken.release();
  } finally { process.env.PATH = oldPath; delete process.env.QV_FAIL_PID; }
});
