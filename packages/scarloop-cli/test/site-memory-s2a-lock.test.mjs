// Taking over a stale per-site lock must be exclusive. Today removeStaleLock renames the lock aside and links it back
// when the inode differs, so with three or more writers a fresh lock can be taken away from the process that holds it,
// and two writers are inside the write at once. The decided fix, pinned here:
//   1. the lock body is {pid, at, nonce}, nonce a random hex string of 16+ characters, new on every acquisition;
//   2. a stale lock is removed only by the holder of a short guard <lock>.takeover (O_EXCL, 0600, {pid, at, nonce}; the
//      guard itself is stale after 2 s or when its pid is dead), who re-reads the lock under the guard and removes it
//      ONLY if its nonce (or, for an unreadable body, its inode and mtime) is still the one judged stale;
//   3. release removes the lock only if its nonce is ours;
//   4. the test hook hooks.beforeTakeover(lockPath) runs after a lock is judged stale and before the guard is taken.
// Every test uses a fresh temp home inside the per-process temp root; the real ~/.scarloop is never touched. Zero model,
// zero network. Property reads are guarded, so today's code fails an assertion, never a TypeError before one.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFact, openSiteMemory } from '../src/site-memory/index.mjs';

const T0 = 1_764_000_000_000;
const WS = 'ws1';
const SITE = 'example.com';
const BUILDER = Object.freeze({ name: 'test-builder', version: '1' });
const NONCE_RE = /^[0-9a-f]{16,}$/;
const CHILD = fileURLToPath(new URL('./site-memory-s2a-child.mjs', import.meta.url));

const hex64 = () => randomBytes(32).toString('hex');
const freshNonce = () => randomBytes(16).toString('hex');

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55-s2a-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const sitesDir = (home) => join(home, 'data', 'sites');
const wsDirOf = (home, ws = WS) => join(sitesDir(home), ws);
const lockFileOf = (home, site = SITE, ws = WS) => join(wsDirOf(home, ws), '.' + site + '.lock');
const guardFileOf = (home, site = SITE, ws = WS) => lockFileOf(home, site, ws) + '.takeover';
/** Every lock, guard, aside (.stale) or temp file left in the workspace folder. */
const leftovers = (home, ws = WS) => (existsSync(wsDirOf(home, ws))
  ? readdirSync(wsDirOf(home, ws))
    .filter((n) => n.includes('.lock') || n.endsWith('.takeover') || n.endsWith('.stale') || n.endsWith('.tmp'))
    .sort()
  : []);

function okExec() { return () => ({ status: 0, stdout: '', stderr: '' }); }
/** A store in shadow/on needs signedDigest + auditKey, or allowUnsigned (tests and previews only). */
const TEST_AUDIT_KEY = randomBytes(32);
function openOn(home, extra = {}) {
  const sign = extra.signedDigest !== undefined ? { auditKey: TEST_AUDIT_KEY } : { allowUnsigned: true };
  return openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec: okExec(), now: () => T0, ...sign, ...extra });
}
function mk(kind, args, keyId, over = {}) {
  return makeFact({
    kind, args, src: 'run', builder: BUILDER, runId: 'run-1', auditSeq: 7, validFrom: T0, evidence: hex64(), keyId, ...over,
  });
}
/** A clear page fact; the path never holds a 4+ digit run (base 36). */
const pageFact = (keyId, tag) => mk('page', [SITE, `https://${SITE}/${tag}`], keyId);
const urlsOf = (facts) => (Array.isArray(facts) ? facts.map((f) => f?.args?.[1]).sort() : []);

/** A pid that is known to be gone: a child that has already exited (ESRCH on kill 0). */
function deadPid() {
  for (let i = 0; i < 10; i += 1) {
    const pid = spawnSync(process.execPath, ['-e', '']).pid;
    try { process.kill(pid, 0); } catch (e) { if (e?.code === 'ESRCH') return pid; }
  }
  return assert.fail('could not find a dead pid for the test');
}

/** Plants a file the way the store would (O_EXCL, 0600). Returns its bytes. */
function plant(path, body, { ageMs = 0 } = {}) {
  const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
  if (ageMs > 0) {
    const t = (Date.now() - ageMs) / 1000;
    utimesSync(path, t, t);
  }
  return bytes;
}
const liveBody = () => ({ pid: process.pid, at: Date.now(), nonce: freshNonce() });

