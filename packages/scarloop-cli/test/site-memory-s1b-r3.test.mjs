// The site memory exists so the AI knows a site's pages and controls from what code saw, while names, tenants and
// handles never land readable in the store. These tests pin the decided rules for the code round:
//  - M3a: tally.hasClearText(textHash) counts only slots whose text the reader really WRITES in clear, as a component
//    or a window-title part. Slots of roles option and columnheader, header-set slots, page slots and path (seg) slots
//    never count: an option or a header is written in clear only when its whole select or header set is (D3.5), so a
//    clear option slot "jane" must not make the path literal /u/jane/... clear. A real clear button "jane" still does.
//  - M3b: the order is pinned by the API: commit(store, site, result, {persist}) calls persist() (no args) (1) before the
//    append, so the pending list of this read is on disk before anything is written, and (2) after clearPending
//    succeeded. persist throwing before the append: nothing is appended, commit returns {appended: 0, purged: 0,
//    error: 'PERSIST_FAILED', pending, digest, digests} and does not throw. A crash between append and purge is then
//    retried by the next commit of a reader made from the tally file.
//  - m17: a path value is hashed as its word tokens joined with '-' (`jane.doe`, `jane_doe`, `jane+doe`, `Jane.Doe` all
//    hash like `jane-doe`), so a clear "Jane Doe" anywhere on the site is purged when /customers/jane.doe turns:slug.
// Every new call is guarded (`tally.pending?.`, the 4th commit argument is ignored today), so on today's code each
// test fails by assertion, never by a TypeError or an import error. Zero model, zero network; temp homes only.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { hashText } from '../src/site-memory/subkey.mjs';
import { openSiteMemory } from '../src/site-memory/store.mjs';
import * as readerMod from '../src/site-memory/page-reader.mjs';
import * as tallyMod from '../src/site-memory/tally.mjs';
import { node, snapshot } from './fixtures/site-memory/corpus.mjs';

const { createPageReader } = readerMod;
const T0 = 1_764_000_000_000;
const WS = 'ws1';
const APP = 'app.example';
const APP_ORIGIN = 'https://app.example';
const HASHED_REF = /^https:\/\/app\.example\/:h[a-p]{16}$/;

// ---- hashing, computed independently of the reader ----
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const Hs = (sub, t) => hashText(sub, 'text', t);

// ---- homes, stores, files ----
function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55r3-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const openStore = (home, extra = {}) => openSiteMemory({
  home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec: () => ({ status: 0, stderr: '' }), now: () => T0, allowUnsigned: true, ...extra,
});
const wsDirOf = (home) => join(home, 'data', 'sites', WS);
const siteFileOf = (home) => join(wsDirOf(home), APP + '.jsonl');
const tallyFileOf = (home) => join(wsDirOf(home), APP + '.tally.json');
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).map((p) => join(dir, p))
    .filter((p) => statSync(p).isFile() && basename(p) !== '.key');
}
const fileDigest = (file) => (existsSync(file) ? sha256(readFileSync(file)) : null);

// ---- facts ----
const factsOf = (out) => (Array.isArray(out?.facts) ? out.facts : []);
const pageRefOf = (out) => factsOf(out).filter((f) => f.kind === 'page')[0]?.args[1];

