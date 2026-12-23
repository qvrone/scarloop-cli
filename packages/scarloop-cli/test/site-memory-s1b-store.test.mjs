// store tests (tests first): m4 append in place, m3 compaction, m7 the workspace folder is checked on every call, R2-4
// the Time Machine check is not spawned on every open. The site memory exists so the AI finds what it already learned
// about a site quickly and can trust it; these tests pin that appending stays cheap as a site grows, that facts no key
// can match any more (and old history) are dropped from disk, and that the store never reads or writes through a
// folder someone else could have swapped. Every test uses a fresh temp home under os.tmpdir() (inside the per-process
// temp root); the real ~/.scarloop is never touched. Zero model, zero network. Calls to methods that do not exist yet
// are guarded (`typeof mem.compact`), so a missing method fails an assertion, never a TypeError before it.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync,
  truncateSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  factKey, hashText, loadOrCreateDeviceKey, makeFact, openSiteMemory,
} from '../src/site-memory/index.mjs';

const T0 = 1_764_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const WS = 'ws1';
const SITE = 'example.com';
const BUILDER = Object.freeze({ name: 'test-builder', version: '1' });
const ZERO64 = '0'.repeat(64);
const H_SUFFIX_LEN = ',"h":"'.length + 64 + '"}'.length;

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const hex64 = () => randomBytes(32).toString('hex');

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55-s1b-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const sitesDir = (home) => join(home, 'data', 'sites');
const keyFileOf = (home) => join(sitesDir(home), '.key');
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
  const exec = (cmd, args) => {
    calls.push([cmd, args]);
    if (result instanceof Error) throw result;
    return result;
  };
  return { exec, calls };
}
const okExec = () => recordingExec().exec;

// A store in shadow/on needs a signed digest getter AND the audit key, or allowUnsigned (tests and local previews
// only). A test that passes signedDigest gets a real signed store; every other test opts out explicitly.
const TEST_AUDIT_KEY = randomBytes(32);
function openOn(home, extra = {}) {
  const sign = extra.signedDigest !== undefined ? { auditKey: TEST_AUDIT_KEY } : { allowUnsigned: true };
  return openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec: okExec(), now: () => T0, ...sign, ...extra });
}

/** Asserts fn throws an error with this code whose message names each string in `names`. */
function throwsCode(fn, code, names = [], extra) {
  assert.throws(fn, (e) => {
    assert.equal(e?.code, code, `expected code ${code}, got ${e?.code}: ${e?.message}`);
    for (const n of names) assert.ok(String(e.message).includes(n), `message should name ${n}: ${e.message}`);
    if (extra) extra(e);
    return true;
  });
}

function mk(kind, args, keyId, over = {}) {
  return makeFact({
    kind, args, src: 'run', builder: BUILDER, runId: 'run-1', auditSeq: 7, validFrom: T0, evidence: hex64(), keyId, ...over,
  });
}
/** A clear page fact; the path never holds a 4+ digit run (base 36). */
const pageFact = (keyId, i) => mk('page', ['example.com', `https://example.com/p${i.toString(36)}`], keyId);

/** The store's compact method, or an assertion failure naming it (never a TypeError). */
function compactOf(mem) {
  assert.equal(typeof mem?.compact, 'function', 'store.compact(site, {maxHistoryMs}) must exist');
  return (site, opts) => mem.compact(site, opts);
}

/** The store's purge method, or an assertion failure naming it (never a TypeError). */
function purgeOf(mem) {
  assert.equal(typeof mem?.purge, 'function', 'store.purge(site, keys) must exist');
  return (site, keys) => mem.purge(site, keys);
}

/** The store's purgeMatching method, or an assertion failure naming it (never a TypeError). */
function purgeMatchingOf(mem) {
  assert.equal(typeof mem?.purgeMatching, 'function', 'store.purgeMatching(site, predicate) must exist');
  return (site, pred) => mem.purgeMatching(site, pred);
}

/** A valid site file made in another home, to swap in from a hook. */
function otherSiteBytes() {
  const other = freshHome();
  const om = openOn(other);
  om.append(SITE, [pageFact(om.keyId, 100), pageFact(om.keyId, 101)]);
  return readExisting(siteFileOf(other));
}
/** A beforeRename hook that, once armed, replaces the site file by rename (a new inode) with `bytes`. */
function replacingHook(home, bytes) {
  const state = { armed: false, calls: 0 };
  state.hook = (f) => {
    if (!state.armed) return;
    state.calls += 1;
    const staged = join(home, 'replacement.jsonl');
    writeFileSync(staged, bytes, { mode: 0o600 });
    renameSync(staged, f);
  };
  return state;
}

/**
 * Verifies the whole chain by hand: every line ends with its h, h is the sha256 of the line without h, prev links to
 * the line before (zeros first), seq runs 1..n. Returns the parsed lines.
 */
function verifyChain(bytes, label = 'file') {
  const text = bytes.toString('utf8');
  if (text === '') return [];
  assert.ok(text.endsWith('\n'), `${label}: ends with a newline`);
  const lines = text.slice(0, -1).split('\n');
  let prev = ZERO64;
  return lines.map((l, i) => {
    const o = JSON.parse(l);
    assert.equal(o.seq, i + 1, `${label} line ${i + 1}: seq`);
    assert.equal(o.prev, prev, `${label} line ${i + 1}: prev`);
    assert.equal(l.slice(-H_SUFFIX_LEN), ',"h":"' + o.h + '"}', `${label} line ${i + 1}: h last`);
    assert.equal(sha256(l.slice(0, -H_SUFFIX_LEN) + '}'), o.h, `${label} line ${i + 1}: h`);
    prev = o.h;
    return o;
  });
}
const lineFactKey = (o) => JSON.stringify([o.kind, o.args]);

function writeLock(home, body) {
  mkdirSync(wsDirOf(home), { recursive: true, mode: 0o700 });
  chmodSync(wsDirOf(home), 0o700);
  const p = lockFileOf(home);
  writeFileSync(p, JSON.stringify(body), { mode: 0o600 });
  return p;
}