/** Runs fn and returns the error it throws (or null), so the test asserts on the code, not on a crash. */
function caught(fn) {
  try { fn(); return null; } catch (e) { return e; }
}
function parseJson(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); } catch { return null; }
}

/** A home with the workspace folder and site file made by a first append. */
function seeded() {
  const home = freshHome();
  const mem = openOn(home);
  mem.append(SITE, [pageFact(mem.keyId, 'seed')]);
  assert.deepEqual(leftovers(home), [], 'the seed append leaves no lock behind');
  return { home, keyId: mem.keyId };
}

describe('A55 S2a (a): the lock body carries a nonce, and release removes only a lock with our nonce', () => {
  test('the lock body is {pid, at, nonce} with a nonce of 16+ hex characters', () => {
    const home = freshHome();
    const bodies = [];
    const mem = openOn(home, { hooks: { beforeRename: () => { bodies.push(readFileSync(lockFileOf(home))); } } });
    mem.append(SITE, [pageFact(mem.keyId, 'a1')]);
    assert.equal(bodies.length, 1, 'the write ran once, under the lock');
    const body = parseJson(bodies[0]);
    assert.ok(body !== null && typeof body === 'object', `the lock body is JSON: ${bodies[0]}`);
    assert.equal(body?.pid, process.pid, 'the lock names this process');
    assert.ok(Number.isFinite(body?.at), 'the lock carries the time it was taken');
    assert.equal(typeof body?.nonce, 'string', `the lock body carries a nonce: ${bodies[0]}`);
    assert.match(String(body?.nonce), NONCE_RE, 'the nonce is 16+ lower-case hex characters');
  });

  test('two acquisitions get different nonces', () => {
    const home = freshHome();
    const nonces = [];
    const mem = openOn(home, { hooks: { beforeRename: () => { nonces.push(parseJson(readFileSync(lockFileOf(home)))?.nonce); } } });
    mem.append(SITE, [pageFact(mem.keyId, 'a2x')]);
    mem.append(SITE, [pageFact(mem.keyId, 'a2y')]);
    assert.equal(nonces.length, 2, 'two writes, two acquisitions');
    for (const n of nonces) assert.match(String(n), NONCE_RE, 'each acquisition writes a nonce');
    assert.notEqual(nonces[0], nonces[1], 'each acquisition draws a fresh nonce');
  });

  test('release does not remove a lock whose nonce is not ours, even in the same file (same inode)', () => {
    const { home, keyId } = seeded();
    const lock = lockFileOf(home);
    let foreign = null;
    const mem = openOn(home, {
      hooks: {
        beforeRename: () => {
          if (foreign !== null) return;
          // Another holder's live lock, written over ours in place: same inode, so only the nonce tells them apart.
          foreign = Buffer.from(JSON.stringify(liveBody()), 'utf8');
          writeFileSync(lock, foreign);
        },
      },
    });
    const err = caught(() => mem.append(SITE, [pageFact(keyId, 'a3')]));
    assert.equal(err, null, `the append itself succeeds: ${err?.code} ${err?.message}`);
    assert.ok(foreign !== null, 'the hook planted the foreign lock');
    assert.ok(existsSync(lock), 'our release must not remove a lock whose nonce is not ours');
    assert.deepEqual(readFileSync(lock), foreign, 'the foreign lock is byte for byte as its holder wrote it');
    unlinkSync(lock);
  });
});

