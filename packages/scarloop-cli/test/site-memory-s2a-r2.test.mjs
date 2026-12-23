// M2, M3 and m-d of the review. The site memory is trusted only through a signed digest, and a crash between a write
// and its signature must neither lose the file nor let a file changed by hand in. These pin the decided fixes:
//   M1  a write (append, retire, purge, purgeMatching, compact, recover, forget) that starts under the lock on a file
//       whose check says 'pending' (the file equals the unfinished intent) first calls hooks.committed(site, thatDigest),
//       and only then hooks.intent for its own write. So two unfinished writes in a row can no longer lose the site.
//   M2  in signed mode recover(site) cuts back to the LONGEST line-boundary prefix whose sha256 equals the signed digest
//       or the pending intent (walking back newline by newline; a tail without a newline is part of the first cut),
//       after verifying that prefix's chain; returns {recovered:true, truncated, digest, file}; no prefix matches:
//       STORE_DIGEST_MISMATCH with not a byte cut. Without a signedDigest getter (allowUnsigned) the old rule stays: cut
//       after the last newline only.
//   M3  recover's nothing-to-cut path runs the signature check first: a whole forged file (valid rebuilt chain, equal to
//       neither signed nor pending) is STORE_DIGEST_MISMATCH and no digest is handed out, as on load and digest().
//   m-d in signed mode a torn file (last byte not a newline, signature not matching) is STORE_TORN naming the file and
//       saying recover applies, on load, append and digest(); a whole but altered file stays STORE_DIGEST_MISMATCH.
// Helper style of site-memory-s2a-signed.test.mjs: real stores, the real createSiteLedger, fromEvents rebuilds, torn
// files made by cutting real bytes. Every test uses a fresh temp home under os.tmpdir() (the per-process temp root);
// files are a few KB at most. Zero model, zero network.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { factKey, makeFact, openSiteMemory } from '../src/site-memory/index.mjs';
import { createSiteLedger } from '../src/site-memory/site-ledger.mjs';

const T0 = 1_764_000_000_000;
const DAY = 86_400_000;
const WS = 'ws1';
const SITE = 'example.com';
const ON = { SCARLOOP_SITES: 'on' };
const BUILDER = Object.freeze({ name: 'test-builder', version: '1' });
const AUDIT_KEY = randomBytes(32);

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const EMPTY_DIGEST = sha256('');
const hex64 = () => randomBytes(32).toString('hex');
const okExec = () => () => ({ status: 0, stdout: '', stderr: '' });

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55-s2a-r2-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const siteFileOf = (home, site = SITE) => join(home, 'data', 'sites', WS, site + '.jsonl');
const fileDigest = (file) => (existsSync(file) ? sha256(readFileSync(file)) : EMPTY_DIGEST);

/** Asserts fn throws an error with this code whose message names each string in `names`. */
function throwsCode(fn, code, names = []) {
  assert.throws(fn, (e) => {
    assert.equal(e?.code, code, `expected code ${code}, got ${e?.code}: ${e?.message}`);
    for (const n of names) assert.ok(String(e.message).includes(n), `message should name ${n}: ${e.message}`);
    return true;
  });
}

/** Runs fn; a throw becomes an assertion failure naming its code (so a refusal today is red by assertion). */
function noThrow(fn, what) {
  try { return fn(); } catch (e) { assert.fail(`${what} must succeed, but threw ${e?.code ?? ''}: ${e?.message}`); }
}

/** A store method, or an assertion failure naming it (never a TypeError). */
function methodOf(obj, name, what) {
  assert.equal(typeof obj?.[name], 'function', `${name} must exist (${what})`);
  return (...a) => obj[name](...a);
}

function mk(kind, args, keyId, over = {}) {
  return makeFact({
    kind, args, src: 'run', builder: BUILDER, runId: 'run-1', auditSeq: 7, validFrom: T0, evidence: hex64(), keyId, ...over,
  });
}
const pageFact = (keyId, i) => mk('page', ['example.com', `https://example.com/p${i.toString(36)}`], keyId);
const textFact = (id, text) => mk('component_text', [id, text], undefined);

