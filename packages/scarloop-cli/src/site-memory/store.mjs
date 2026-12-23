// + S1b: the per-site knowledge store, so the AI finds what it already learned about a site instead of reading every
// page again, and knows when what it learned can no longer be trusted.
//
// Layout: <home>/data/sites/<workspace>/<site key>.jsonl, the file 0600 in 0700 folders whatever the umask, outside
// every project. One line per change:
//   {"v":1,"seq":N,"op":"assert",<fact fields>,"prev":"<h of line N-1>","h":"<sha256 of this line without h>"}
//   {"v":1,"seq":N,"op":"retire","key":"<factKey>","validTo":<ms>,"prev":"…","h":"…"}
// The first prev is 64 zeros. `h` is always the last field, and is the sha256 of the line's own bytes with `,"h":…`
// removed, so the chain catches an edited, deleted, reordered or torn line even with no signed digest at hand. The
// chain is not keyed: the device key may be lost (D2), and clear facts must still load then. What makes the file
// trustworthy is the signed digest of its whole bytes (`signedDigest(site)`, the desktop-store rule): when the getter
// is given, a file whose sha256 differs is not used at all and is named (STORE_DIGEST_MISMATCH).
//
// Every refusal is whole: a file that fails any check returns no facts at all, because half a site's facts would make
// the AI reason from a picture that is wrong without saying so. A file is never read before fstat shows its size is at
// most MAX_SITE_FILE_BYTES, and every load returns at most `limit` facts.
//
// Writes (S1b m4): append and retire add their lines in place, with one O_APPEND write and an fsync, so the cost of an
// append does not grow with the site. Earlier bytes are never touched, so history stays exactly as signed. A crash can
// cut the new lines short; the next call sees a file that does not end in a newline and refuses it (STORE_TORN) before
// writing anything, so a torn tail is never built on; `recover(site)` cuts such a tail back under the lock, once the
// chain before the cut verifies: with a signed digest to the longest line-boundary prefix that is the signed file or
// the unfinished write, else after the last whole line. After an in-place write the file must have grown by exactly
// the bytes written (m6), else another writer added bytes without the lock: STORE_CHANGED, index dropped. Lines are
// split and hashed as bytes, never as decoded text (m5). The very first write of a site creates the file whole (temp
// file, fsync, rename, folder fsync), so the file never exists half-made. `digest(site)` (m19) reads and checks
// without a lock and creates nothing; `forget` (R2-5) unlinks under the lock and returns the empty digest to sign. To
// append without reading, each store object keeps an index per site file in memory: the live facts, the last h and
// seq, and a running sha256 of the bytes, valid only while the file's {inode, size, mtime} are the ones it was made
// from. Any other writer (another process, or another store object in this one) changes size and mtime, so the index
// is seen to be out of date and the file is read once, whole, and checked again. The returned digest is still the
// sha256 of the whole file, from the running hash.
//
// Purge is the other rewrite: a clear fact the page reader learned was data (a name that turned up as a cell, a path
// segment that turned out to vary) must not stay readable as 90 days of history, so `purge(site, keys)` drops every
// line of those keys, live or already retired (m12: a retired fact's assert line holds the same text), and writes a
// new chain the same way compaction does (lock, temp, identity check, rename, folder fsync). A retire line would keep
// the text on disk; that is why it is not one. Compaction (S1b m3) drops hashed facts made under another device key
// (no key can match them again, D2) and retired history older than maxHistoryMs (90 days by default), writes a new
// chain from seq 1 to a temp file and renames it over the old one, then fsyncs the folder. It runs on request
// (`compact`) and as the first step of an append when the index shows live hashed facts of another key, so a key
// change does not leave dead rows forever. The same path migrates old files: a legacy shape (facts.mjs
// LEGACY_FACT_KINDS, the old site-wide link_safe(C)) still parses so the file loads, is never live, loaded or offered,
// and is dropped like an other-key row.
//
// The workspace folder (S1b m7) is checked on every call: a link, a non-folder, or a folder open to group or others is
// refused (STORE_UNSAFE, naming the folder), because a folder someone else can swap or write in would let them feed
// the AI facts or read what it learned. It is refused, not repaired: someone may already have used it. A missing
// folder on read is an empty site, and reading never creates it.
//
// One writer at a time per site: append, retire and compact hold <wsDir>/.<site>.lock (created O_EXCL, 0600, {pid, at,
// nonce}) from before the index check to after the write, so two processes can never both report an append and lose
// one. A lock whose owner is gone, or that is over 60 s old, is stale and is removed only under the takeover guard and
// only if it is still that same acquisition; a live one is waited for up to lockTimeoutMs, then STORE_LOCKED. load
// takes no lock: appends only add whole lines and compaction renames, so a read sees every line it checks whole, and a
// tail cut mid-append is refused as torn. The changed-since-read check (STORE_CHANGED) stays as a second line against
// a writer that ignores the lock: right before writing, the file's identity must still be the one the index was made
// from. With a signed digest, a missing file is accepted only when nothing or the empty file's digest was signed.
//
// Signed only: in shadow and on, a store opens only with signedDigest (a function) AND auditKey (a Buffer, so
// KEY_REUSED is always checked), else STORE_UNSIGNED naming what is missing, because a file nobody signed could feed
// the AI facts nobody saw. allowUnsigned: true (tests, local previews) opens without them; signedMode is then false.
// The crash rule: a write and its signature cannot be one atomic step, so every write calls hooks.intent(site, digest)
// under the lock before its first byte (digest = sha256 of the whole file as it will be) and hooks.committed(site,
// digest) after the write, fsync and folder fsync (site-ledger.mjs records both). A file equal to signedDigest(site)
// loads signed:true; a file ahead of its audit line is accepted only when it equals the unfinished intent,
// pendingDigest(site), and loads signed:'pending'; anything else is STORE_DIGEST_MISMATCH naming the file (a torn one
// STORE_TORN, so the person learns recover applies). A write that starts on a 'pending' file commits that digest
// first, then announces its own intent, so the one intent the ledger keeps is never overwritten while the file still
// depends on it.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, join } from 'node:path';
import { SiteStoreError, fail } from './errors.mjs';
import { DIR_MODE, ensureSitesDir, ensureSitesFolderExcluded, fsyncDir, loadOrCreateDeviceKey, readFull, sitesDirOf, writeFull, FILE_MODE } from './device-key.mjs';
import { canonicalFact, factKey, factProblem, isLegacyFact, legacyFactProblem } from './facts.mjs';
import { siteKeyFromUrl, siteKeyProblem, siteSubkey } from './subkey.mjs';
import { sitesSwitch } from './switch.mjs';

export { SiteStoreError };

export const MAX_SITE_FILE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_LOAD_LIMIT = 500;
export const MAX_LOAD_LIMIT = 100_000;
export const MAX_APPEND_FACTS = 10_000;
export const DEFAULT_MAX_HISTORY_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_KEY_CHARS = 8192;
const ZERO64 = '0'.repeat(64);
const HEX64 = /^[0-9a-f]{64}$/;
const H_SUFFIX_LEN = ',"h":"'.length + 64 + '"}'.length;
// Lower case only: on a case-insensitive disk (APFS default) "ABC" would open the folder of "abc".
const WORKSPACE_RE = /^[a-z0-9_-][a-z0-9._-]{0,127}$/;
export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 60_000;
const MAX_LOCK_BYTES = 4096;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
/** A synchronous wait: the store's API is synchronous, and a lock wait must not spin the CPU. */
const sleepMs = (ms) => { Atomics.wait(SLEEP_CELL, 0, 0, ms); };
const ASSERT_LINE_KEYS = new Set(['v', 'seq', 'op', 'prev', 'h']);
const RETIRE_LINE_KEYS = ['v', 'seq', 'op', 'key', 'validTo', 'prev', 'h'];
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_APPEND } = fs.constants;

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const EMPTY_DIGEST = sha256Hex('');
/** Digests compared in constant time; both sides are checked to be 64 hex first. */
const sameDigest = (a, b) => typeof a === 'string' && typeof b === 'string' && HEX64.test(a) && HEX64.test(b)
  && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonNegInt = (v) => Number.isSafeInteger(v) && v >= 0;
