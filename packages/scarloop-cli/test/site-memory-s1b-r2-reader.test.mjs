// The site memory exists so the AI knows a site's pages and controls from what code saw, while names, tenants and
// handles never land readable in the store. These tests pin the decided rules for the code round:
//  - m10 + M1b: a literal path segment is clear only when it is a ROUTE_WORDS word (a pinned, frozen list exported by
//    page-reader.mjs) or its text HMAC equals a text the tally already holds clear (tally.hasClearText). Any other
//    literal is content: hashed in the page ref, however many instances. Variance is judged on the SKELETON (segment
//    count,:id positions, the route words, ':v' for content), never on the page's roles, so one button more or less on
//    a page does not hide that a handle or tenant changed.
//  - M1c: when a position becomes:slug, every clear slot of the page patterns that held the old literal is retired
//    (read().retired reason 'pattern'), and commit purges every live clear fact whose text holds the old literal as a
//    run of word tokens (joined with '-', '_' or nothing), so "Priya Sharma" goes when /u/priya/... is shown to vary.
//  - M2b + m13: the tally keeps a persisted pending list of what it retired; reader.commit always works from it, calls
//    store.purgeMatching (the predicate runs over live facts under the store lock), clears the items only after that
//    succeeded, and on a failed purge returns {appended, purged: 0, pending, error} instead of throwing.
//  - m11: commit returns {appended, purged, digest, digests: {append, purge}}, each the sha256 of the file at that moment.
// Every new call is guarded (`tally.pending?.`, `store.purgeMatching`, `readerMod.ROUTE_WORDS`), so on today's code
// each test fails by assertion, never by a TypeError or an import error. Zero model, zero network; temp homes only.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { FACT_KINDS, makeFact } from '../src/site-memory/facts.mjs';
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
const HEX64 = /^[0-9a-f]{64}$/;
const HASHED_REF = /^https:\/\/app\.example\/:h[a-p]{16}$/;

// ---- hashing, computed independently of the reader ----
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const Hs = (sub, t) => hashText(sub, 'text', t);
const letters = (hex) => [...hex.slice(0, 16)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
const hashedRefS = (sub, pattern) => `${APP_ORIGIN}/:h${letters(Hs(sub, pattern))}`;

// ---- homes, stores, files ----
function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55r2-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const openStore = (home, extra = {}) => openSiteMemory({
  home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec: () => ({ status: 0, stderr: '' }), now: () => T0, allowUnsigned: true, ...extra,
});
const wsDirOf = (home) => join(home, 'data', 'sites', WS);
const siteFileOf = (home) => join(wsDirOf(home), APP + '.jsonl');
const tallyFileOf = (home) => join(wsDirOf(home), APP + '.tally.json');
const lockFileOf = (home) => join(wsDirOf(home), '.' + APP + '.lock');
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).map((p) => join(dir, p))
    .filter((p) => statSync(p).isFile() && basename(p) !== '.key');
}

// ---- facts ----
const factsOf = (out) => (Array.isArray(out?.facts) ? out.facts : []);
const ofKind = (facts, kind) => facts.filter((f) => f.kind === kind);
const pageRefOf = (out) => ofKind(factsOf(out), 'page')[0]?.args[1];
/** Non-hashed facts with key-derived parts masked: ids -> '*', hashed refs -> ':H' (as the T3 differential test). */
function clearProjection(facts) {
  const out = new Set();
  for (const f of facts) {
    if (f.hashed) continue;
    const types = FACT_KINDS[f.kind].types;
    out.add(JSON.stringify([f.kind, ...f.args.map((a, i) => {
      if (types[i] === 'id') return '*';
      if (types[i] === 'ref') return String(a).replace(/:h[a-p]{16}/g, ':H');
      return a;
    })]));
  }
  return out;
}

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

/**
 * Every visit as after a restart: the tally is loaded from its file, a new reader is made, the read is committed to the
 * real store through reader.commit (with the persist hook) and the tally saved again. Nothing a reader keeps in memory
 * survives a visit.
 */
function persisted(home) {
  const mem = openStore(home);
  const file = tallyFileOf(home);
  let seq = 0;
  const go = (snap) => {
    seq += 1;
    const { tally } = tallyMod.loadTally(file);
    const reader = createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally, now: () => T0, instancesNeeded: 5 });
    const out = reader.read(snap, { site: APP, runId: `r2-${seq}`, auditSeq: seq, at: T0 + seq * 1000 });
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

