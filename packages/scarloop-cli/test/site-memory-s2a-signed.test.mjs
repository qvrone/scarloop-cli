// tests (tests first): the site memory is trusted only through a signed digest, and a crash between a write and its
// signature must neither lose the file nor let a file changed by hand in. The site memory exists so the AI reasons
// from what it really learned about a site; a file nobody signed could feed it facts nobody saw. Pinned here:
//   (1) signed digest required: a store in shadow/on throws STORE_UNSIGNED (naming what is missing) unless it gets BOTH
//       signedDigest (a function) and auditKey (a Buffer, so KEY_REUSED is always checked), or allowUnsigned: true (tests
//       and local previews only; such a store has signedMode false and loads report signed:false). A missing file with a
//       non-empty signed digest is STORE_DIGEST_MISMATCH; with no digest or the empty file's digest it is an empty site.
//   (2) the crash rule, createSiteLedger (src/site-memory/site-ledger.mjs): the store calls hooks.intent(site, digest)
//       under the lock before any byte of a write (digest = sha256 of the whole file as it will be), and
//       hooks.committed(site, digest) after the write, fsync and folder fsync; for append, retire, purge, purgeMatching,
//       compact, recover (the digest after the cut) and forget (the empty file's digest). A file equal to the unfinished
//       intent is accepted and loads signed:'pending'; any other mismatch is STORE_DIGEST_MISMATCH.
//   (3) m21: page reader commit on a signedMode store with no persist returns error PERSIST_REQUIRED and writes nothing.
// Every test uses a fresh temp home under os.tmpdir() (inside the per-process temp root); the real ~/.scarloop is never
// touched. Zero model, zero network. Methods that do not exist yet are reached through guards, so a missing method
// fails an assertion, never a TypeError before it.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPageReader, factKey, makeFact, openSiteMemory } from '../src/site-memory/index.mjs';
import { createSiteLedger } from '../src/site-memory/site-ledger.mjs';

const T0 = 1_764_000_000_000;
const DAY = 86_400_000;
const WS = 'ws1';
const SITE = 'example.com';
const OTHER = 'other.example';
const ON = { SCARLOOP_SITES: 'on' };
const BUILDER = Object.freeze({ name: 'test-builder', version: '1' });
const AUDIT_KEY = randomBytes(32);

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const EMPTY_DIGEST = sha256('');
const hex64 = () => randomBytes(32).toString('hex');
const okExec = () => () => ({ status: 0, stdout: '', stderr: '' });

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55-s2a-signed-'));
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
/** A test store with no signed digest (allowUnsigned). */
const openUnsigned = (home, extra = {}) => openSiteMemory({ ...base(home), allowUnsigned: true, ...extra });
/** The wire of a ledger, or {} when the ledger has none yet (so a missing method fails by assertion later). */
const wireOf = (ledger, arg) => {
  const w = typeof ledger?.wire === 'function' ? ledger.wire(arg) : null;
  return w !== null && typeof w === 'object' ? w : {};
};
/** A signed store wired to `ledger`; `hooks` (optional) wrap the ledger's own hooks. */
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

