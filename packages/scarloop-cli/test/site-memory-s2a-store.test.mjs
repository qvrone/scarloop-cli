// store tests (tests first, step 2): the site memory must stay trustworthy when the disk or another writer does
// something the store did not, and must leave no readable trace of a text found to be data. Pinned here:
//   m5   the line hash h is over the line's BYTES, not over the decoded text (two different invalid UTF-8 bytes decode
//        to the same U+FFFD, so a decoded-text hash cannot see one swapped for the other);
//   m6   after an in-place write the file must have grown by exactly the bytes written (a writer that ignores the lock
//        and adds bytes is caught: STORE_CHANGED, the index dropped, the next append refuses by name);
//   m2   store.recover(site): a torn tail (a crash mid-append) is cut back to the last whole line under the lock, after
//        the chain before it is verified; nothing else is ever cut;
//   m12  purge / purgeMatching also remove the history (assert + retire lines) of retired facts;
//   m19  store.digest(site) is read-only (no lock, no folder, no file), and a commit with nothing to do creates nothing;
//   R2-5 forget takes the site lock and returns the forget event to sign {removed, digest: sha256(''), file}.
// Every test uses a fresh temp home under os.tmpdir() (inside the per-process temp root); the real ~/.scarloop is never
// touched. Zero model, zero network. Methods that do not exist yet are reached through guards (`methodOf`), so a missing
// method fails an assertion, never a TypeError before it.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPageReader, factKey, makeFact, openSiteMemory } from '../src/site-memory/index.mjs';

const T0 = 1_764_000_000_000;
const WS = 'ws1';
const SITE = 'example.com';
const BUILDER = Object.freeze({ name: 'test-builder', version: '1' });
const ZERO64 = '0'.repeat(64);
const H_SUFFIX_LEN = ',"h":"'.length + 64 + '"}'.length;

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const EMPTY_DIGEST = sha256('');
const hex64 = () => randomBytes(32).toString('hex');

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55-s2a-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const sitesDir = (home) => join(home, 'data', 'sites');
const wsDirOf = (home, ws = WS) => join(sitesDir(home), ws);
const siteFileOf = (home, site = SITE, ws = WS) => join(wsDirOf(home, ws), site + '.jsonl');
const lockFileOf = (home, site = SITE, ws = WS) => join(wsDirOf(home, ws), '.' + site + '.lock');
function mustExist(p) { assert.ok(existsSync(p), `expected ${p} to exist`); return p; }
function readExisting(p) { mustExist(p); return readFileSync(p); }
const leftovers = (home, ws = WS) => (existsSync(wsDirOf(home, ws))
  ? readdirSync(wsDirOf(home, ws)).filter((n) => n.endsWith('.lock') || n.endsWith('.tmp')).sort()
  : []);

function recordingExec(result = { status: 0, stderr: '' }) {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, args]); return result; };
  return { exec, calls };
}
const okExec = () => recordingExec().exec;

/** A store in shadow/on needs signedDigest + auditKey, or allowUnsigned (tests and previews only). */
const TEST_AUDIT_KEY = randomBytes(32);
function openOn(home, extra = {}) {
  const sign = extra.signedDigest !== undefined ? { auditKey: TEST_AUDIT_KEY } : { allowUnsigned: true };
  return openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec: okExec(), now: () => T0, ...sign, ...extra });
}

/** Asserts fn throws an error with this code whose message names each string in `names`. */
function throwsCode(fn, code, names = []) {
  assert.throws(fn, (e) => {
    const codes = Array.isArray(code) ? code : [code];
    assert.ok(codes.includes(e?.code), `expected code ${codes.join(' or ')}, got ${e?.code}: ${e?.message}`);
    for (const n of names) assert.ok(String(e.message).includes(n), `message should name ${n}: ${e.message}`);
    return true;
  });
}

/** A store method, or an assertion failure naming it (never a TypeError). */
function methodOf(mem, name, what) {
  assert.equal(typeof mem?.[name], 'function', `store.${name} must exist (${what})`);
  return (...a) => mem[name](...a);
}

function mk(kind, args, keyId, over = {}) {
  return makeFact({
    kind, args, src: 'run', builder: BUILDER, runId: 'run-1', auditSeq: 7, validFrom: T0, evidence: hex64(), keyId, ...over,
  });
}
/** A clear page fact; the path never holds a 4+ digit run (base 36). */
const pageFact = (keyId, i) => mk('page', ['example.com', `https://example.com/p${i.toString(36)}`], keyId);
const textFact = (id, text) => mk('component_text', [id, text], undefined);