// =====================================================================================================================
// m4: append and retire write in place (O_APPEND, fsync) under the lock: no rename, no rewrite, no whole-file read.
describe('m4 append in place', () => {
  test('a second append keeps the inode and every earlier byte, and grows the file by exactly the new line', () => {
    const home = freshHome();
    const mem = openOn(home);
    const a = mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]);
    const file = mustExist(siteFileOf(home));
    assert.equal(a.digest, sha256(readFileSync(file)));
    const st1 = statSync(file);
    const before = readFileSync(file);
    const lastBefore = verifyChain(before).pop();

    const b = mem.append(SITE, [pageFact(mem.keyId, 3)]);
    assert.equal(b.appended, 1);
    const after = readFileSync(file);
    assert.equal(statSync(file).ino, st1.ino, 'append writes into the open file: same inode, no rename');
    assert.ok(after.subarray(0, before.length).equals(before), 'the earlier bytes are byte-identical');
    const added = after.subarray(before.length).toString('utf8');
    assert.equal(added.split('\n').length, 2, 'exactly one new line and its newline');
    assert.ok(added.endsWith('\n'));
    const o = JSON.parse(added);
    assert.equal(o.op, 'assert');
    assert.equal(o.seq, lastBefore.seq + 1);
    assert.equal(o.prev, lastBefore.h);
    assert.equal(b.digest, sha256(after), 'the digest is still the sha256 of the whole file');
    verifyChain(after);
    assert.deepEqual(leftovers(home), []);
  });

  test('retire also appends in place: same inode, earlier bytes identical, digest = sha256 of the whole file', () => {
    const home = freshHome();
    const mem = openOn(home);
    const f = pageFact(mem.keyId, 1);
    mem.append(SITE, [f, pageFact(mem.keyId, 2)]);
    const file = mustExist(siteFileOf(home));
    const ino = statSync(file).ino;
    const before = readFileSync(file);
    const r = mem.retire(SITE, factKey(f), T0 + 1000);
    const after = readFileSync(file);
    assert.equal(statSync(file).ino, ino, 'retire writes into the open file: same inode');
    assert.ok(after.subarray(0, before.length).equals(before));
    assert.equal(after.subarray(before.length).toString('utf8').split('\n').length, 2);
    assert.equal(r.digest, sha256(after));
    verifyChain(after);
    // and an append after the retire keeps the inode too
    const c = mem.append(SITE, [pageFact(mem.keyId, 3)]);
    assert.equal(statSync(file).ino, ino);
    assert.equal(c.digest, sha256(readFileSync(file)));
  });

  test('3000 facts stored: a cold store reads the file once; the next append reads nothing (hooks.onRead)', () => {
    const home = freshHome();
    const seed = openOn(home);
    assert.equal(seed.append(SITE, Array.from({ length: 3000 }, (_, i) => pageFact(seed.keyId, i))).appended, 3000);
    const file = mustExist(siteFileOf(home));

    const reads = [];
    const mem = openOn(home, { hooks: { onRead: (n) => reads.push(n) } });
    const size0 = statSync(file).size;
    const r1 = mem.append(SITE, [pageFact(mem.keyId, 3000)]);
    assert.equal(r1.appended, 1);
    assert.deepEqual(reads, [size0], 'a fresh store (cold) reads the site file once, whole, with its byte count');
    const r2 = mem.append(SITE, [pageFact(mem.keyId, 3001)]);
    assert.equal(r2.appended, 1);
    assert.deepEqual(reads, [size0], 'the warm append reads nothing: the in-process index is cached by inode/size/mtime');
    assert.equal(r2.digest, sha256(readFileSync(file)), 'the digest is still the sha256 of the whole file');
    const lines = verifyChain(readFileSync(file));
    assert.equal(lines.length, 3002);
  });

  test('a cache made stale by another writer is detected and re-read: no lost line, chain valid', () => {
    const home = freshHome();
    const seed = openOn(home);
    seed.append(SITE, Array.from({ length: 3000 }, (_, i) => pageFact(seed.keyId, i)));
    const file = mustExist(siteFileOf(home));

    const reads = [];
    const a = openOn(home, { hooks: { onRead: (n) => reads.push(n) } });
    a.append(SITE, [pageFact(a.keyId, 3000)]);
    assert.equal(reads.length, 1, 'cold read');

    const b = openOn(home); // a second store object: another process, as far as a's cache knows
    assert.equal(b.append(SITE, [pageFact(b.keyId, 3001)]).appended, 1);
    const sizeAfterB = statSync(file).size;

    const r = a.append(SITE, [pageFact(a.keyId, 3002)]);
    assert.equal(r.appended, 1);
    assert.deepEqual(reads.slice(1), [sizeAfterB], 'the out-of-date cache is noticed and the file read again');
    const after = readFileSync(file);
    assert.equal(r.digest, sha256(after));
    const lines = verifyChain(after);
    assert.equal(lines.length, 3003, 'no line was lost');
    assert.equal(a.load(SITE, { limit: 5000 }).facts.length, 3003);
  });

  for (const [name, tear] of [
    ['its last byte cut', (file) => truncateSync(file, statSync(file).size - 1)],
    ['a half line added', (file) => appendFileSync(file, '{"v":1,"seq":3')],
  ]) {
    test(`a file with ${name} (no final newline) -> the next append throws STORE_TORN naming the file, nothing written`, () => {
      const home = freshHome();
      const mem = openOn(home);
      mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]); // the cache is warm
      const file = mustExist(siteFileOf(home));
      tear(file);
      const torn = readFileSync(file);
      throwsCode(() => mem.append(SITE, [pageFact(mem.keyId, 3)]), 'STORE_TORN', [file]);
      assert.ok(readFileSync(file).equals(torn), 'nothing was written');
      throwsCode(() => openOn(home).append(SITE, [pageFact(mem.keyId, 3)]), 'STORE_TORN', [file]);
      assert.ok(readFileSync(file).equals(torn), 'nothing was written by a cold store either');
      assert.deepEqual(leftovers(home), []);
    });
  }

  test('beforeRename still runs once per write, before the write, under the lock, with no temp file', () => {
    const home = freshHome();
    const seen = [];
    let watching = false;
    const mem = openOn(home, {
      hooks: {
        beforeRename(file) {
          if (!watching) return;
          seen.push({
            file,
            size: statSync(file).size,
            locked: existsSync(lockFileOf(home)),
            tmp: readdirSync(wsDirOf(home)).filter((n) => n.endsWith('.tmp')),
          });
        },
      },
    });
    const f = pageFact(mem.keyId, 1);
    mem.append(SITE, [f]);
    const file = mustExist(siteFileOf(home));
    watching = true;
    const size1 = statSync(file).size;
    mem.append(SITE, [pageFact(mem.keyId, 2)]);
    const size2 = statSync(file).size;
    mem.retire(SITE, factKey(f), T0 + 1);
    assert.deepEqual(seen, [
      { file, size: size1, locked: true, tmp: [] },
      { file, size: size2, locked: true, tmp: [] },
    ], 'one call per write, before any byte is written, under the lock; appending in place makes no temp file');
    assert.deepEqual(leftovers(home), []);
  });

  test('a beforeRename hook that replaces the file (new inode) -> STORE_CHANGED naming the file, nothing written', () => {
    const other = freshHome();
    const om = openOn(other);
    om.append(SITE, [pageFact(om.keyId, 100), pageFact(om.keyId, 101)]);
    const altBytes = readExisting(siteFileOf(other));

    const home = freshHome();
    let replace = false;
    const mem = openOn(home, {
      hooks: {
        beforeRename(f) {
          if (!replace) return;
          const staged = join(home, 'replacement.jsonl');
          writeFileSync(staged, altBytes, { mode: 0o600 });
          renameSync(staged, f);
        },
      },
    });
    mem.append(SITE, [pageFact(mem.keyId, 1)]);
    const file = mustExist(siteFileOf(home));
    replace = true;
    throwsCode(() => mem.append(SITE, [pageFact(mem.keyId, 2)]), 'STORE_CHANGED', [file]);
    assert.ok(readFileSync(file).equals(altBytes), 'the replacing file is what is on disk, with nothing added');
    assert.deepEqual(leftovers(home), [], 'no tmp file left and the lock released');
  });
});