// =====================================================================================================================
// (1) signed digest required
describe('S2a-3 signed digest required', () => {
  const getter = () => undefined;

  test('shadow or on with no signedDigest: STORE_UNSIGNED naming signedDigest; nothing is created', () => {
    for (const mode of ['shadow', 'on']) {
      const home = freshHome();
      throwsCode(() => openSiteMemory({ ...base(home), env: { SCARLOOP_SITES: mode }, auditKey: AUDIT_KEY }), 'STORE_UNSIGNED', ['signedDigest']);
      assert.equal(existsSync(join(home, 'data', 'sites', WS)), false, 'no workspace folder is made by a refused open');
    }
  });

  test('signedDigest without auditKey: STORE_UNSIGNED naming auditKey', () => {
    const home = freshHome();
    throwsCode(() => openSiteMemory({ ...base(home), signedDigest: getter }), 'STORE_UNSIGNED', ['auditKey']);
  });

  test('auditKey that is not a Buffer (a string, an empty object): STORE_UNSIGNED naming auditKey', () => {
    for (const auditKey of ['not-a-key', {}, null]) {
      const home = freshHome();
      throwsCode(() => openSiteMemory({ ...base(home), signedDigest: getter, auditKey }), 'STORE_UNSIGNED', ['auditKey']);
    }
  });

  test('neither given: STORE_UNSIGNED naming both', () => {
    const home = freshHome();
    throwsCode(() => openSiteMemory(base(home)), 'STORE_UNSIGNED', ['signedDigest', 'auditKey']);
  });

  test('signedDigest that is not a function: BAD_DIGEST_GETTER (unchanged), with or without auditKey', () => {
    const home = freshHome();
    throwsCode(() => openSiteMemory({ ...base(home), signedDigest: 'abc', auditKey: AUDIT_KEY }), 'BAD_DIGEST_GETTER');
  });

  test('off mode never throws for a missing signature (no options at all)', () => {
    for (const env of [{}, { SCARLOOP_SITES: 'off' }, { SCARLOOP_SITES: 'garbage' }]) {
      const home = freshHome();
      const mem = openSiteMemory({ home, workspaceId: WS, env, exec: okExec() });
      assert.equal(mem.mode, 'off');
    }
  });

  test('allowUnsigned: the store opens, signedMode is false, and load reports signed:false', () => {
    const home = freshHome();
    const mem = openUnsigned(home);
    assert.equal(mem.signedMode, false);
    mem.append(SITE, [pageFact(mem.keyId, 1)]);
    const r = mem.load(SITE);
    assert.equal(r.signed, false);
    assert.equal(r.facts.length, 1);
  });

  test('signedDigest + auditKey: signedMode is true and a matching file loads signed:true', () => {
    const home = freshHome();
    const writer = openUnsigned(home);
    writer.append(SITE, [pageFact(writer.keyId, 1)]);
    const d = fileDigest(siteFileOf(home));
    const mem = openSiteMemory({ ...base(home), signedDigest: () => d, auditKey: AUDIT_KEY });
    assert.equal(mem.signedMode, true);
    assert.equal(mem.load(SITE).signed, true);
  });

  test('the auditKey is live: a device key file holding the audit key bytes is KEY_REUSED on a signed open', () => {
    const home = freshHome();
    const first = openUnsigned(home);
    const deviceKey = first.deviceKey;
    throwsCode(() => openSiteMemory({ ...base(home), signedDigest: getter, auditKey: Buffer.from(deviceKey) }), 'KEY_REUSED');
  });

  test('a missing file with a non-empty signed digest: STORE_DIGEST_MISMATCH on load and on append, nothing written', () => {
    const home = freshHome();
    const mem = openSiteMemory({ ...base(home), signedDigest: () => hex64(), auditKey: AUDIT_KEY });
    const file = siteFileOf(home);
    throwsCode(() => mem.load(SITE), 'STORE_DIGEST_MISMATCH', [file]);
    throwsCode(() => mem.append(SITE, [pageFact(mem.keyId, 1)]), 'STORE_DIGEST_MISMATCH', [file]);
    assert.equal(existsSync(file), false, 'the site is not started again');
  });

  test('a missing file with no signed digest, or the empty file\'s digest: an empty site', () => {
    for (const d of [undefined, EMPTY_DIGEST, 'sha256:' + EMPTY_DIGEST]) {
      const home = freshHome();
      const mem = openSiteMemory({ ...base(home), signedDigest: () => d, auditKey: AUDIT_KEY });
      const r = mem.load(SITE);
      assert.deepEqual(r.facts, []);
      assert.equal(r.lines, 0);
    }
  });
});