// ---- leaks ----
/** A name made only of the letters a-p could sit by chance inside a hashed ref, so it is searched with a delimiter. */
const leakForms = (name) => (/[^a-p]/.test(name) ? [name] : [`/${name}/`, `/${name}"`, `"${name}"`]);
function assertNoLeak(text, names, label) {
  for (const n of names) for (const form of leakForms(n)) assert.ok(!text.includes(form), `${label}: ${JSON.stringify(n)} is readable (${JSON.stringify(form)})`);
}
function assertNoLeakInFiles(home, names, label) {
  for (const file of filesUnder(home)) assertNoLeak(readFileSync(file, 'utf8'), names, `${label}, in ${file}`);
}
/** Case-insensitive: no byte of any file under the home holds the text, in any letter case. */
function assertNoTextInFiles(home, texts, label) {
  for (const file of filesUnder(home)) {
    const s = readFileSync(file, 'utf8').toLowerCase();
    for (const t of texts) assert.ok(!s.includes(t.toLowerCase()), `${label}: ${JSON.stringify(t)} is readable in ${file}`);
  }
}
function assertNotInHistory(mem, texts, label) {
  const live = JSON.stringify(mem.load(APP).facts).toLowerCase();
  const hist = JSON.stringify(mem.load(APP, { history: true }).facts).toLowerCase();
  for (const t of texts) {
    assert.ok(!live.includes(t.toLowerCase()), `${label}: ${JSON.stringify(t)} is in a live fact`);
    assert.ok(!hist.includes(t.toLowerCase()), `${label}: ${JSON.stringify(t)} is readable with load(site, {history: true})`);
  }
}

// ---- pages ----
/** One app page: a heading, a Refresh button, extra nodes, and three rows that change with k (a new instance each). */
function appPage(path, k, { heading = 'Overview', title = 'Workspace | App', extra = [] } = {}) {
  return snapshot(path, title, [
    node('heading', heading),
    node('button', 'Refresh'),
    ...extra,
    node('table', 'Items', [
      node('row', '', [node('columnheader', 'Item')]),
      ...[0, 1, 2].map((j) => node('row', '', [node('cell', `Qitem vex ${k * 3 + j}`)])),
    ]),
  ], APP_ORIGIN);
}

const newReader = (mem, tally) => createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally, now: () => T0, instancesNeeded: 5 });

/**
 * Every visit as after a restart: the tally is loaded from its file, a new reader is made, the read is committed to the
 * real store through reader.commit with the persist hook (save the tally) and the tally is saved again after.
 */
function persisted(home) {
  const mem = openStore(home);
  const file = tallyFileOf(home);
  let seq = 0;
  const go = (snap) => {
    seq += 1;
    const { tally } = tallyMod.loadTally(file);
    const reader = newReader(mem, tally);
    const out = reader.read(snap, { site: APP, runId: `r3-${seq}`, auditSeq: seq, at: T0 + seq * 1000 });
    assert.equal(out?.failed, undefined, `visit ${seq} (${snap.url}) was read whole`);
    assert.equal(typeof reader.commit, 'function', 'reader.commit(store, site, result) exists');
    const res = reader.commit(mem, APP, out, { persist: () => tallyMod.saveTally(file, tally) });
    tallyMod.saveTally(file, tally);
    return { out, res, tally };
  };
  go.mem = mem;
  go.sub = mem.subkeyFor(APP);
  go.file = siteFileOf(home);
  return go;
}

