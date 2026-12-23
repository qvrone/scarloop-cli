// T2 (I14): the cross-process screen pool. Real second processes, real files, no browser, no network, no window. A
// fake screen starter stands in for Chromium.
import './temp-root.mjs';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScreenSlots, processStart, screenPoolOf } from '../src/screen-slots.mjs';
import { createScreenManager } from '../src/signup-screens.mjs';

process.env.NODE_ENV = 'test';
const CHILD = new URL('./screen-slots-child.mjs', import.meta.url).pathname;
const fresh = () => mkdtempSync(join(tmpdir(), 'slots-'));
const names = (dir) => readdirSync(dir).sort();
const lockText = (dir, n) => JSON.parse(readFileSync(join(dir, `slot-${n}.lock`), 'utf8'));

// A failed assertion must not leave a child holding stdin open (the run would then wait for it): every test ends them.
const kids = [];
afterEach(() => { for (const p of kids.splice(0)) { try { p.kill('SIGKILL'); } catch { /* gone */ } } });

/** Start a child; resolve with its first stdout line parsed. `kill()` ends it. */
function child(args) {
  const p = spawn(process.execPath, [CHILD, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  kids.push(p);
  let buf = ''; let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const first = new Promise((resolve, reject) => {
    p.stdout.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { try { resolve(JSON.parse(buf.slice(0, i))); } catch (e) { reject(e); } } });
    p.on('exit', (c) => { if (!buf.includes('\n')) reject(new Error(`child exited ${c} before printing: ${err}`)); });
  });
  const exited = new Promise((r) => p.on('exit', r));
  return { p, first, exited, kill: (sig = 'SIGKILL') => p.kill(sig) };
}

test('T2.1 a take publishes one complete 0600 lock and leaves no temp file', () => {
  const dir = fresh();
  const pool = createScreenSlots({ dir, exitHook: false });
  const lease = pool.tryTake({ purpose: 'signup' });
  assert.equal(lease.slot, 0);
  const rec = lockText(dir, 0);
  assert.equal(rec.pid, process.pid);
  assert.equal(rec.purpose, 'signup');
  assert.equal(typeof rec.nonce, 'string');
  assert.equal(rec.startedAt, processStart(process.pid));
  assert.equal(statSync(join(dir, 'slot-0.lock')).mode & 0o777, 0o600);
  assert.deepEqual(names(dir), ['slot-0.lock']);
  lease.release();
  assert.deepEqual(names(dir), []);
});

test('T2.2 two places in a pool of two: the third try finds none, a release frees one', () => {
  const dir = fresh();
  const pool = createScreenSlots({ dir, exitHook: false });
  const a = pool.tryTake(); const b = pool.tryTake();
  assert.deepEqual([a.slot, b.slot], [0, 1]);
  assert.equal(pool.tryTake(), null);
  a.release();
  assert.equal(pool.tryTake().slot, 0);
});

test('T2.3 (I14) two real processes share the budget: 3 takers over 2 places make 2, and a killed holder is reclaimed', async () => {
  const dir = fresh();
  const h1 = child(['hold', dir, 'signup']);
  const h2 = child(['hold', dir, 'browse']);
  const r = [await h1.first, await h2.first];
  assert.deepEqual(r.map((x) => x.slot).sort(), [0, 1]);
  const mine = createScreenSlots({ dir, exitHook: false });
  assert.equal(mine.tryTake(), null, 'a third process must wait: the budget is across processes');
  assert.equal(mine.list().length, 2);
  h1.kill();
  await h1.exited;
  const got = mine.tryTake();
  assert.ok(got, 'the killed holder\'s place must be reclaimed');
  assert.equal(got.slot, r[0].slot);
  assert.equal(readdirSync(dir).filter((f) => f.includes('.dead.')).length, 1, 'the steal leaves one slot-N.dead.<nonce>');
  assert.equal(lockText(dir, got.slot).pid, process.pid);
  assert.equal(mine.tryTake(), null);
  h2.kill(); await h2.exited;
  got.release();
});

test('T2.4 (I14) a lock is never seen empty or half-written, even while another process takes and releases in a loop', async () => {
  const dir = fresh();
  const stop = join(dir, '..', `stop-${process.pid}-${Date.now()}`);
  const w = child(['watch', dir, stop]);
  const c = child(['churn', dir, '1500']);
  const done = await c.first;
  writeFileSync(stop, '');
  const seen = await w.first;
  assert.equal(done.done, 1500);
  assert.ok(seen.reads > 0, 'the watcher must have caught some locks, or the test proves nothing');
  assert.equal(seen.torn, 0, 'a published lock must always parse');
});

