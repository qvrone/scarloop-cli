// carried row m16 (tests first): store.purgeMatching on a WARM in-process index costs no file read when nothing
// matches. The page reader's commit calls purgeMatching on every commit that has a pending item, and almost always
// nothing on disk matches it; reading the whole site file each time would make every visit pay for the whole site. The
// behaviour pinned here:
//   - warm (this store object just appended or loaded the site): the predicate runs over the index's live AND retired
//     facts in memory; no match -> hooks.onRead is called 0 times and the file's inode, size and bytes are unchanged;
//   - cold (a new store object): one read builds the index, later calls read nothing;
//   - a match: the rewrite happens as today (at most one read), with the same result and file;
//   - the identity check still protects: a fact another store object appended since the index was made is seen
//     (the index is rebuilt with one read);
//   - the page reader's commit with a pending item that matches nothing, on a warm store, reads nothing.
// Every test uses a fresh temp home under os.tmpdir(); the real ~/.scarloop is never touched. Zero model, zero network.
// Calls to methods are guarded (typeof checks), so a missing method fails an assertion, never a TypeError.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPageReader, factKey, hashText, makeFact, openSiteMemory } from '../src/site-memory/index.mjs';

const T0 = 1_764_000_000_000;
const WS = 'ws1';
const SITE = 'example.com';
const BUILDER = Object.freeze({ name: 'test-builder', version: '1' });
const CANARY = 'Ylvaq Purgemark';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const hex64 = () => randomBytes(32).toString('hex');

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55-s2b-pc-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const siteFileOf = (home) => join(home, 'data', 'sites', WS, SITE + '.jsonl');
function mustExist(p) { assert.ok(existsSync(p), `expected ${p} to exist`); return p; }

const okExec = () => ({ status: 0, stderr: '' });
/** An unsigned store (tests only) whose every site-file read is counted. */
function openCounted(home, extra = {}) {
  const reads = [];
  const mem = openSiteMemory({
    home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec: okExec, now: () => T0, allowUnsigned: true,
    hooks: { onRead: (n) => reads.push(n) }, ...extra,
  });
  return { mem, reads };
}

function mk(kind, args, keyId, over = {}) {
  return makeFact({
    kind, args, src: 'run', builder: BUILDER, runId: 'run-1', auditSeq: 7, validFrom: T0, evidence: hex64(), keyId, ...over,
  });
}
const pageFact = (keyId, i) => mk('page', ['example.com', `https://example.com/p${i.toString(36)}`], keyId);
const isCanary = (f) => f?.kind === 'component_text' && f?.args?.[1] === CANARY;

function purgeMatchingOf(mem) {
  assert.equal(typeof mem?.purgeMatching, 'function', 'store.purgeMatching(site, predicate) must exist');
  return (site, pred) => mem.purgeMatching(site, pred);
}

/** The file as it is: inode, size, mtime and bytes, to show nothing was rewritten. */
function snap(file) {
  const st = statSync(file);
  return { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, bytes: readFileSync(file) };
}
function assertUnchanged(file, before, label) {
  const now = snap(file);
  assert.equal(now.ino, before.ino, `${label}: same inode (no rewrite)`);
  assert.equal(now.size, before.size, `${label}: same size`);
  assert.ok(now.bytes.equals(before.bytes), `${label}: same bytes`);
  assert.equal(now.mtimeMs, before.mtimeMs, `${label}: not written`);
}

/** Two live facts, one retired fact (its history still on disk), one canary component_text kept live. */
function seed(mem, { withCanary = false } = {}) {
  const live1 = pageFact(mem.keyId, 1);
  const live2 = mk('component', ['https://example.com/p1', 'c1', 'button', hashText(mem.subkeyFor(SITE), 'text', 'Save')], mem.keyId);
  const old = pageFact(mem.keyId, 2);
  const facts = [live1, live2, old];
  const canary = mk('component_text', ['c1', CANARY], mem.keyId);
  if (withCanary) facts.push(canary);
  mem.append(SITE, facts);
  mem.retire(SITE, factKey(old), T0 + 5);
  return { live1, live2, old, canary };
}