// =====================================================================================================================
// (2a) the ledger on its own
describe('S2a-3 site ledger', () => {
  test('a new ledger: no signed, no pending, no events', () => {
    const l = createSiteLedger();
    assert.equal(l.signedDigest(SITE), undefined);
    assert.equal(l.pendingDigest(SITE), undefined);
    assert.deepEqual(l.events(), []);
  });

  test('intent then committed: pending in between, signed after; events in order', () => {
    const l = createSiteLedger();
    const d = hex64();
    l.intent(SITE, d);
    assert.equal(l.pendingDigest(SITE), d);
    assert.equal(l.signedDigest(SITE), undefined);
    l.committed(SITE, d);
    assert.equal(l.signedDigest(SITE), d);
    assert.equal(l.pendingDigest(SITE), undefined, 'the intent is finished');
    assert.deepEqual(l.events(), pair(SITE, d));
  });

  test('at most one unfinished intent per site: a second intent replaces the first', () => {
    const l = createSiteLedger();
    const d1 = hex64();
    const d2 = hex64();
    l.committed(SITE, d1);
    l.intent(SITE, hex64());
    l.intent(SITE, d2);
    assert.equal(l.pendingDigest(SITE), d2);
    assert.equal(l.signedDigest(SITE), d1, 'an intent never changes the signed digest');
  });

  test('sites are kept apart', () => {
    const l = createSiteLedger();
    const a = hex64();
    const b = hex64();
    l.intent(SITE, a);
    l.committed(SITE, a);
    l.intent(OTHER, b);
    assert.equal(l.signedDigest(SITE), a);
    assert.equal(l.pendingDigest(SITE), undefined);
    assert.equal(l.signedDigest(OTHER), undefined);
    assert.equal(l.pendingDigest(OTHER), b);
  });

  test('events() is a plain array copy: changing it does not change the ledger', () => {
    const l = createSiteLedger();
    const d = hex64();
    l.intent(SITE, d);
    l.committed(SITE, d);
    const ev = l.events();
    assert.ok(Array.isArray(ev));
    assert.equal(ev.length, 2);
    ev.push({ kind: 'committed', site: SITE, digest: hex64() });
    ev[0].digest = hex64();
    assert.deepEqual(l.events(), pair(SITE, d));
    assert.equal(l.signedDigest(SITE), d);
  });

  test('fromEvents(events()) round-trips exactly: the same events, signed and pending for every site', () => {
    const l = createSiteLedger();
    const [a1, a2, b1, b2, c1] = [hex64(), hex64(), hex64(), hex64(), hex64()];
    l.intent(SITE, a1); l.committed(SITE, a1);
    l.intent(OTHER, b1); l.committed(OTHER, b1);
    l.intent(SITE, a2); l.committed(SITE, a2);
    l.intent(OTHER, b2); // unfinished
    l.intent('third.example', c1); // unfinished, never committed
    const ev = l.events();
    assert.equal(ev.length, 8);
    const r = fromEvents(ev);
    assert.deepEqual(r.events(), ev);
    for (const s of [SITE, OTHER, 'third.example', 'never.example']) {
      assert.equal(r.signedDigest(s), l.signedDigest(s), `${s} signed`);
      assert.equal(r.pendingDigest(s), l.pendingDigest(s), `${s} pending`);
    }
    assert.equal(r.signedDigest(SITE), a2);
    assert.equal(r.pendingDigest(OTHER), b2);
    assert.equal(r.signedDigest(OTHER), b1);
    assert.equal(r.pendingDigest('third.example'), c1);
  });

  test('fromEvents refuses a bad site key, a bad digest or a bad kind: LEDGER_BAD_EVENT', () => {
    const good = { kind: 'committed', site: SITE, digest: hex64() };
    const bad = [
      { ...good, site: '../x' }, { ...good, site: 'Example.com' }, { ...good, site: '' }, { ...good, site: undefined },
      { ...good, digest: 'xyz' }, { ...good, digest: hex64().slice(0, 63) }, { ...good, digest: undefined }, { ...good, digest: 42 },
      { ...good, kind: 'signed' }, { ...good, kind: undefined },
      null, 'committed',
    ];
    assert.equal(typeof createSiteLedger.fromEvents, 'function', 'createSiteLedger.fromEvents must exist');
    for (const e of bad) throwsCode(() => createSiteLedger.fromEvents([good, e]), 'LEDGER_BAD_EVENT');
  });

  test('wire() gives {signedDigest, pendingDigest, hooks: {intent, committed}} bound to the ledger', () => {
    const l = createSiteLedger();
    const w = wireOf(l);
    assert.equal(typeof w.signedDigest, 'function');
    assert.equal(typeof w.pendingDigest, 'function');
    assert.equal(typeof w.hooks?.intent, 'function');
    assert.equal(typeof w.hooks?.committed, 'function');
    const d = hex64();
    w.hooks.intent(SITE, d);
    assert.equal(w.pendingDigest(SITE), d);
    assert.equal(l.pendingDigest(SITE), d);
    w.hooks.committed(SITE, d);
    assert.equal(w.signedDigest(SITE), d);
    assert.equal(l.signedDigest(SITE), d);
  });

  test('wire({hooks}) keeps the caller\'s hooks: other hooks pass through, intent/committed reach both', () => {
    const l = createSiteLedger();
    const seen = [];
    const beforeRename = (f) => seen.push(['beforeRename', f]);
    const w = wireOf(l, { hooks: { beforeRename, intent: (s, d) => seen.push(['intent', s, d]), committed: (s, d) => seen.push(['committed', s, d]) } });
    assert.equal(typeof w.hooks?.beforeRename, 'function', 'the caller\'s beforeRename is kept');
    w.hooks.beforeRename('/x');
    const d = hex64();
    w.hooks.intent?.(SITE, d);
    w.hooks.committed?.(SITE, d);
    assert.deepEqual(seen, [['beforeRename', '/x'], ['intent', SITE, d], ['committed', SITE, d]]);
    assert.equal(l.signedDigest(SITE), d, 'the ledger saw the write too');
    assert.deepEqual(l.events(), pair(SITE, d));
  });
});