/**
 * Verifies the whole chain by hand over the bytes: every line ends with its h, h is the sha256 of the line's bytes
 * with `,"h":"…"` removed (the JSON body, closing brace kept), prev links to the line before, seq runs 1..n.
 */
function verifyChain(bytes, label = 'file') {
  if (bytes.length === 0) return [];
  assert.equal(bytes[bytes.length - 1], 0x0a, `${label}: ends with a newline`);
  const out = [];
  let prev = ZERO64;
  let start = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0x0a) continue;
    const raw = bytes.subarray(start, i);
    start = i + 1;
    const o = JSON.parse(raw.toString('utf8'));
    const n = out.length + 1;
    assert.equal(o.seq, n, `${label} line ${n}: seq`);
    assert.equal(o.prev, prev, `${label} line ${n}: prev`);
    assert.equal(raw.subarray(raw.length - H_SUFFIX_LEN).toString('latin1'), ',"h":"' + o.h + '"}', `${label} line ${n}: h last`);
    assert.equal(sha256(Buffer.concat([raw.subarray(0, raw.length - H_SUFFIX_LEN), Buffer.from('}')])), o.h, `${label} line ${n}: h`);
    prev = o.h;
    out.push(o);
  }
  return out;
}

/** The whole lines of a file as Buffers, newline included. */
function lineBufs(bytes) {
  const out = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i += 1) if (bytes[i] === 0x0a) { out.push(bytes.subarray(start, i + 1)); start = i + 1; }
  return out;
}

/** One line from its JSON body bytes (the body without h, ending in '}'): h over `hashOver` (default: the body). */
function lineFromBody(bodyBytes, hashOver = bodyBytes) {
  const h = sha256(hashOver);
  return { buf: Buffer.concat([bodyBytes.subarray(0, -1), Buffer.from(',"h":"' + h + '"}\n')]), h };
}
/** Re-encodes an ASCII line with a new prev (its body JSON, without h). */
function relink(lineBuf, prev) {
  const o = JSON.parse(lineBuf.toString('utf8'));
  delete o.h;
  o.prev = prev;
  return lineFromBody(Buffer.from(JSON.stringify(o), 'utf8'));
}

function writeLock(home, body) {
  mkdirSync(wsDirOf(home), { recursive: true, mode: 0o700 });
  chmodSync(wsDirOf(home), 0o700);
  const p = lockFileOf(home);
  writeFileSync(p, JSON.stringify(body), { mode: 0o600 });
  return p;
}
/** A lock held by a live writer (this very process, so the pid is alive), fresh. */
const liveLock = (home) => writeLock(home, { pid: process.pid, at: Date.now() });

/** A site file of three page facts, written by the store. */
function threeLines(home) {
  const mem = openOn(home);
  mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2), pageFact(mem.keyId, 3)]);
  const file = mustExist(siteFileOf(home));
  return { mem, file, bytes: readFileSync(file) };
}