const sameIdentity = (a, b) => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

/**
 * Encodes one line: h is the sha256 of the JSON without h (hashed as its UTF-8 bytes, which are the bytes written, so
 * the reader's byte rule, m5, holds), then appended as the last field.
 */
function encodeLine(body) {
  const json = JSON.stringify(body);
  const h = sha256Hex(json);
  return { text: json.slice(0, -1) + ',"h":"' + h + '"}\n', h };
}

/**
 * Reads a site file whole after fstat says it may be read. null when there is no file.
 * Refused: STORE_UNSAFE (a link or not a plain file), STORE_TOO_LARGE (before any byte is read).
 */
function readSiteFile(file) {
  let fd;
  try { fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW); } catch (e) {
    if (e?.code === 'ENOENT') return null;
    if (e?.code === 'ELOOP') fail('STORE_UNSAFE', `${file} is a link, not a site file`);
    throw new SiteStoreError('STORE_UNREADABLE', `${file} cannot be opened (${e?.code ?? 'error'})`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail('STORE_UNSAFE', `${file} is not a plain file`);
    if (st.size > MAX_SITE_FILE_BYTES) fail('STORE_TOO_LARGE', `${file} is ${st.size} bytes, over the ${MAX_SITE_FILE_BYTES}-byte limit; it is not read`);
    const bytes = Buffer.allocUnsafe(st.size);
    if (readFull(fd, bytes) !== st.size) fail('STORE_TORN', `${file} became shorter while it was read`);
    return { bytes, st };
  } finally { fs.closeSync(fd); }
}

/**
 * Parses and verifies every line. Throws on the first bad line (the whole file is refused).
 * @returns {{lines: number, lastH: string, lastSeq: number, records: Array<{fact: object, seq: number, validTo?: number}>, live: Map<string, object>}}
 */
function parseLines(file, bytes) {
  const state = { lines: 0, lastH: ZERO64, lastSeq: 0, records: [], live: new Map() };
  if (bytes.length === 0) return state;
  // m5: the file is split and hashed as BYTES. Decoding first would turn every invalid UTF-8 byte into the same
  // U+FFFD, so a decoded-text hash could not see 0xFF swapped for 0xFE. The writer hashes the UTF-8 bytes of the JSON
  // it writes, which are exactly these bytes, so every file written before still verifies.
  if (bytes[bytes.length - 1] !== 0x0a) {
    let n = 1;
    for (let i = bytes.indexOf(0x0a); i !== -1; i = bytes.indexOf(0x0a, i + 1)) n += 1;
    fail('STORE_TORN', `${file} line ${n}: the last line has no newline; a write was cut short`);
  }
  const where = (n) => `${file} line ${n}`;
  let start = 0;
  for (let n = 1; start < bytes.length; n += 1) {
    const end = bytes.indexOf(0x0a, start);
    const raw = bytes.subarray(start, end);
    start = end + 1;
    let o;
    try { o = JSON.parse(raw.toString('utf8')); } catch { fail('STORE_BAD_LINE', `${where(n)}: not JSON`); }
    if (!isPlainObject(o)) fail('STORE_BAD_LINE', `${where(n)}: not a JSON object`);
    // The suffix is compared as latin1 (one char per byte), so a multi-byte character cannot shift it.
    if (typeof o.h !== 'string' || !HEX64.test(o.h) || raw.length <= H_SUFFIX_LEN
      || raw.subarray(raw.length - H_SUFFIX_LEN).toString('latin1') !== ',"h":"' + o.h + '"}') {
      fail('STORE_BAD_LINE', `${where(n)}: does not end with its hash field h`);
    }
    const lineH = createHash('sha256').update(raw.subarray(0, raw.length - H_SUFFIX_LEN)).update('}').digest('hex');
    if (!sameDigest(lineH, o.h)) fail('STORE_LINE_TAMPERED', `${where(n)}: its bytes do not match its hash`);
    if (typeof o.prev !== 'string' || !HEX64.test(o.prev)) fail('STORE_BAD_LINE', `${where(n)}: prev must be 64 hex`);
    if (!sameDigest(o.prev, state.lastH)) fail('STORE_CHAIN_BROKEN', `${where(n)}: prev does not match the line before it (a line was removed, moved or added)`);
    if (o.seq !== state.lastSeq + 1) fail('STORE_CHAIN_BROKEN', `${where(n)}: seq ${JSON.stringify(o.seq)} does not follow ${state.lastSeq}`);
    if (o.v !== 1) fail('STORE_BAD_LINE', `${where(n)}: unknown line version`);
    if (o.op === 'assert') {
      const fact = {};
      for (const k of Object.keys(o)) if (!ASSERT_LINE_KEYS.has(k)) fact[k] = o[k];
      const p = isLegacyFact(fact) ? legacyFactProblem(fact) : factProblem(fact);
      if (p) fail('STORE_BAD_LINE', `${where(n)}: ${p}`);
      const key = factKey(fact);
      if (state.live.has(key)) fail('STORE_BAD_LINE', `${where(n)}: asserts a fact that is already live`);
      const rec = { fact, seq: o.seq };
      state.records.push(rec);
      state.live.set(key, rec);
    } else if (o.op === 'retire') {
      const keys = Object.keys(o);
      if (keys.length !== RETIRE_LINE_KEYS.length || !RETIRE_LINE_KEYS.every((k) => Object.hasOwn(o, k))) {
        fail('STORE_BAD_LINE', `${where(n)}: a retire line has exactly ${RETIRE_LINE_KEYS.join(', ')}`);
      }
      const rec = typeof o.key === 'string' ? state.live.get(o.key) : undefined;
      if (!rec) fail('STORE_BAD_LINE', `${where(n)}: retires a fact that is not live`);
      if (!isNonNegInt(o.validTo) || o.validTo < rec.fact.validFrom) fail('STORE_BAD_LINE', `${where(n)}: validTo must be epoch ms not before validFrom`);
      rec.validTo = o.validTo;
      state.live.delete(o.key);
    } else {
      fail('STORE_BAD_LINE', `${where(n)}: op must be assert or retire`);
    }
    state.lastH = o.h;
    state.lastSeq = o.seq;
    state.lines = n;
  }
  return state;
}

/** True unless the pid is known to be gone (EPERM means it lives under another user). */
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== 'ESRCH'; }
}

/*
 * The per-site lock and its takeover.
 *
 * Why it changed: the old takeover renamed a stale lock aside and linked it back when the inode turned out to differ.
 * With three or more contenders that is not exclusive: A renames the stale lock aside, B (who judged the same lock
 * stale) then renames C's FRESH lock aside, sees the inode differ and tries to link it back, but in between A has
 * created its own lock, so the link fails and C's lock is deleted while C is still writing. Two holders were inside
 * the write at once. A unique-name rename does not help, because "the file at this path" changes under every step.
 *
 * Now every lock (and every takeover guard) carries {pid, at, nonce}, the nonce 32 random hex characters drawn new on
 * every acquisition, so "the lock judged stale" has a name that a newer lock can never share, even in the same inode.
 * Only the holder of a short guard <lock>.takeover (O_EXCL, 0600, the same body) may remove someone else's lock: under
 * the guard it reads the lock again and unlinks it ONLY if its nonce (or, for a body with no nonce, e.g. a writer that
 * died between create and write, its inode, mtime and size) is still the one judged stale. Nobody else unlinks another
 * holder's lock, and a fresh lock can only appear once the stale one is gone, so between that re-read and the unlink
 * nothing can take the path's place. Release removes the lock only when its nonce is ours, so a lock taken over (ours
 * judged stale after 60 s) and now held by someone else is left to them.
 *
 * The guard is stale after 2 s or when its pid is dead (a guard holder only re-reads and unlinks, so 2 s means it
 * died or hung), and is removed by the same compare-then-unlink rule. That removal has no guard of its own: two
 * processes that both find a stale guard at the same instant can, in a window of one read, both end up holding one.
 * It needs a guard holder that died or hung for 2 s first; the lock itself is still only removed after its nonce is
 * read again.
 */
const GUARD_STALE_MS = 2_000;