// ROUTE_WORDS, literals hashed by default, variance judged on the skeleton. Sabotage map: a literal clear after 5
// instances again (m10), page roles back in the variance key (M1b), a route word treated as content (c), hasClearText
// ignored (d).
const EXPECTED_ROUTE_WORDS = [
  'activity', 'admin', 'billing', 'companies', 'contacts', 'customers', 'dashboard', 'home', 'inbox', 'invoices', 'items',
  'lines', 'login', 'new', 'orders', 'projects', 'reports', 'search', 'settings', 'tickets', 'u', 'users',
];

describe('m10 + M1b path literals are content unless a route word or a clear site text', () => {
  test('(e) ROUTE_WORDS is exported, frozen, sorted, unique, lower-case a-z and hyphen only, and exactly the pinned list', () => {
    const W = readerMod.ROUTE_WORDS;
    assert.ok(Array.isArray(W), 'page-reader.mjs exports ROUTE_WORDS, an array');
    assert.ok(Object.isFrozen(W), 'ROUTE_WORDS is frozen');
    for (const w of W) assert.match(String(w), /^[a-z]+(-[a-z]+)*$/, `a route word is lower-case a-z and hyphen only: ${JSON.stringify(w)}`);
    assert.deepEqual([...W], [...W].sort(), 'sorted');
    assert.equal(new Set(W).size, W.length, 'no duplicates');
    assert.deepEqual([...W], EXPECTED_ROUTE_WORDS, 'the pinned list (the 16 of the decision plus the corpus structure words)');
  });

  test('(a) own vs other profile: /u/jane/inbox x6 with "Edit profile", then /u/bob/inbox x6 without: neither name readable', () => {
    const home = freshHome();
    const go = persisted(home);
    const names = ['jane', 'bob'];
    for (let k = 0; k < 6; k += 1) {
      const { out } = go(appPage('/u/jane/inbox', k, { extra: [node('button', 'Edit profile')] }));
      const label = `/u/jane/inbox visit ${k + 1}`;
      assertNoLeak(JSON.stringify(factsOf(out)), names, label);
      assertNoLeakInFiles(home, names, label);
      assert.match(String(pageRefOf(out)), HASHED_REF, `${label}: one value only, the ref stays hashed`);
    }
    const allowed = [APP_ORIGIN + '/u/:slug/inbox', hashedRefS(go.sub, '/u/:slug/inbox')];
    for (let k = 6; k < 12; k += 1) {
      const { out } = go(appPage('/u/bob/inbox', k));
      const label = `/u/bob/inbox visit ${k - 5} (no "Edit profile" button)`;
      assertNoLeak(JSON.stringify(factsOf(out)), names, label);
      assertNoLeakInFiles(home, names, label);
      assert.ok(allowed.includes(pageRefOf(out)), `${label}: a second value under one skeleton is :slug, whatever the page's buttons`);
    }
    assertNoLeak(JSON.stringify(go.mem.load(APP, { history: true }).facts), names, 'load with history');
  });

  /** The tenant pair of (b): 6 visits of the first tenant, 6 of the second whose page has one extra "Billing" link. */
  function tenantPair(first, second) {
    const home = freshHome();
    const go = persisted(home);
    const names = [first, second];
    const all = [];
    for (let k = 0; k < 12; k += 1) {
      const path = k < 6 ? `/${first}/tickets` : `/${second}/tickets`;
      const { out } = go(appPage(path, k, { heading: 'Queue', extra: k < 6 ? [] : [node('link', 'Billing')] }));
      all.push(...factsOf(out));
      const label = `${path} visit ${k < 6 ? k + 1 : k - 5}`;
      assertNoLeak(JSON.stringify(factsOf(out)), names, label);
      assertNoLeakInFiles(home, names, label);
      if (k < 6) assert.match(String(pageRefOf(out)), HASHED_REF, `${label}: a sole tenant is content: hashed`);
      else {
        const allowed = [APP_ORIGIN + '/:slug/tickets', hashedRefS(go.sub, '/:slug/tickets')];
        assert.ok(allowed.includes(pageRefOf(out)), `${label}: the second tenant (one more link) is :slug`);
      }
    }
    return { all };
  }

  test('(b) tenant then tenant with one more feature: neither readable; two such pairs keep the same clear facts', () => {
    const a = tenantPair('acme-corp', 'globex');
    const b = tenantPair('initech-co', 'umbrella');
    const pa = [...clearProjection(a.all)].sort();
    const pb = [...clearProjection(b.all)].sort();
    assert.ok(pa.length > 0, 'the run produced clear facts');
    assert.deepEqual(pa, pb, 'what is kept in clear does not depend on the tenant');
  });

  test('(c) /tickets, /settings and /inbox on 5+ instances each are clear and stay three distinct page refs', () => {
    const home = freshHome();
    const go = persisted(home);
    const paths = ['/tickets', '/settings', '/inbox'];
    const last = {};
    for (let k = 0; k < 6; k += 1) {
      for (const [n, p] of paths.entries()) {
        const { out } = go(appPage(p, k * 3 + n));
        last[p] = pageRefOf(out);
        if (k < 4) assert.notEqual(last[p], APP_ORIGIN + p, `${p} visit ${k + 1}: the page slot is not clear before 5 instances`);
      }
    }
    for (const p of paths) assert.equal(last[p], APP_ORIGIN + p, `${p}: a route word, clear after 5 instances, its own page`);
    assert.equal(new Set(Object.values(last)).size, 3, 'three route words are three routes, never one route with a varying word');
  });

  test('(d) a literal equal to a text the site holds clear is clear; the same path on a site without that text is hashed', () => {
    const run = (withArchiveLink) => {
      const home = freshHome();
      const go = persisted(home);
      for (let k = 0; k < 6; k += 1) {
        go(appPage('/tickets', k, { extra: withArchiveLink ? [node('link', 'archive')] : [] }));
      }
      let out;
      for (let k = 6; k < 12; k += 1) ({ out } = go(appPage('/archive', k, { heading: 'Archive' })));
      return { ref: pageRefOf(out), home };
    };
    const withText = run(true);
    const control = run(false);
    assert.equal(withText.ref, APP_ORIGIN + '/archive', 'the "archive" link is clear on /tickets, so /archive is a route of the site');
    assert.match(String(control.ref), HASHED_REF, 'control: no clear "archive" text on the site, so "archive" is content: hashed');
    assertNoLeakInFiles(control.home, ['/archive'], 'control');
  });

  test('m10 a sole handle or a sole one-word tenant never goes clear (8 instances)', () => {
    for (const [path, names] of [['/u/ravi/settings', ['ravi']], ['/globex/tickets', ['globex']], ['/team/priya/settings', ['priya']]]) {
      const home = freshHome();
      const go = persisted(home);
      for (let k = 0; k < 8; k += 1) {
        const { out } = go(appPage(path, k));
        const label = `${path} visit ${k + 1}`;
        assert.match(String(pageRefOf(out)), HASHED_REF, `${label}: the ref stays hashed`);
        assertNoLeak(JSON.stringify(factsOf(out)), names, label);
        assertNoLeakInFiles(home, names, label);
      }
    }
  });
});