const base = (home) => ({ home, workspaceId: WS, env: ON, exec: okExec(), now: () => T0 });
const openUnsigned = (home, extra = {}) => openSiteMemory({ ...base(home), allowUnsigned: true, ...extra });
const wireOf = (ledger, arg) => {
  const w = typeof ledger?.wire === 'function' ? ledger.wire(arg) : null;
  return w !== null && typeof w === 'object' ? w : {};
};
/** A signed store wired to `ledger`; `hooks` (optional) override the ledger's own hooks. */
function openSigned(home, ledger, { hooks, ...extra } = {}) {
  const w = wireOf(ledger);
  return openSiteMemory({ ...base(home), auditKey: AUDIT_KEY, ...w, hooks: { ...(w.hooks ?? {}), ...(hooks ?? {}) }, ...extra });
}
const eventsOf = (ledger) => (typeof ledger?.events === 'function' ? ledger.events() : []);
const fromEvents = (events) => {
  assert.equal(typeof createSiteLedger.fromEvents, 'function', 'createSiteLedger.fromEvents must exist');
  return createSiteLedger.fromEvents(events);
};
const pair = (site, digest) => [{ kind: 'intent', site, digest }, { kind: 'committed', site, digest }];
const committedEv = (digest) => ({ kind: 'committed', site: SITE, digest });

/**
 * A signed store whose committed hook can be made to throw once (the audit line could not be written: the commit is
 * lost, the bytes are on disk). lost(fn) runs fn with the next commit lost and asserts it threw that loss.
 */
function storeWithLostCommit(home, ledger, extra = {}) {
  const w = wireOf(ledger);
  let lose = false;
  const mem = openSigned(home, ledger, {
    ...extra,
    hooks: {
      ...(extra.hooks ?? {}),
      committed: (s, d) => {
        if (lose) { lose = false; throw new Error('commit lost'); }
        w.hooks?.committed?.(s, d);
      },
    },
  });
  const lost = (fn) => {
    lose = true;
    assert.throws(fn, /commit lost/);
    assert.equal(lose, false, 'the committed hook was reached');
  };
  return { mem, lost };
}

/** Byte offset of the start of each line of buf (the offsets just after every newline, plus 0). */
function lineStarts(buf) {
  const out = [0];
  for (let i = buf.indexOf(0x0a); i !== -1 && i + 1 < buf.length; i = buf.indexOf(0x0a, i + 1)) out.push(i + 1);
  return out;
}

