// The device key the site memory hashes content with, so the AI can match "the same again" on a site without the text
// ever being kept.
//
// <home>/data/sites/.key: 32 random bytes made once per device, file 0600 in a 0700 folder whatever the umask (created
// with the mode, then chmod). It is its own key, never the audit signing key: a key that both signs the audit and keys
// the hashes would let one leak undo both (KEY_REUSED). An existing key that others can read is refused, not repaired
// (KEY_MODE): someone may already have copied it, and the person should know. A key of the wrong length, or one with
// fewer than 20 distinct byte values (not random: zeros, one repeated byte, half zeros), is refused (KEY_BAD) instead
// of replaced: replacing it would silently make every hashed fact unmatchable. A new key is drawn again until it has
// at least 20 distinct values (32 random bytes have about 30).
//
// The key is created by writing a temp file, fsync, then link() to the final name: link fails if another process made
// the key first, so two processes never end up with two different keys, and a crash never leaves a short key file.
// fsync on macOS is not F_FULLFSYNC: a power cut may lose the newest write, never tear it (the rename/link keeps that).
// On macOS the key file is kept off Time Machine (C10) through the injected `exec`, so a backup disk never holds the
// key next to the store: a new key gets `tmutil addexclusion`; an existing key is checked with `tmutil isexcluded` and
// the exclusion is added again when it is missing. A failure is reported in `timeMachine` (also on the store object),
// never thrown, because the key is still needed to run.
//
// The key bytes go to exactly one file, this one. They are never logged and never placed in an error message.
import { spawnSync } from 'node:child_process';
import { createHmac, KeyObject, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import { fail } from './errors.mjs';

export const KEY_BYTES = 32;
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;
const KEY_ID_LABEL = 'qvrone.site-memory.v1|key-id';
const MAX_REASON_CHARS = 300;
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;

export const sitesDirOf = (home) => join(home, 'data', 'sites');
export const keyFileOf = (home) => join(sitesDirOf(home), '.key');

/** The key id: names which key a hashed fact was made under, without revealing the key. */
export const keyIdOf = (key) => createHmac('sha256', key).update(KEY_ID_LABEL).digest('hex').slice(0, 16);

const myUid = () => (typeof process.getuid === 'function' ? process.getuid() : -1);

/**
 * One folder we own: created 0700 (then chmod, so the umask cannot widen it), and refused when a link or a file sits in
 * its place or another user owns it, because the store must not be written somewhere the path does not say.
 */
export function ensurePrivateDir(path) {
  try { fs.mkdirSync(path, { mode: DIR_MODE }); } catch (e) { if (e?.code !== 'EEXIST') throw e; }
  const st = fs.lstatSync(path);
  if (st.isSymbolicLink() || !st.isDirectory()) fail('STORE_DIR_UNSAFE', `${path} is not a plain folder`);
  const uid = myUid();
  if (uid !== -1 && st.uid !== uid) fail('STORE_DIR_UNSAFE', `${path} is owned by another user`);
  if ((st.mode & 0o777) !== DIR_MODE) fs.chmodSync(path, DIR_MODE);
}

/**
 * <home> and <home>/data may be shared with the other local stores, so they are only created (0700, chmod) when
 * missing and never re-moded; <home>/data/sites is ours and is always held at 0700.
 */
export function ensureSitesDir(home) {
  fs.mkdirSync(home, { recursive: true, mode: DIR_MODE });
  const data = join(home, 'data');
  let made = false;
  try { fs.mkdirSync(data, { mode: DIR_MODE }); made = true; } catch (e) { if (e?.code !== 'EEXIST') throw e; }
  const st = fs.lstatSync(data);
  if (st.isSymbolicLink() || !st.isDirectory()) fail('STORE_DIR_UNSAFE', `${data} is not a plain folder`);
  if (made) fs.chmodSync(data, DIR_MODE);
  const dir = sitesDirOf(home);
  ensurePrivateDir(dir);
  return dir;
}

export function fsyncDir(path) {
  const fd = fs.openSync(path, O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Reads exactly buf.length bytes from fd at position 0; returns how many were read. */
export function readFull(fd, buf) {
  let got = 0;
  while (got < buf.length) {
    const n = fs.readSync(fd, buf, got, buf.length - got, got);
    if (n === 0) break;
    got += n;
  }
  return got;
}

export function writeFull(fd, buf) {
  let put = 0;
  while (put < buf.length) put += fs.writeSync(fd, buf, put, buf.length - put);
}

/** The audit key as raw bytes when it has any, so the two keys can be compared; an asymmetric key has none to reuse. */
function auditBytes(auditKey) {
  if (auditKey instanceof KeyObject) return auditKey.type === 'secret' ? auditKey.export() : null;
  if (auditKey instanceof Uint8Array) return Buffer.from(auditKey);
  return null;
}
const sameSecret = (a, b) => b !== null && a.length === b.length && timingSafeEqual(a, b);

/** Reads an existing key file: null when absent; refused by name when it is not exactly a private 32-byte key. */
function readKeyFile(file) {
  let fd;
  try { fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW); } catch (e) {
    if (e?.code === 'ENOENT') return null;
    if (e?.code === 'ELOOP') fail('KEY_BAD', `${file} is a link, not the key file`);
    fail('KEY_BAD', `${file} cannot be opened (${e?.code ?? 'error'})`);
  }
  try {
    // fstat before any read: the size and mode decide whether the bytes are read at all.
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail('KEY_BAD', `${file} is not a plain file`);
    if ((st.mode & 0o077) !== 0) fail('KEY_MODE', `${file} has mode ${(st.mode & 0o777).toString(8).padStart(4, '0')}; the device key must be 0600, readable by no one else`);
    const uid = myUid();
    if (uid !== -1 && st.uid !== uid) fail('KEY_MODE', `${file} is owned by another user`);
    if (st.size !== KEY_BYTES) fail('KEY_BAD', `${file} holds ${st.size} bytes; a device key is exactly ${KEY_BYTES}`);
    const key = Buffer.alloc(KEY_BYTES);
    if (readFull(fd, key) !== KEY_BYTES) fail('KEY_BAD', `${file} could not be read whole`);
    // Not replaced: replacing it would make every hashed fact unmatchable without the person knowing why.
    if (new Set(key).size < MIN_DISTINCT_KEY_BYTES) fail('KEY_BAD', `${file} does not hold a random key (fewer than ${MIN_DISTINCT_KEY_BYTES} distinct byte values); it is not used and not replaced`);
    return key;
  } finally { fs.closeSync(fd); }
}

const defaultExec = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
const cut = (s) => (s.length > MAX_REASON_CHARS ? s.slice(0, MAX_REASON_CHARS) + '…' : s);

/** Why one tmutil call did not succeed, in words (never throws). */
function tmutilWhy(r, e) {
  if (e) return `tmutil could not run: ${e?.message ?? String(e)}`;
  if (r?.error) return `tmutil could not run: ${r.error.message}`;
  const err = String(r?.stderr ?? '').trim();
  return `tmutil exited with status ${r?.status}${err ? ': ' + err : ''}`;
}

/** C10: keep the key off Time Machine. Never throws; the reason says what happened. */
function excludeFromTimeMachine(file, exec) {
  try {
    const r = exec('tmutil', ['addexclusion', file]);
    if (r && r.status === 0 && !r.error) return { excluded: true, how: 'tmutil' };
    return { excluded: false, how: 'tmutil', reason: cut(tmutilWhy(r)) };
  } catch (e) {
    return { excluded: false, how: 'tmutil', reason: cut(tmutilWhy(null, e)) };
  }
}

/**
 * C10 for a key that already exists: asks tmutil whether it is excluded (a first attempt may have failed, or the key
 * was made elsewhere), and adds the exclusion once more when it is not. Never throws.
 */
function checkTimeMachine(file, exec) {
  let checkFailed = null;
  try {
    const r = exec('tmutil', ['isexcluded', file]);
    if (r && r.status === 0 && !r.error) {
      if (String(r.stdout ?? '').includes('[Excluded]')) return { excluded: true, how: 'tmutil isexcluded' };
    } else checkFailed = tmutilWhy(r);
  } catch (e) { checkFailed = tmutilWhy(null, e); }
  const added = excludeFromTimeMachine(file, exec);
  if (added.excluded || checkFailed === null) return added;
  return { excluded: false, how: 'tmutil', reason: cut(`the exclusion could not be checked (${checkFailed}), and adding it failed: ${added.reason}`) };
}

// Spawning tmutil costs tens of milliseconds, and the store is opened on every run, so the answer is kept for the life
// of this process, keyed by the absolute key file path (two homes are two keys, checked separately).
// - isexcluded said [Excluded]: the exclusion is an attribute of that file and only goes away if the file is replaced,
//   which only key creation does here; so it is never asked again in this process.
// - any result that leaves the key not excluded (the check failed, or adding the exclusion failed): asked again after
//   60 s of the injected clock, so a passing problem is retried soon, but a broken tmutil is not spawned on every open.
// - making a key never fills the cache (addexclusion's own answer is not a check) and clears the entry for that path,
//   because the new file does not carry the old file's exclusion.
const TM_RETRY_MS = 60_000;
const tmCache = new Map();

/**
 * checkTimeMachine with the per-process cache above. Returns a copy, so a caller cannot edit what is cached.
 * keepAdded: an exclusion this call added is also kept forever (the sites folder: nothing here replaces the folder, so
 * the attribute stays). For the key it is not, as before: only a seen [Excluded] is kept.
 */
function checkTimeMachineCached(file, exec, now, keepAdded = false) {
  const at = resolve(file);
  const t = now();
  const hit = tmCache.get(at);
  if (hit) {
    if (hit.excluded) return { ...hit.result };
    // A clock that went backwards is treated as expired: retrying is the safe side.
    if (t >= hit.at && t - hit.at < TM_RETRY_MS) return { ...hit.result };
    tmCache.delete(at);
  }
  const r = checkTimeMachine(file, exec);
  if (r.excluded && (keepAdded || r.how === 'tmutil isexcluded')) tmCache.set(at, { excluded: true, result: { ...r } });
  else if (!r.excluded) tmCache.set(at, { excluded: false, at: t, result: { ...r } });
  return r;
}

/**
 * m14: the whole sites folder <home>/data/sites kept off Time Machine, with the key's routine (isexcluded, then
 * addexclusion once when missing; same reasons and words) and the key's per-process cache, keyed by the folder's
 * absolute path (excluded: kept forever; failed: asked again after 60 s of `now`). Why the folder and not only the
 * key: the site files hold what the AI learned about each site, and a text that was briefly kept clear before it was
 * seen to be data (and purged) must not live on in hourly backups; the site memory can always be relearned, so
 * nothing is lost by leaving it out of backups. Call it after ensureSitesDir, so the folder exists when tmutil looks
 * at it. Never throws: a failure is the result's reason, and the store opens all the same.
 * @returns {{excluded: boolean, how: string, reason?: string}}  {excluded:false, how:'none'} off macOS, with no exec
 */
export function ensureSitesFolderExcluded({ home, exec = defaultExec, platform = process.platform, now = Date.now } = {}) {
  if (platform !== 'darwin') return { excluded: false, how: 'none' };
  try {
    return checkTimeMachineCached(sitesDirOf(home), exec, now, true);
  } catch (e) {
    // Only a broken `now` or home can get here (checkTimeMachine itself never throws).
    return { excluded: false, how: 'tmutil', reason: cut(`the sites folder could not be checked: ${e?.message ?? String(e)}`) };
  }
}

/** C10 result for a key file on this platform. */
const timeMachineFor = (file, exec, platform, created, now) => {
  if (platform !== 'darwin') return { excluded: false, how: 'none' };
  if (created) {
    tmCache.delete(resolve(file));
    return excludeFromTimeMachine(file, exec);
  }
  return checkTimeMachineCached(file, exec, now);
};

/** A device key must look random: 32 random bytes have about 30 distinct values; fewer than 20 is not a random key. */
export const MIN_DISTINCT_KEY_BYTES = 20;
const looksRandom = (key) => new Set(key).size >= MIN_DISTINCT_KEY_BYTES;

/**
 * @param {{home: string, auditKey?: Buffer | KeyObject, exec?: (cmd: string, args: string[]) => {status: number | null, stdout?: string, stderr?: string, error?: Error}, platform?: string, now?: () => number}} o
 *   now: epoch ms, only for how long a failed Time Machine check is remembered (tests inject it; default Date.now)
 * @returns {{key: Buffer, keyId: string, created: boolean, file: string, timeMachine: {excluded: boolean, how: string, reason?: string}}}
 */
export function loadOrCreateDeviceKey({ home, auditKey, exec = defaultExec, platform = process.platform, now = Date.now } = {}) {
  if (typeof home !== 'string' || home === '') fail('BAD_HOME', 'the device key needs a scarloop home folder');
  if (typeof now !== 'function') fail('BAD_NOW', 'now must be a function returning epoch milliseconds');
  const dir = ensureSitesDir(home);
  const file = keyFileOf(home);
  const audit = auditBytes(auditKey);

  const existing = readKeyFile(file);
  if (existing) {
    if (sameSecret(existing, audit)) fail('KEY_REUSED', `${file} holds the audit signing key; the site memory needs its own key`);
    return { key: existing, keyId: keyIdOf(existing), created: false, file, timeMachine: timeMachineFor(file, exec, platform, false, now) };
  }

  let key = randomBytes(KEY_BYTES);
  while (sameSecret(key, audit) || !looksRandom(key)) key = randomBytes(KEY_BYTES);
  const tmp = join(dir, `.key.${randomBytes(6).toString('hex')}.tmp`);
  let linked = false;
  try {
    const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, FILE_MODE);
    try {
      fs.fchmodSync(fd, FILE_MODE);
      writeFull(fd, key);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, file); linked = true; } catch (e) { if (e?.code !== 'EEXIST') throw e; }
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the temp name is random; the real error matters more */ }
  }
  fsyncDir(dir);

  if (!linked) {
    // Another process made the key between our read and our link: use theirs, so there is one key per device.
    const theirs = readKeyFile(file);
    if (!theirs) fail('KEY_BAD', `${file} vanished while it was being made`);
    if (sameSecret(theirs, audit)) fail('KEY_REUSED', `${file} holds the audit signing key; the site memory needs its own key`);
    return { key: theirs, keyId: keyIdOf(theirs), created: false, file, timeMachine: timeMachineFor(file, exec, platform, false, now) };
  }

  return { key, keyId: keyIdOf(key), created: true, file, timeMachine: timeMachineFor(file, exec, platform, true, now) };
}
