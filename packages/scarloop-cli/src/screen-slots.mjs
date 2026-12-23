// One budget of browser screens per Scarloop home, ACROSS processes. The REPL, `scarloop signup` and the harness each used
// to count their own 2 places, so three processes made 3+ screens. Now every place is a lock file in <scarloop
// home>/data/screens/:
//   take     write {pid, startedAt, nonce, purpose} (0600) to slot-N.<nonce>.tmp, fsync, publish with link(tmp, slot-N.lock).
//            link() fails when the place is held, and a published lock is never seen empty or half-written. Unlink the temp.
//   stale    kill(pid, 0) failing with ESRCH = dead; success or EPERM = alive; an alive pid whose start time (`ps -o lstart=`,
//            the one source for writer and checker) differs from the lock's is a reused pid = stale.
//   steal    under a guard slot-N.steal (exclusive create, holds {pid, startedAt, nonce}; it is broken only when its own
//            holder is dead, by the same liveness rule as a lock, never on age alone): re-read the lock, confirm it is still stale,
//            rename it to slot-N.dead.<nonce>, then READ THE MOVED FILE: if its nonce is not the one judged stale (a stalled
//            cleaner woke after another cleaner published a live lock), link it back to slot-N.lock and give up.
//            A lock that cannot be parsed is stale once it is 2 minutes old (it cannot come from link(), so no live writer).
//   release  read the lock and unlink it only when its nonce is ours. Also on exit, and on SIGINT/SIGTERM when nothing else in the
//            process handles that signal (then the default action is re-raised, never swallowed).
//   folder   lstat: a real directory (not a symlink) owned by this user, chmod 0700; otherwise the pool is unavailable
//            (tryTake answers null, so screens queue) and `unavailable()` says why.
//   build    sweep() once, so orphan .tmp, .dead.* and .steal files from crashed holders are removed.
// Everything here is synchronous file work except `take`'s bounded wait. It prints nothing.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_SCREEN_SLOTS = 2;
const UNPARSEABLE_STALE_MS = 120_000;
const START_CACHE_MS = 5_000;
const TMP_STALE_MS = 60_000;
const DEAD_KEEP_MS = 24 * 3600 * 1000;

/** The start time of a process as `ps` prints it, or null when it cannot be read. One source for writer and checker. */
export function processStart(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    return out === '' ? null : out;
  } catch { return null; }
}

/** 'dead' (ESRCH) or 'alive' (success, EPERM, anything else: when unsure a holder is alive). */
export function pidState(pid, kill = process.kill.bind(process)) {
  try { kill(pid, 0); return 'alive'; } catch (e) { return e?.code === 'ESRCH' ? 'dead' : 'alive'; }
}

const readJson = (file) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
};

const closers = new Set();
let exitHooked = false;
const hookExit = (pool) => {
  closers.add(pool);
  if (exitHooked) return;
  exitHooked = true;
  const releaseAllPools = () => { for (const p of closers) { try { p.releaseAll(); } catch { /* exiting */ } } };
  process.on('exit', releaseAllPools);
  // A signal's default action ends the process without an 'exit' event, so a killed holder would leave its lock to the
  // stale-lock rule. Take part only when nothing else handles the signal (a REPL that cancels a turn on SIGINT must not die
  // because a pool exists); then release and re-raise so the default action still happens.
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const onSignal = () => {
      if (process.listenerCount(sig) > 1) return;
      releaseAllPools();
      process.removeListener(sig, onSignal);
      process.kill(process.pid, sig);
    };
    if (process.listenerCount(sig) === 0) process.on(sig, onSignal);
  }
};

/**
 * opts.dir        the pool folder (<scarloop home>/data/screens)
 * opts.max        places in the pool (default 2)
 * opts.pid        this holder's pid (a test may pass another)
 * opts.kill       process.kill, injectable
 * opts.startOf    pid -> start-time text or null (default `ps -o lstart=`)
 * opts.now        ms clock (guards and temp files are aged by their file times, compared with this)
 * opts.sleep      ms -> Promise, for take's wait
 * opts.fsync       fd -> void, injectable so a test can see the temp file is flushed before it is published
 * opts.exitHook   release every held place when this process exits or is ended by SIGINT/SIGTERM (default true)
 * opts.uid        the user that must own the folder (default process.getuid())
 * opts.sweepAtBuild  sweep() once when the pool is built (default true)
 * opts.beforeRename  test hook: runs after a cleaner judged a lock stale and before it renames it (a stalled cleaner)
 */