// =====================================================================================================================
// M1: a pending file is committed before the next write's intent
describe('PR84 M1: two unfinished writes in a row do not lose the site', () => {
  test('commit of append 1 lost, append 2 fails after its intent: committed(d1) comes before intent 2; the rebuilt ledger loads signed:true; a third append works', () => {
    const home = freshHome();
    const l = createSiteLedger();
    let crashBeforeByte = false;
    const { mem, lost } = storeWithLostCommit(home, l, {
      hooks: { beforeRename: () => { if (crashBeforeByte) { crashBeforeByte = false; throw new Error('crash before byte'); } } },
    });
    const file = siteFileOf(home);
    mem.append(SITE, [pageFact(mem.keyId, 0)]);
    const d0 = fileDigest(file);
    lost(() => mem.append(SITE, [pageFact(mem.keyId, 1)]));
    const d1 = fileDigest(file);
    const bytes1 = readFileSync(file);
    assert.notEqual(d1, d0, 'append 1 reached the disk');
    assert.equal(l.signedDigest(SITE), d0);
    assert.equal(l.pendingDigest(SITE), d1, 'append 1 is the unfinished intent');
    const n = eventsOf(l).length;

    crashBeforeByte = true;
    assert.throws(() => mem.append(SITE, [pageFact(mem.keyId, 2)]), /crash before byte/);
    assert.ok(readFileSync(file).equals(bytes1), 'append 2 wrote no byte');
    const after = eventsOf(l).slice(n);
    const pending2 = l.pendingDigest(SITE);
    assert.equal(typeof pending2, 'string', 'append 2 recorded its intent');
    assert.notEqual(pending2, d1);
    assert.deepEqual(after, [committedEv(d1), { kind: 'intent', site: SITE, digest: pending2 }],
      'the pending file was committed (d1) before the second intent');
    assert.equal(l.signedDigest(SITE), d1);

    const l2 = fromEvents(eventsOf(l));
    assert.equal(l2.signedDigest(SITE), d1);
    const again = openSigned(home, l2);
    const r = again.load(SITE);
    assert.equal(r.signed, true, 'the file equals the committed d1');
    assert.equal(r.facts.length, 2, 'the facts of append 0 and append 1 are there');
    const r3 = again.append(SITE, [pageFact(again.keyId, 3)]);
    assert.equal(r3.appended, 1);
    assert.equal(r3.digest, fileDigest(file));
    assert.equal(l2.signedDigest(SITE), fileDigest(file));
    assert.equal(again.load(SITE).facts.length, 3);
  });

  test('commit of append 1 lost, append 2 torn mid-write: committed(d1) is on record, so recover after a restart cuts back to d1 (not d0) and loads signed:true', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const file = siteFileOf(home);
    let tearAt = -1;
    const { mem, lost } = storeWithLostCommit(home, l, {
      hooks: {
        afterWrite: (f) => {
          if (tearAt < 0) return;
          const at = tearAt;
          tearAt = -1;
          truncateSync(f, at);
          throw new Error('crash mid-write');
        },
      },
    });
    mem.append(SITE, [pageFact(mem.keyId, 0)]);
    const d0 = fileDigest(file);
    lost(() => mem.append(SITE, [pageFact(mem.keyId, 1)]));
    const d1 = fileDigest(file);
    const size1 = readFileSync(file).length;
    tearAt = size1 + 20;
    assert.throws(() => mem.append(SITE, [pageFact(mem.keyId, 2)]), /crash mid-write/);
    assert.equal(readFileSync(file).length, size1 + 20, 'the file is torn 20 bytes into the new line');

    const evs = eventsOf(l);
    const iCommit = evs.findIndex((e) => e.kind === 'committed' && e.digest === d1);
    const iIntent2 = evs.findLastIndex((e) => e.kind === 'intent');
    assert.ok(iCommit !== -1, 'committed(d1) is on record');
    assert.ok(iCommit < iIntent2, 'committed(d1) comes before the torn write\'s intent');

    const l2 = fromEvents(evs);
    const r = noThrow(() => methodOf(openSigned(home, l2), 'recover', 'm2')(SITE), 'recover');
    assert.equal(r?.recovered, true);
    assert.equal(r?.digest, d1, 'cut back to append 1, not to d0');
    assert.notEqual(r?.digest, d0);
    assert.equal(fileDigest(file), d1);
    const loaded = openSigned(home, l2).load(SITE);
    assert.equal(loaded.signed, true);
    assert.equal(loaded.facts.length, 2);
  });

  // Each op runs on a fresh (cold) store with the same ledger, on a file whose last commit was lost.
  const OPS = [
    ['append', (mem, lost) => {
      lost(() => mem.append(SITE, [pageFact(mem.keyId, 1)]));
      return (s) => s.append(SITE, [pageFact(s.keyId, 2)]);
    }],
    ['retire', (mem, lost) => {
      const f = pageFact(mem.keyId, 2);
      lost(() => mem.append(SITE, [pageFact(mem.keyId, 1), f]));
      return (s) => s.retire(SITE, factKey(f), T0 + 1000);
    }],
    ['purge', (mem, lost) => {
      const gone = textFact('c0123456789ab', 'Priya Sharma');
      lost(() => mem.append(SITE, [pageFact(mem.keyId, 1), gone]));
      return (s) => methodOf(s, 'purge', 'M2')(SITE, [factKey(gone)]);
    }],
    ['purgeMatching', (mem, lost) => {
      lost(() => mem.append(SITE, [pageFact(mem.keyId, 1), textFact('c0123456789ac', 'Acme Board')]));
      return (s) => methodOf(s, 'purgeMatching', 'm13')(SITE, (fact) => fact.kind === 'component_text');
    }],
    ['compact', (mem, lost) => {
      const f = pageFact(mem.keyId, 2);
      mem.append(SITE, [pageFact(mem.keyId, 1), f]);
      lost(() => mem.retire(SITE, factKey(f), T0 + 1000));
      return (s) => s.compact(SITE, { maxHistoryMs: DAY });
    }, { now: () => T0 + 3 * DAY }],
    ['forget', (mem, lost) => {
      lost(() => mem.append(SITE, [pageFact(mem.keyId, 1)]));
      return (s) => s.forget(SITE);
    }],
  ];
  for (const [name, setup, extra] of OPS) {
    test(`${name} on a pending file: committed(pending) first, then its own intent and committed`, () => {
      const home = freshHome();
      const l = createSiteLedger();
      const file = siteFileOf(home);
      const { mem, lost } = storeWithLostCommit(home, l, extra ?? {});
      mem.append(SITE, [pageFact(mem.keyId, 0)]);
      const run = setup(mem, lost);
      const dPending = fileDigest(file);
      assert.equal(l.pendingDigest(SITE), dPending, 'the file equals the unfinished intent');
      assert.notEqual(l.signedDigest(SITE), dPending);
      const n = eventsOf(l).length;

      const r = run(openSigned(home, l, extra ?? {}));
      const dAfter = fileDigest(file);
      if (name === 'forget') assert.equal(dAfter, EMPTY_DIGEST);
      if (name === 'compact') assert.equal(r?.droppedOld, 1, 'the compaction rewrote the file');
      if (name === 'purge' || name === 'purgeMatching') assert.equal(r?.purged, 1);
      assert.equal(r?.digest, dAfter);
      assert.deepEqual(eventsOf(l).slice(n), [committedEv(dPending), ...pair(SITE, dAfter)]);
      assert.equal(l.signedDigest(SITE), dAfter);
      assert.equal(l.pendingDigest(SITE), undefined);
    });
  }

  test('recover on a whole pending file (nothing to cut): committed(pending) is recorded, {recovered:false, truncated:0, digest}', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const file = siteFileOf(home);
    const { mem, lost } = storeWithLostCommit(home, l);
    mem.append(SITE, [pageFact(mem.keyId, 0)]);
    lost(() => mem.append(SITE, [pageFact(mem.keyId, 1)]));
    const d1 = fileDigest(file);
    const bytes1 = readFileSync(file);
    const n = eventsOf(l).length;
    const r = methodOf(openSigned(home, l), 'recover', 'm2')(SITE);
    assert.equal(r?.recovered, false);
    assert.equal(r?.truncated, 0);
    assert.equal(r?.digest, d1);
    assert.ok(readFileSync(file).equals(bytes1), 'nothing was cut');
    assert.deepEqual(eventsOf(l).slice(n)[0], committedEv(d1), 'the pending file was committed first');
    assert.equal(l.signedDigest(SITE), d1);
    assert.equal(l.pendingDigest(SITE), undefined);
  });
});