// =====================================================================================================================
// m5: h is the sha256 of the line's bytes, not of the decoded string.
describe('m5 the line hash is over bytes', () => {
  /**
   * Line 2 rebuilt with the byte `bad` inside its runId string. `hashMode` 'bytes': h over the raw body bytes (the rule);
   * 'decoded': h over the UTF-8 of the decoded text (U+FFFD), which is what a decoded-string hash computes. Line 3 is
   * relinked to the new h so prev and seq stay valid. Returns the file bytes and the offset of the bad byte.
   */
  function withBadByte(bytes, bad, hashMode) {
    const [l1, l2, l3] = lineBufs(bytes);
    const o = JSON.parse(l2.toString('utf8'));
    delete o.h;
    o.runId = 'run-ZZMARKZZ';
    const json = Buffer.from(JSON.stringify(o), 'utf8');
    const at = json.indexOf('ZZMARKZZ');
    assert.ok(at > 0);
    const body = Buffer.concat([json.subarray(0, at), Buffer.from([bad]), json.subarray(at + 'ZZMARKZZ'.length)]);
    const hashOver = hashMode === 'bytes' ? body : Buffer.from(body.toString('utf8'), 'utf8');
    const line2 = lineFromBody(body, hashOver);
    const line3 = relink(l3, line2.h);
    const out = Buffer.concat([l1, line2.buf, line3.buf]);
    return { out, badAt: l1.length + at, h2: line2.h };
  }

  test('an invalid UTF-8 byte (0xFF) in a string, h over the raw bytes: load accepts it, or refuses it only for shape, never for the hash', () => {
    const home = freshHome();
    const { file, bytes } = threeLines(home);
    const { out } = withBadByte(bytes, 0xff, 'bytes');
    writeFileSync(file, out, { mode: 0o600 });
    let res = null;
    let err = null;
    try { res = openOn(home).load(SITE); } catch (e) { err = e; }
    if (err) {
      assert.ok(!['STORE_LINE_TAMPERED', 'STORE_CHAIN_BROKEN'].includes(err.code),
        `a line whose h is the sha256 of its bytes must not be refused for its hash or chain; got ${err.code}: ${err.message}`);
      assert.equal(err.code, 'STORE_BAD_LINE', 'the only refusal allowed is for shape');
    } else {
      assert.equal(res.facts.length, 3);
      assert.equal(res.lines, 3);
    }
  });

  test('that byte changed 0xFF -> 0xFE (both decode to U+FFFD), h unchanged: STORE_LINE_TAMPERED naming line 2', () => {
    const home = freshHome();
    const { file, bytes } = threeLines(home);
    const { out, badAt } = withBadByte(bytes, 0xff, 'bytes');
    assert.equal(out[badAt], 0xff);
    const swapped = Buffer.from(out);
    swapped[badAt] = 0xfe;
    assert.equal(swapped.toString('utf8'), out.toString('utf8'), 'the two files decode to the same text');
    writeFileSync(file, swapped, { mode: 0o600 });
    throwsCode(() => openOn(home).load(SITE), 'STORE_LINE_TAMPERED', [file, 'line 2']);
  });

  test('h computed over the decoded text (U+FFFD) instead of the bytes: STORE_LINE_TAMPERED naming line 2', () => {
    const home = freshHome();
    const { file, bytes } = threeLines(home);
    const { out } = withBadByte(bytes, 0xff, 'decoded');
    writeFileSync(file, out, { mode: 0o600 });
    throwsCode(() => openOn(home).load(SITE), 'STORE_LINE_TAMPERED', [file, 'line 2']);
  });

  test('a valid file the store wrote still verifies under the byte rule (h keeps the closing brace)', () => {
    const home = freshHome();
    const { mem, file } = threeLines(home);
    mem.append(SITE, [textFact('c0a0b0c0d0e0f', 'Café Menü')]); // non-ASCII but valid UTF-8
    verifyChain(readFileSync(file));
    assert.equal(openOn(home).load(SITE).facts.length, 4);
  });
});

// =====================================================================================================================
// m6: an in-place write must grow the file by exactly the bytes written.
describe('m6 the file grew by exactly what was written', () => {
  for (const [name, extraOf, codes] of [
    ['a stray JSON line', () => Buffer.from('{"v":1}\n'), ['STORE_BAD_LINE']],
    ['a copy of line 1 (valid alone, wrong place in the chain)', (bytes) => lineBufs(bytes)[0], ['STORE_CHAIN_BROKEN']],
  ]) {
    test(`a writer that ignores the lock adds ${name} right after the append: STORE_CHANGED, index dropped, next append refuses by name`, () => {
      const home = freshHome();
      const state = { armed: false, calls: 0, extra: null };
      const mem = openOn(home, {
        hooks: {
          afterWrite: (f) => {
            if (!state.armed) return;
            state.calls += 1;
            appendFileSync(f, state.extra);
          },
        },
      });
      mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]);
      const file = mustExist(siteFileOf(home));
      state.extra = extraOf(readFileSync(file));
      state.armed = true;
      throwsCode(() => mem.append(SITE, [pageFact(mem.keyId, 3)]), 'STORE_CHANGED', [file]);
      assert.equal(state.calls, 1, 'hooks.afterWrite runs once, after the write and fsync');
      state.armed = false;
      const bad = readFileSync(file);
      assert.deepEqual(leftovers(home), [], 'the lock is released');

      // the same store object dropped its index: it reads the file again and refuses it
      throwsCode(() => mem.append(SITE, [pageFact(mem.keyId, 4)]), [...codes, 'STORE_TORN'], [file]);
      // a fresh store object refuses it too, by name, and builds nothing on it
      const fresh = openOn(home);
      throwsCode(() => fresh.append(SITE, [pageFact(fresh.keyId, 5)]), codes, [file]);
      assert.ok(readFileSync(file).equals(bad), 'no byte was added by the refusals');
    });
  }
});