// =====================================================================================================================
// M1c: texts that went clear under the old literal's pattern are retired (reason 'pattern') and purged by their
// tokens. Sabotage map: no pattern retirement when a position turns:slug, purge by page ref only, token windows not
// joined with '-' (the hyphenated segment survives).
describe('M1c texts earned under a pattern that turned out to hold a name are purged', () => {
  /** n visits of the first value, then m of the second; returns the first read of the second value. */
  function run({ first, second, n = 6, m = 3 }) {
    const home = freshHome();
    const go = persisted(home);
    for (let k = 0; k < n; k += 1) go(first(k));
    const before = readFileSync(go.file, 'utf8');
    let firstOfSecond = null;
    for (let k = n; k < n + m; k += 1) {
      const { out } = go(second(k));
      firstOfSecond ??= out;
    }
    return { home, go, before, firstOfSecond };
  }
  const reasonsOf = (out) => (Array.isArray(out?.retired) ? out.retired.map((r) => r?.reason) : []);

  test('/u/priya/inbox x6 with "Priya Sharma" as heading and title part, then /u/ravi/inbox x3: no "priya" in any byte', () => {
    const { home, go, before, firstOfSecond } = run({
      first: (k) => appPage('/u/priya/inbox', k, { heading: 'Priya Sharma', title: 'Priya Sharma | Inbox' }),
      second: (k) => appPage('/u/ravi/inbox', k, { heading: 'Ravi Kumar', title: 'Ravi Kumar | Inbox' }),
    });
    assert.ok(before.includes('Priya Sharma'), 'precondition: on all 6 instances of its page, the name went clear (D3.1)');
    assert.ok(reasonsOf(firstOfSecond).includes('pattern'),
      `the second value retires the clear slots of the old pattern with reason 'pattern' (got ${JSON.stringify(reasonsOf(firstOfSecond))})`);
    assertNoTextInFiles(home, ['Priya Sharma', 'priya', 'ravi'], 'M1c priya');
    assertNotInHistory(go.mem, ['Priya Sharma', 'priya'], 'M1c priya');
    const live = go.mem.load(APP).facts;
    const hp = Hs(go.sub, 'Priya Sharma');
    assert.ok(live.some((f) => f.kind === 'component' && f.args[2] === 'heading' && f.args[3] === hp),
      'the heading is still located by its hashed name');
  });

  test('a hyphenated segment /customers/john-smith-ltd equal to the heading "John Smith Ltd" is purged when a second customer appears', () => {
    const { home, go, before, firstOfSecond } = run({
      first: (k) => appPage('/customers/john-smith-ltd', k, { heading: 'John Smith Ltd', title: 'Customer | App' }),
      second: (k) => appPage('/customers/acme-holdings', k, { heading: 'Acme Holdings', title: 'Customer | App' }),
    });
    assert.ok(before.includes('John Smith Ltd'), 'precondition: the heading went clear on its own page');
    assert.ok(reasonsOf(firstOfSecond).includes('pattern'), "the old pattern's clear slots are retired with reason 'pattern'");
    assertNoTextInFiles(home, ['John Smith Ltd', 'john-smith-ltd', 'acme-holdings', 'Acme Holdings'], 'M1c john-smith-ltd');
    assertNotInHistory(go.mem, ['John Smith Ltd', 'john-smith-ltd'], 'M1c john-smith-ltd');
    const hj = Hs(go.sub, 'John Smith Ltd');
    assert.ok(go.mem.load(APP).facts.some((f) => f.kind === 'component' && f.args[2] === 'heading' && f.args[3] === hj),
      'the heading is still located by its hashed name');
  });
});