// =====================================================================================================================
// m3: compaction drops what no key can match any more and history older than maxHistoryMs, atomically.
describe('m3 compaction', () => {
  /** A home with 3 clear and 3 hashed facts, then a new device key: the hashed ones are other-key rows. */
  function keyChanged(now = () => T0) {
    const home = freshHome();
    const mem = openOn(home, { now });
    const sub = mem.subkeyFor(SITE);
    const h = (t) => hashText(sub, 'text', t);
    const clear = [
      mk('page', ['example.com', 'https://example.com/tickets'], mem.keyId),
      mk('form', ['https://example.com/tickets/new', 'f1'], mem.keyId),
      mk('component_text', ['c1', 'Save'], mem.keyId),
    ];
    const hashed = [
      mk('struct_fp', ['https://example.com/tickets', h('fp')], mem.keyId),
      mk('option_hash', ['c3', h('Urgent')], mem.keyId),
      mk('component', ['https://example.com/tickets', 'c1', 'button', h('Save')], mem.keyId),
    ];
    mem.append(SITE, [...clear, ...hashed]);
    const keyFile = mustExist(keyFileOf(home));
    writeFileSync(keyFile, randomBytes(32));
    chmodSync(keyFile, 0o600);
    const mem2 = openOn(home, { now });
    assert.notEqual(mem2.keyId, mem.keyId);
    return { home, oldKid: mem.keyId, mem2, clear, hashed, file: mustExist(siteFileOf(home)) };
  }

  test('other-key hashed rows are gone after compact; clear facts all stay; droppedOtherKey exact; file verifies', () => {
    const { home, oldKid, mem2, clear, file } = keyChanged();
    const bytesBefore = readFileSync(file).length;
    const compact = compactOf(mem2);
    const r = compact(SITE);
    const after = readFileSync(file);
    assert.equal(r?.file, file);
    assert.equal(r?.digest, sha256(after), 'digest = sha256 of the new bytes');
    assert.equal(r?.droppedOtherKey, 3);
    assert.equal(r?.droppedOld, 0);
    assert.equal(r?.kept, 3);
    assert.equal(r?.retained, 0);
    assert.equal(r?.bytesBefore, bytesBefore);
    assert.equal(r?.bytesAfter, after.length);
    assert.ok(after.length < bytesBefore);
    const lines = verifyChain(after, 'compacted');
    assert.equal(lines[0].prev, ZERO64, 'a new chain from seq 1');
    assert.ok(lines.every((o) => o.kid !== oldKid), 'no line made under the old key is left');
    assert.deepEqual(lines.map(lineFactKey).sort(), clear.map(factKey).sort());
    const l = mem2.load(SITE);
    assert.deepEqual(l.problems, []);
    assert.equal(l.dropped, 0);
    assert.deepEqual(l.facts.map(factKey).sort(), clear.map(factKey).sort());
    assert.deepEqual(leftovers(home), []);
  });

  /** Live hashed (current key) + clear facts, one retired 100 days before now, one 10 days before now. */
  function withHistory() {
    const NOW = T0 + 200 * DAY; // the wall clock is far from this, so a store reading Date.now() would judge ages wrongly
    const home = freshHome();
    const mem = openOn(home, { now: () => NOW });
    const sub = mem.subkeyFor(SITE);
    const liveClear = pageFact(mem.keyId, 1);
    const liveHashed = mk('struct_fp', ['https://example.com/tickets', hashText(sub, 'text', 'fp')], mem.keyId);
    const old = pageFact(mem.keyId, 2);
    const recent = pageFact(mem.keyId, 3);
    mem.append(SITE, [liveClear, liveHashed, old, recent]);
    mem.retire(SITE, factKey(old), NOW - 100 * DAY);
    mem.retire(SITE, factKey(recent), NOW - 10 * DAY);
    return { NOW, home, mem, liveClear, liveHashed, old, recent, file: mustExist(siteFileOf(home)) };
  }

  test('old retired history (100 days) is dropped; recent (10 days) is kept with its retire line; uses the injected now', () => {
    const { NOW, mem, liveClear, liveHashed, old, recent, file } = withHistory();
    const compact = compactOf(mem);
    const r = compact(SITE);
    assert.equal(r?.kept, 2, 'live clear + live hashed under the current key');
    assert.equal(r?.retained, 1);
    assert.equal(r?.droppedOld, 1);
    assert.equal(r?.droppedOtherKey, 0);
    const after = readFileSync(file);
    assert.equal(r?.digest, sha256(after));
    const lines = verifyChain(after, 'compacted');
    assert.equal(lines.length, 4, '2 live asserts + the recent assert and its retire line');
    const asserted = lines.filter((o) => o.op === 'assert').map(lineFactKey).sort();
    assert.deepEqual(asserted, [liveClear, liveHashed, recent].map(factKey).sort());
    const retires = lines.filter((o) => o.op === 'retire');
    assert.equal(retires.length, 1);
    assert.equal(retires[0].key, factKey(recent));
    assert.equal(retires[0].validTo, NOW - 10 * DAY);
    const at = (k) => lines.findIndex((o) => o.op === 'assert' && lineFactKey(o) === k);
    assert.ok(at(factKey(recent)) < lines.indexOf(retires[0]), 'the retire line follows its assert');
    assert.ok(!after.toString('utf8').includes(`"${old.args[1]}"`), 'nothing of the old retired fact is left');

    const hist = mem.load(SITE, { history: true });
    assert.deepEqual(hist.problems, []);
    assert.equal(hist.dropped, 0);
    const kept = hist.facts.find((f) => factKey(f) === factKey(recent));
    assert.ok(kept, 'the kept pair shows in history');
    assert.equal(kept.validTo, NOW - 10 * DAY);
    assert.ok(!hist.facts.some((f) => factKey(f) === factKey(old)));
    assert.deepEqual(mem.load(SITE).facts.map(factKey).sort(), [liveClear, liveHashed].map(factKey).sort());
  });

  test('maxHistoryMs is honoured: 5 days drops the 10-day-old pair too', () => {
    const { mem, file } = withHistory();
    const compact = compactOf(mem);
    const r = compact(SITE, { maxHistoryMs: 5 * DAY });
    assert.equal(r?.retained, 0);
    assert.equal(r?.droppedOld, 2);
    assert.equal(r?.kept, 2);
    const lines = verifyChain(readFileSync(file));
    assert.equal(lines.length, 2);
    assert.ok(lines.every((o) => o.op === 'assert'));
  });

  test('compacting an already-compact file changes nothing; the chain stays valid; kept equal', () => {
    const { mem, file } = withHistory();
    const compact = compactOf(mem);
    const r1 = compact(SITE);
    const b1 = readFileSync(file);
    const r2 = compact(SITE);
    const b2 = readFileSync(file);
    assert.ok(b2.equals(b1), 'the bytes are the same');
    verifyChain(b2);
    assert.equal(r2?.kept, r1?.kept);
    assert.equal(r2?.retained, r1?.retained);
    assert.equal(r2?.droppedOld, 0);
    assert.equal(r2?.droppedOtherKey, 0);
    assert.equal(r2?.digest, sha256(b2));
    assert.equal(r2?.bytesBefore, b1.length);
    assert.equal(r2?.bytesAfter, b2.length);
  });

  test('compact under a live foreign lock -> STORE_LOCKED naming the lock; file and lock untouched', () => {
    const { home, file } = keyChanged();
    const compact = compactOf(openOn(home, { lockTimeoutMs: 200 }));
    const before = readFileSync(file);
    const lock = writeLock(home, { pid: process.pid, at: Date.now() });
    const lockBytes = readFileSync(lock);
    throwsCode(() => compact(SITE), 'STORE_LOCKED', [lock]);
    assert.ok(readFileSync(file).equals(before));
    assert.ok(readFileSync(lock).equals(lockBytes));
  });

  test('automatic: the first append after a key change compacts first (old-key rows gone, the new fact in)', () => {
    const { mem2, oldKid, clear, file } = keyChanged();
    const sub = mem2.subkeyFor(SITE);
    const fresh = mk('option_hash', ['c4', hashText(sub, 'text', 'High')], mem2.keyId);
    const r = mem2.append(SITE, [fresh]);
    assert.equal(r.appended, 1);
    const after = readFileSync(file);
    assert.equal(r.digest, sha256(after));
    const lines = verifyChain(after);
    assert.ok(lines.every((o) => o.kid !== oldKid), 'the old-key hashed rows are not in the file afterwards');
    assert.deepEqual(lines.map(lineFactKey).sort(), [...clear, fresh].map(factKey).sort());
    const l = mem2.load(SITE);
    assert.deepEqual(l.problems, []);
    assert.equal(l.dropped, 0);
    assert.equal(l.facts.length, 4);
  });
});