// =====================================================================================================================
// M2: recover walks back to the longest prefix equal to the signed digest or the pending intent
describe('PR84 M2: recover of a multi-line torn append in signed mode', () => {
  /**
   * d1 committed (2 facts); then an append of `extra` facts whose commit is lost; the file is then cut 20 bytes into
   * the last new line. Returns what the test needs.
   */
  function tornMultiLine(extra) {
    const home = freshHome();
    const l = createSiteLedger();
    const file = siteFileOf(home);
    const { mem, lost } = storeWithLostCommit(home, l);
    mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]);
    const signedBytes = readFileSync(file);
    const d1 = sha256(signedBytes);
    const facts = [];
    for (let i = 0; i < extra; i += 1) facts.push(pageFact(mem.keyId, 10 + i));
    lost(() => mem.append(SITE, facts));
    const full = readFileSync(file);
    const starts = lineStarts(full);
    assert.equal(starts.length, 2 + extra);
    const cut = starts[starts.length - 1] + 20;
    writeFileSync(file, full.subarray(0, cut));
    assert.equal(l.signedDigest(SITE), d1);
    assert.equal(l.pendingDigest(SITE), sha256(full));
    return { home, l, file, d1, signedLen: signedBytes.length, tornLen: cut };
  }

  test('2-fact append, commit lost, cut 20 bytes into the second new line: load refuses; recover cuts to the signed bytes', () => {
    const { home, l, file, d1, signedLen, tornLen } = tornMultiLine(2);
    assert.ok(tornLen > signedLen + 20, 'one new line is whole, the second is torn');
    assert.throws(() => openSigned(home, l).load(SITE), 'a torn file is refused on load');
    const n = eventsOf(l).length;
    const r = noThrow(() => methodOf(openSigned(home, l), 'recover', 'm2')(SITE), 'recover');
    assert.equal(r?.recovered, true);
    assert.equal(r?.truncated, tornLen - signedLen);
    assert.equal(r?.digest, d1);
    assert.equal(r?.file, file);
    assert.equal(readFileSync(file).length, signedLen);
    assert.equal(fileDigest(file), d1);
    assert.deepEqual(eventsOf(l).slice(n), pair(SITE, d1));
    const loaded = openSigned(home, l).load(SITE);
    assert.equal(loaded.signed, true);
    assert.equal(loaded.facts.length, 2);
  });

  test('3-fact append, commit lost, cut into the third new line: recover cuts to the signed bytes the same way', () => {
    const { home, l, file, d1, signedLen, tornLen } = tornMultiLine(3);
    const r = noThrow(() => methodOf(openSigned(home, l), 'recover', 'm2')(SITE), 'recover');
    assert.equal(r?.recovered, true);
    assert.equal(r?.truncated, tornLen - signedLen);
    assert.equal(r?.digest, d1);
    assert.equal(fileDigest(file), d1);
    assert.equal(openSigned(home, l).load(SITE).signed, true);
  });

  test('the longest matching prefix wins: whole lines beyond the pending intent, then a torn one, cut back to the intent (not further, to the signed file)', () => {
    const home = freshHome();
    const file = siteFileOf(home);
    const writer = openUnsigned(home);
    writer.append(SITE, [pageFact(writer.keyId, 1)]);
    const d0 = fileDigest(file);
    writer.append(SITE, [pageFact(writer.keyId, 2), pageFact(writer.keyId, 3)]);
    const pendingBytes = readFileSync(file);
    const dPending = sha256(pendingBytes);
    writer.append(SITE, [pageFact(writer.keyId, 4), pageFact(writer.keyId, 5)]);
    const full = readFileSync(file);
    const starts = lineStarts(full);
    writeFileSync(file, full.subarray(0, starts[starts.length - 1] + 20)); // line 4 whole, line 5 torn
    const l = fromEvents([...pair(SITE, d0), { kind: 'intent', site: SITE, digest: dPending }]);
    const r = noThrow(() => methodOf(openSigned(home, l), 'recover', 'm2')(SITE), 'recover');
    assert.equal(r?.recovered, true);
    assert.equal(r?.digest, dPending, 'cut to the intent, the longest prefix that matches');
    assert.equal(fileDigest(file), dPending);
    assert.equal(r?.truncated, starts[starts.length - 1] + 20 - pendingBytes.length);
    assert.equal(l.signedDigest(SITE), dPending, 'recover finished the unfinished write');
    assert.equal(l.pendingDigest(SITE), undefined);
    assert.equal(openSigned(home, l).load(SITE).facts.length, 3);
  });

  test('a torn file no prefix of which equals the signed digest or the intent: STORE_DIGEST_MISMATCH, not a byte cut, nothing committed', () => {
    const home = freshHome();
    const file = siteFileOf(home);
    const writer = openUnsigned(home);
    writer.append(SITE, [pageFact(writer.keyId, 1), pageFact(writer.keyId, 2)]);
    writer.append(SITE, [pageFact(writer.keyId, 3), pageFact(writer.keyId, 4)]);
    const full = readFileSync(file);
    const starts = lineStarts(full);
    writeFileSync(file, full.subarray(0, starts[starts.length - 1] + 20));
    const torn = readFileSync(file);
    const l = fromEvents([...pair(SITE, hex64()), { kind: 'intent', site: SITE, digest: hex64() }]);
    const before = eventsOf(l).length;
    const recover = methodOf(openSigned(home, l), 'recover', 'm2');
    throwsCode(() => recover(SITE), 'STORE_DIGEST_MISMATCH', [file]);
    assert.ok(readFileSync(file).equals(torn), 'not a byte was cut');
    assert.equal(eventsOf(l).length, before, 'no intent and no commit');
  });

  test('without a signedDigest getter (allowUnsigned): the old rule, cut after the last newline only', () => {
    const home = freshHome();
    const file = siteFileOf(home);
    const mem = openUnsigned(home);
    mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]);
    mem.append(SITE, [pageFact(mem.keyId, 3), pageFact(mem.keyId, 4)]);
    const full = readFileSync(file);
    const starts = lineStarts(full);
    const last = starts[starts.length - 1];
    writeFileSync(file, full.subarray(0, last + 20));
    const r = methodOf(openUnsigned(home), 'recover', 'm2')(SITE);
    assert.equal(r?.recovered, true);
    assert.equal(r?.truncated, 20);
    assert.equal(r?.digest, sha256(full.subarray(0, last)));
    assert.equal(readFileSync(file).length, last, 'three whole lines are kept');
  });
});