// =====================================================================================================================
// M3a: only texts the reader really writes in clear (components, window-title parts) make a path literal clear.
// Sabotage map: noteClear counting every non-seg slot again (option, columnheader, headers, page).
describe('M3a hasClearText counts only slots written in clear as a component or a window-title part', () => {
  const TEXT = sha256('m3a|a text HMAC stand-in');
  const cellOf = (s) => sha256(`cell|${s}`).slice(0, 16);
  /** A tally where each slot is present on 5 distinct instances of pattern '/p' (so clear), with no cells. */
  function clearTally(slots) {
    const t = tallyMod.createTally({ instancesNeeded: 5 });
    for (let k = 0; k < 5; k += 1) {
      t.observe({ pattern: '/p', instanceId: `i${k}`, at: T0 + k, slots: slots.map((slot) => ({ slot, cellHash: cellOf(slot) })) });
    }
    for (const s of slots) assert.equal(t.isClear('/p', s), true, `precondition: ${s.split('|')[0]} slot is clear after 5 instances`);
    return t;
  }

  for (const [label, slot] of [
    ['an option slot', `option|c0123456789ab|${TEXT}`],
    ['a columnheader slot', `columnheader|row|${TEXT}`],
    ['a header-set slot', `headers|table|${TEXT}`],
    ['a page slot', `page|window|${TEXT}`],
  ]) {
    test(`${label} that is clear does not make its text a clear site text`, () => {
      const t = clearTally([slot]);
      assert.equal(t.hasClearText(TEXT), false, `${label}: the reader never writes this text in clear on its own, so hasClearText is false`);
    });
  }

  for (const [label, slot] of [
    ['a clear button slot', `button|window|${TEXT}`],
    ['a clear link slot', `link|navigation|${TEXT}`],
    ['a clear heading slot', `heading|main|${TEXT}`],
    ['a clear window-title part', `window|window|${TEXT}`],
  ]) {
    test(`${label} makes its text a clear site text (the clause kept)`, () => {
      assert.equal(clearTally([slot]).hasClearText(TEXT), true, `${label}: the reader writes it in clear`);
    });
  }

  test('a clear button and a clear option of the same text: when the button is retired, the option alone does not count', () => {
    const button = `button|window|${TEXT}`;
    const option = `option|c0123456789ab|${TEXT}`;
    const t = clearTally([button, option]);
    assert.equal(t.hasClearText(TEXT), true, 'precondition: the button is clear');
    // A sixth instance without the button: it is missed and retired; the option stays clear.
    t.observe({ pattern: '/p', instanceId: 'i5', at: T0 + 5, slots: [{ slot: option, cellHash: cellOf(option) }] });
    assert.equal(t.isClear('/p', button), false, 'precondition: the button was retired');
    assert.equal(t.isClear('/p', option), true, 'precondition: the option slot is still clear');
    assert.equal(t.hasClearText(TEXT), false, 'only the clear option slot is left: the text is not shown in clear');
  });

  test('a clear option slot survives a save and load without counting', () => {
    const t = clearTally([`option|c0123456789ab|${TEXT}`, `columnheader|row|${TEXT}`]);
    const back = createTallyFrom(t);
    assert.equal(back.hasClearText(TEXT), false, 'after a round trip the option and header slots still do not count');
  });
  const createTallyFrom = (t) => tallyMod.createTally.fromJSON(JSON.parse(JSON.stringify(t.toJSON())), { instancesNeeded: 5 });

  /** An Owner select [jane, bob, kai] with "kai" missing on visit 3: the select is never all clear (D3.5). */
  const ownerSelect = (k) => node('combobox', 'Owner', ['jane', 'bob', ...(k === 2 ? [] : ['kai'])].map((o) => node('option', o)));
  /** A table whose header set lacks one header on visit 3: the set is never clear, so no header is written in clear. */
  const ownersTable = (k) => node('table', 'Owners', [
    node('row', '', ['jane', ...(k === 2 ? [] : ['Qcol vex'])].map((h) => node('columnheader', h))),
    node('row', '', [node('cell', `Qown vex ${k}`), ...(k === 2 ? [] : [node('cell', `Qown zel ${k}`)])]),
  ]);

  function handleRun(extraOf, visits = 8) {
    const home = freshHome();
    const go = persisted(home);
    const refs = [];
    for (let k = 0; k < visits; k += 1) {
      const { out } = go(appPage('/u/jane/inbox', k, { extra: extraOf(k) }));
      refs.push(pageRefOf(out));
      const label = `/u/jane/inbox visit ${k + 1}`;
      assertNoLeak(JSON.stringify(factsOf(out)), ['jane'], label);
      assertNoLeakInFiles(home, ['jane'], label);
      assert.match(String(pageRefOf(out)), HASHED_REF, `${label}: the handle is content, the page ref stays hashed`);
    }
    assertNoLeak(JSON.stringify(go.mem.load(APP, { history: true }).facts), ['jane'], 'load with history');
    return { home, go, refs };
  }

  test('repro: /u/jane/inbox x8 with an Owner select [jane, bob, kai], "kai" missing once: "jane" is never readable', () => {
    handleRun((k) => [ownerSelect(k)]);
  });

  test('a column header "jane" whose header set is never clear does not make /u/jane/inbox clear', () => {
    handleRun((k) => [ownersTable(k)]);
  });

  test('a real clear button "jane" (6 instances) does make /u/jane/inbox a clear page ref (the clause kept)', () => {
    const home = freshHome();
    const go = persisted(home);
    let out;
    for (let k = 0; k < 6; k += 1) ({ out } = go(appPage('/u/jane/inbox', k, { extra: [node('button', 'jane')] })));
    assert.ok(readFileSync(go.file, 'utf8').includes('"jane"'), 'precondition: the button text is written in clear');
    assert.equal(pageRefOf(out), APP_ORIGIN + '/u/jane/inbox', 'the site shows "jane" in clear, so the literal is clear');
  });
});