// =====================================================================================================================
// M2b + m13: pending purges are kept by the tally, retried by every commit, and decided under the store lock.
// Sabotage map: pending cleared before the purge succeeded, commit working from result.retired only, commit rethrowing
// after the append, the purge's keys taken from a load outside the lock.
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

function pendingOf(tally, label) {
  assert.equal(typeof tally?.pending, 'function', `${label}: tally.pending() must exist`);
  const p = tally.pending();
  assert.ok(Array.isArray(p), `${label}: pending() is an array`);
  return p;
}

/** A reader with its own tally over `mem`, reading with rising run ids. */
function readerOn(mem, tally, startSeq = 0) {
  const reader = createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally, now: () => T0, instancesNeeded: 5 });
  let seq = startSeq;
  const read = (snap) => {
    seq += 1;
    const out = reader.read(snap, { site: APP, runId: `m2b-${seq}`, auditSeq: seq, at: T0 + seq * 1000 });
    assert.equal(out?.failed, undefined, `read ${seq} was whole`);
    return out;
  };
  return { reader, read, seq: () => seq };
}

/** 5 tickets with the chip, committed; then the team list with that name as a cell, read (not committed). */
function chipThenCell(mem, tally) {
  const r = readerOn(mem, tally);
  assert.equal(typeof r.reader.commit, 'function', 'reader.commit exists');
  for (let i = 0; i < 5; i += 1) r.reader.commit(mem, APP, r.read(ticketPage(i)));
  const team = r.read(teamPage());
  const hw = Hs(mem.subkeyFor(APP), WREN);
  assert.ok(Array.isArray(team.retired) && team.retired.some((x) => x?.reason === 'cell' && String(x?.slot).endsWith(hw)),
    'precondition: the chip slot is retired as a cell by the team list');
  return { ...r, team, hw };
}

/**
 * A store whose next purge fails once. 'changed': the purge's rewrite finds the file replaced (same bytes, new inode)
 * -> STORE_CHANGED. 'locked': during the append a live foreign lock takes the place of the append's own lock, so the
 * purge that follows waits 50 ms -> STORE_LOCKED.
 */