// STORE_CHANGED on the whole-file write path (a site's first bytes, a compaction, a purge): the hook runs after the
// temp file is written and before the rename; a file that appeared or changed meanwhile is not replaced. Sabotage map:
// the identity check in the whole-file write removed.
describe('m4 STORE_CHANGED on the whole-file write', () => {
  test('first write of a site: the hook creates the file -> STORE_CHANGED naming the file; the hook\'s file stays; no temp', () => {
    const alt = otherSiteBytes();
    const home = freshHome();
    let calls = 0;
    const mem = openOn(home, {
      hooks: { beforeRename(f) { calls += 1; writeFileSync(f, alt, { mode: 0o600 }); } },
    });
    const file = siteFileOf(home);
    assert.equal(existsSync(file), false, 'precondition: the site has no file yet');
    throwsCode(() => mem.append(SITE, [pageFact(mem.keyId, 1)]), 'STORE_CHANGED', [file]);
    assert.equal(calls, 1, 'the hook ran once');
    assert.ok(readExisting(file).equals(alt), 'the file the hook made is what is on disk');
    assert.deepEqual(leftovers(home), [], 'no temp file left and the lock released');
  });

  test('compaction: the hook replaces the file -> STORE_CHANGED naming the file; the replacement stays; no temp', () => {
    const alt = otherSiteBytes();
    const NOW = T0 + 200 * DAY;
    const home = freshHome();
    const h = replacingHook(home, alt);
    const mem = openOn(home, { now: () => NOW, hooks: { beforeRename: h.hook } });
    const old = pageFact(mem.keyId, 2);
    mem.append(SITE, [pageFact(mem.keyId, 1), old]);
    mem.retire(SITE, factKey(old), NOW - 100 * DAY); // old history: compaction has something to drop, so it rewrites
    const file = mustExist(siteFileOf(home));
    h.armed = true;
    throwsCode(() => compactOf(mem)(SITE), 'STORE_CHANGED', [file]);
    assert.equal(h.calls, 1);
    assert.ok(readFileSync(file).equals(alt), 'the replacing file is what is on disk');
    assert.deepEqual(leftovers(home), []);
  });

  test('purge: the hook replaces the file -> STORE_CHANGED naming the file; the replacement stays; no temp', () => {
    const alt = otherSiteBytes();
    const home = freshHome();
    const h = replacingHook(home, alt);
    const mem = openOn(home, { hooks: { beforeRename: h.hook } });
    const gone = mk('component_text', ['c1', 'Ylvaq Purgemark'], mem.keyId);
    mem.append(SITE, [pageFact(mem.keyId, 1), gone]);
    const file = mustExist(siteFileOf(home));
    const purge = purgeOf(mem);
    h.armed = true;
    throwsCode(() => purge(SITE, [factKey(gone)]), 'STORE_CHANGED', [file]);
    assert.equal(h.calls, 1);
    assert.ok(readFileSync(file).equals(alt), 'the replacing file is what is on disk');
    assert.deepEqual(leftovers(home), []);
  });
});