// =====================================================================================================================
// M3b: commit(store, site, result, {persist}) saves the tally before the append and after clearPending.
// Sabotage map: persist after the append, persist not called after clearPending, append despite persist failing.
const WREN = 'Wren Oxley';
const ticketPage = (i) => snapshot(`/tickets/${5001 + i}`, 'Ticket | App', [
  node('heading', 'Ticket'), node('text', WREN), node('button', 'Save'),
], APP_ORIGIN);
const teamPage = () => snapshot('/team', 'Team | App', [node('table', 'Team', [
  node('row', '', [node('columnheader', 'Name')]),
  ...[WREN, 'Quon Ilex', 'Qir Vash'].map((n) => node('row', '', [node('cell', n)])),
])], APP_ORIGIN);
const projectsPage = (k) => snapshot('/projects', 'Projects | App', [node('table', 'Projects', [
  node('row', '', [node('columnheader', 'Project')]),
  ...[0, 1, 2].map((j) => node('row', '', [node('cell', `Qproj vel ${k * 3 + j}`)])),
])], APP_ORIGIN);

const pendingOf = (tally) => (typeof tally?.pending === 'function' ? tally.pending() : []);
const hasPendingText = (list, hash) => Array.isArray(list) && list.some((x) => x?.kind === 'text' && x?.hash === hash);

let seqAll = 0;
function readOn(reader, snap) {
  seqAll += 1;
  const out = reader.read(snap, { site: APP, runId: `m3b-${seqAll}`, auditSeq: seqAll, at: T0 + seqAll * 1000 });
  assert.equal(out?.failed, undefined, `read ${seqAll} was whole`);
  return out;
}
const assertCellRetired = (team, hw) => assert.ok(Array.isArray(team.retired) && team.retired.some((x) => x?.reason === 'cell' && String(x?.slot).endsWith(hw)),
  'precondition: the team list retires the chip slot as a cell');