// =====================================================================================================================
// (2b) the store and the ledger: every write is intent + committed
describe('S2a-3 store writes go through the ledger', () => {
  test('a normal append: intent then committed, equal digests = sha256 of the file; intent before any byte, committed after', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const file = siteFileOf(home);
    const atIntent = [];
    const atCommitted = [];
    const w = wireOf(l);
    const mem = openSigned(home, l, {
      hooks: {
        intent: (s, d) => { atIntent.push({ s, d, file: fileDigest(file), exists: existsSync(file) }); w.hooks?.intent?.(s, d); },
        committed: (s, d) => { atCommitted.push({ s, d, file: fileDigest(file) }); w.hooks?.committed?.(s, d); },
      },
    });
    assert.equal(mem.signedMode, true);
    const a1 = mem.append(SITE, [pageFact(mem.keyId, 1)]);
    const d1 = fileDigest(file);
    assert.equal(a1.digest, d1);
    assert.deepEqual(eventsOf(l), pair(SITE, d1));
    assert.equal(l.signedDigest(SITE), d1);
    assert.equal(l.pendingDigest(SITE), undefined);
    assert.deepEqual(atIntent, [{ s: SITE, d: d1, file: EMPTY_DIGEST, exists: false }], 'intent ran once, before the file existed');
    assert.deepEqual(atCommitted, [{ s: SITE, d: d1, file: d1 }], 'committed ran once, after the bytes were on disk');

    const a2 = mem.append(SITE, [pageFact(mem.keyId, 2)]);
    const d2 = fileDigest(file);
    assert.equal(a2.digest, d2);
    assert.deepEqual(eventsOf(l), [...pair(SITE, d1), ...pair(SITE, d2)]);
    assert.equal(atIntent[1]?.file, d1, 'the in-place append: intent saw the old file, not one byte of the new line');
    assert.equal(atCommitted[1]?.file, d2);
    const r = mem.load(SITE);
    assert.equal(r.signed, true);
    assert.equal(r.facts.length, 2);
  });

  const OPS = [
    ['retire', (mem, home) => {
      const f = pageFact(mem.keyId, 2);
      mem.append(SITE, [pageFact(mem.keyId, 1), f]);
      return () => mem.retire(SITE, factKey(f), T0 + 1000);
    }],
    ['purge', (mem) => {
      const gone = textFact('c0123456789ab', 'Priya Sharma');
      mem.append(SITE, [pageFact(mem.keyId, 1), gone]);
      return () => methodOf(mem, 'purge', 'M2')(SITE, [factKey(gone)]);
    }],
    ['purgeMatching', (mem) => {
      mem.append(SITE, [pageFact(mem.keyId, 1), textFact('c0123456789ac', 'Acme Board')]);
      return () => methodOf(mem, 'purgeMatching', 'm13')(SITE, (fact) => fact.kind === 'component_text');
    }],
    ['compact', (mem) => {
      const f = pageFact(mem.keyId, 2);
      mem.append(SITE, [pageFact(mem.keyId, 1), f]);
      mem.retire(SITE, factKey(f), T0 + 1000);
      return () => mem.compact(SITE, { maxHistoryMs: DAY });
    }, { now: () => T0 + 3 * DAY }],
    ['recover', (mem, home) => {
      mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]);
      appendFileSync(siteFileOf(home), '{"v":1,"seq":3'); // a crash mid-append
      return () => methodOf(mem, 'recover', 'm2')(SITE);
    }],
    ['forget', (mem) => {
      mem.append(SITE, [pageFact(mem.keyId, 1)]);
      return () => mem.forget(SITE);
    }],
  ];
  for (const [name, setup, extra] of OPS) {
    test(`${name}: one intent and one committed, both the digest of the file it leaves (the op returns it too)`, () => {
      const home = freshHome();
      const l = createSiteLedger();
      const mem = openSigned(home, l, extra ?? {});
      const run = setup(mem, home);
      const n = eventsOf(l).length;
      assert.ok(n >= 2, 'the setup writes went through the ledger');
      const r = run();
      const d = fileDigest(siteFileOf(home));
      if (name === 'forget') {
        assert.equal(d, EMPTY_DIGEST);
        assert.equal(existsSync(siteFileOf(home)), false);
      }
      if (name === 'compact') assert.equal(r?.droppedOld, 1, 'the compaction rewrote the file');
      if (name === 'recover') assert.equal(r?.recovered, true);
      assert.equal(r?.digest, d);
      assert.deepEqual(eventsOf(l).slice(n), pair(SITE, d));
      assert.equal(l.signedDigest(SITE), d);
      assert.equal(l.pendingDigest(SITE), undefined);
    });
  }
});