test('T2.5 stale: dead pid, reused pid and EPERM pid', async () => {
  // dead: a real process that has exited
  const dir = fresh();
  const dead = child(['hold', dir, 'signup']); await dead.first; dead.kill(); await dead.exited;
  const pool = createScreenSlots({ dir, max: 1, exitHook: false, sweepAtBuild: false });
  assert.equal(pool.list()[0].stale, true);
  const got = pool.tryTake(); assert.ok(got, 'a dead holder is cleaned'); got.release();
  // reused pid: this very process is alive but the lock says it started at another time
  const d2 = fresh();
  writeFileSync(join(d2, 'slot-0.lock'), JSON.stringify({ pid: process.pid, startedAt: 'Thu Jan  1 00:00:00 1970', nonce: 'old', purpose: 'x' }), { mode: 0o600 });
  const p2 = createScreenSlots({ dir: d2, max: 1, exitHook: false, sweepAtBuild: false });
  const g2 = p2.tryTake(); assert.ok(g2, 'a reused pid is stale'); g2.release();
  // alive with the right start time: held
  const d3 = fresh();
  writeFileSync(join(d3, 'slot-0.lock'), JSON.stringify({ pid: process.pid, startedAt: processStart(process.pid), nonce: 'me', purpose: 'x' }), { mode: 0o600 });
  assert.equal(createScreenSlots({ dir: d3, max: 1, exitHook: false, sweepAtBuild: false }).tryTake(), null, 'a live holder is never stolen from');
  // EPERM: another user's process answers EPERM to kill(pid, 0): alive
  const d4 = fresh();
  writeFileSync(join(d4, 'slot-0.lock'), JSON.stringify({ pid: 1, startedAt: processStart(1), nonce: 'root', purpose: 'x' }), { mode: 0o600 });
  const eperm = (pid, sig) => { assert.equal(sig, 0); const e = new Error('EPERM'); e.code = 'EPERM'; throw e; };
  assert.equal(createScreenSlots({ dir: d4, max: 1, kill: eperm, exitHook: false, sweepAtBuild: false }).tryTake(), null, 'an EPERM pid is alive');
  const esrch = () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; };
  const g4 = createScreenSlots({ dir: d4, max: 1, kill: esrch, exitHook: false, sweepAtBuild: false }).tryTake();
  assert.ok(g4, 'an ESRCH pid is dead'); g4.release();
});