describe('M3b the tally is persisted by commit before the append and after the purge', () => {
  test('crash before the purge (tally not saved after): a reader made from the tally file purges the name on its next commit', () => {
    const home = freshHome();
    const tfile = tallyFileOf(home);
    const state = { armed: false, fired: 0 };
    const hasTmp = () => existsSync(wsDirOf(home)) && readdirSync(wsDirOf(home)).some((n) => n.endsWith('.tmp'));
    // The purge is a whole-file rewrite (a temp file exists); an in-place append has none. Only the purge crashes.
    const beforeRename = () => {
      if (!state.armed || !hasTmp()) return;
      state.armed = false;
      state.fired += 1;
      throw new Error('crash');
    };
    const mem = openStore(home, { hooks: { beforeRename } });
    const hw = Hs(mem.subkeyFor(APP), WREN);
    const fromFile = () => {
      const { tally } = tallyMod.loadTally(tfile);
      return { tally, reader: newReader(mem, tally) };
    };
    const persistOf = (tally) => () => tallyMod.saveTally(tfile, tally);

    for (let i = 0; i < 6; i += 1) {
      const { tally, reader } = fromFile();
      reader.commit(mem, APP, readOn(reader, ticketPage(i)), { persist: persistOf(tally) });
      tallyMod.saveTally(tfile, tally);
    }
    assert.ok(readFileSync(siteFileOf(home), 'utf8').includes(WREN), 'precondition: the chip went clear on 6 tickets');

    {
      const { tally, reader } = fromFile();
      const team = readOn(reader, teamPage());
      assertCellRetired(team, hw);
      state.armed = true;
      let res;
      let thrown = null;
      try { res = reader.commit(mem, APP, team, { persist: persistOf(tally) }); } catch (e) { thrown = e; }
      assert.equal(state.fired, 1, 'the crash hit the purge once');
      assert.ok(thrown !== null || typeof res?.error === 'string', 'the crash is surfaced (thrown, or as the failure result {error})');
      if (thrown === null) assert.equal(res.purged, 0, 'nothing was purged');
      // The process dies here: this tally is never saved again.
    }
    assert.ok(readFileSync(siteFileOf(home), 'utf8').includes(WREN), 'precondition: the append went through, the purge did not');
    assert.ok(hasPendingText(pendingOf(tallyMod.loadTally(tfile).tally), hw),
      'the pending purge of this read was on disk before the append (commit called persist first)');

    // Restart: a new reader from the tally file, an unrelated page.
    const { tally, reader } = fromFile();
    const next = readOn(reader, projectsPage(0));
    let calls = 0;
    const res2 = reader.commit(mem, APP, next, { persist: () => { calls += 1; tallyMod.saveTally(tfile, tally); } });
    assert.equal(res2?.error, undefined, 'the retry succeeds');
    assert.ok(Number.isSafeInteger(res2?.purged) && res2.purged >= 1, `the next commit after the crash purges the name (purged ${res2?.purged})`);
    assertNoTextInFiles(home, [WREN], 'M3b crash');
    assertNotInHistory(mem, [WREN], 'M3b crash');
    assert.equal(calls, 2, 'persist ran before the append and again after clearPending');
    assert.deepEqual(pendingOf(tallyMod.loadTally(tfile).tally), [], 'nothing pending on disk after the purge (persist ran after clearPending)');
    assert.ok(mem.load(APP).facts.some((f) => f.kind === 'component' && f.args[3] === hw), 'the chip is still located by its hash');
  });

  test('persist throwing before the append: nothing appended (file absent), PERSIST_FAILED, no throw', () => {
    const home = freshHome();
    const mem = openStore(home);
    const reader = newReader(mem, tallyMod.createTally({ instancesNeeded: 5 }));
    const out = readOn(reader, ticketPage(0));
    assert.ok(factsOf(out).length > 0, 'precondition: the read has facts to append');
    let res;
    let thrown = null;
    try { res = reader.commit(mem, APP, out, { persist: () => { throw new Error('disk full'); } }); } catch (e) { thrown = e; }
    assert.equal(thrown, null, `commit threw ${thrown?.message}; a failed persist is returned, not thrown`);
    assert.equal(res?.error, 'PERSIST_FAILED');
    assert.equal(res?.appended, 0);
    assert.equal(res?.purged, 0);
    assert.ok(Number.isSafeInteger(res?.pending), 'commit says how many purges are pending');
    assert.ok(Object.hasOwn(res, 'digest') && Object.hasOwn(res, 'digests'), 'the result keeps digest and digests');
    assert.equal(existsSync(siteFileOf(home)), false, 'nothing was written: the site file does not exist');
  });

  test('persist throwing with a purge pending: the file is unchanged byte for byte and the purge stays pending', () => {
    const home = freshHome();
    const file = siteFileOf(home);
    const mem = openStore(home);
    const tally = tallyMod.createTally({ instancesNeeded: 5 });
    const reader = newReader(mem, tally);
    const hw = Hs(mem.subkeyFor(APP), WREN);
    for (let i = 0; i < 5; i += 1) reader.commit(mem, APP, readOn(reader, ticketPage(i)));
    const team = readOn(reader, teamPage());
    assertCellRetired(team, hw);
    const before = readFileSync(file);
    assert.ok(before.toString('utf8').includes(WREN), 'precondition: the chip went clear');
    let res;
    let thrown = null;
    try { res = reader.commit(mem, APP, team, { persist: () => { throw new Error('disk full'); } }); } catch (e) { thrown = e; }
    assert.equal(thrown, null, `commit threw ${thrown?.message}`);
    assert.equal(res?.error, 'PERSIST_FAILED');
    assert.equal(res?.appended, 0);
    assert.equal(res?.purged, 0);
    assert.ok(Number.isSafeInteger(res?.pending) && res.pending >= 1, 'the retired text is counted as pending');
    assert.ok(readFileSync(file).equals(before), 'the site file is unchanged: nothing appended, nothing purged');
    assert.ok(hasPendingText(pendingOf(tally), hw), 'the retired text is still pending in the tally');
  });

  test('persist is called with no arguments: twice when something is pending (before append, after clearPending), else once before the append', () => {
    const home = freshHome();
    const file = siteFileOf(home);
    const mem = openStore(home);
    const tally = tallyMod.createTally({ instancesNeeded: 5 });
    const reader = newReader(mem, tally);
    const hw = Hs(mem.subkeyFor(APP), WREN);
    let calls = [];
    const persist = (...args) => { calls.push({ argc: args.length, file: fileDigest(file), pending: pendingOf(tally) }); };

    for (let i = 0; i < 5; i += 1) {
      const out = readOn(reader, ticketPage(i));
      const before = fileDigest(file);
      calls = [];
      reader.commit(mem, APP, out, { persist });
      assert.equal(calls.length, 1, `ticket ${i + 1}, nothing pending: persist is called exactly once`);
      assert.equal(calls[0].argc, 0, 'persist is called with no arguments');
      assert.equal(calls[0].file, before, `ticket ${i + 1}: persist runs before the append`);
      // Only the first commit must append: a re-read of the same ticket page re-emits facts that are already live, so
      // later appends are idempotent and the file digest is correctly unchanged.
      if (i === 0) assert.notEqual(fileDigest(file), before, 'ticket 1: precondition: the first commit appended');
    }

    const team = readOn(reader, teamPage());
    assertCellRetired(team, hw);
    const before = fileDigest(file);
    calls = [];
    const res = reader.commit(mem, APP, team, { persist });
    assert.ok(Number.isSafeInteger(res?.purged) && res.purged >= 1, 'precondition: this commit purged');
    assert.equal(calls.length, 2, 'something pending: persist is called exactly twice');
    assert.equal(calls[0].file, before, 'first call: before the append');
    assert.ok(hasPendingText(calls[0].pending, hw), 'first call: the pending list of this read is in the tally being saved');
    assert.deepEqual(calls[1].pending, [], 'second call: after clearPending');
    assert.equal(calls[1].file, fileDigest(file), 'second call: after the purge rewrote the file');
    assert.ok(calls.every((c) => c.argc === 0), 'no arguments');

    const out = readOn(reader, projectsPage(0));
    const before2 = fileDigest(file);
    calls = [];
    reader.commit(mem, APP, out, { persist });
    assert.equal(calls.length, 1, 'nothing pending again: persist is called once');
    assert.equal(calls[0].file, before2, 'before the append');
  });
});