// =====================================================================================================================
// M3: recover's nothing-to-cut path checks the signature first
describe('PR84 M3: recover never hands out the digest of a forged whole file', () => {
  /** A whole file with a valid chain of its own, made in a scratch home: what someone who rebuilt the chain writes. */
  function forgedBytes() {
    const scratch = openUnsigned(freshHome());
    const h = scratch.append(SITE, [textFact('c0123456789ad', 'Forged One'), textFact('c0123456789ae', 'Forged Two')]);
    return readFileSync(h.file);
  }

  test('a forged whole file with a rebuilt chain: recover is STORE_DIGEST_MISMATCH like load and digest(); no digest, nothing committed', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const mem = openSigned(home, l);
    mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]);
    const file = siteFileOf(home);
    const forged = forgedBytes();
    assert.equal(forged[forged.length - 1], 0x0a, 'the forged file is whole');
    writeFileSync(file, forged);
    const s = openSigned(home, l);
    throwsCode(() => s.load(SITE), 'STORE_DIGEST_MISMATCH', [file]);
    throwsCode(() => methodOf(s, 'digest', 'm19')(SITE), 'STORE_DIGEST_MISMATCH', [file]);
    const n = eventsOf(l).length;
    let out;
    assert.throws(() => { out = methodOf(s, 'recover', 'm2')(SITE); }, (e) => {
      assert.equal(e?.code, 'STORE_DIGEST_MISMATCH', `expected STORE_DIGEST_MISMATCH, got ${e?.code}: ${e?.message}`);
      assert.ok(String(e.message).includes(file));
      return true;
    }, 'recover must refuse the forged file, not return its digest');
    assert.equal(out, undefined, 'no digest of the forged file is returned');
    assert.ok(readFileSync(file).equals(forged), 'the file is left as it is');
    assert.equal(eventsOf(l).length, n, 'nothing was signed');
  });

  test('a whole file equal to the signed digest: recover returns {recovered:false, truncated:0, digest}', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const mem = openSigned(home, l);
    mem.append(SITE, [pageFact(mem.keyId, 1)]);
    const file = siteFileOf(home);
    const d = fileDigest(file);
    const r = methodOf(openSigned(home, l), 'recover', 'm2')(SITE);
    assert.deepEqual({ recovered: r?.recovered, truncated: r?.truncated, digest: r?.digest }, { recovered: false, truncated: 0, digest: d });
    assert.equal(fileDigest(file), d);
  });
});