// =====================================================================================================================
// (2c) the crash rule
describe('S2a-3 crash rule', () => {
  test('crash after the write, before committed: a reopened store with the rebuilt ledger loads signed:"pending"; committed makes it signed:true', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const w = wireOf(l);
    let crash = false;
    const mem = openSigned(home, l, {
      hooks: {
        committed: (s, d) => {
          if (crash) { crash = false; throw new Error('crash'); }
          w.hooks?.committed?.(s, d);
        },
      },
    });
    mem.append(SITE, [pageFact(mem.keyId, 1)]);
    const file = siteFileOf(home);
    const d1 = fileDigest(file);
    crash = true;
    assert.throws(() => mem.append(SITE, [pageFact(mem.keyId, 2)]), /crash/);
    const d2 = fileDigest(file);
    assert.notEqual(d2, d1, 'the bytes reached the disk');
    assert.deepEqual(eventsOf(l), [...pair(SITE, d1), { kind: 'intent', site: SITE, digest: d2 }], 'the intent is on record, the commit is not');

    const l2 = fromEvents(eventsOf(l));
    assert.equal(l2.signedDigest(SITE), d1);
    assert.equal(l2.pendingDigest(SITE), d2);
    const again = openSigned(home, l2);
    const r = again.load(SITE);
    assert.equal(r.signed, 'pending');
    assert.equal(r.facts.length, 2);

    l2.committed(SITE, d2);
    assert.equal(l2.pendingDigest(SITE), undefined);
    const r2 = again.load(SITE);
    assert.equal(r2.signed, true);
    assert.equal(r2.facts.length, 2);
  });

  test('crash after intent, before the write: the old file is the signed one (signed:true); the next write replaces the stale intent', () => {
    const home = freshHome();
    const l = createSiteLedger();
    let crash = false;
    const pendingAtWrite = [];
    const mem = openSigned(home, l, {
      hooks: {
        beforeRename: () => {
          if (crash) { crash = false; throw new Error('crash'); }
          pendingAtWrite.push(l.pendingDigest(SITE));
        },
      },
    });
    mem.append(SITE, [pageFact(mem.keyId, 1)]);
    const file = siteFileOf(home);
    const d1 = fileDigest(file);
    const bytes1 = readFileSync(file);
    crash = true;
    assert.throws(() => mem.append(SITE, [pageFact(mem.keyId, 2)]), /crash/);
    assert.ok(readFileSync(file).equals(bytes1), 'not a byte was written');
    const stale = l.pendingDigest(SITE);
    assert.equal(typeof stale, 'string', 'the intent was recorded before the write');
    assert.notEqual(stale, d1);
    assert.equal(l.signedDigest(SITE), d1);

    const l2 = fromEvents(eventsOf(l));
    const r = openSigned(home, l2).load(SITE);
    assert.equal(r.signed, true, 'the old file equals the signed digest');
    assert.equal(r.facts.length, 1);

    pendingAtWrite.length = 0;
    mem.append(SITE, [pageFact(mem.keyId, 3)]);
    const d3 = fileDigest(file);
    assert.notEqual(d3, stale);
    assert.deepEqual(pendingAtWrite, [d3], 'during the next write the pending intent is the new one, not the stale one');
    assert.equal(l.pendingDigest(SITE), undefined);
    assert.equal(l.signedDigest(SITE), d3);
  });

  test('a file changed by hand (neither signed nor pending): STORE_DIGEST_MISMATCH on load and append, nothing written', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const mem = openSigned(home, l);
    mem.append(SITE, [pageFact(mem.keyId, 1)]);
    mem.append(SITE, [pageFact(mem.keyId, 2)]);
    const file = siteFileOf(home);
    const text = readFileSync(file, 'utf8');
    const firstLine = text.slice(0, text.indexOf('\n') + 1); // a valid chain of one line, but not what was signed
    writeFileSync(file, firstLine, { mode: 0o600 });

    const withPending = fromEvents([...eventsOf(l), { kind: 'intent', site: SITE, digest: hex64() }]);
    for (const ledger of [fromEvents(eventsOf(l)), withPending]) {
      const s = openSigned(home, ledger);
      throwsCode(() => s.load(SITE), 'STORE_DIGEST_MISMATCH', [file]);
      throwsCode(() => s.append(SITE, [pageFact(s.keyId, 3)]), 'STORE_DIGEST_MISMATCH', [file]);
      assert.equal(readFileSync(file, 'utf8'), firstLine, 'the refused file is left as it is');
    }
  });

  test('torn append + signed ledger: recover cuts back to the last whole line, which equals the signed digest', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const mem = openSigned(home, l);
    mem.append(SITE, [pageFact(mem.keyId, 1), pageFact(mem.keyId, 2)]);
    const file = siteFileOf(home);
    const d1 = fileDigest(file);
    appendFileSync(file, '{"v":1,"seq":3');
    const n = eventsOf(l).length;
    const r = methodOf(openSigned(home, l), 'recover', 'm2')(SITE);
    assert.equal(r?.recovered, true);
    assert.equal(r?.digest, d1);
    assert.equal(fileDigest(file), d1);
    assert.deepEqual(eventsOf(l).slice(n), pair(SITE, d1));
    assert.equal(openSigned(home, l).load(SITE).signed, true);
  });

  test('torn append + signed ledger: a cut equal to the pending intent is accepted and committed', () => {
    const home = freshHome();
    const writer = openUnsigned(home);
    writer.append(SITE, [pageFact(writer.keyId, 1)]);
    const file = siteFileOf(home);
    const d1 = fileDigest(file);
    writer.append(SITE, [pageFact(writer.keyId, 2)]);
    const d2 = fileDigest(file);
    appendFileSync(file, '{"v":1,"seq":3');
    // d1 committed, d2 written whole but its commit was lost, then a later write tore
    const l = fromEvents([...pair(SITE, d1), { kind: 'intent', site: SITE, digest: d2 }]);
    const r = methodOf(openSigned(home, l), 'recover', 'm2')(SITE);
    assert.equal(r?.digest, d2);
    assert.equal(fileDigest(file), d2);
    assert.equal(l.signedDigest(SITE), d2, 'recover finished the event');
    assert.equal(l.pendingDigest(SITE), undefined);
  });

  test('torn append + signed ledger: a cut equal to neither is STORE_DIGEST_MISMATCH before a byte is cut', () => {
    const home = freshHome();
    const writer = openUnsigned(home);
    writer.append(SITE, [pageFact(writer.keyId, 1), pageFact(writer.keyId, 2)]);
    const file = siteFileOf(home);
    appendFileSync(file, '{"v":1,"seq":3');
    const torn = readFileSync(file);
    const l = fromEvents([...pair(SITE, hex64()), { kind: 'intent', site: SITE, digest: hex64() }]);
    const before = eventsOf(l);
    const recover = methodOf(openSigned(home, l), 'recover', 'm2');
    throwsCode(() => recover(SITE), 'STORE_DIGEST_MISMATCH', [file]);
    assert.ok(readFileSync(file).equals(torn), 'not a byte was cut');
    assert.equal(eventsOf(l).filter((e) => e.kind === 'committed').length, before.filter((e) => e.kind === 'committed').length, 'nothing was committed');
  });

  test('forget: intent(empty) + committed(empty), the file is gone; rebuilt ledger loads an empty site; the old digest as signed is a mismatch', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const mem = openSigned(home, l);
    mem.append(SITE, [pageFact(mem.keyId, 1)]);
    const file = siteFileOf(home);
    const old = eventsOf(l);
    const r = mem.forget(SITE);
    assert.equal(r?.removed, true);
    assert.equal(existsSync(file), false);
    assert.deepEqual(eventsOf(l).slice(old.length), pair(SITE, EMPTY_DIGEST));

    const rebuilt = fromEvents(eventsOf(l));
    assert.equal(rebuilt.signedDigest(SITE), EMPTY_DIGEST);
    assert.deepEqual(openSigned(home, rebuilt).load(SITE).facts, []);

    const stale = fromEvents(old);
    throwsCode(() => openSigned(home, stale).load(SITE), 'STORE_DIGEST_MISMATCH', [file]);
  });
});