test('T2.6 (I14) two cleaners racing for one stale lock: exactly one takes it, in 25 rounds, in two real processes', async () => {
  for (let round = 0; round < 25; round += 1) {
    const dir = fresh();
    writeFileSync(join(dir, 'slot-0.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: 'x', nonce: 'gone', purpose: 'x' }), { mode: 0o600 });
    const go = join(dir, 'go');
    const a = child(['race', dir, go]); const b = child(['race', dir, go]);
    await new Promise((r) => setTimeout(r, 60)); // both are polling for the go file
    writeFileSync(go, '');
    const res = [await a.first, await b.first];
    a.p.stdin.end(); b.p.stdin.end();
    await Promise.all([a.exited, b.exited]);
    const winners = res.filter((x) => x.slot === 0).length;
    assert.equal(winners, 1, `round ${round}: exactly one cleaner takes the place, got ${JSON.stringify(res)}`);
    assert.equal(readdirSync(dir).filter((f) => f.includes('.dead.')).length, 1, `round ${round}: one steal record`);
    assert.ok(existsSync(join(dir, 'slot-0.lock')));
    assert.ok(!names(dir).some((f) => f.endsWith('.steal') || f.endsWith('.tmp')), `round ${round}: no guard or temp left`);
  }
});

test('T2.7 a release never removes another holder\'s lock', () => {
  const dir = fresh();
  const a = createScreenSlots({ dir, max: 1, exitHook: false });
  const lease = a.tryTake();
  // the lock is replaced behind a's back (a stale-judged steal by someone else)
  writeFileSync(join(dir, 'slot-0.lock'), JSON.stringify({ pid: process.pid, startedAt: processStart(process.pid), nonce: 'other', purpose: 'x' }), { mode: 0o600 });
  assert.equal(lease.release(), false);
  assert.equal(lockText(dir, 0).nonce, 'other', 'the other holder\'s lock stays');
});

test('T2.8 a fresh unparseable guard keeps a second cleaner out; an unparseable one older than 2 minutes is removed', () => {
  const dir = fresh();
  const stale = JSON.stringify({ pid: 2 ** 22 + 999, startedAt: 'x', nonce: 'gone', purpose: 'x' });
  writeFileSync(join(dir, 'slot-0.lock'), stale);
  writeFileSync(join(dir, 'slot-0.steal'), '');
  const pool = createScreenSlots({ dir, max: 1, exitHook: false, sweepAtBuild: false });
  assert.equal(pool.tryTake(), null, 'a fresh guard means another cleaner is working');
  const old = new Date(Date.now() - 180_000);
  utimesSync(join(dir, 'slot-0.steal'), old, old);
  assert.equal(pool.tryTake(), null, 'the old unparseable guard is removed on this round');
  const g = pool.tryTake();
  assert.ok(g, 'the next round steals');
  g.release();
});

test('T2.16 a guard is broken only when its holder is dead, never on age: a live holder\'s hour-old guard stays', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'slot-0.lock'), JSON.stringify({ pid: 2 ** 22 + 999, startedAt: 'x', nonce: 'gone', purpose: 'x' }));
  const hourAgo = new Date(Date.now() - 3600_000);
  writeFileSync(join(dir, 'slot-0.steal'), JSON.stringify({ pid: process.pid, startedAt: processStart(process.pid), nonce: 'g1' }));
  utimesSync(join(dir, 'slot-0.steal'), hourAgo, hourAgo);
  const pool = createScreenSlots({ dir, max: 1, exitHook: false, sweepAtBuild: false });
  for (let i = 0; i < 3; i += 1) assert.equal(pool.tryTake(), null, 'a live cleaner\'s guard is never broken, however old');
  assert.ok(existsSync(join(dir, 'slot-0.steal')));
  pool.sweep();
  assert.ok(existsSync(join(dir, 'slot-0.steal')), 'sweep keeps it too');
  // a dead holder's guard is broken, even when brand new
  writeFileSync(join(dir, 'slot-0.steal'), JSON.stringify({ pid: 2 ** 22 + 5, startedAt: 'x', nonce: 'g2' }));
  assert.equal(pool.tryTake(), null, 'this round removes the dead cleaner\'s guard');
  assert.ok(!existsSync(join(dir, 'slot-0.steal')));
  const g = pool.tryTake(); assert.ok(g, 'the next round steals'); g.release();
});

test('T2.15 a stalled cleaner never steals a live lock: after the rename it sees another nonce and links the lock back', () => {
  const dir = fresh();
  const lock = join(dir, 'slot-0.lock');
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 1, startedAt: 'x', nonce: 'gone', purpose: 'x' }), { mode: 0o600 });
  const c = { pid: process.pid, startedAt: processStart(process.pid), nonce: 'cleaner-c', purpose: 'browse' };
  let fired = 0;
  // A has judged the lock stale and stalls here. Meanwhile cleaner C finishes a whole steal and publishes a live lock.
  const A = createScreenSlots({ dir, max: 1, exitHook: false, sweepAtBuild: false, beforeRename: () => {
    fired += 1;
    unlinkSync(join(dir, 'slot-0.steal')); unlinkSync(lock);
    writeFileSync(lock, JSON.stringify(c), { mode: 0o600 });
  } });
  assert.equal(A.tryTake(), null, 'A must not take a place a live holder has');
  assert.equal(fired, 1, 'the stall hook must have run, or the test proves nothing');
  assert.equal(lockText(dir, 0).nonce, 'cleaner-c', 'C\'s lease survives');
  assert.deepEqual(A.heldSlots(), []);
  assert.deepEqual(names(dir), ['slot-0.lock'], 'no guard, temp or dead record left');
});

test('T2.9 sweep removes a stale lock and an old temp file, and leaves a live lock', () => {
  const dir = fresh();
  const pool = createScreenSlots({ dir, exitHook: false });
  const live = pool.tryTake();
  writeFileSync(join(dir, 'slot-1.lock'), JSON.stringify({ pid: 2 ** 22 + 7, startedAt: 'x', nonce: 'gone', purpose: 'x' }));
  writeFileSync(join(dir, 'slot-1.abc.tmp'), '{');
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(dir, 'slot-1.abc.tmp'), old, old);
  const { removed } = pool.sweep();
  assert.ok(removed >= 2);
  assert.ok(existsSync(join(dir, 'slot-0.lock')));
  assert.ok(!existsSync(join(dir, 'slot-1.lock')) && !existsSync(join(dir, 'slot-1.abc.tmp')));
  live.release();
});