// =====================================================================================================================
// m17: a path value is hashed as its word tokens joined with '-', so dot, plus and underscore handles purge alike.
// "Signed in as Jane Doe" is clear on /settings (an account button), a page not linked to /customers/<value> and not
// the heading's text, so only the token window of the varying value can find it there (the reviewer's m17 case: the
// heading itself is already purged by its own pattern's retirement on today's code).
// Sabotage map: segSlot hashing the raw lower-cased segment again (dot and plus handles survive on /settings).
describe('m17 a path value is hashed as its word tokens joined with "-"', () => {
  /** Holds the name's tokens but is not the heading's text, so only the varying value's token window can purge it. */
  const SIGNED_IN = 'Signed in as Jane Doe';
  for (const seg of ['jane.doe', 'jane_doe', 'jane+doe', 'Jane.Doe']) {
    test(`/customers/${seg} x6 ("Jane Doe" heading and title, also clear on /settings), then /customers/kai.lee x3: "Jane Doe" purged`, () => {
      const home = freshHome();
      const go = persisted(home);
      for (let k = 0; k < 5; k += 1) go(appPage('/settings', k, { heading: 'Settings', extra: [node('button', SIGNED_IN)] }));
      for (let k = 5; k < 11; k += 1) go(appPage(`/customers/${seg}`, k, { heading: 'Jane Doe', title: 'Jane Doe | Customer' }));
      const before = readFileSync(go.file, 'utf8');
      assert.ok(before.includes(`"Jane Doe"`), 'precondition: the heading "Jane Doe" went clear');
      assert.ok(before.includes(SIGNED_IN), 'precondition: the /settings account button went clear');
      for (let k = 11; k < 14; k += 1) go(appPage('/customers/kai.lee', k, { heading: 'Kai Lee', title: 'Kai Lee | Customer' }));
      assertNoTextInFiles(home, ['Jane Doe', seg, 'kai.lee', 'Kai Lee'], `m17 ${seg}`);
      assertNotInHistory(go.mem, ['Jane Doe', seg], `m17 ${seg}`);
      const hj = Hs(go.sub, 'Jane Doe');
      assert.ok(go.mem.load(APP).facts.some((f) => f.kind === 'component' && f.args[3] === hj), '"Jane Doe" is still located by its hash');
    });
  }

  test('guard: /customers/jane.doe x8 with an Owner select [jane-doe, bob, kai] ("kai" missing once): the page ref stays hashed', () => {
    const home = freshHome();
    const go = persisted(home);
    for (let k = 0; k < 8; k += 1) {
      const sel = node('combobox', 'Owner', ['jane-doe', 'bob', ...(k === 2 ? [] : ['kai'])].map((o) => node('option', o)));
      const { out } = go(appPage('/customers/jane.doe', k, { extra: [sel] }));
      const label = `/customers/jane.doe visit ${k + 1}`;
      assert.match(String(pageRefOf(out)), HASHED_REF, `${label}: an option is no clear site text, the ref stays hashed`);
      assertNoTextInFiles(home, ['jane.doe', 'jane-doe'], label);
    }
  });
});