// A clear fact shown to be data must not stay readable as 90 days of history: purge removes each live key's assert
// line, and every earlier assert and retire line of that key, by a rewrite under the lock (temp, rename, new chain
// from seq 1). A key that is not live is ignored. Returns {digest, file, purged} with purged = the number of keys
// purged and digest = sha256 of the new bytes. Sabotage map: purge as a retire line (bytes still there), no lock,
// history of the key kept, chain not rebuilt.
describe('M2 store.purge', () => {
  const CANARY = 'Ylvaq Purgemark';

  function seeded(extra = {}) {
    const home = freshHome();
    const mem = openOn(home, extra);
    const keep1 = pageFact(mem.keyId, 1);
    const gone = mk('component_text', ['c1', CANARY], mem.keyId);
    const keep2 = mk('component', ['https://example.com/p1', 'c1', 'button', hashText(mem.subkeyFor(SITE), 'text', CANARY)], mem.keyId);
    const first = mem.append(SITE, [keep1, gone, keep2]);
    return { home, mem, keep1, gone, keep2, first, file: mustExist(siteFileOf(home)) };
  }

  test('a live key is purged: its bytes are gone, the other facts are untouched, the new chain verifies, digest right', () => {
    const { home, mem, keep1, gone, keep2, file } = seeded();
    const purge = purgeOf(mem);
    const before = mem.load(SITE).facts;
    const r = purge(SITE, [factKey(gone)]);
    const after = readFileSync(file);
    assert.equal(r?.file, file);
    assert.equal(r?.purged, 1);
    assert.equal(r?.digest, sha256(after), 'digest = sha256 of the new bytes');
    assert.ok(!after.toString('utf8').includes(CANARY), 'no byte of the purged fact is left');
    const lines = verifyChain(after, 'purged');
    assert.equal(lines.length, 2, 'the two other facts, as a new chain from seq 1');
    const l = mem.load(SITE);
    assert.deepEqual(l.facts.map(factKey).sort(), [keep1, keep2].map(factKey).sort());
    for (const f of l.facts) assert.deepEqual(f, before.find((b) => factKey(b) === factKey(f)), 'another fact is unchanged');
    assert.ok(!JSON.stringify(mem.load(SITE, { history: true }).facts).includes(CANARY), 'not readable with history either');
    assert.deepEqual(leftovers(home), []);
    // The store goes on: an append after the purge chains on, and a cold store loads the file.
    const a = mem.append(SITE, [pageFact(mem.keyId, 9)]);
    assert.equal(a.digest, sha256(readFileSync(file)));
    verifyChain(readFileSync(file), 'after purge + append');
    assert.equal(openOn(home).load(SITE).facts.length, 3);
  });

  test('the history of a purged key goes too: its earlier assert and retire lines are removed', () => {
    const home = freshHome();
    const mem = openOn(home);
    const purge = purgeOf(mem);
    const keep = pageFact(mem.keyId, 1);
    const gone = mk('component_text', ['c2', CANARY], mem.keyId);
    mem.append(SITE, [keep, gone]);
    mem.retire(SITE, factKey(gone), T0 + 5);
    mem.append(SITE, [mk('component_text', ['c2', CANARY], mem.keyId, { validFrom: T0 + 10 })]); // live again
    const file = mustExist(siteFileOf(home));
    const r = purge(SITE, [factKey(gone)]);
    const after = readFileSync(file);
    assert.equal(r?.purged, 1);
    assert.equal(r?.digest, sha256(after));
    assert.ok(!after.toString('utf8').includes(CANARY), 'neither the live line nor its history is left');
    const lines = verifyChain(after, 'purged');
    assert.deepEqual(lines.map((o) => o.op), ['assert']);
    const hist = mem.load(SITE, { history: true }).facts;
    assert.deepEqual(hist.map(factKey), [factKey(keep)]);
  });

  test('a retired-only key IS purged (m12: its assert and retire lines go); a key in no line is ignored: purged 0, no rewrite', () => {
    const home = freshHome();
    const mem = openOn(home);
    const purge = purgeOf(mem);
    const a = pageFact(mem.keyId, 1);
    const b = pageFact(mem.keyId, 2);
    mem.append(SITE, [a, b]);
    mem.retire(SITE, factKey(b), T0 + 1);
    const file = mustExist(siteFileOf(home));
    // A key that appears in no line: ignored, nothing rewritten (same inode, same bytes).
    const bytes = readFileSync(file);
    const ino = statSync(file).ino;
    const none = purge(SITE, [factKey(pageFact(mem.keyId, 999))]);
    assert.equal(none?.purged, 0);
    assert.equal(none?.file, file);
    assert.equal(none?.digest, sha256(bytes));
    assert.ok(readFileSync(file).equals(bytes), 'the file is unchanged');
    assert.equal(statSync(file).ino, ino, 'no rewrite');
    // A retired-only key: its history holds the same text, so both its lines are removed.
    const r = purge(SITE, [factKey(b), factKey(pageFact(mem.keyId, 999))]);
    const after = readFileSync(file);
    assert.equal(r?.purged, 1);
    assert.equal(r?.file, file);
    assert.equal(r?.digest, sha256(after));
    const lines = verifyChain(after, 'purged');
    assert.deepEqual(lines.map((o) => o.op), ['assert'], 'the assert and retire lines of the retired key are gone');
    assert.deepEqual(lines.map(lineFactKey), [factKey(a)]);
    assert.deepEqual(mem.load(SITE, { history: true }).facts.map(factKey), [factKey(a)]);
  });

  test('purge under a live foreign lock -> STORE_LOCKED naming the lock; file and lock untouched', () => {
    const { home, gone, file } = seeded();
    const purge = purgeOf(openOn(home, { lockTimeoutMs: 200 }));
    const before = readFileSync(file);
    const lock = writeLock(home, { pid: process.pid, at: Date.now() });
    const lockBytes = readFileSync(lock);
    throwsCode(() => purge(SITE, [factKey(gone)]), 'STORE_LOCKED', [lock]);
    assert.ok(readFileSync(file).equals(before), 'nothing was purged');
    assert.ok(readFileSync(lock).equals(lockBytes));
  });

  test('with a signedDigest getter the rules hold: a matching file is purged; a file that does not match is refused', () => {
    let signed;
    const { mem, gone, keep1, first, file } = seeded({ signedDigest: () => signed });
    const purge = purgeOf(mem);
    signed = first.digest;
    const r = purge(SITE, [factKey(gone)]);
    assert.equal(r?.digest, sha256(readFileSync(file)));
    signed = r?.digest;
    assert.equal(mem.load(SITE).facts.length, 2, 'the purged file loads under its new signed digest');
    const before = readFileSync(file);
    signed = ZERO64;
    throwsCode(() => purge(SITE, [factKey(keep1)]), 'STORE_DIGEST_MISMATCH', [file]);
    assert.ok(readFileSync(file).equals(before), 'a file that does not match its signed digest is not rewritten');
  });
});