test('T2.10 take waits up to its bound and then answers null', async () => {
  const dir = fresh();
  const pool = createScreenSlots({ dir, max: 1, exitHook: false });
  const held = pool.tryTake();
  let t = 0;
  const p2 = createScreenSlots({ dir, max: 1, exitHook: false, now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(await p2.take({ timeoutMs: 1000, pollMs: 100 }), null);
  assert.equal(t, 1000);
  setTimeout(() => held.release(), 0);
  const p3 = createScreenSlots({ dir, max: 1, exitHook: false, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  assert.ok(await p3.take({ timeoutMs: 2000, pollMs: 5 }));
});

// ---- the managers (REPL and `scarloop signup` each make one) share the pool ----
const fakeRecipe = { slug: 'fixture', hosts: ['fixture.scarloop.test'] };
function fakeManager(slots) {
  const handles = [];
  const started = [];
  const mgr = createScreenManager({
    slots, retryMs: 20,
    launch: async ({ slot }) => { started.push(slot); return { adapter: {}, close: async () => {} }; },
    start: (o) => {
      let resolve; const done = new Promise((r) => { resolve = r; });
      const h = { done, stop: (why) => resolve({ state: `stopped:${why}` }), finish: () => resolve({ state: 'done' }) };
      handles.push(h); return h;
    },
  });
  const go = (email) => mgr.start({ recipe: fakeRecipe, email, test: { skipRecipeCheck: true } });
  return { mgr, handles, started, go };
}
const until = async (f, ms = 3000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 10)); } };

test('T2.11 (I14) two screen managers over one pool run at most 2 screens in total; a place freed in one starts the other\'s queued screen', async () => {
  const dir = fresh();
  const A = fakeManager(createScreenSlots({ dir, exitHook: false }));
  const B = fakeManager(createScreenSlots({ dir, exitHook: false }));
  const a1 = A.go('a1@acme.com'); const a2 = A.go('a2@acme.com');
  const b1 = B.go('b1@acme.com');
  assert.deepEqual([a1.queued, a2.queued, b1.queued], [false, false, true]);
  await until(() => A.handles.length === 2);
  assert.equal(A.mgr.running() + B.mgr.running(), 2);
  assert.equal(B.handles.length, 0, 'B must not start a third screen');
  assert.deepEqual(A.started.sort(), [0, 1]);
  A.handles[0].finish();
  await until(() => B.handles.length === 1);
  assert.equal(A.mgr.running() + B.mgr.running(), 2);
  A.mgr.stopAll(); B.mgr.stopAll();
  await Promise.all([A.mgr.idle(), B.mgr.idle()]);
  assert.deepEqual(names(dir), [], 'every place is given back');
});

test('T2.12 a manager without a pool still has its own 2 places (tests and tools)', async () => {
  const A = fakeManager(null);
  A.go('a1@acme.com'); A.go('a2@acme.com'); const third = A.go('a3@acme.com');
  assert.equal(third.queued, true);
  A.mgr.stopAll(); await A.mgr.idle();
});

test('T2.13 the flush: the temp file is fsynced before the lock is published', () => {
  const dir = fresh();
  const seen = [];
  const pool = createScreenSlots({ dir, exitHook: false, fsync: () => { seen.push({ lockVisible: existsSync(join(dir, 'slot-0.lock')), temps: names(dir).filter((f) => f.endsWith('.tmp')).length }); } });
  const lease = pool.tryTake();
  assert.deepEqual(seen, [{ lockVisible: false, temps: 1 }], 'exactly one fsync, on the temp file, before any lock exists');
  lease.release();
});

test('T2.14 the REPL and `scarloop signup` build their screen manager on the shared pool of the Scarloop home', () => {
  const home = fresh();
  const pool = screenPoolOf(home, { exitHook: false });
  assert.equal(pool.dir, join(home, 'data', 'screens'));
  assert.equal(screenPoolOf(null), null);
  for (const f of ['repl.mjs', 'signup-command.mjs']) {
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    assert.match(src, /createScreenManager\)?\(\{[\s\S]{0,400}slots: screenPoolOf\(/, `${f}: its screen manager must take places from the pool`);
  }
});

test('T2.17 a symlinked pool folder is refused (the pool is unavailable and the screens queue), and so is a folder owned by someone else', () => {
  const real = fresh();
  const link = join(fresh(), 'screens');
  symlinkSync(real, link);
  const pool = createScreenSlots({ dir: link, exitHook: false });
  assert.equal(pool.tryTake(), null);
  assert.deepEqual(readdirSync(real), [], 'nothing is written through the link');
  assert.match(pool.unavailable() ?? '', /unavailable/);
  const other = createScreenSlots({ dir: fresh(), exitHook: false, uid: process.getuid() + 1 });
  assert.equal(other.tryTake(), null, 'a folder owned by someone else is refused');
  assert.match(other.unavailable() ?? '', /unavailable/);
});

test('T2.18 an existing 0755 pool folder becomes 0700', () => {
  const dir = fresh();
  chmodSync(dir, 0o755);
  const pool = createScreenSlots({ dir, exitHook: false });
  const lease = pool.tryTake();
  assert.ok(lease);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(pool.unavailable(), null);
  lease.release();
});

test('T2.19 building the pool sweeps what crashed holders left: old temp, dead record, orphan guard and a stale lock', () => {
  const dir = fresh();
  const old = new Date(Date.now() - 2 * 24 * 3600_000);
  writeFileSync(join(dir, 'slot-0.lock'), JSON.stringify({ pid: 2 ** 22 + 3, startedAt: 'x', nonce: 'gone', purpose: 'x' }));
  writeFileSync(join(dir, 'slot-1.abc.tmp'), '{');
  writeFileSync(join(dir, 'slot-1.dead.zzz'), '{}');
  writeFileSync(join(dir, 'slot-1.steal'), JSON.stringify({ pid: 2 ** 22 + 4, startedAt: 'x', nonce: 'g' }));
  for (const f of ['slot-1.abc.tmp', 'slot-1.dead.zzz']) utimesSync(join(dir, f), old, old);
  createScreenSlots({ dir, exitHook: false });
  assert.deepEqual(names(dir), ['slot-0.dead.gone'], 'only the fresh record of the steal just made remains');
});

test('T2.20 an unparseable lock older than 2 minutes is stale; a fresh one is not', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'slot-0.lock'), '{');
  const pool = createScreenSlots({ dir, max: 1, exitHook: false, sweepAtBuild: false });
  assert.equal(pool.tryTake(), null, 'a lock that may be mid-write elsewhere is left alone');
  const old = new Date(Date.now() - 180_000);
  utimesSync(join(dir, 'slot-0.lock'), old, old);
  const lease = pool.tryTake();
  assert.ok(lease, 'an old unparseable lock is taken over');
  lease.release();
});