describe('m16 purgeMatching on a warm index reads nothing when nothing matches', () => {
  test('warm after append: no match -> 0 reads, file unchanged, digest of the file, predicate saw live AND retired facts', () => {
    const home = freshHome();
    const { mem, reads } = openCounted(home);
    const { live1, live2, old } = seed(mem);
    const file = mustExist(siteFileOf(home));
    const before = snap(file);
    reads.length = 0;

    const seen = [];
    const r = purgeMatchingOf(mem)(SITE, (f, info) => {
      seen.push({ key: factKey(f), live: info?.live, validTo: info?.validTo });
      return false;
    });
    assert.deepEqual(reads, [], 'a warm index answers a purge that matches nothing without reading the site file');
    assert.equal(r?.purged, 0);
    assert.equal(r?.file, file);
    assert.equal(r?.digest, sha256(before.bytes), 'the digest is still the sha256 of the whole file');
    assertUnchanged(file, before, 'no match');

    assert.equal(seen.length, 3, 'the predicate is offered every fact, live and retired');
    const by = new Map(seen.map((s) => [s.key, s]));
    assert.deepEqual(by.get(factKey(live1)), { key: factKey(live1), live: true, validTo: null });
    assert.deepEqual(by.get(factKey(live2)), { key: factKey(live2), live: true, validTo: null });
    assert.deepEqual(by.get(factKey(old)), { key: factKey(old), live: false, validTo: T0 + 5 }, 'the retired fact with its validTo');
  });

  test('the predicate gets whole fact copies from memory: kind and args as stored (so a text match is still possible)', () => {
    const home = freshHome();
    const { mem, reads } = openCounted(home);
    const { canary } = seed(mem, { withCanary: true });
    reads.length = 0;
    let found = null;
    purgeMatchingOf(mem)(SITE, (f) => { if (isCanary(f)) found = f; return false; });
    assert.deepEqual(reads, [], 'no read');
    assert.ok(found, 'the canary text fact is offered from the warm index');
    assert.equal(found.kind, canary.kind);
    assert.deepEqual(found.args, canary.args);
    assert.equal(factKey(found), factKey(canary));
  });

  test('repeated no-match calls on a warm store: still 0 reads, file never rewritten', () => {
    const home = freshHome();
    const { mem, reads } = openCounted(home);
    seed(mem);
    const file = mustExist(siteFileOf(home));
    const before = snap(file);
    reads.length = 0;
    const pm = purgeMatchingOf(mem);
    for (let i = 0; i < 5; i += 1) assert.equal(pm(SITE, () => false)?.purged, 0, `call ${i + 1}`);
    assert.deepEqual(reads, [], 'five warm purges, no read');
    assertUnchanged(file, before, 'five no-match purges');
  });

  test('warm after load: the load\'s one read builds the index; the purge after it reads nothing', () => {
    const home = freshHome();
    const writer = openCounted(home).mem;
    seed(writer);
    const file = mustExist(siteFileOf(home));
    const before = snap(file);
    const { mem, reads } = openCounted(home);
    assert.equal(mem.load(SITE).facts.length, 2);
    assert.deepEqual(reads, [before.size], 'load reads the file once');
    const r = purgeMatchingOf(mem)(SITE, () => false);
    assert.equal(r?.purged, 0);
    assert.deepEqual(reads, [before.size], 'the purge after a load reads nothing more');
    assertUnchanged(file, before, 'after load');
  });

  test('cold store: the first no-match purge reads the file exactly once; later calls read nothing', () => {
    const home = freshHome();
    seed(openCounted(home).mem);
    const file = mustExist(siteFileOf(home));
    const before = snap(file);
    const { mem, reads } = openCounted(home);
    const pm = purgeMatchingOf(mem);
    let calls = 0;
    const r1 = pm(SITE, () => { calls += 1; return false; });
    assert.equal(r1?.purged, 0);
    assert.equal(calls, 3, 'live and retired facts offered');
    assert.deepEqual(reads, [before.size], 'one whole read builds the index, no second read for the predicate');
    const r2 = pm(SITE, () => false);
    assert.equal(r2?.purged, 0);
    assert.equal(r2?.digest, sha256(before.bytes));
    assert.deepEqual(reads, [before.size], 'the second call is warm: no read');
    assertUnchanged(file, before, 'cold then warm');
  });

  test('a match: the rewrite happens as today (at most one read), purged 1, the text gone, the chain new, digest right', () => {
    const home = freshHome();
    const { mem, reads } = openCounted(home);
    const { live1, live2, old } = seed(mem, { withCanary: true });
    const file = mustExist(siteFileOf(home));
    const ino = statSync(file).ino;
    reads.length = 0;
    const r = purgeMatchingOf(mem)(SITE, isCanary);
    assert.ok(reads.length <= 1, `a matching purge reads the file at most once (got ${reads.length})`);
    const after = readFileSync(file);
    assert.equal(r?.purged, 1);
    assert.equal(r?.file, file);
    assert.equal(r?.digest, sha256(after), 'the digest of the new bytes');
    assert.notEqual(statSync(file).ino, ino, 'a rewrite (temp + rename)');
    assert.ok(!after.toString('utf8').includes(CANARY), 'no byte of the matching fact is left');
    const lines = after.toString('utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0].seq, 1, 'a new chain from seq 1');
    assert.equal(lines[0].prev, '0'.repeat(64));
    assert.deepEqual(mem.load(SITE).facts.map(factKey).sort(), [live1, live2].map(factKey).sort());
    assert.ok(mem.load(SITE, { history: true }).facts.some((f) => factKey(f) === factKey(old)), 'other history is kept');
    // After the rewrite the index is warm again: a no-match purge reads nothing.
    reads.length = 0;
    const before = snap(file);
    assert.equal(purgeMatchingOf(mem)(SITE, () => false)?.purged, 0);
    assert.deepEqual(reads, [], 'warm after the rewrite');
    assertUnchanged(file, before, 'after the rewrite');
  });

  test('identity check: a fact appended by another store object since the index was made is seen (one read rebuilds)', () => {
    const home = freshHome();
    const { mem, reads } = openCounted(home);
    seed(mem);
    const file = mustExist(siteFileOf(home));
    const other = openCounted(home).mem;
    const added = mk('component_text', ['c9', CANARY], other.keyId);
    assert.equal(other.append(SITE, [added]).appended, 1);
    const sizeNow = statSync(file).size;
    reads.length = 0;

    const seen = [];
    const r = purgeMatchingOf(mem)(SITE, (f) => { seen.push(factKey(f)); return false; });
    assert.equal(r?.purged, 0);
    assert.ok(seen.includes(factKey(added)), 'the fact the other writer added is offered to the predicate');
    assert.deepEqual(reads, [sizeNow], 'the out-of-date index is rebuilt with exactly one read');
    assert.equal(r?.digest, sha256(readFileSync(file)));

    // and it can be purged: the other writer's fact does not slip past
    const r2 = purgeMatchingOf(mem)(SITE, isCanary);
    assert.equal(r2?.purged, 1);
    assert.ok(!readFileSync(file, 'utf8').includes(CANARY));
  });
});

describe('m16 the page reader commit on a warm store reads nothing when its pending item matches nothing', () => {
  /** A tally holding one pending text item whose HMAC no fact on disk has. */
  function fakeTally() {
    const state = { items: [{ kind: 'text', hash: hex64() }], cleared: 0 };
    state.tally = {
      pending: () => state.items.slice(),
      clearPending: (list) => { state.cleared += list.length; state.items = []; },
    };
    return state;
  }

  test('commit with a pending item and no facts: 0 reads, purged 0, no error, the pending item cleared, file unchanged', () => {
    const home = freshHome();
    const { mem, reads } = openCounted(home);
    seed(mem, { withCanary: true });
    const file = mustExist(siteFileOf(home));
    const before = snap(file);
    const t = fakeTally();
    const reader = createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally: t.tally });
    reads.length = 0;
    const r = reader.commit(mem, SITE, { facts: [], retired: [] });
    assert.equal(r?.error, undefined, `no error (got ${r?.error})`);
    assert.equal(r?.purged, 0);
    assert.equal(r?.digest, sha256(before.bytes));
    assert.equal(t.cleared, 1, 'the pending item is cleared after the purge found nothing');
    assert.deepEqual(reads, [], 'the commit read nothing: the warm index answered the purge');
    assertUnchanged(file, before, 'commit');
  });

  test('commit that appends a fact and has a pending item matching nothing: the append and the purge read nothing', () => {
    const home = freshHome();
    const { mem, reads } = openCounted(home);
    seed(mem);
    const file = mustExist(siteFileOf(home));
    const t = fakeTally();
    const reader = createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally: t.tally });
    reads.length = 0;
    const ino = statSync(file).ino;
    const r = reader.commit(mem, SITE, { facts: [pageFact(mem.keyId, 77)], retired: [] });
    assert.equal(r?.error, undefined, `no error (got ${r?.error})`);
    assert.equal(r?.appended, 1);
    assert.equal(r?.purged, 0);
    assert.equal(r?.digest, sha256(readFileSync(file)));
    assert.equal(statSync(file).ino, ino, 'appended in place, no rewrite');
    assert.deepEqual(reads, [], 'neither the append nor the purge read the site file');
  });
});