// =====================================================================================================================
// m2: store.recover(site) cuts a torn tail back to the last whole line, under the lock.
describe('m2 recover', () => {
  test('off mode: recover returns {mode:"off"} and creates nothing', () => {
    const home = freshHome();
    const mem = openSiteMemory({ home, workspaceId: WS, env: {}, exec: okExec(), now: () => T0 });
    assert.equal(typeof mem.recover, 'function', 'store.recover must exist in off mode too');
    assert.deepEqual(mem.recover(SITE), { mode: 'off' });
    assert.equal(existsSync(sitesDir(home)), false);
  });

  for (const [name, tear] of [
    ['the last line cut mid-way', (file, before, full) => truncateSync(file, before.length + Math.floor((full.length - before.length) / 2))],
    ['a half line added', (file) => appendFileSync(file, '{"v":1,"seq":4')],
  ]) {
    test(`a torn tail (${name}): recover cuts it, same inode, the bytes equal the file before the torn write; append and load work after`, () => {
      const home = freshHome();
      const mem = openOn(home);
      const recover = methodOf(mem, 'recover', 'm2');
      mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]);
      const file = mustExist(siteFileOf(home));
      const before = readFileSync(file);
      const ino = statSync(file).ino;
      if (name.startsWith('the last line')) mem.append(SITE, [pageFact(mem.keyId, 3)]);
      const full = readFileSync(file);
      tear(file, before, full);
      const torn = readFileSync(file);
      assert.notEqual(torn[torn.length - 1], 0x0a, 'the file is torn');
      throwsCode(() => openOn(home).load(SITE), 'STORE_TORN', [file]);

      const r = recover(SITE);
      assert.deepEqual(r, { recovered: true, truncated: torn.length - before.length, digest: sha256(before), file });
      const after = readFileSync(file);
      assert.ok(after.equals(before), 'exactly the whole lines before the torn write are left');
      assert.equal(statSync(file).ino, ino, 'cut in place (ftruncate), same inode');
      assert.deepEqual(leftovers(home), [], 'the lock is released');

      const a = mem.append(SITE, [pageFact(mem.keyId, 9)]);
      assert.equal(a.appended, 1);
      assert.equal(a.digest, sha256(readFileSync(file)));
      verifyChain(readFileSync(file));
      const loaded = openOn(home).load(SITE);
      assert.equal(loaded.facts.length, 3);
    });
  }

  test('a file with no torn tail: {recovered:false, truncated:0, digest, file}, not a byte changed', () => {
    const home = freshHome();
    const { mem, file, bytes } = threeLines(home);
    const recover = methodOf(mem, 'recover', 'm2');
    const st = statSync(file);
    assert.deepEqual(recover(SITE), { recovered: false, truncated: 0, digest: sha256(bytes), file });
    assert.ok(readFileSync(file).equals(bytes));
    assert.equal(statSync(file).ino, st.ino);
    assert.equal(statSync(file).mtimeMs, st.mtimeMs, 'nothing was written');
  });

  test('a missing file: {recovered:false, truncated:0, digest: sha256 of empty}', () => {
    const home = freshHome();
    const mem = openOn(home);
    const recover = methodOf(mem, 'recover', 'm2');
    const r = recover(SITE);
    assert.equal(r?.recovered, false);
    assert.equal(r?.truncated, 0);
    assert.equal(r?.digest, EMPTY_DIGEST);
    assert.equal(existsSync(siteFileOf(home)), false, 'no file is made');
  });

  for (const [name, breakIt, code, line] of [
    ['line 1 edited', (lines) => { const l = Buffer.from(lines[0]); l[l.indexOf('run-1') + 4] = 0x32; return [l, lines[1], lines[2]]; }, 'STORE_LINE_TAMPERED', 'line 1'],
    ['line 2 removed', (lines) => [lines[0], lines[2]], 'STORE_CHAIN_BROKEN', 'line 2'],
  ]) {
    test(`a chain broken before the torn tail (${name}): recover refuses by name (${code}) and cuts nothing`, () => {
      const home = freshHome();
      const { mem, file, bytes } = threeLines(home);
      const recover = methodOf(mem, 'recover', 'm2');
      const broken = Buffer.concat([...breakIt(lineBufs(bytes)), Buffer.from('{"v":1,"seq":4')]);
      writeFileSync(file, broken, { mode: 0o600 });
      throwsCode(() => recover(SITE), code, [file, line]);
      assert.ok(readFileSync(file).equals(broken), 'not a byte was cut');
      assert.deepEqual(leftovers(home), []);
    });
  }

  test('recover under a foreign live lock: STORE_LOCKED, the torn file untouched', () => {
    const home = freshHome();
    const { file } = threeLines(home);
    appendFileSync(file, '{"v":1,"seq":4');
    const torn = readFileSync(file);
    const lock = liveLock(home);
    const mem = openOn(home, { lockTimeoutMs: 30 });
    const recover = methodOf(mem, 'recover', 'm2');
    throwsCode(() => recover(SITE), 'STORE_LOCKED', [lock]);
    assert.ok(readFileSync(file).equals(torn));
    assert.ok(existsSync(lock), 'the foreign lock is left alone');
  });
});