/**
 * Reads a lock or guard file without following links. Returns null when it is gone, else
 * {key, nonce, stale, dir}: `key` names this exact acquisition (`n:<nonce>`, or for a body without a nonce the file's
 * inode, mtime and size; a link or folder in its place gets its inode and mtime); `stale` (only when staleMs is given)
 * is true when the body's pid is dead or its `at` is over staleMs old, or, with no usable body, the file is over
 * staleMs old by mtime. A link or folder in the lock's place is never a live lock.
 */
function readLockFile(path, staleMs) {
  let st;
  try { st = fs.lstatSync(path); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
  if (!st.isFile()) return { key: `t:${st.ino}:${st.mtimeMs}`, nonce: null, stale: true, dir: st.isDirectory() };
  let fst = st;
  let text = null;
  try {
    const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW);
    try {
      fst = fs.fstatSync(fd);
      const buf = Buffer.alloc(Math.min(MAX_LOCK_BYTES, fst.size));
      text = buf.subarray(0, readFull(fd, buf)).toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    text = null;
  }
  let body = null;
  if (text) { try { body = JSON.parse(text); } catch { body = null; } }
  const nonce = isPlainObject(body) && typeof body.nonce === 'string' && body.nonce !== '' ? body.nonce : null;
  const key = nonce !== null ? `n:${nonce}` : `i:${fst.ino}:${fst.mtimeMs}:${fst.size}`;
  let stale;
  if (staleMs !== undefined) {
    const now = Date.now();
    stale = isPlainObject(body) && Number.isSafeInteger(body.pid) && Number.isFinite(body.at)
      ? !pidAlive(body.pid) || now - body.at > staleMs
      : now - fst.mtimeMs > staleMs;
  }
  return { key, nonce, stale, dir: false };
}

/**
 * Removes the file at `path` only if it is still the acquisition named `key` (read again right now). Returns true when
 * the path no longer holds that acquisition (removed here, already gone, or replaced: the caller should look again),
 * false when it is still there and could not be removed.
 */
function removeIfStill(path, key) {
  const now = readLockFile(path);
  if (now === null || now.key !== key) return true;
  try {
    if (now.dir) fs.rmdirSync(path);
    else fs.unlinkSync(path);
  } catch (e) {
    return e?.code === 'ENOENT';
  }
  return true;
}

/**
 * Creates `path` O_EXCL, 0600 with {pid, at, nonce} and a fresh nonce. Returns the nonce, or null when the path is
 * taken (EEXIST). A failed write removes the half-made file, which is ours: it was created by this call.
 */
function createOwned(path) {
  let fd;
  try {
    fd = fs.openSync(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, FILE_MODE);
  } catch (e) {
    if (e?.code === 'EEXIST') return null;
    throw e;
  }
  const nonce = randomBytes(16).toString('hex');
  try {
    fs.fchmodSync(fd, FILE_MODE);
    writeFull(fd, Buffer.from(JSON.stringify({ pid: process.pid, at: Date.now(), nonce }), 'utf8'));
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* the write error matters more */ }
    try { fs.unlinkSync(path); } catch { /* nothing to undo */ }
    throw e;
  }
  fs.closeSync(fd);
  return nonce;
}

/** Removes a lock or guard only when its nonce is ours. Never throws: it must not hide the call's own result or error. */
function releaseOwned(owned) {
  try {
    if (readLockFile(owned.path)?.nonce === owned.nonce) fs.unlinkSync(owned.path);
  } catch { /* a lock left behind is stale after 60 s or when this process ends; a guard after 2 s */ }
}

/**
 * Takes the takeover guard, removing a stale one first (by the compare-then-unlink rule). Returns {path, nonce}, or
 * null when a live guard holder is at work (the caller waits like for a live lock).
 */
function takeGuard(guardPath) {
  for (let i = 0; i < 3; i += 1) {
    const nonce = createOwned(guardPath);
    if (nonce !== null) return { path: guardPath, nonce };
    const seen = readLockFile(guardPath, GUARD_STALE_MS);
    if (seen === null) continue;
    if (!seen.stale) return null;
    if (!removeIfStill(guardPath, seen.key)) return null;
  }
  return null;
}

/**
 * Under the guard, removes the lock only if it is still the acquisition `key` that was judged stale. The guard is
 * released in a finally, whatever happens. Returns true when the caller should try to create the lock again at once,
 * false when nothing changed (a live guard, or a lock that cannot be removed) and the caller should wait.
 */
function takeOverStale(lockPath, key) {
  const guard = takeGuard(lockPath + '.takeover');
  if (guard === null) return false;
  try { return removeIfStill(lockPath, key); } finally { releaseOwned(guard); }
}

/**
 * Takes the per-site lock <wsDir>/.<site>.lock (O_EXCL, 0600, {pid, at, nonce}). A stale lock is taken over only
 * through the guard (above); beforeTakeover(lockPath), a test hook, runs after a lock is judged stale and before the
 * guard is taken. Waits in 5-20 ms jittered steps up to timeoutMs, then STORE_LOCKED naming the lock. Returns what
 * releaseLock needs.
 */
function takeLock(lockPath, timeoutMs, beforeTakeover) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const nonce = createOwned(lockPath);
    if (nonce !== null) return { path: lockPath, nonce };
    const seen = readLockFile(lockPath, LOCK_STALE_MS);
    if (seen === null) continue;
    if (seen.stale) {
      if (beforeTakeover) beforeTakeover(lockPath);
      if (takeOverStale(lockPath, seen.key)) continue;
    }
    if (Date.now() >= deadline) fail('STORE_LOCKED', `${lockPath} is held by another live writer; nothing was written (waited ${timeoutMs} ms)`);
    sleepMs(5 + Math.floor(Math.random() * 16));
  }
}

/** Releases only the lock this call took: one whose nonce is no longer ours (taken over as stale) is left alone. */
const releaseLock = releaseOwned;

const copyFact = (rec, withValidTo) => {
  const f = rec.fact;
  const out = { ...f, args: [...f.args], builder: { ...f.builder } };
  if (withValidTo && rec.validTo !== undefined) out.validTo = rec.validTo;
  return out;
};

/**
 * Opens the site memory of one workspace. With the switch off (the default), every method is a no-op that returns
 * {mode:'off'} and nothing is created under home, so the live run path is exactly as it was.
 * @param {object} o
 * @param {string} o.home  the scarloop home
 * @param {string} o.workspaceId
 * @param {Record<string, string | undefined>} [o.env]  read for SCARLOOP_SITES (default process.env)
 * @param {(site: string) => string | undefined} [o.signedDigest]  the latest signed sha256 of the site file's bytes
 * @param {Buffer} [o.auditKey]  only to refuse it as the device key (KEY_REUSED)
 * @param {Function} [o.exec]  runs tmutil when a key is made on macOS (tests inject it)
 * @param {string} [o.platform]
 * @param {() => number} [o.now]  epoch ms: the age of retired history in compaction, and how long a failed Time Machine
 *   check is remembered. Date.now only when no option is given. The store never stamps a fact with it.
 * @param {number} [o.lockTimeoutMs]  how long writers wait for another writer's per-site lock (default 10000)
 * @param {{beforeRename?: (file: string) => void, onRead?: (bytes: number) => void,
 *   beforeTakeover?: (lockPath: string) => void}} [o.hooks]  test hooks (beforeTakeover: after a lock is judged stale,
 *   before the takeover guard is taken):
 *   beforeRename runs once per write under the lock, before any byte reaches the site file and before the
 *   changed-since-read check (for an in-place append no temp file exists; for a file's creation or a compaction it runs
 *   after the temp file is written, before the rename); onRead gets the byte count of every read of a site file;
 *   afterWrite(file) runs once per in-place write, after the write and fsync and before the size check (m6), so a test
 *   can play a writer that ignores the lock; intent(site, digest) and committed(site, digest) are the crash rule's two
 *   halves of every write (see the file header), normally from createSiteLedger().wire()
 * @param {(site: string) => string | undefined} [o.pendingDigest]  the unfinished intent of the site, if any
 * @param {boolean} [o.allowUnsigned]  true opens shadow/on without signedDigest and auditKey (tests, local previews)
 */