// The page reader's commit works out WHAT to purge from the tally's pending list; the store decides WHICH facts match
// under its own lock, so a fact with the same text that another writer appended after the reader looked can still not
// survive. The predicate runs over the live facts inside the lock; a fact for which it returns true is purged exactly
// like store.purge (its live line and every earlier line of that key). Returns {digest, file, purged}. Nothing
// matches: no rewrite (same inode, same bytes). Sabotage map: predicate run outside the lock (load first), history of
// a matching key kept, rewrite on purged 0.
describe('M2b store.purgeMatching', () => {
  const CANARY = 'Ylvaq Purgemark';
  const isCanary = (f) => f?.kind === 'component_text' && f?.args?.[1] === CANARY;

  function seeded(extra = {}) {
    const home = freshHome();
    const mem = openOn(home, extra);
    const keep1 = pageFact(mem.keyId, 1);
    const gone = mk('component_text', ['c1', CANARY], mem.keyId);
    const keep2 = mk('component', ['https://example.com/p1', 'c1', 'button', hashText(mem.subkeyFor(SITE), 'text', CANARY)], mem.keyId);
    mem.append(SITE, [keep1, gone, keep2]);
    return { home, mem, keep1, gone, keep2, file: mustExist(siteFileOf(home)) };
  }

  test('predicate true for one live fact: purged 1, its bytes gone, others untouched, chain new and valid, digest right', () => {
    const { home, mem, keep1, keep2, file } = seeded();
    const pm = purgeMatchingOf(mem);
    const r = pm(SITE, isCanary);
    const after = readFileSync(file);
    assert.equal(r?.file, file);
    assert.equal(r?.purged, 1);
    assert.equal(r?.digest, sha256(after), 'digest = sha256 of the new bytes');
    assert.ok(!after.toString('utf8').includes(CANARY), 'no byte of the matching fact is left');
    const lines = verifyChain(after, 'purgeMatching');
    assert.equal(lines[0].prev, ZERO64, 'a new chain from seq 1');
    assert.deepEqual(lines.map(lineFactKey).sort(), [keep1, keep2].map(factKey).sort());
    assert.ok(!JSON.stringify(mem.load(SITE, { history: true }).facts).includes(CANARY), 'not readable with history');
    assert.deepEqual(leftovers(home), []);
    assert.equal(openOn(home).load(SITE).facts.length, 2, 'a cold store loads the purged file');
  });

  test('predicate false for every fact: purged 0, no rewrite (same inode, same bytes), digest of the file', () => {
    const { mem, file } = seeded();
    const pm = purgeMatchingOf(mem);
    const bytes = readFileSync(file);
    const ino = statSync(file).ino;
    let calls = 0;
    const r = pm(SITE, () => { calls += 1; return false; });
    assert.equal(calls, 3, 'the predicate saw each of the 3 live facts');
    assert.equal(r?.purged, 0);
    assert.equal(r?.digest, sha256(bytes));
    assert.ok(readFileSync(file).equals(bytes), 'the file is unchanged');
    assert.equal(statSync(file).ino, ino, 'no rewrite');
  });

  test('the predicate runs over live AND retired facts (m12) with {live, validTo}, inside the lock', () => {
    const { home, mem, gone, keep1 } = seeded();
    const pm = purgeMatchingOf(mem);
    mem.retire(SITE, factKey(gone), T0 + 1);
    const seen = [];
    pm(SITE, (f, info) => {
      seen.push({ key: factKey(f), live: info?.live, validTo: info?.validTo, locked: existsSync(lockFileOf(home)) });
      return false;
    });
    assert.equal(seen.length, 3, 'the retired fact is offered too: its history holds the same text');
    const retired = seen.find((s) => s.key === factKey(gone));
    assert.ok(retired, 'the retired fact is offered to the predicate');
    assert.equal(retired.live, false);
    assert.equal(typeof retired.validTo, 'number');
    assert.equal(retired.validTo, T0 + 1);
    const live = seen.find((s) => s.key === factKey(keep1));
    assert.equal(live?.live, true);
    assert.ok(seen.every((s) => s.locked), 'every call of the predicate is made while the site lock is held');
  });

  test('the history of a matching key goes too: its earlier assert and retire lines are removed', () => {
    const home = freshHome();
    const mem = openOn(home);
    const pm = purgeMatchingOf(mem);
    const keep = pageFact(mem.keyId, 1);
    const gone = mk('component_text', ['c2', CANARY], mem.keyId);
    mem.append(SITE, [keep, gone]);
    mem.retire(SITE, factKey(gone), T0 + 5);
    mem.append(SITE, [mk('component_text', ['c2', CANARY], mem.keyId, { validFrom: T0 + 10 })]); // live again
    const file = mustExist(siteFileOf(home));
    const r = pm(SITE, isCanary);
    const after = readFileSync(file);
    assert.equal(r?.purged, 1);
    assert.equal(r?.digest, sha256(after));
    assert.ok(!after.toString('utf8').includes(CANARY), 'neither the live line nor its history is left');
    assert.deepEqual(verifyChain(after).map((o) => o.op), ['assert']);
    assert.deepEqual(mem.load(SITE, { history: true }).facts.map(factKey), [factKey(keep)]);
  });

  test('a fact appended by another store object after this store last read is still matched (decided under the lock)', () => {
    const { home, mem, file } = seeded();
    const pm = purgeMatchingOf(mem);
    mem.load(SITE); // this store has looked at the file
    const other = openOn(home);
    other.append(SITE, [mk('component_text', ['c9', CANARY], other.keyId)]);
    const r = pm(SITE, isCanary);
    assert.equal(r?.purged, 2, 'both live facts with the text, the one another writer added included');
    assert.ok(!readFileSync(file, 'utf8').includes(CANARY));
    verifyChain(readFileSync(file));
  });

  test('under a live foreign lock -> STORE_LOCKED naming the lock; the predicate is not run; file and lock untouched', () => {
    const { home, file } = seeded();
    const pm = purgeMatchingOf(openOn(home, { lockTimeoutMs: 50 }));
    const before = readFileSync(file);
    const lock = writeLock(home, { pid: process.pid, at: Date.now() });
    const lockBytes = readFileSync(lock);
    let calls = 0;
    throwsCode(() => pm(SITE, (f) => { calls += 1; return isCanary(f); }), 'STORE_LOCKED', [lock]);
    assert.equal(calls, 0, 'nothing is decided without the lock');
    assert.ok(readFileSync(file).equals(before), 'nothing was purged');
    assert.ok(readFileSync(lock).equals(lockBytes));
  });

  test('a hook that replaces the file before the rename -> STORE_CHANGED; the replacement stays; no temp', () => {
    const alt = otherSiteBytes();
    const home = freshHome();
    const h = replacingHook(home, alt);
    const mem = openOn(home, { hooks: { beforeRename: h.hook } });
    mem.append(SITE, [pageFact(mem.keyId, 1), mk('component_text', ['c1', CANARY], mem.keyId)]);
    const file = mustExist(siteFileOf(home));
    const pm = purgeMatchingOf(mem);
    h.armed = true;
    throwsCode(() => pm(SITE, isCanary), 'STORE_CHANGED', [file]);
    assert.equal(h.calls, 1);
    assert.ok(readFileSync(file).equals(alt));
    assert.deepEqual(leftovers(home), []);
  });

  test('a site with no file: purged 0, nothing created', () => {
    const home = freshHome();
    const mem = openOn(home);
    const pm = purgeMatchingOf(mem);
    const r = pm(SITE, () => true);
    assert.equal(r?.purged, 0);
    assert.equal(existsSync(siteFileOf(home)), false);
  });

  test('a predicate that is not a function is refused BAD_PURGE', () => {
    const { mem } = seeded();
    const pm = purgeMatchingOf(mem);
    throwsCode(() => pm(SITE, 'component_text'), 'BAD_PURGE');
  });

  test('switch off: purgeMatching is a no-op returning {mode: "off"}', () => {
    const home = freshHome();
    const mem = openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'off' }, exec: okExec(), now: () => T0 });
    assert.equal(typeof mem?.purgeMatching, 'function', 'the off store has purgeMatching too');
    assert.deepEqual(mem.purgeMatching(SITE, () => true), { mode: 'off' });
    assert.equal(existsSync(sitesDir(home)), false, 'nothing created under home');
  });
});