export function createScreenSlots({ dir, max = MAX_SCREEN_SLOTS, pid = process.pid, kill = process.kill.bind(process), startOf = processStart, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), exitHook = true, fsync = fsyncSync, uid = typeof process.getuid === 'function' ? process.getuid() : null, sweepAtBuild = true, beforeRename = null } = {}) {
  if (typeof dir !== 'string' || dir === '') throw new Error('screen slots need a folder');
  const held = new Map(); // slot -> nonce
  const lockOf = (n) => join(dir, `slot-${n}.lock`);
  const guardOf = (n) => join(dir, `slot-${n}.steal`);
  let myStart;
  const ownStart = () => (myStart === undefined ? (myStart = startOf(pid)) : myStart);

  const startCache = new Map(); // pid -> { start, at }: `ps` is asked once per holder per few seconds, not once per poll
  const startNow = (p) => {
    const c = startCache.get(p); const t = now();
    if (c && t - c.at < START_CACHE_MS) return c.start;
    const start = startOf(p);
    startCache.set(p, { start, at: t });
    return start;
  };

  /** Is this record's holder gone? A record that cannot be read at all is not judged here (see judge). */
  function staleRecord(rec) {
    if (!rec || !Number.isInteger(rec.pid) || typeof rec.nonce !== 'string') return false;
    if (pidState(rec.pid, kill) === 'dead') return true;
    if (typeof rec.startedAt === 'string' && rec.startedAt !== '') {
      const cur = rec.pid === pid ? ownStart() : startNow(rec.pid);
      if (typeof cur === 'string' && cur !== '' && cur !== rec.startedAt) return true; // a reused pid
    }
    return false;
  }

  /** { rec, stale } for a lock or guard file. A file that is missing is not stale; one that cannot be parsed is stale at 2 minutes. */
  function judge(file) {
    const rec = readJson(file);
    if (rec && Number.isInteger(rec.pid) && typeof rec.nonce === 'string') return { rec, stale: staleRecord(rec) };
    let old = false;
    try { old = now() - statSync(file).mtimeMs > UNPARSEABLE_STALE_MS; } catch { /* missing */ }
    return { rec: null, stale: old };
  }

  /** null when the folder is a real directory of ours (made 0700), else the reason in words. */
  function checkDir(create) {
    let st;
    try { st = lstatSync(dir); } catch (e) {
      if (e?.code !== 'ENOENT') return `the screen pool folder ${dir} cannot be read, so the pool is unavailable and screens wait in the queue`;
      if (!create) return 'absent';
      try { mkdirSync(dir, { recursive: true, mode: 0o700 }); st = lstatSync(dir); } catch {
        return `the screen pool folder ${dir} cannot be created, so the pool is unavailable and screens wait in the queue`;
      }
    }
    if (!st.isDirectory() || st.isSymbolicLink() || (uid !== null && st.uid !== uid)) {
      return `the screen pool folder ${dir} is not a real folder owned by you, so the pool is unavailable and screens wait in the queue`;
    }
    try { if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700); } catch {
      return `the screen pool folder ${dir} cannot be made private (0700), so the pool is unavailable and screens wait in the queue`;
    }
    return null;
  }
  let problem = null;

  function writeTemp(n, nonce, purpose) {
    const tmp = join(dir, `slot-${n}.${nonce}.tmp`);
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify({ pid, startedAt: ownStart(), nonce, purpose: String(purpose ?? '') }));
      fsync(fd);
    } finally { closeSync(fd); }
    return tmp;
  }

  /** Steal a stale lock under the guard. Returns true when this call removed the stale lock (the caller then links). */
  function steal(n) {
    const guard = guardOf(n);
    let fd;
    try { fd = openSync(guard, 'wx', 0o600); } catch (e) {
      if (e?.code !== 'EEXIST') return false;
      // Another cleaner is working. Its guard is broken only when that cleaner is dead, never because it is slow.
      if (judge(guard).stale) { try { unlinkSync(guard); } catch { /* another cleaner got it */ } }
      return false; // the caller tries again on its next round
    }
    try {
      try { writeSync(fd, JSON.stringify({ pid, startedAt: ownStart(), nonce: randomBytes(8).toString('hex') })); } finally { closeSync(fd); }
      const judged = judge(lockOf(n));
      if (!judged.stale) return false; // gone, replaced by a live holder, or never stale
      if (beforeRename) beforeRename(n, judged.rec);
      const dead = join(dir, `slot-${n}.dead.${judged.rec ? judged.rec.nonce : `unparseable-${randomBytes(4).toString('hex')}`}`);
      try { renameSync(lockOf(n), dead); } catch { return false; }
      // The rename is by path: if this cleaner stalled after judging, the file moved may be a live lock another cleaner published.
      const moved = readJson(dead);
      const same = judged.rec ? moved?.nonce === judged.rec.nonce : !(moved && Number.isInteger(moved.pid) && typeof moved.nonce === 'string');
      if (same) return true;
      try { linkSync(dead, lockOf(n)); unlinkSync(dead); } catch { /* the place was published meanwhile: the moved file stays, kept intact for a person to see */ }
      return false;
    } finally { try { unlinkSync(guard); } catch { /* removed by a dead-holder sweep */ } }
  }

  function tryPlace(n, purpose) {
    // A held place costs one stat and no write: no temp file, no flush, no `ps` while the holder is live.
    if (existsSync(lockOf(n)) && !judge(lockOf(n)).stale) return null;
    const nonce = randomBytes(8).toString('hex');
    const tmp = writeTemp(n, nonce, purpose);
    try {
      for (let round = 0; round < 2; round += 1) {
        try { linkSync(tmp, lockOf(n)); held.set(n, nonce); return { slot: n, nonce }; } catch (e) {
          if (e?.code !== 'EEXIST') throw e;
        }
        if (!judge(lockOf(n)).stale) return null;
        if (!steal(n)) return null;
      }
      return null;
    } finally { try { unlinkSync(tmp); } catch { /* already gone */ } }
  }

  function release(slot, nonce) {
    const mine = nonce ?? held.get(slot);
    held.delete(slot);
    if (typeof mine !== 'string') return false;
    const rec = readJson(lockOf(slot));
    if (!rec || rec.nonce !== mine) return false; // never another holder's lock
    try { unlinkSync(lockOf(slot)); return true; } catch { return false; }
  }

  const pool = {
    shared: true,
    max,
    dir,
    /** One try, no waiting: a lease { slot, release() } or null when every place is held by a live holder. */
    tryTake({ purpose = 'signup' } = {}) {
      problem = checkDir(true);
      if (problem) return null;
      for (let n = 0; n < max; n += 1) {
        const got = tryPlace(n, purpose);
        if (got) {
          let done = false;
          return { slot: got.slot, nonce: got.nonce, release: () => { if (done) return false; done = true; return release(got.slot, got.nonce); } };
        }
      }
      return null;
    },
    /** Why the pool cannot be used (a folder that is not ours, a symlink), or null. */
    unavailable: () => problem,
    /** Wait up to timeoutMs for a place; null when none came free. */
    async take({ purpose = 'browse', timeoutMs = 60_000, pollMs = 250 } = {}) {
      const end = now() + timeoutMs;
      for (;;) {
        const lease = pool.tryTake({ purpose });
        if (lease) return lease;
        if (now() >= end) return null;
        await sleep(Math.min(pollMs, Math.max(1, end - now())));
      }
    },
    /** Remove what crashed holders left: stale locks, old temp files, an old guard, dead-lock records past a day. */
    sweep() {
      let names = [];
      if (checkDir(false) !== null) return { removed: 0 }; // absent, or not a folder of ours: touch nothing
      try { names = readdirSync(dir); } catch { return { removed: 0 }; }
      let removed = 0;
      const t = now();
      for (let n = 0; n < max; n += 1) {
        if (judge(lockOf(n)).stale && steal(n)) removed += 1;
      }
      for (const f of names) {
        const path = join(dir, f);
        try {
          const age = t - statSync(path).mtimeMs;
          if ((f.endsWith('.tmp') && age > TMP_STALE_MS) || (f.endsWith('.steal') && judge(path).stale) || (f.includes('.dead.') && age > DEAD_KEEP_MS)) {
            unlinkSync(path); removed += 1;
          }
        } catch { /* gone already */ }
      }
      return { removed };
    },
    /** Places this holder holds right now. */
    heldSlots: () => [...held.keys()],
    /** Who holds each place: [{slot, pid, purpose, startedAt, stale}] (for /status). */
    list() {
      const out = [];
      for (let n = 0; n < max; n += 1) {
        const rec = readJson(lockOf(n));
        if (rec) out.push({ slot: n, pid: rec.pid, purpose: rec.purpose, startedAt: rec.startedAt, stale: judge(lockOf(n)).stale });
      }
      return out;
    },
    /** Synchronous: give back every place this holder holds (process exit). */
    releaseAll() { for (const [slot, nonce] of [...held]) release(slot, nonce); },
  };
  if (exitHook) hookExit(pool);
  if (sweepAtBuild) pool.sweep();
  return pool;
}

/** The pool of one Scarloop home: <home>/data/screens. No home means no shared pool (null). */
export const screenPoolOf = (scarloopHome, opts = {}) => (typeof scarloopHome === 'string' && scarloopHome !== '' ? createScreenSlots({ dir: join(scarloopHome, 'data', 'screens'), ...opts }) : null);

/** The in-process pool for a manager made without a folder (tests): the same lease shape, no files, `shared: false`. */
export function createMemorySlots({ max = MAX_SCREEN_SLOTS } = {}) {
  const used = new Array(max).fill(false);
  return {
    shared: false,
    max,
    tryTake() {
      const n = used.indexOf(false);
      if (n < 0) return null;
      used[n] = true;
      let done = false;
      return { slot: n, nonce: null, release: () => { if (done) return false; done = true; used[n] = false; return true; } };
    },
    sweep: () => ({ removed: 0 }),
    releaseAll() { used.fill(false); },
  };
}