// =====================================================================================================================
// m-d: a torn file in signed mode is named as torn, so the person knows recover applies
describe('PR84 m-d: signed mode names a torn file STORE_TORN', () => {
  function tornSigned() {
    const home = freshHome();
    const l = createSiteLedger();
    const mem = openSigned(home, l);
    mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]);
    const file = siteFileOf(home);
    appendFileSync(file, '{"v":1,"seq":3');
    return { home, l, file, torn: readFileSync(file) };
  }

  test('load: STORE_TORN naming the file and recover', () => {
    const { home, l, file } = tornSigned();
    throwsCode(() => openSigned(home, l).load(SITE), 'STORE_TORN', [file, 'recover']);
  });

  test('append: STORE_TORN naming the file and recover; not a byte written, no intent', () => {
    const { home, l, file, torn } = tornSigned();
    const s = openSigned(home, l);
    const n = eventsOf(l).length;
    throwsCode(() => s.append(SITE, [pageFact(s.keyId, 3)]), 'STORE_TORN', [file, 'recover']);
    assert.ok(readFileSync(file).equals(torn));
    assert.equal(eventsOf(l).length, n);
  });

  test('digest(): STORE_TORN naming the file and recover', () => {
    const { home, l, file } = tornSigned();
    throwsCode(() => methodOf(openSigned(home, l), 'digest', 'm19')(SITE), 'STORE_TORN', [file, 'recover']);
  });

  test('a whole but altered file is still STORE_DIGEST_MISMATCH on load, append and digest()', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const mem = openSigned(home, l);
    mem.append(SITE, [pageFact(mem.keyId, 1)]);
    mem.append(SITE, [pageFact(mem.keyId, 2)]);
    const file = siteFileOf(home);
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.slice(0, text.indexOf('\n') + 1));
    const s = openSigned(home, l);
    throwsCode(() => s.load(SITE), 'STORE_DIGEST_MISMATCH', [file]);
    throwsCode(() => s.append(SITE, [pageFact(s.keyId, 3)]), 'STORE_DIGEST_MISMATCH', [file]);
    throwsCode(() => methodOf(s, 'digest', 'm19')(SITE), 'STORE_DIGEST_MISMATCH', [file]);
  });
});