// =====================================================================================================================
// m7: every call checks the workspace folder itself: never a link, always a folder, never open to group or others.
describe('m7 workspace folder checked on every call', () => {
  const someFact = (keyId) => pageFact(keyId, 1);
  const OPS = {
    load: (mem) => mem.load(SITE),
    append: (mem) => mem.append(SITE, [someFact(mem.keyId)]),
    retire: (mem) => mem.retire(SITE, factKey(someFact(mem.keyId)), T0 + 1),
    compact: (mem) => compactOf(mem)(SITE),
    forget: (mem) => mem.forget(SITE),
    purge: (mem) => purgeOf(mem)(SITE, [factKey(someFact(mem.keyId))]),
    purgeMatching: (mem) => purgeMatchingOf(mem)(SITE, () => true),
  };

  for (const [op, run] of Object.entries(OPS)) {
    test(`${op}: the workspace folder is a symlink -> STORE_UNSAFE naming the folder; the link target stays empty`, () => {
      const home = freshHome();
      const mem = openOn(home);
      mustExist(sitesDir(home));
      const target = mkdtempSync(join(tmpdir(), 'a55-s1b-target-'));
      chmodSync(target, 0o700);
      symlinkSync(target, wsDirOf(home));
      throwsCode(() => run(mem), 'STORE_UNSAFE', [wsDirOf(home)]);
      assert.deepEqual(readdirSync(target), [], 'nothing was written through the link');
    });

    test(`${op}: the workspace folder is a plain file -> STORE_UNSAFE naming the folder`, () => {
      const home = freshHome();
      const mem = openOn(home);
      mustExist(sitesDir(home));
      writeFileSync(wsDirOf(home), 'not a folder', { mode: 0o600 });
      throwsCode(() => run(mem), 'STORE_UNSAFE', [wsDirOf(home)]);
      assert.equal(readFileSync(wsDirOf(home), 'utf8'), 'not a folder');
    });

    test(`${op}: the workspace folder has a group bit (0750) -> STORE_UNSAFE naming the folder; site file untouched`, () => {
      const home = freshHome();
      const mem = openOn(home);
      mem.append(SITE, [someFact(mem.keyId)]);
      const file = mustExist(siteFileOf(home));
      const before = readFileSync(file);
      chmodSync(wsDirOf(home), 0o750);
      throwsCode(() => run(mem), 'STORE_UNSAFE', [wsDirOf(home)]);
      assert.ok(existsSync(file) && readFileSync(file).equals(before), 'the site file is unchanged');
    });
  }

  test('load: an other-only bit (0701) is refused too', () => {
    const home = freshHome();
    const mem = openOn(home);
    mem.append(SITE, [someFact(mem.keyId)]);
    chmodSync(wsDirOf(home), 0o701);
    throwsCode(() => mem.load(SITE), 'STORE_UNSAFE', [wsDirOf(home)]);
  });

  test('load: a missing workspace folder is an empty site, and load creates no folder', () => {
    const home = freshHome();
    const mem = openOn(home);
    assert.equal(existsSync(wsDirOf(home)), false);
    const r = mem.load(SITE);
    assert.deepEqual(r.facts, []);
    assert.equal(r.lines, 0);
    assert.equal(existsSync(wsDirOf(home)), false, 'load made no folder');
  });
});