function failingStore(home, mode) {
  const state = { armed: false, fired: 0 };
  const hasTmp = () => existsSync(wsDirOf(home)) && readdirSync(wsDirOf(home)).some((n) => n.endsWith('.tmp'));
  const beforeRename = (f) => {
    if (!state.armed) return;
    if (mode === 'changed' && hasTmp()) {
      state.armed = false;
      state.fired += 1;
      const staged = join(home, 'replacement.jsonl');
      writeFileSync(staged, readFileSync(f), { mode: 0o600 });
      renameSync(staged, f);
    } else if (mode === 'locked' && !hasTmp()) {
      state.armed = false;
      state.fired += 1;
      const staged = join(home, 'foreign.lock');
      writeFileSync(staged, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
      renameSync(staged, lockFileOf(home));
    }
  };
  const mem = openStore(home, { hooks: { beforeRename }, ...(mode === 'locked' ? { lockTimeoutMs: 50 } : {}) });
  return { mem, state };
}

function failThenRetry(mode, { roundTrip }) {
  const code = mode === 'changed' ? 'STORE_CHANGED' : 'STORE_LOCKED';
  const home = freshHome();
  const file = siteFileOf(home);
  const { mem, state } = failingStore(home, mode);
  const tally = tallyMod.createTally({ instancesNeeded: 5 });
  const { reader, read, team, hw, seq } = chipThenCell(mem, tally);
  assert.ok(readFileSync(file, 'utf8').includes(WREN), 'precondition: the chip went clear on 5 tickets');

  state.armed = true;
  let res;
  let thrown = null;
  try { res = reader.commit(mem, APP, team); } catch (e) { thrown = e; }
  if (mode === 'locked') rmSync(lockFileOf(home), { force: true });
  assert.equal(state.fired, 1, 'the failure was injected once');
  assert.equal(thrown, null, `commit threw ${thrown?.code ?? thrown?.message} after the append succeeded; it must return {error} and keep the purge pending`);
  assert.equal(res?.error, code, 'commit names the failure');
  assert.equal(res?.purged, 0);
  assert.ok(Number.isSafeInteger(res?.appended) && res.appended >= 1, 'the append went through');
  assert.ok(Number.isSafeInteger(res?.pending) && res.pending >= 1, 'commit says how many purges are still pending');
  assert.ok(pendingOf(tally, 'after the failed purge').some((x) => x?.kind === 'text' && x?.hash === hw), 'the retired text is still pending');
  assert.ok(mem.load(APP).facts.some((f) => f.kind === 'component_text' && f.args[1] === WREN), 'the clear text is still live (nothing hidden)');
  assert.equal(res?.digest, sha256(readFileSync(file)), 'digest = the file after the last write that succeeded (the append)');

  // The retry: the same reader, or (roundTrip) a new reader made from the tally saved to its file and loaded again.
  let retryReader = reader;
  let retryRead = read;
  let retryTally = tally;
  if (roundTrip) {
    const tfile = tallyFileOf(home);
    tallyMod.saveTally(tfile, tally);
    retryTally = tallyMod.loadTally(tfile).tally;
    ({ reader: retryReader, read: retryRead } = readerOn(mem, retryTally, seq()));
  }
  const next = retryRead(projectsPage(0));
  assert.deepEqual(next.retired, [], 'the unrelated list page retires nothing new');
  const res2 = retryReader.commit(mem, APP, next);
  assert.equal(res2?.error, undefined, 'the retry succeeds');
  assert.ok(Number.isSafeInteger(res2?.purged) && res2.purged >= 1, `the pending purge is done by the next commit (purged ${res2?.purged})`);
  assert.deepEqual(pendingOf(retryTally, 'after the retry'), [], 'nothing pending after a purge that succeeded');
  assertNoTextInFiles(home, [WREN], `${mode}${roundTrip ? ' + tally round-trip' : ''}`);
  assertNotInHistory(mem, [WREN], mode);
  assert.ok(mem.load(APP).facts.some((f) => f.kind === 'component' && f.args[3] === hw), 'the chip is still located by its hash');
}

describe('M2b a failed purge stays pending and the next commit does it', () => {
  test('STORE_CHANGED at the purge: commit reports it, the text stays pending; the next commit (unrelated page) purges it', () => {
    failThenRetry('changed', { roundTrip: false });
  });

  test('STORE_LOCKED at the purge (foreign lock, 50 ms): the same, and the retry goes through a tally saved and loaded', () => {
    failThenRetry('locked', { roundTrip: true });
  });

  test('STORE_CHANGED, then the tally saved to its file and a new reader made from it: the new reader retries the purge', () => {
    failThenRetry('changed', { roundTrip: true });
  });

  test('m13 a fact with the same text appended by another writer right before the purge cannot survive', () => {
    const home = freshHome();
    const mem = openStore(home);
    const other = openStore(home);
    const tally = tallyMod.createTally({ instancesNeeded: 5 });
    const { reader, team } = chipThenCell(mem, tally);
    let injected = 0;
    const inject = () => {
      if (injected > 0) return;
      injected += 1;
      other.append(APP, [makeFact({
        kind: 'component_text', args: ['ca1b2c3d4e5f6', WREN], src: 'read', builder: { name: 'other_writer', version: '1' },
        runId: 'other-1', auditSeq: 999, validFrom: T0 + 999_000, evidence: 'e'.repeat(64), keyId: other.keyId,
      })]);
    };
    // Another writer gets in between whatever commit looked at and the purge's own lock.
    const proxy = { ...mem, purge: (s, k) => { inject(); return mem.purge(s, k); } };
    if (typeof mem.purgeMatching === 'function') proxy.purgeMatching = (s, p) => { inject(); return mem.purgeMatching(s, p); };
    let thrown = null;
    try { reader.commit(proxy, APP, team); } catch (e) { thrown = e; }
    assert.equal(thrown, null, `commit threw ${thrown?.code ?? thrown?.message}`);
    assert.equal(injected, 1, 'the other writer appended before the purge');
    assertNoTextInFiles(home, [WREN], 'm13');
    assertNotInHistory(mem, [WREN], 'm13');
  });
});

// =====================================================================================================================
// m11: commit returns the digests, so a caller that signs can sign the file commit left behind.
// Sabotage map: digest of the append returned after a purge, digests dropped.
describe('m11 commit returns the digest of the file it left', () => {
  test('append+purge commit: digests.append and digests.purge are the file at those moments; digest = the last one', () => {
    const home = freshHome();
    const file = siteFileOf(home);
    const mem = openStore(home);
    const seen = {};
    const proxy = {
      ...mem,
      append: (s, f) => { const r = mem.append(s, f); seen.append = sha256(readFileSync(file)); return r; },
      purge: (s, k) => { const r = mem.purge(s, k); seen.purge = sha256(readFileSync(file)); return r; },
    };
    if (typeof mem.purgeMatching === 'function') {
      proxy.purgeMatching = (s, p) => { const r = mem.purgeMatching(s, p); seen.purge = sha256(readFileSync(file)); return r; };
    }
    const tally = tallyMod.createTally({ instancesNeeded: 5 });
    const { reader, read } = readerOn(mem, tally);
    let signed;
    for (let i = 0; i < 5; i += 1) {
      const res = reader.commit(proxy, APP, read(ticketPage(i)));
      assert.match(String(res?.digest), HEX64, `ticket ${i + 1}: commit returns digest`);
      assert.equal(res.digest, sha256(readFileSync(file)), `ticket ${i + 1}: digest = sha256 of the file`);
      assert.equal(res?.digests?.append, seen.append, `ticket ${i + 1}: digests.append = the file right after the append`);
      signed = res.digest;
    }
    const team = read(teamPage());
    const res = reader.commit(proxy, APP, team);
    assert.ok(Number.isSafeInteger(res?.purged) && res.purged >= 1, 'precondition: this commit appended and purged');
    assert.ok(res?.digests !== null && typeof res?.digests === 'object', 'commit returns digests {append, purge}');
    assert.equal(res.digests.append, seen.append, 'digests.append = sha256 of the file right after the append');
    assert.equal(res.digests.purge, seen.purge, 'digests.purge = sha256 of the file right after the purge');
    assert.notEqual(res.digests.append, res.digests.purge, 'the purge rewrote the file');
    assert.equal(res.digest, res.digests.purge, 'digest = the last write commit made');
    assert.equal(res.digest, sha256(readFileSync(file)));
    signed = res.digest;

    let loaded = null;
    let err = null;
    try { loaded = openStore(home, { signedDigest: () => signed }).load(APP); } catch (e) { err = e; }
    assert.equal(err?.code ?? null, null, `a cold store signed with commit's digest loads (got ${err?.code})`);
    assert.equal(loaded?.signed, true);
    assert.ok(loaded.facts.length > 0);

    const empty = reader.commit(proxy, APP, { facts: [], retired: [] });
    assert.equal(empty?.digest, sha256(readFileSync(file)), 'nothing to write: digest = the current file');
  });
});