describe('A55 S2a (b): a takeover never removes a lock that became live after it was judged stale', () => {
  test('A judges the lock stale, B takes over and holds a fresh live lock, A must not remove it', () => {
    const { home, keyId } = seeded();
    const lock = lockFileOf(home);
    plant(lock, { pid: deadPid(), at: Date.now(), nonce: freshNonce() }); // stale: its owner is gone
    const memB = openOn(home);
    const calls = [];
    let bResult = null;
    let bError = null;
    let liveBytes = null;
    const memA = openOn(home, {
      lockTimeoutMs: 200,
      hooks: {
        beforeTakeover: (lockPath) => {
          calls.push(lockPath);
          if (calls.length > 1) return;
          // Inside A, after A judged the lock stale and before A takes the guard: B takes over the same stale lock,
          // writes, releases, and then a fresh live holder (this process, a new nonce) takes the lock.
          try { bResult = memB.append(SITE, [pageFact(keyId, 'b-fact')]); } catch (e) { bError = e; }
          liveBytes = plant(lock, liveBody());
        },
      },
    });
    const err = caught(() => memA.append(SITE, [pageFact(keyId, 'a-fact')]));
    assert.deepEqual(calls.slice(0, 1), [lock], 'hooks.beforeTakeover(lockPath) runs once A has judged the lock stale');
    assert.equal(bError, null, `B's takeover of the stale lock succeeds: ${bError?.code} ${bError?.message}`);
    assert.equal(bResult?.appended, 1, 'B wrote its fact');
    assert.equal(err?.code, 'STORE_LOCKED', `A must wait for the live holder and give up, not take its lock: got ${err?.code ?? 'no error'}`);
    assert.ok(existsSync(lock), 'the live lock is still there');
    assert.deepEqual(readFileSync(lock), liveBytes, 'the live lock is byte for byte as its holder wrote it');
    assert.ok(!existsSync(guardFileOf(home)), 'A leaves no takeover guard behind');
    const urls = urlsOf(openOn(home).load(SITE).facts);
    assert.deepEqual(urls, [`https://${SITE}/b-fact`, `https://${SITE}/seed`], 'only B wrote; A wrote nothing');
    unlinkSync(lock);
    assert.deepEqual(leftovers(home), [], 'nothing else is left in the folder');
  });
});

describe('A55 S2a (c): the takeover guard', () => {
  const staleLock = (home) => plant(lockFileOf(home), { pid: deadPid(), at: Date.now() - 120_000, nonce: freshNonce() });

  test('a guard whose pid is dead does not block a takeover, and no guard is left', () => {
    const { home, keyId } = seeded();
    staleLock(home);
    plant(guardFileOf(home), { pid: deadPid(), at: Date.now(), nonce: freshNonce() });
    const err = caught(() => openOn(home, { lockTimeoutMs: 200 }).append(SITE, [pageFact(keyId, 'c1')]));
    assert.equal(err, null, `a dead guard does not block: ${err?.code} ${err?.message}`);
    assert.deepEqual(leftovers(home), [], 'no lock, guard, aside or temp file is left');
  });

  test('a guard 3 s old does not block a takeover, even with a live pid, and no guard is left', () => {
    const { home, keyId } = seeded();
    staleLock(home);
    plant(guardFileOf(home), { pid: process.pid, at: Date.now() - 3000, nonce: freshNonce() }, { ageMs: 3000 });
    const err = caught(() => openOn(home, { lockTimeoutMs: 200 }).append(SITE, [pageFact(keyId, 'c2')]));
    assert.equal(err, null, `a 3 s old guard does not block: ${err?.code} ${err?.message}`);
    assert.deepEqual(leftovers(home), [], 'no lock, guard, aside or temp file is left');
  });

  test('a live fresh guard makes the taker wait and then STORE_LOCKED; once it is gone the takeover works', () => {
    const { home, keyId } = seeded();
    const lockBytes = staleLock(home);
    const guardBytes = plant(guardFileOf(home), liveBody());
    const mem = openOn(home, { lockTimeoutMs: 200 });
    const started = Date.now();
    const err = caught(() => mem.append(SITE, [pageFact(keyId, 'c3')]));
    assert.equal(err?.code, 'STORE_LOCKED', `a live guard is waited for, then STORE_LOCKED: got ${err?.code ?? 'no error'}`);
    assert.ok(Date.now() - started >= 150, 'the taker waited for the guard before giving up');
    assert.deepEqual(readFileSync(guardFileOf(home)), guardBytes, 'the live guard is not touched');
    assert.ok(existsSync(lockFileOf(home)), 'the stale lock is not removed without the guard');
    assert.deepEqual(readFileSync(lockFileOf(home)), lockBytes, 'the stale lock is byte for byte as planted');
    assert.deepEqual(urlsOf(openOn(home).load(SITE).facts), [`https://${SITE}/seed`], 'nothing was written');

    unlinkSync(guardFileOf(home));
    const err2 = caught(() => mem.append(SITE, [pageFact(keyId, 'c3')]));
    assert.equal(err2, null, `with the guard gone the stale lock is taken over: ${err2?.code} ${err2?.message}`);
    assert.deepEqual(leftovers(home), [], 'no lock, guard, aside or temp file is left');
  });

  test('a plain append with no contention leaves no guard behind', () => {
    const home = freshHome();
    const mem = openOn(home);
    mem.append(SITE, [pageFact(mem.keyId, 'c4')]);
    mem.append(SITE, [pageFact(mem.keyId, 'c5')]);
    assert.deepEqual(leftovers(home), [], 'no lock, guard, aside or temp file is left');
  });
});