// =====================================================================================================================
// m12: purge and purgeMatching also remove the history of retired facts.
describe('m12 purge removes retired history', () => {
  test('a clear fact retired, then purge(key): no byte of its text on disk, no trace in history, others kept, chain valid', () => {
    const home = freshHome();
    const mem = openOn(home);
    const purge = methodOf(mem, 'purge', 'M2');
    const gone = textFact('c0123456789ab', 'Priya Sharma');
    const keep = [pageFact(mem.keyId, 1), textFact('c0123456789ac', 'Open ticket')];
    mem.append(SITE, [keep[0], gone, keep[1]]);
    mem.retire(SITE, factKey(gone), T0 + 1000);
    const file = mustExist(siteFileOf(home));
    assert.ok(readFileSync(file).includes('Priya Sharma'), 'before: the text is in the file');

    const r = purge(SITE, [factKey(gone), JSON.stringify(['component_text', ['cffffffffffff', 'Nobody']])]);
    const bytes = readFileSync(file);
    assert.equal(bytes.includes('Priya Sharma'), false, 'no byte of the retired text is left');
    assert.equal(bytes.includes(JSON.stringify(factKey(gone)).slice(1, -1)), false, 'nor its retire line (the key as written in JSON)');
    assert.equal(r.digest, sha256(bytes));
    verifyChain(bytes);
    const hist = openOn(home).load(SITE, { history: true });
    assert.deepEqual(hist.facts.map(factKey).sort(), keep.map(factKey).sort(), 'history has no trace of it; the others are untouched');
    assert.deepEqual(leftovers(home), []);
  });

  test('purgeMatching over a live and a retired fact with the same text: both gone; the predicate sees (fact, {live, validTo})', () => {
    const home = freshHome();
    const mem = openOn(home);
    const purgeMatching = methodOf(mem, 'purgeMatching', 'm13');
    const retired = textFact('c111111111111', 'Acme Board');
    const live = textFact('c222222222222', 'Acme Board');
    const other = textFact('c333333333333', 'Settings');
    mem.append(SITE, [retired, pageFact(mem.keyId, 1), other]);
    mem.retire(SITE, factKey(retired), T0 + 1000);
    mem.append(SITE, [live]);
    const file = mustExist(siteFileOf(home));

    const seen = [];
    const r = purgeMatching(SITE, (fact, info) => {
      seen.push({ key: factKey(fact), live: info?.live, validTo: info?.validTo });
      return fact.kind === 'component_text' && fact.args[1] === 'Acme Board';
    });
    const bytes = readFileSync(file);
    assert.equal(bytes.includes('Acme Board'), false, 'neither the live nor the retired copy is left');
    assert.equal(r.digest, sha256(bytes));
    verifyChain(bytes);
    const hist = openOn(home).load(SITE, { history: true });
    assert.deepEqual(hist.facts.map(factKey).sort(), [factKey(other), factKey(pageFact(mem.keyId, 1))].sort());
    const sr = seen.find((s) => s.key === factKey(retired));
    assert.deepEqual(sr, { key: factKey(retired), live: false, validTo: T0 + 1000 }, 'the retired fact is offered with live:false and its validTo');
    const sl = seen.find((s) => s.key === factKey(live));
    assert.equal(sl?.live, true, 'a live fact is offered with live:true');
  });
});