// =====================================================================================================================
// R2-4: tmutil isexcluded is not spawned on every open (cached per key file path, per process).
describe('R2-4 Time Machine check cached', () => {
  const EXCLUDED = (f) => ({ status: 0, stdout: `[Excluded]    ${f}\n`, stderr: '' });
  const OK = { status: 0, stdout: '', stderr: '' };
  const FAILED = { status: 1, stdout: '', stderr: 'tmutil: not permitted' };

  function tmExec(isexcluded, addexclusion) {
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, args]);
      const r = typeof isexcluded === 'function' && args?.[0] === 'isexcluded' ? isexcluded(args[1])
        : args?.[0] === 'isexcluded' ? isexcluded : addexclusion;
      if (r instanceof Error) throw r;
      return r;
    };
    // m14: the store also runs tmutil for the sites folder; these tests are about the key file, so only calls whose
    // target is a key file are counted (the folder has its own tests in site-memory-s2a-tm.test.mjs).
    const isKeyCall = (a) => typeof a?.[1] === 'string' && basename(a[1]) === '.key';
    const count = (what) => calls.filter(([, a]) => a?.[0] === what && isKeyCall(a)).length;
    const keyCalls = () => calls.filter(([, a]) => isKeyCall(a));
    return { exec, keyCalls, count };
  }
  const VIA = {
    store: (home, exec, now) => openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec, platform: 'darwin', now, allowUnsigned: true }).timeMachine,
    direct: (home, exec, now) => loadOrCreateDeviceKey({ home, exec, platform: 'darwin', now }).timeMachine,
  };

  for (const [via, open] of Object.entries(VIA)) {
    test(`${via}: the same home opened 5 times -> addexclusion once (creation), isexcluded once (said excluded, cached)`, () => {
      const home = freshHome();
      const { exec, count } = tmExec((f) => EXCLUDED(f), OK);
      for (let i = 0; i < 5; i += 1) {
        const tm = open(home, exec, () => T0 + i * 1000);
        assert.equal(tm?.excluded, true, `open ${i + 1}`);
      }
      assert.equal(count('addexclusion'), 1, 'addexclusion once, when the key was made');
      assert.equal(count('isexcluded'), 1, 'isexcluded once in this process for this key file');
    });

    test(`${via}: a failed check is cached for 60 s on the injected clock, then tried again`, () => {
      const home = freshHome();
      loadOrCreateDeviceKey({ home, exec: okExec(), platform: 'linux' }); // the key exists, nothing excluded yet
      const { exec, count } = tmExec(FAILED, FAILED);
      let now = T0;
      const clock = () => now;
      for (let i = 0; i < 5; i += 1) {
        now = T0 + i * 10_000;
        const tm = open(home, exec, clock);
        assert.equal(tm?.excluded, false, `open ${i + 1} reports the failure`);
      }
      now = T0 + 50_000;
      open(home, exec, clock);
      assert.equal(count('isexcluded'), 1, 'six opens within 60 s of the failed check -> one check');
      now = T0 + 61_000;
      const tm = open(home, exec, clock);
      assert.equal(count('isexcluded'), 2, 'after 61 s the check runs again');
      assert.equal(tm?.excluded, false);
    });
  }

  test('the cache is keyed by key file path: two homes are each checked once', () => {
    const a = freshHome();
    const b = freshHome();
    for (const h of [a, b]) loadOrCreateDeviceKey({ home: h, exec: okExec(), platform: 'linux' });
    const { exec, keyCalls, count } = tmExec((f) => EXCLUDED(f), OK);
    for (let i = 0; i < 3; i += 1) {
      for (const h of [a, b]) VIA.store(h, exec, () => T0);
    }
    assert.equal(count('isexcluded'), 2);
    assert.deepEqual(
      keyCalls().filter(([, x]) => x?.[0] === 'isexcluded').map(([, x]) => x[1]).sort(),
      [keyFileOf(a), keyFileOf(b)].sort(),
    );
    assert.equal(count('addexclusion'), 0);
  });
});