export function openSiteMemory({ home, workspaceId, env = process.env, signedDigest, pendingDigest, auditKey, allowUnsigned, exec, platform, now, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS, hooks } = {}) {
  const mode = sitesSwitch(env);
  if (mode === 'off') {
    const off = () => ({ mode: 'off' });
    return { mode, signedMode: false, deviceKey: null, keyId: null, timeMachine: null, sitesFolderTimeMachine: { excluded: false, how: 'none' }, subkeyFor: off, siteKeyFor: off, append: off, retire: off, load: off, forget: off, compact: off, purge: off, purgeMatching: off, recover: off, digest: off };
  }
  if (typeof home !== 'string' || home === '') fail('BAD_HOME', 'the site memory needs a scarloop home folder');
  if (typeof workspaceId !== 'string' || !WORKSPACE_RE.test(workspaceId)) fail('BAD_WORKSPACE', 'the workspace id must be 1-128 lower-case letters, digits, dot, dash or underscore, not starting with a dot');
  if (signedDigest !== undefined && typeof signedDigest !== 'function') fail('BAD_DIGEST_GETTER', 'signedDigest must be a function');
  if (pendingDigest !== undefined && typeof pendingDigest !== 'function') fail('BAD_DIGEST_GETTER', 'pendingDigest must be a function');
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 0) fail('BAD_LOCK_TIMEOUT', 'lockTimeoutMs must be a non-negative integer of milliseconds');
  if (now !== undefined && typeof now !== 'function') fail('BAD_NOW', 'now must be a function returning epoch milliseconds');
  if (hooks !== undefined && (!isPlainObject(hooks)
    || (hooks.beforeRename !== undefined && typeof hooks.beforeRename !== 'function')
    || (hooks.onRead !== undefined && typeof hooks.onRead !== 'function')
    || (hooks.beforeTakeover !== undefined && typeof hooks.beforeTakeover !== 'function')
    || (hooks.afterWrite !== undefined && typeof hooks.afterWrite !== 'function')
    || (hooks.intent !== undefined && typeof hooks.intent !== 'function')
    || (hooks.committed !== undefined && typeof hooks.committed !== 'function'))) {
    fail('BAD_HOOKS', 'hooks must be {beforeRename?, onRead?, beforeTakeover?, afterWrite?, intent?, committed?}, each a function');
  }
  // Signed only: refused here, before the device key or any folder is made, so a refused open leaves no trace. The
  // auditKey must be a real Buffer so the device-key check (KEY_REUSED) always runs: an audit key reused as the device
  // key would let whoever signs the audit also forge the site's hashes.
  const hasGetter = typeof signedDigest === 'function';
  const hasAuditKey = Buffer.isBuffer(auditKey) && auditKey.length > 0;
  if (allowUnsigned !== true && (!hasGetter || !hasAuditKey)) {
    const missing = [];
    if (!hasGetter) missing.push('signedDigest (a function returning the signed sha256 of each site file)');
    if (!hasAuditKey) missing.push('auditKey (a non-empty Buffer)');
    fail('STORE_UNSIGNED', `the site memory in ${mode} mode is trusted only through a signed digest; missing: ${missing.join(' and ')} (allowUnsigned: true is for tests and local previews only)`);
  }
  const signedMode = hasGetter && hasAuditKey && allowUnsigned !== true;
  /** The crash rule's two halves (no-ops without hooks). */
  const intentOf = (site, digest) => { if (hooks?.intent) hooks.intent(site, digest); };
  const committedOf = (site, digest) => { if (hooks?.committed) hooks.committed(site, digest); };
  // The injected clock wins; Date.now only when none was given, so a caller (or test) that sets the time is never
  // half-overridden by the wall clock.
  const clock = now ?? Date.now;
  const nowMs = () => {
    const t = clock();
    if (!isNonNegInt(t)) fail('BAD_NOW', 'now() must return epoch milliseconds (a non-negative integer)');
    return t;
  };

  const dk = loadOrCreateDeviceKey({ home, auditKey, ...(exec ? { exec } : {}), ...(platform ? { platform } : {}), ...(now ? { now } : {}) });
  const deviceKey = dk.key;
  const keyId = dk.keyId;
  // m14: the key made the sites folder (ensureSitesDir); now the whole folder is kept off Time Machine, not only the
  // key, because a text that was briefly clear must not live on in hourly backups, and the site memory can be
  // relearned. Never throws; the result is reported, the store opens either way.
  const sitesFolderTimeMachine = ensureSitesFolderExcluded({ home, ...(exec ? { exec } : {}), ...(platform ? { platform } : {}), ...(now ? { now } : {}) });
  const wsDir = join(sitesDirOf(home), workspaceId);
  /** A hashed fact made under another device key: no key this device has can match it again (D2). */
  const isOtherKey = (fact) => fact.hashed === true && fact.kid !== keyId;
  /**
   * A row nothing may use: a hashed fact of another device key, or a legacy shape such as the old site-wide
   * link_safe(C). Both are handled the one way: never returned by load, never offered to a purge predicate, counted
   * in the index's otherKeyLive so the next append compacts first, and dropped by compaction.
   */
  const isDead = (fact) => isOtherKey(fact) || isLegacyFact(fact);

  /**
   * In-process index per site file (m4), owned by this store object. Another store object, in this process or
   * another, is just another writer: its writes change the file's size and mtime, so this index is seen to be out of
   * date and rebuilt from one read. Entry: {ino, size, mtimeMs, live: Map<factKey, {validFrom, otherKey, rec}>,
   * retired: Set<factKey>, records: [{fact, seq, validTo?}] (m16, every fact in file order), otherKeyLive, lastH,
   * lastSeq, hash} where hash is a running sha256 of every byte of the file. A load also leaves its read as the index.
   */
  const indexes = new Map();

  const siteFile = (site) => {
    const p = siteKeyProblem(site);
    if (p) fail('BAD_SITE', p);
    return join(wsDir, site + '.jsonl');
  };

  /**
   * m7: the workspace folder must be a real folder of ours that nobody else can enter. Returns false when it does not
   * exist and `create` is false (a read of a site never seen). Created 0700 and chmodded only when this call made it
   * (the umask must not decide); an existing folder with wrong bits is refused, not repaired.
   */
  const checkWsDir = (create) => {
    let st;
    try { st = fs.lstatSync(wsDir); } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
      if (!create) return false;
      ensureSitesDir(home);
      let made = false;
      try { fs.mkdirSync(wsDir, { mode: DIR_MODE }); made = true; } catch (e2) { if (e2?.code !== 'EEXIST') throw e2; }
      if (made) fs.chmodSync(wsDir, DIR_MODE);
      st = fs.lstatSync(wsDir);
    }
    if (st.isSymbolicLink()) fail('STORE_UNSAFE', `${wsDir} is a link; the workspace folder must be a plain folder`);
    if (!st.isDirectory()) fail('STORE_UNSAFE', `${wsDir} is not a folder`);
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    if (uid !== -1 && st.uid !== uid) fail('STORE_UNSAFE', `${wsDir} is owned by another user`);
    if ((st.mode & 0o077) !== 0) fail('STORE_UNSAFE', `${wsDir} has mode ${(st.mode & 0o777).toString(8).padStart(4, '0')}; the workspace folder must be 0700, open to no group or others`);
    return true;
  };

  /** Every read of a site file goes through here, so hooks.onRead sees each one. */
  const readSite = (file) => {
    const got = readSiteFile(file);
    if (got && hooks?.onRead) hooks.onRead(got.bytes.length);
    return got;
  };

  /**
   * The signed-digest rule. digestHex is the sha256 of the file's bytes, or null when the file is missing; with a
   * getter, a missing file is a new empty site only when nothing (or the empty file's digest) was signed for it,
   * because deleting the file is the simplest way to change it.
   * The crash rule: a file that is not the signed one is accepted only when it equals the site's unfinished intent
   * (pendingDigest), i.e. a write that reached the disk but whose committed line was lost in a crash; nothing else can
   * explain a file ahead of its audit line, so anything else is refused. A missing file is the pending state of a forget
   * whose commit was lost when the intent is the empty file's digest.
   * Returns true (equals the signed digest, or nothing signed and no file), 'pending' (equals the unfinished intent) or
   * false (no getter, or a missing file with nothing signed).
   */
  const strip = (raw) => (typeof raw === 'string' ? raw.replace(/^sha256:/, '') : raw);
  const pendingOf = (site) => (pendingDigest ? strip(pendingDigest(site)) : undefined);
  const checkSigned = (site, file, digestHex) => {
    if (!signedDigest) return false;
    const want = strip(signedDigest(site));
    if (digestHex === null) {
      if (typeof want === 'string' && want !== '' && !sameDigest(want, EMPTY_DIGEST)) {
        if (sameDigest(pendingOf(site), EMPTY_DIGEST)) return 'pending';
        fail('STORE_DIGEST_MISMATCH', `${file} is missing but a non-empty digest was signed for this site; it is not started again`);
      }
      return typeof want === 'string' && want !== '';
    }
    if (sameDigest(typeof want === 'string' ? want : '', digestHex)) return true;
    if (sameDigest(pendingOf(site), digestHex)) return 'pending';
    fail('STORE_DIGEST_MISMATCH', `${file} does not match the latest signed digest of this site, nor its unfinished write; it is not used`);
  };

  /**
   * checkSigned on a file's bytes. It is named STORE_TORN instead, pointing at recover; recover itself still cuts
   * only back to a prefix that is the signed file or the unfinished write, so this name lets nothing in. A whole file
   * that matches neither stays STORE_DIGEST_MISMATCH.
   */
  const checkSignedBytes = (site, file, bytes) => {
    try { return checkSigned(site, file, sha256Hex(bytes)); } catch (e) {
      if (e?.code === 'STORE_DIGEST_MISMATCH' && bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
        fail('STORE_TORN', `${file}: the last line has no newline, a write was cut short; recover(site) cuts it back to the signed file or its unfinished write`);
      }
      throw e;
    }
  };

  /**
   * 'pending' means the file was just verified to be exactly the unfinished intent, i.e. that write reached the disk
   * and only its committed line was lost. It is committed now, because the ledger keeps one intent per site: the new
   * write's intent would replace it, and if the new write then failed before a byte, the file on disk would equal
   * neither the signed digest nor the (new) intent, and the site would be refused for good. A committed hook that
   * throws here stops the write before its intent and before any byte.
   */
  const settle = (site, signed, digest) => { if (signed === 'pending') committedOf(site, digest); };

  /**
   * This is the same answer as walking back newline by newline, but found in one forward pass with a running hash
   * copied at each newline, so a large file costs one hash of its bytes, not one per line. No prefix matches:
   * STORE_DIGEST_MISMATCH, nothing cut.
   */
  const signedCut = (site, file, bytes) => {
    const want = strip(signedDigest(site));
    const pend = pendingOf(site);
    const matches = (d) => sameDigest(want, d) || sameDigest(pend, d);
    let best = matches(EMPTY_DIGEST) ? 0 : -1;
    const h = createHash('sha256');
    let pos = 0;
    for (let i = bytes.indexOf(0x0a); i !== -1; i = bytes.indexOf(0x0a, i + 1)) {
      h.update(bytes.subarray(pos, i + 1));
      pos = i + 1;
      if (matches(h.copy().digest('hex'))) best = pos;
    }
    if (best < 0) fail('STORE_DIGEST_MISMATCH', `${file} is torn, and no whole-line prefix of it is the latest signed digest of this site or its unfinished write; nothing was cut`);
    return best;
  };

  /** Reads and checks a site file whole: size, then the signed digest when a getter is given, then every line. */
  const readState = (site, file) => {
    const got = readSite(file);
    if (!got) {
      const signed = checkSigned(site, file, null);
      return { bytes: Buffer.alloc(0), st: null, signed, ...parseLines(file, Buffer.alloc(0)) };
    }
    const signed = checkSignedBytes(site, file, got.bytes);
    return { bytes: got.bytes, st: got.st, signed, ...parseLines(file, got.bytes) };
  };

  /**
   * Builds an index from a whole, checked file. live holds only what a write needs: validFrom and the key status.
   * retired (m12) is the set of keys with a retired record in the file, so a purge that names none of them (and no
   * live key) knows from the index alone that there is nothing to rewrite.
   */
  /*
   * m16: the index also keeps `records`, every fact of the file in file order ({fact, seq, validTo?}, the same
   * objects the live map points at), so purgeMatching can run its predicate over the live AND retired facts from
   * memory. The page reader calls purgeMatching on every commit with a pending item and almost always nothing
   * matches; reading and parsing the whole file each time made every visit pay for the whole site (126 ms at 20,000
   * facts). Appends push to it and retires set validTo on it, so it always equals what parseLines would give for the
   * file on disk.
   */
  const buildIndex = (liveRecs, records, lastH, lastSeq, bytes, st) => {
    const live = new Map();
    let otherKeyLive = 0;
    for (const [k, rec] of liveRecs) {
      // A legacy row counts with the other-key rows (isDead): either makes the next append compact first.
      const otherKey = isDead(rec.fact);
      live.set(k, { validFrom: rec.fact.validFrom, otherKey, rec });
      if (otherKey) otherKeyLive += 1;
    }
    const retired = new Set();
    for (const rec of records) if (rec.validTo !== undefined) retired.add(factKey(rec.fact));
    return { missing: st === null, ino: st?.ino ?? null, size: st?.size ?? 0, mtimeMs: st?.mtimeMs ?? null, live, retired, records: [...records], otherKeyLive, lastH, lastSeq, hash: createHash('sha256').update(bytes) };
  };
  const digestOf = (idx) => (idx.missing ? EMPTY_DIGEST : idx.hash.copy().digest('hex'));

  /**
   * The index of a site file, under the lock. Warm (same inode, size and mtime as when it was made): nothing is read.
   * Cold or out of date: the file is read once (fstat first, so an oversized file is refused unread), the signed digest
   * and every line are checked, and the index is rebuilt. A file not ending in a newline is refused here (STORE_TORN),
   * before anything is written.
   */
  const indexFor = (site, file) => {
    let st;
    try { st = fs.lstatSync(file); } catch (e) { if (e?.code !== 'ENOENT') throw e; st = null; }
    if (st !== null) {
      if (st.isSymbolicLink()) fail('STORE_UNSAFE', `${file} is a link, not a site file`);
      if (!st.isFile()) fail('STORE_UNSAFE', `${file} is not a plain file`);
      const warm = indexes.get(file);
      if (warm && sameIdentity(warm, st)) {
        const d = digestOf(warm);
        settle(site, checkSigned(site, file, d), d);
        return warm;
      }
    }
    indexes.delete(file);
    const cur = readState(site, file);
    const idx = buildIndex(cur.live, cur.records, cur.lastH, cur.lastSeq, cur.bytes, cur.st);
    // Settled before the index is kept, so a committed hook that throws leaves no index to skip the check next time.
    settle(site, cur.signed, digestOf(idx));
    if (!idx.missing) indexes.set(file, idx);
    return idx;
  };

  /**
   * Runs fn holding the site's lock, so a write by another process cannot land between this call's index check and
   * its write. The workspace folder is checked first (and made, for `create`). When it does not exist and `create` is
   * false there is no site to change: fn runs without a lock and only sees a missing file (it writes nothing then).
   */
  const withLock = (site, create, fn) => {
    if (!checkWsDir(create)) return fn();
    const lock = takeLock(join(wsDir, '.' + site + '.lock'), lockTimeoutMs, hooks?.beforeTakeover);
    try { return fn(); } finally { releaseLock(lock); }
  };

  /**
   * Whole-file write (a site's first bytes, or a compaction): temp file in the same folder (0600, fsync), then the
   * changed-since-read check, rename, folder fsync. A crash leaves the old file whole. `before` is the identity the
   * caller read (null: the file must still be missing).
   */
  const replaceFile = (file, bytes, before) => {
    const tmp = join(wsDir, '.' + basename(file) + '.' + randomBytes(6).toString('hex') + '.tmp');
    try {
      const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, FILE_MODE);
      try {
        fs.fchmodSync(fd, FILE_MODE);
        writeFull(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      if (hooks?.beforeRename) hooks.beforeRename(file);
      let cur;
      try { cur = fs.lstatSync(file); } catch (e) { if (e?.code !== 'ENOENT') throw e; cur = null; }
      const same = before === null ? cur === null : cur !== null && sameIdentity(cur, before);
      if (!same) fail('STORE_CHANGED', `${file} changed while this write was being made; nothing was written`);
      fs.renameSync(tmp, file);
    } catch (e) {
      indexes.delete(file);
      try { fs.rmSync(tmp, { force: true }); } catch { /* the first error is the one that matters */ }
      throw e;
    }
    fsyncDir(wsDir);
    return fs.lstatSync(file);
  };

  /**
   * Adds `text` (whole lines) to the site file and brings the index up to date. In place for an existing file (m4):
   * the hook, then open O_APPEND, check the opened file is still the one indexed (STORE_CHANGED otherwise, nothing
   * written), one write, fsync. A failed write is cut back to the old size, so a disk error does not leave a torn tail.
   * The intent (crash rule) is announced before any byte, with the digest of the whole file as it will be, taken from
   * the running hash plus the new bytes, so the old bytes are not read again. The caller announces committed once the
   * index is up to date. Returns that digest.
   */
  const writeLines = (site, file, idx, text) => {
    const buf = Buffer.from(text, 'utf8');
    if (idx.size + buf.length > MAX_SITE_FILE_BYTES) {
      fail('STORE_TOO_LARGE', `${file} would be ${idx.size + buf.length} bytes, over the ${MAX_SITE_FILE_BYTES}-byte limit; nothing was written`);
    }
    const next = idx.hash.copy().update(buf).digest('hex');
    intentOf(site, next);
    if (idx.missing) {
      const st = replaceFile(file, buf, null);
      Object.assign(idx, { missing: false, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
      idx.hash.update(buf);
      indexes.set(file, idx);
      return next;
    }
    if (hooks?.beforeRename) hooks.beforeRename(file);
    let fd;
    try { fd = fs.openSync(file, O_WRONLY | O_APPEND | O_NOFOLLOW); } catch (e) {
      indexes.delete(file);
      if (e?.code === 'ENOENT' || e?.code === 'ELOOP') fail('STORE_CHANGED', `${file} changed while this write was being made; nothing was written`);
      throw e;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || !sameIdentity(st, idx)) {
        indexes.delete(file);
        fail('STORE_CHANGED', `${file} changed while this write was being made; nothing was written`);
      }
      try {
        writeFull(fd, buf);
        fs.fsyncSync(fd);
      } catch (e) {
        indexes.delete(file);
        try { fs.ftruncateSync(fd, idx.size); fs.fsyncSync(fd); } catch { /* the write error matters more; the next call sees a torn tail */ }
        throw e;
      }
      // m6: the file must have grown by exactly what this call wrote. A writer that ignores the lock and adds bytes
      // (before ours, under O_APPEND, or right after) would otherwise be folded into the index: the running hash and
      // lastH would describe a file that is not on disk, and the next append would build a chain on it. Its bytes are
      // not ours to cut, so the file is left as it is, the index is dropped (the next call reads the file whole and
      // refuses it by name) and this call fails.
      let after;
      try {
        if (hooks?.afterWrite) hooks.afterWrite(file);
        after = fs.fstatSync(fd);
      } catch (e) {
        indexes.delete(file);
        throw e;
      }
      if (after.size !== idx.size + buf.length) {
        indexes.delete(file);
        fail('STORE_CHANGED', `${file} is ${after.size} bytes after this write, not ${idx.size + buf.length}: another writer added or cut bytes without the lock; the file is not used until it is checked again`);
      }
      Object.assign(idx, { ino: after.ino, size: after.size, mtimeMs: after.mtimeMs });
      idx.hash.update(buf);
    } finally { fs.closeSync(fd); }
    return next;
  };

  /**
   * m3, under the lock: reads the file whole and keeps live facts this key can use and retired history younger than
   * maxHistoryMs (each kept retired fact's retire line right after its assert, which is always a valid order: a fact
   * is never asserted again while live). Nothing to drop: no rewrite. Otherwise a new chain from seq 1 replaces the
   * file atomically.
   */
  /**
   * The one whole-file rewrite (compaction and purge): `records` (asserts in file order, each kept retired fact's retire
   * line right after its assert) as a new chain from seq 1, replacing the file only if it is still the one read
   * (`before`), then the index is rebuilt from what was written. The intent goes out before the temp file is made, the
   * committed after the rename and folder fsync (crash rule). Returns the new bytes.
   */
  const rewriteLocked = (site, file, records, before) => {
    let text = '';
    let prev = ZERO64;
    let seq = 0;
    const live = new Map();
    const add = (body) => {
      seq += 1;
      const line = encodeLine({ v: 1, seq, ...body, prev });
      text += line.text;
      prev = line.h;
    };
    for (const rec of records) {
      add({ op: 'assert', ...canonicalFact(rec.fact) });
      if (rec.validTo === undefined) live.set(factKey(rec.fact), rec);
      else add({ op: 'retire', key: factKey(rec.fact), validTo: rec.validTo });
    }
    const bytes = Buffer.from(text, 'utf8');
    const digest = sha256Hex(bytes);
    intentOf(site, digest);
    const st = replaceFile(file, bytes, before);
    indexes.set(file, buildIndex(live, records, prev, seq, bytes, st));
    committedOf(site, digest);
    return bytes;
  };

  /**
   * Keys the file has never held are ignored; with none held, nothing is read beyond the index and nothing is
   * rewritten.
   */
  const purgeLocked = (site, file, keys) => {
    const idx = indexFor(site, file);
    const targets = new Set();
    for (const k of keys) if (idx.live.has(k) || idx.retired.has(k)) targets.add(k);
    if (targets.size === 0) return { digest: digestOf(idx), file, purged: 0 };
    indexes.delete(file);
    const cur = readState(site, file);
    const out = cur.records.filter((rec) => !targets.has(factKey(rec.fact)));
    const bytes = rewriteLocked(site, file, out, cur.st);
    return { digest: sha256Hex(bytes), file, purged: targets.size };
  };

  /**
   * Nothing chosen: no rewrite.
   */
  const purgeMatchingLocked = (site, file, predicate) => {
    // m16: indexFor is warm only when the file's inode, size and mtime are the ones the index was made from, and it
    // checks the signed digest (from the running hash) either way, so the facts offered below are the file's facts
    // without reading it. Cold or out of date, it reads the file once and rebuilds.
    const idx = indexFor(site, file);
    if (idx.missing || idx.records.length === 0) return { digest: digestOf(idx), file, purged: 0 };
    const offered = [];
    for (const rec of idx.records) if (!isDead(rec.fact)) offered.push(rec);
    // Copies, so a predicate cannot change the index's facts.
    const facts = offered.map((rec) => copyFact(rec, false));
    const targets = new Set();
    for (let i = 0; i < offered.length; i += 1) {
      const rec = offered[i];
      const live = rec.validTo === undefined;
      if (predicate(facts[i], { live, validTo: live ? null : rec.validTo }, facts) === true) targets.add(factKey(rec.fact));
    }
    // Nothing matched: nothing is read, nothing written, the index stays warm.
    if (targets.size === 0) return { digest: digestOf(idx), file, purged: 0 };
    // Something matched: the rewrite works from the bytes on disk, read and checked again, as before m16. They must be
    // the bytes the index describes (the lock is held, so only a writer that ignores it could differ), else the keys
    // were chosen over facts that are not the file's: STORE_CHANGED, nothing written.
    indexes.delete(file);
    const cur = readState(site, file);
    if (cur.st === null || sha256Hex(cur.bytes) !== digestOf(idx)) {
      fail('STORE_CHANGED', `${file} changed while this purge was being made; nothing was written`);
    }
    const out = cur.records.filter((rec) => !targets.has(factKey(rec.fact)));
    const bytes = rewriteLocked(site, file, out, cur.st);
    return { digest: sha256Hex(bytes), file, purged: targets.size };
  };

  const compactLocked = (site, file, maxHistoryMs) => {
    indexes.delete(file);
    const cur = readState(site, file);
    settle(site, cur.signed, cur.st ? sha256Hex(cur.bytes) : EMPTY_DIGEST); // Before the rewrite's intent
    const res = { file, digest: EMPTY_DIGEST, kept: 0, retained: 0, droppedOld: 0, droppedOtherKey: 0, bytesBefore: cur.bytes.length, bytesAfter: cur.bytes.length };
    if (!cur.st) return res;
    const t = nowMs();
    const out = [];
    let droppedLegacy = 0;
    for (const rec of cur.records) {
      if (isLegacyFact(rec.fact)) droppedLegacy += 1;
      else if (isOtherKey(rec.fact)) res.droppedOtherKey += 1;
      else if (rec.validTo === undefined) { out.push(rec); res.kept += 1; }
      else if (t - rec.validTo > maxHistoryMs) res.droppedOld += 1;
      else { out.push(rec); res.retained += 1; }
    }
    // Named only when there was one, so the result every caller already reads keeps its shape.
    if (droppedLegacy > 0) res.droppedLegacy = droppedLegacy;
    if (res.droppedOld + res.droppedOtherKey + droppedLegacy === 0) {
      indexes.set(file, buildIndex(cur.live, cur.records, cur.lastH, cur.lastSeq, cur.bytes, cur.st));
      res.digest = sha256Hex(cur.bytes);
      return res;
    }
    const bytes = rewriteLocked(site, file, out, cur.st);
    return { ...res, digest: sha256Hex(bytes), bytesAfter: bytes.length };
  };

  /** The append, run under the site's lock: compaction first when dead other-key rows are live, then in place. */
  const appendLocked = (site, file, facts) => {
    let idx = indexFor(site, file);
    if (idx.otherKeyLive > 0) {
      compactLocked(site, file, DEFAULT_MAX_HISTORY_MS);
      idx = indexFor(site, file); // warm: compaction just built it
    }
    const seen = new Map();
    let text = '';
    let prev = idx.lastH;
    let seq = idx.lastSeq;
    const added = [];
    for (const f of facts) {
      const key = factKey(f);
      if (idx.live.has(key) || seen.has(key)) continue;
      seq += 1;
      const canon = canonicalFact(f);
      // m16: the index's record is the fact as a read of the file would give it (a JSON round trip of the written
      // fields), never the caller's object, so a caller changing its fact later cannot change what purgeMatching sees.
      const rec = { fact: JSON.parse(JSON.stringify(canon)), seq };
      added.push(rec);
      seen.set(key, { validFrom: f.validFrom, otherKey: isOtherKey(f), rec });
      const line = encodeLine({ v: 1, seq, op: 'assert', ...canon, prev });
      text += line.text;
      prev = line.h;
    }
    if (seen.size === 0) return { digest: digestOf(idx), file, appended: 0 };
    const digest = writeLines(site, file, idx, text);
    for (const [k, v] of seen) idx.live.set(k, v); // append refuses other-key facts, so otherKeyLive is unchanged
    for (const rec of added) idx.records.push(rec);
    idx.lastH = prev;
    idx.lastSeq = seq;
    // Committed only once the index is whole again: a committed hook that throws (the audit line could not be written)
    // leaves a correct index and a file that equals the pending intent, which the next open accepts as 'pending'.
    committedOf(site, digest);
    return { digest, file, appended: seen.size };
  };

  const mem = {
    mode,
    /** True only with signedDigest and auditKey and not allowUnsigned: callers (the page reader) then require persist. */
    signedMode,
    keyId,
    /** C10: whether the device key file is kept off Time Machine, checked on this open (never silent). */
    timeMachine: dk.timeMachine,
    /** m14: whether the whole sites folder is kept off Time Machine, checked on this open (never silent). */
    sitesFolderTimeMachine,
    /** The subkey of one site, for hashing what the page reader sees there. */
    subkeyFor: (site) => siteSubkey(deviceKey, site),
    /** The site key of an http(s) URL. */
    siteKeyFor: (url) => siteKeyFromUrl(url),

    /** Appends the facts not already live. Every fact is checked first; one bad fact and nothing is written. */
    append(site, facts) {
      const file = siteFile(site);
      if (!Array.isArray(facts)) fail('BAD_FACT', 'append takes a list of facts');
      if (facts.length > MAX_APPEND_FACTS) fail('BAD_FACT', `append takes at most ${MAX_APPEND_FACTS} facts at a time`);
      facts.forEach((f, i) => {
        const p = factProblem(f);
        if (p) fail('BAD_FACT', `fact ${i + 1}: ${p}`);
        if (f.hashed && f.kid !== keyId) fail('BAD_FACT', `fact ${i + 1}: its hashes were made under another device key`);
      });
      return withLock(site, true, () => appendLocked(site, file, facts));
    },

    /** Marks one live fact as no longer true from validTo on, by appending one line in place. History keeps it. */
    retire(site, key, validTo) {
      const file = siteFile(site);
      if (typeof key !== 'string' || key === '' || key.length > MAX_KEY_CHARS) fail('BAD_RETIRE', 'key must be a factKey');
      if (!isNonNegInt(validTo)) fail('BAD_RETIRE', 'validTo must be epoch milliseconds (a non-negative integer)');
      return withLock(site, false, () => {
        const idx = indexFor(site, file);
        const rec = idx.live.get(key);
        if (!rec) fail('STORE_NOT_LIVE', `${file} has no live fact with this key`);
        if (validTo < rec.validFrom) fail('BAD_RETIRE', 'validTo is before the fact\'s validFrom');
        const line = encodeLine({ v: 1, seq: idx.lastSeq + 1, op: 'retire', key, validTo, prev: idx.lastH });
        const digest = writeLines(site, file, idx, line.text);
        idx.live.delete(key);
        idx.retired.add(key); // m12: its history is still on disk, so a purge of this key must still find it
        rec.rec.validTo = validTo; // m16: the record purgeMatching offers is now retired, as the file says
        if (rec.otherKey) idx.otherKeyLive -= 1;
        idx.lastH = line.h;
        idx.lastSeq += 1;
        committedOf(site, digest);
        return { digest, file, retired: 1 };
      });
    },

    /**
     * Drops hashed facts of another device key and retired history older than maxHistoryMs (by the `now` option),
     * rewriting the file as a new chain. Returns the new digest (to be signed) and what was kept and dropped.
     */
    compact(site, { maxHistoryMs = DEFAULT_MAX_HISTORY_MS } = {}) {
      const file = siteFile(site);
      if (!isNonNegInt(maxHistoryMs)) fail('BAD_COMPACT', 'maxHistoryMs must be a non-negative integer of milliseconds');
      return withLock(site, false, () => compactLocked(site, file, maxHistoryMs));
    },

    /**
     * Removes every line (assert and retire) of these keys, live or retired, from the file: a rewrite under the lock
     * as a new chain, like compaction. Returns {digest (to be signed), file, purged: keys purged}.
     */
    purge(site, keys) {
      const file = siteFile(site);
      if (!Array.isArray(keys) || keys.length > MAX_APPEND_FACTS) fail('BAD_PURGE', `purge takes a list of at most ${MAX_APPEND_FACTS} fact keys`);
      for (const k of keys) {
        if (typeof k !== 'string' || k === '' || k.length > MAX_KEY_CHARS) fail('BAD_PURGE', 'each key must be a factKey');
      }
      return withLock(site, false, () => purgeLocked(site, file, keys));
    },

    /**
     * Like purge, but the facts to remove are chosen under the lock by predicate(fact, {live, validTo}, facts) over
     * the live and retired facts. Same rewrite, checks, folder and size rules as purge. Returns {digest (to be
     * signed), file, purged}.
     */
    purgeMatching(site, predicate) {
      const file = siteFile(site);
      if (typeof predicate !== 'function') fail('BAD_PURGE', 'purgeMatching takes a predicate function');
      return withLock(site, false, () => purgeMatchingLocked(site, file, predicate));
    },

    /**
     * The site's facts: live ones (or, with history, every fact ever asserted, retired ones with validTo), at most
     * `limit` (default 500), the most recent first kept, in the order they were learned. Hashed facts made under
     * another device key are dropped and counted; `problems` says so once.
     */
    load(site, { history = false, limit = DEFAULT_LOAD_LIMIT } = {}) {
      const file = siteFile(site);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LOAD_LIMIT) fail('BAD_LIMIT', `limit must be an integer from 1 to ${MAX_LOAD_LIMIT}`);
      checkWsDir(false); // a missing folder is an empty site: the read below finds no file, and nothing is created
      const cur = readState(site, file);
      // m16: the read just checked the whole file (size, signed digest, every line), so it becomes this store's index,
      // and the purge the page reader runs after a load needs no second read. Safe without the lock: the identity kept is
      // the fstat of the very descriptor read, so any write since (an append changes size and mtime, a rewrite the inode)
      // makes the next indexFor see it out of date and read again. The signed check still runs on every warm use.
      if (cur.st) indexes.set(file, buildIndex(cur.live, cur.records, cur.lastH, cur.lastSeq, cur.bytes, cur.st));
      const pool = history ? cur.records : cur.records.filter((r) => r.validTo === undefined);
      let dropped = 0;
      const usable = [];
      for (const r of pool) {
        if (isLegacyFact(r.fact)) continue;
        if (isOtherKey(r.fact)) dropped += 1;
        else usable.push(r);
      }
      const problems = dropped > 0
        ? [`device key changed: ${dropped} hashed facts of ${site} were made under another key and are not used; clear facts are kept and the AI finds the rest again by reading the page`]
        : [];
      const facts = usable.slice(Math.max(0, usable.length - limit)).map((r) => copyFact(r, history));
      return { mode, facts, dropped, problems, signed: cur.signed, bytes: cur.bytes.length, lines: cur.lines, total: usable.length };
    },

    /**
     * Removes the site's file (the person asked to forget the site). Under the site lock, so a writer that holds it
     * cannot finish an append into a file that is then unlinked (and report a digest of a file that no longer
     * exists); a live lock is waited for, then STORE_LOCKED with the file untouched. Returns the forget event to
     * sign: {removed, digest: sha256 of the empty file, file}; once that digest is signed, a load finds an empty
     * site, and the old file's digest no longer matches anything put back.
     */
    forget(site) {
      const file = siteFile(site);
      return withLock(site, false, () => {
        indexes.delete(file);
        // Only that case is looked at, and nothing here refuses: the person asked to forget the site, and a file that
        // matches nothing (or cannot be read) must still be removable, so it is simply not settled.
        const pend = pendingOf(site);
        if (signedDigest && typeof pend === 'string') {
          let d = null;
          try {
            const got = readSite(file);
            d = got ? sha256Hex(got.bytes) : EMPTY_DIGEST;
          } catch { d = null; }
          const want = strip(signedDigest(site));
          if (d !== null && sameDigest(pend, d) && !sameDigest(typeof want === 'string' ? want : '', d)) committedOf(site, d);
        }
        // Crash rule: the empty file's digest is the intent, so a crash after the unlink and before the committed line
        // leaves a missing file the next open accepts as 'pending', not a site whose signed digest names a file now gone.
        intentOf(site, EMPTY_DIGEST);
        let removed = true;
        try { fs.unlinkSync(file); } catch (e) {
          if (e?.code !== 'ENOENT') throw e;
          removed = false;
        }
        if (removed) fsyncDir(wsDir);
        committedOf(site, EMPTY_DIGEST);
        return { removed, digest: EMPTY_DIGEST, file };
      });
    },

    /**
     * m2: a crash mid-append leaves a torn tail, and every write refuses a torn file (STORE_TORN) so nothing is built
     * on it. recover cuts it back under the site lock, only after the chain of what is kept verifies: with a signed
     * digest, to the longest line-boundary prefix that is the signed file or the unfinished write, else after the
     * last whole line. A tail is the one thing a crash can leave, so it is the only thing ever cut, and a file broken
     * anywhere else is refused by name with not a byte changed. A whole file (nothing to cut) passes the signature
     * check before its digest is returned (M3). The cut is an ftruncate of the same inode (no rename), fsynced.
     * Returns {recovered, truncated: bytes cut, digest: sha256 of the file left, file}; a missing file is
     * {recovered:false, truncated:0, digest: sha256(''), file} and is not created.
     */
    recover(site) {
      const file = siteFile(site);
      return withLock(site, false, () => {
        indexes.delete(file);
        let fd;
        try { fd = fs.openSync(file, fs.constants.O_RDWR | O_NOFOLLOW); } catch (e) {
          if (e?.code === 'ENOENT') {
            settle(site, checkSigned(site, file, null), EMPTY_DIGEST);
            return { recovered: false, truncated: 0, digest: EMPTY_DIGEST, file };
          }
          if (e?.code === 'ELOOP') fail('STORE_UNSAFE', `${file} is a link, not a site file`);
          throw new SiteStoreError('STORE_UNREADABLE', `${file} cannot be opened (${e?.code ?? 'error'})`);
        }
        try {
          const st = fs.fstatSync(fd);
          if (!st.isFile()) fail('STORE_UNSAFE', `${file} is not a plain file`);
          if (st.size > MAX_SITE_FILE_BYTES) fail('STORE_TOO_LARGE', `${file} is ${st.size} bytes, over the ${MAX_SITE_FILE_BYTES}-byte limit; it is not read`);
          const bytes = Buffer.allocUnsafe(st.size);
          if (readFull(fd, bytes) !== st.size) fail('STORE_TORN', `${file} became shorter while it was read`);
          if (hooks?.onRead) hooks.onRead(bytes.length);
          if (bytes.length === 0 || bytes[bytes.length - 1] === 0x0a) {
            // Nothing to cut. Then the chain, then M1: a file equal to the unfinished intent is committed.
            const d = sha256Hex(bytes);
            const signed = checkSigned(site, file, d);
            parseLines(file, bytes);
            settle(site, signed, d);
            return { recovered: false, truncated: 0, digest: d, file };
          }
          // With a getter, the cut goes to the LONGEST line-boundary prefix whose sha256 is the signed digest or the
          // unfinished intent. A multi-line append torn by a crash leaves whole new lines before the torn one, so the
          // prefix after the last newline equals neither, and cutting only the torn line would leave the site refused
          // for good. Only a prefix that is a file someone signed or intended is ever kept: whole lines beyond it were
          // never signed, and a file with no such prefix was changed by hand, so it is refused before any cut. Without
          // a getter (allowUnsigned) there is nothing to match, and the old rule stays: cut after the last newline,
          // once the chain of what is kept verifies.
          const keep = signedDigest ? signedCut(site, file, bytes) : bytes.lastIndexOf(0x0a) + 1; // 0: no line is whole
          const whole = bytes.subarray(0, keep);
          parseLines(file, whole); // throws by name (STORE_LINE_TAMPERED, STORE_CHAIN_BROKEN, ...) before any cut
          const digest = sha256Hex(whole);
          // Held lock or not, a writer that ignores it may have added bytes since the read: cut only what was checked.
          if (fs.fstatSync(fd).size !== bytes.length) fail('STORE_CHANGED', `${file} changed while it was being recovered; nothing was cut`);
          intentOf(site, digest);
          fs.ftruncateSync(fd, keep);
          fs.fsyncSync(fd);
          committedOf(site, digest);
          return { recovered: true, truncated: bytes.length - keep, digest, file };
        } finally { fs.closeSync(fd); }
      });
    },

    /**
     * m19: the sha256 of the site file's bytes, or null when there is no file. Read-only: no lock (like load, it
     * reads whole lines that appends only add to), no folder or file created, nothing written, so a caller with
     * nothing to store (the page reader's empty commit) can learn what to sign without leaving a trace. The file is
     * still checked like a load (size, signed digest, every line), so a tampered file is never handed out to be
     * signed.
     */
    digest(site) {
      const file = siteFile(site);
      if (!checkWsDir(false)) {
        checkSigned(site, file, null);
        return null;
      }
      const got = readSite(file);
      if (!got) {
        checkSigned(site, file, null);
        return null;
      }
      const d = sha256Hex(got.bytes);
      checkSignedBytes(site, file, got.bytes); // m-d: a torn file is named STORE_TORN, pointing at recover
      parseLines(file, got.bytes);
      return d;
    },
  };
  // The key is reachable for the code that hashes, but not enumerable, so printing or serialising the store object
  // never shows it.
  Object.defineProperty(mem, 'deviceKey', { value: deviceKey, enumerable: false, writable: false, configurable: false });
  return mem;
}