/** Runs one child writer; resolves with its exit code, stdout and stderr. */
function runChild(args) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CHILD, ...args], {
      env: { ...process.env, SCARLOOP_SITES: 'on' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', (e) => resolve({ code: -1, out, err: err + String(e) }));
    c.on('close', (code) => resolve({ code, out, err }));
  });
}
function childReport(r, label) {
  const last = r.out.trim().split('\n').pop() ?? '';
  let o = null;
  try { o = JSON.parse(last); } catch { /* asserted below */ }
  assert.ok(o !== null && typeof o === 'object', `${label}: prints one JSON line (exit ${r.code}): ${r.out} ${r.err}`);
  return { reported: Number(o?.reported ?? 0), errors: Array.isArray(o?.errors) ? o.errors : ['NO_ERRORS_FIELD'] };
}

describe('A55 S2a (d): stress with real processes on a stale lock', () => {
  test('12 rounds x 4 writers x 25 facts: no error, no lost fact, no leftover, never two holders at once', { timeout: 300_000 }, async () => {
    const ROUNDS = 12;
    const WRITERS = 4;
    const PER = 25;
    const { home } = seeded();
    const probe = join(home, 'probe.log');
    writeFileSync(probe, '', { mode: 0o600 });
    const expected = new Set([`https://${SITE}/seed`]);
    for (let round = 0; round < ROUNDS; round += 1) {
      const lock = lockFileOf(home);
      const variant = round % 3;
      if (variant === 0) plant(lock, { pid: deadPid(), at: Date.now() - 120_000, nonce: freshNonce() });
      else if (variant === 1) plant(lock, { pid: deadPid(), at: Date.now() - 120_000 });
      else plant(lock, '', { ageMs: 61_000 + 5_000 }); // an empty lock older than 60 s by mtime
      const tags = Array.from({ length: WRITERS }, (_, c) => `r${round}c${c}`);
      const results = await Promise.all(tags.map((tag) => runChild([home, WS, SITE, tag, String(PER), probe])));
      let sum = 0;
      results.forEach((r, c) => {
        const rep = childReport(r, `round ${round} child ${c}`);
        assert.deepEqual(rep.errors, [], `round ${round} child ${c}: no error (stderr: ${r.err})`);
        sum += rep.reported;
      });
      assert.equal(sum, WRITERS * PER, `round ${round}: the writers report ${WRITERS * PER} new facts`);
      for (const tag of tags) for (let i = 0; i < PER; i += 1) expected.add(`https://${SITE}/s2a-${tag}-p${i}`);
      let loaded = null;
      const loadErr = caught(() => { loaded = openOn(home).load(SITE, { limit: 100_000 }); });
      assert.equal(loadErr, null, `round ${round}: the chain verifies on load: ${loadErr?.code} ${loadErr?.message}`);
      assert.deepEqual(urlsOf(loaded?.facts), [...expected].sort(), `round ${round}: exactly the facts of all rounds so far`);
      assert.deepEqual(leftovers(home), [], `round ${round}: no .lock, .takeover, .stale or temp file is left`);
    }
    // The critical-section probe: in O_APPEND order, every enter is followed by the exit of the same holder.
    const records = readFileSync(probe, 'utf8').split('\n').filter(Boolean);
    let holder = null;
    let enters = 0;
    records.forEach((line, i) => {
      const [kind, id] = line.split(' ');
      if (kind === 'E') {
        assert.equal(holder, null, `probe record ${i + 1}: ${id} entered the write while ${holder} was inside (two holders)`);
        holder = id;
        enters += 1;
      } else {
        assert.equal(kind, 'X', `probe record ${i + 1}: unknown record ${line}`);
        assert.equal(id, holder, `probe record ${i + 1}: ${id} left the write but ${holder} was the one inside`);
        holder = null;
      }
    });
    assert.equal(holder, null, 'the last holder left the write');
    assert.equal(enters, ROUNDS * WRITERS * PER, 'every reported append went through the probed write once');
  });
});