test('T2.21 polling a full pool writes no temp file, flushes nothing and asks `ps` once per holder', () => {
  const dir = fresh();
  for (const n of [0, 1]) writeFileSync(join(dir, `slot-${n}.lock`), JSON.stringify({ pid: 1, startedAt: 'S', nonce: `h${n}`, purpose: 'x' }));
  let flushes = 0; let asks = 0;
  const pool = createScreenSlots({ dir, exitHook: false, sweepAtBuild: false, kill: () => true, startOf: () => { asks += 1; return 'S'; }, fsync: () => { flushes += 1; } });
  for (let i = 0; i < 3; i += 1) assert.equal(pool.tryTake(), null);
  assert.equal(flushes, 0, 'no temp file is written while the place is held');
  assert.equal(asks, 1, '`ps` is asked once for the holder, not once per poll');
  assert.deepEqual(names(dir), ['slot-0.lock', 'slot-1.lock']);
});

test('T2.22 a holder killed by SIGTERM gives its place back; one that handles SIGINT itself is not killed by the pool', async () => {
  const dir = fresh();
  const h = child(['hold', dir, 'browse']);
  await h.first;
  assert.ok(existsSync(join(dir, 'slot-0.lock')));
  h.kill('SIGTERM');
  await h.exited;
  assert.ok(!existsSync(join(dir, 'slot-0.lock')), 'the place is released on the signal');
  const d2 = fresh();
  const k = child(['hold-handled', d2, 'browse']);
  await k.first;
  k.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(k.p.exitCode, null);
  assert.equal(k.p.signalCode, null, 'the process own SIGINT handler decides; the pool does not end it');
  assert.ok(existsSync(join(d2, 'slot-0.lock')), 'and its place is still held');
});