// =====================================================================================================================
// m19: store.digest(site) is read-only; a commit with nothing to do creates nothing.
describe('m19 digest is read-only', () => {
  test('fresh home: digest(site) === null, no workspace folder, no lock, no file', () => {
    const home = freshHome();
    const mem = openOn(home);
    const digest = methodOf(mem, 'digest', 'm19');
    assert.equal(digest(SITE), null);
    assert.equal(existsSync(wsDirOf(home)), false, 'the workspace folder is not created');
  });

  test('with a file: digest = sha256 of its bytes = the append\'s digest; it takes no lock (works under a foreign live lock)', () => {
    const home = freshHome();
    const mem = openOn(home, { lockTimeoutMs: 30 });
    const digest = methodOf(mem, 'digest', 'm19');
    const a = mem.append(SITE, [pageFact(mem.keyId, 1)]);
    const file = mustExist(siteFileOf(home));
    assert.equal(digest(SITE), sha256(readFileSync(file)));
    assert.equal(digest(SITE), a.digest);
    const lock = liveLock(home);
    const lockBytes = readFileSync(lock);
    assert.equal(digest(SITE), a.digest, 'no lock is taken, so a held lock does not stop it');
    assert.ok(readFileSync(lock).equals(lockBytes), 'the foreign lock is untouched');
  });

  test('page reader commit with nothing to append and nothing pending on a fresh home: {appended:0, purged:0, digest:null}, no folder, no lock', () => {
    const home = freshHome();
    const mem = openOn(home);
    const reader = createPageReader({ subkeyFor: (s) => mem.subkeyFor(s), keyId: mem.keyId });
    const r = reader.commit(mem, SITE, { facts: [], retired: [] });
    assert.equal(r.appended, 0);
    assert.equal(r.purged, 0);
    assert.equal(r.digest, null, 'no file: no digest');
    assert.equal(existsSync(wsDirOf(home)), false, 'no workspace folder is created');
    assert.equal(existsSync(lockFileOf(home)), false, 'no lock file');
  });

  test('page reader commit with nothing to do on an existing file: digest = sha256 of the file, not a byte written', () => {
    const home = freshHome();
    const mem = openOn(home);
    mem.append(SITE, [pageFact(mem.keyId, 1)]);
    const file = mustExist(siteFileOf(home));
    const bytes = readFileSync(file);
    const reader = createPageReader({ subkeyFor: (s) => mem.subkeyFor(s), keyId: mem.keyId });
    const r = reader.commit(mem, SITE, { facts: [], retired: [] });
    assert.equal(r.digest, sha256(bytes));
    assert.ok(readFileSync(file).equals(bytes));
    assert.deepEqual(leftovers(home), []);
  });
});

// =====================================================================================================================
// R2-5: forget takes the site lock and returns the forget event to sign.
describe('R2-5 forget', () => {
  test('forget under a foreign live lock: STORE_LOCKED, the file untouched', () => {
    const home = freshHome();
    const { file, bytes } = threeLines(home);
    const lock = liveLock(home);
    const mem = openOn(home, { lockTimeoutMs: 30 });
    throwsCode(() => mem.forget(SITE), 'STORE_LOCKED', [lock]);
    assert.ok(readExisting(file).equals(bytes), 'the file is still there, byte for byte');
  });

  test('forget returns {removed:true, digest: sha256(""), file}; a signed empty digest loads an empty site; the old digest is a mismatch', () => {
    const home = freshHome();
    const { mem, file, bytes } = threeLines(home);
    const oldDigest = sha256(bytes);
    const r = mem.forget(SITE);
    assert.deepEqual(r, { removed: true, digest: EMPTY_DIGEST, file });
    assert.equal(existsSync(file), false);
    assert.deepEqual(leftovers(home), [], 'the lock is released');

    const signedEmpty = openOn(home, { signedDigest: () => EMPTY_DIGEST });
    const loaded = signedEmpty.load(SITE);
    assert.deepEqual(loaded.facts, []);
    const signedOld = openOn(home, { signedDigest: () => oldDigest });
    throwsCode(() => signedOld.load(SITE), 'STORE_DIGEST_MISMATCH', [file]);
  });
});