// =====================================================================================================================
// (3) m21: a signed store needs persist in page-reader commit
describe('S2a-3 m21 persist required on a signed store', () => {
  const readerFor = (mem) => createPageReader({ subkeyFor: (s) => mem.subkeyFor(s), keyId: mem.keyId });

  test('signedMode store, no persist: {appended:0, purged:0, error:"PERSIST_REQUIRED"}, no throw, nothing written', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const mem = openSigned(home, l);
    assert.equal(mem.signedMode, true);
    let r;
    assert.doesNotThrow(() => { r = readerFor(mem).commit(mem, SITE, { facts: [pageFact(mem.keyId, 1)], retired: [] }); });
    assert.equal(r?.appended, 0);
    assert.equal(r?.purged, 0);
    assert.equal(r?.error, 'PERSIST_REQUIRED');
    assert.equal(existsSync(siteFileOf(home)), false, 'nothing was written');
    assert.deepEqual(eventsOf(l), [], 'no write was started');
  });

  test('signedMode store with persist: the facts are appended and persist is called', () => {
    const home = freshHome();
    const l = createSiteLedger();
    const mem = openSigned(home, l);
    let calls = 0;
    const r = readerFor(mem).commit(mem, SITE, { facts: [pageFact(mem.keyId, 1)], retired: [] }, { persist: () => { calls += 1; } });
    assert.equal(r.error, undefined);
    assert.equal(r.appended, 1);
    assert.ok(calls >= 1);
    assert.equal(r.digest, fileDigest(siteFileOf(home)));
  });

  test('allowUnsigned store: persist stays optional (the existing behaviour)', () => {
    const home = freshHome();
    const mem = openUnsigned(home);
    const r = readerFor(mem).commit(mem, SITE, { facts: [pageFact(mem.keyId, 1)], retired: [] });
    assert.equal(r.error, undefined);
    assert.equal(r.appended, 1);
    assert.ok(existsSync(siteFileOf(home)));
  });
});