// =====================================================================================================================
// Round 4, M4a: a path literal made clear by a clear site text (the M3a clause) dies with that text. When the text is
// retired (it turns up as a table cell, so it is data) and purged, every fact carrying the clear page ref made from it is
// purged too: no live fact, no history fact and no byte of the site file holds the path; later reads use a hashed ref.
// Sabotage map: refRetired checking only page hashes and literals (not the purged 'text' hashes of its path segments).
describe('M4a a clear page ref unlocked by a clear text is purged when that text is retired', () => {
  /** /team: a table whose cells are names; `names` go in as cells (data), next to two fixed fillers. */
  const teamOf = (names) => snapshot('/team', 'Team | App', [node('table', 'Team', [
    node('row', '', [node('columnheader', 'Name')]),
    ...[...names, 'Quon Ilex', 'Qir Vash'].map((n) => node('row', '', [node('cell', n)])),
  ])], APP_ORIGIN);
  const settingsWith = (k, handle) => appPage('/settings', k, { heading: 'Settings', extra: [node('button', handle)] });
  /** Every string argument of every fact (live, or with history) that holds the text. */
  const factsHolding = (mem, text, opts) => (mem.load(APP, opts).facts ?? [])
    .filter((f) => Array.isArray(f?.args) && f.args.some((x) => typeof x === 'string' && x.includes(text)));

  /** Steps 1 and 2: the handle is a clear button on /settings x12, then /u/<handle>/inbox x6 has a clear page ref. */
  function unlock(home, handle) {
    const go = persisted(home);
    for (let k = 0; k < 12; k += 1) go(settingsWith(k, handle));
    assert.ok(readFileSync(go.file, 'utf8').includes(`"${handle}"`), `precondition: the button "${handle}" is written in clear`);
    const path = `/u/${handle}/inbox`;
    let out;
    for (let k = 12; k < 18; k += 1) ({ out } = go(appPage(path, k)));
    assert.equal(pageRefOf(out), APP_ORIGIN + path, `precondition (M3a clause): "${handle}" is shown in clear, so ${path} is a clear page ref`);
    assert.ok(factsHolding(go.mem, `/u/${handle}/`).length > 0, `precondition: live facts carry the clear ref ${path}`);
    return go;
  }

  for (const handle of ['jane', 'jane-doe']) {
    test(`repro: clear button "${handle}", then /u/${handle}/inbox clear, then "${handle}" as a /team cell: no "/u/${handle}/" anywhere`, () => {
      const home = freshHome();
      const go = unlock(home, handle);
      const needle = `/u/${handle}/`;

      // Step 3: the handle is a table cell, so it is data: the button is retired and purged.
      const { out: team, res } = go(teamOf([handle]));
      const hj = Hs(go.sub, handle);
      assertCellRetired(team, hj);
      assert.equal(res?.error, undefined, 'the commit of /team succeeded');
      assert.ok(Number.isSafeInteger(res?.purged) && res.purged >= 1, `precondition: the retired button was purged (purged ${res?.purged})`);
      assert.ok(!readFileSync(go.file, 'utf8').includes(`"${handle}"`), `precondition: the button text "${handle}" is no longer readable`);

      const live = factsHolding(go.mem, needle);
      assert.deepEqual(live.map((f) => f.kind), [], `no live fact carries a ref with ${needle} (the clear ref was made from the purged text)`);
      const hist = factsHolding(go.mem, needle, { history: true });
      assert.deepEqual(hist.map((f) => f.kind), [], `no fact read with load(site, {history: true}) carries ${needle}`);
      for (const file of filesUnder(home)) {
        assert.ok(!readFileSync(file, 'utf8').includes(needle), `the byte string ${JSON.stringify(needle)} is readable in ${file}`);
      }

      // Later reads of the same page: a hashed ref, and the path stays unreadable.
      const { out: again } = go(appPage(`/u/${handle}/inbox`, 18));
      assert.match(String(pageRefOf(again)), HASHED_REF, 'after the purge the page ref is hashed');
      for (const file of filesUnder(home)) {
        assert.ok(!readFileSync(file, 'utf8').includes(needle), `after a later read, ${JSON.stringify(needle)} is readable in ${file}`);
      }
      assert.deepEqual(factsHolding(go.mem, needle, { history: true }).map((f) => f.kind), [], `after a later read, no fact carries ${needle}`);
    });
  }

  test('control: a clear button "bob" never seen as a cell keeps /u/bob/inbox clear through a /team commit', () => {
    const home = freshHome();
    const go = unlock(home, 'bob');
    const { res } = go(teamOf(['Qel Varn']));
    assert.equal(res?.error, undefined, 'the commit of /team succeeded');
    assert.ok(readFileSync(go.file, 'utf8').includes('"bob"'), 'the button "bob" is still written in clear');
    assert.ok(factsHolding(go.mem, '/u/bob/').some((f) => f.kind === 'page'), 'the clear page ref /u/bob/inbox is still live');
    const { out } = go(appPage('/u/bob/inbox', 18));
    assert.equal(pageRefOf(out), APP_ORIGIN + '/u/bob/inbox', 'a later read still uses the clear page ref');
  });
});
