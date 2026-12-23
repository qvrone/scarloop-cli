// tests (round Tt1): the pure step-fact builders the site rule reads before it uses a stored path. A stored path
// follows links without reading each page first, so the site rule works out the fastest checked path only when: every
// action of the step is read-only (read_only), the plan goes only over links seen working by 3 distinct runs
// (nav_only, link_ok), the first hop's target is found exactly once on a page read in THIS run whose structure is the
// one stored (located, D11), and every edge it uses is still true (fresh). Zero model, zero network, temp homes only.
//
// Facts come from the real page reader and the real store (allowUnsigned, temp home, SCARLOOP_SITES=on, injected exec);
// edges and reaches from recordEdge / recordReach. The live handle is built here from a read that is NOT committed, in
// the shape shadow.readLive returns ({runId, page, structFp, facts, ok}).
//
// Pins this file makes for the code round:
//  - readOnlyOf([]) is {failed: 'no action'} (an empty step is not a read-only step; nothing is guessed).
//  - a malformed action or a non-list gives {failed: <non-empty string>} and never readOnly: true.
//  - navPlan(...).hops is the path's length, 0 when there is no path.
//  - locatedOf's why names the failed check: /struct_fp/ when the structure differs, /gone/ when the first hop's target
//    is not on the live read, /ambiguous/ when it is there without a locator, /no live read/ when there is no handle,
//    /another run/ when the handle was made in another run.
//  - freshOf of a plan with no path is false.
//
// Round T2:
//  - m-e: the live handle is a capability. step-facts.mjs exports mintLiveHandle(obj) (a frozen copy registered in a
//    module-private WeakSet) and isLiveHandle(x); shadow.readLive is the only caller of mintLiveHandle under
//    src/site-memory. locatedOf takes a handle that was not minted (hand-built, a spread copy, a JSON round trip) as not
//    located, replan true, why /not made by a live read/.
//  - m-d: the handle is bound to a page generation. locatedOf takes input `generation` (the step spec's pageGeneration)
//    and is located only when live.generation === generation and both are non-negative integers; a different one is
//    /page changed since the live read/, a missing one /no page generation/.
//  The existing T9 tests now mint their handles (liveOf) and pass `generation`; a test that changes a handle re-mints
//  the changed copy, since a spread copy is no longer a live read.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { factKey, makeFact } from '../src/site-memory/facts.mjs';
import { hashText, siteKeyFromUrl, siteSubkey } from '../src/site-memory/subkey.mjs';
import { MAX_LOAD_LIMIT, openSiteMemory } from '../src/site-memory/store.mjs';
import { createPageReader } from '../src/site-memory/page-reader.mjs';
import { recordEdge } from '../src/site-memory/edges.mjs';
import { linkOk, navEdges, recordReach } from '../src/site-memory/link-ok.mjs';
import { planPath } from '../src/site-memory/plan.mjs';
import { freshOf, locatedOf, navOnlyOf, navPlan, readOnlyOf } from '../src/site-memory/step-facts.mjs';
// A namespace import, so a missing mintLiveHandle / isLiveHandle fails a test by assertion, not the whole file at load.
import * as SF from '../src/site-memory/step-facts.mjs';

/** The page generation the T9 handles are read at and the steps carry (m-d). */
const G = 3;
/** Asserts the capability exports exist before any use of them (round T2: red by assertion on older code). */
function needMint() {
  assert.equal(typeof SF.mintLiveHandle, 'function', 'step-facts.mjs exports mintLiveHandle');
  assert.equal(typeof SF.isLiveHandle, 'function', 'step-facts.mjs exports isLiveHandle');
}
/** A handle as readLive makes it: minted when the code has mintLiveHandle (the existing T9 tests also run on older code). */
const asLive = (obj) => (typeof SF.mintLiveHandle === 'function' ? SF.mintLiveHandle(obj) : obj);

const T0 = 1_764_000_000_000;
const ORIGIN = 'https://app.example';
const SITE = siteKeyFromUrl(ORIGIN + '/');
const DK = Buffer.alloc(32, 7);
const KID = 'a55b0000c0ffee3b';
const EVIDENCE = 'e'.repeat(64);
const READER_B = { name: 'page_reader', version: '1' };

/** The subkey ids are hashed under: the store's own (set by world(); each temp home has its own device key). */
let SUB = siteSubkey(DK, SITE);
const H = (t) => hashText(SUB, 'text', t);
/** The page reader's component id of a link directly under the document (pinned by the S1b reader tests). */
const cid = (name, role = 'link') => 'c' + H(`${role}|document|${H(name)}`).slice(0, 12);

const link = (name, href, id) => ({ role: 'link', name, attrs: { href, id } });
const snap = (path, children) => ({ url: ORIGIN + path, title: 'App', root: { role: 'document', name: '', children } });

const HOME = snap('/home', [
  link('Open tickets', '/tickets', 'nav-tickets'),
  link('Old stuff', '/tickets/1/archive', 'nav-old'),
  link('Archive', '/tickets', 'nav-archive'),
  link('Account', '/logout', 'nav-account'),
  { role: 'button', name: 'Refresh', attrs: { id: 'refresh' } },
]);
/** HOME with its button renamed: same links, other structure (struct_fp differs). */
const HOME_RENAMED = snap('/home', [
  link('Open tickets', '/tickets', 'nav-tickets'),
  link('Old stuff', '/tickets/1/archive', 'nav-old'),
  link('Archive', '/tickets', 'nav-archive'),
  link('Account', '/logout', 'nav-account'),
  { role: 'button', name: 'Reload', attrs: { id: 'refresh' } },
]);
const TICKETS = snap('/tickets', [link('Reports', '/reports', 'nav-reports')]);
const REPORTS = snap('/reports', [{ role: 'heading', name: 'Reports' }]);
const SETTINGS = snap('/settings', [{ role: 'heading', name: 'Settings' }]);
/** Two identical "Next" links: one component, and its locator resolves to two elements, so the reader emits none. */
const ITEMS = snap('/items', [link('Next', '/items/new', 'next'), link('Next', '/items/new', 'next')]);
const ITEMS_NEW = snap('/items/new', [{ role: 'heading', name: 'New item' }]);

/** Which page each link is on, for its reaches. */
const LINK_PAGE = { 'Open tickets': 'home', 'Old stuff': 'home', Archive: 'home', Account: 'home', Reports: 'tickets', Next: 'items' };

const hopsOf = (path) => (Array.isArray(path) ? path.map((h) => [h?.from, h?.action, h?.to]) : path);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** A fake site rule: hopOk is true for the listed tuples only; every hop it is asked about is recorded. */
function fakeRule(accepted) {
  const asked = [];
  return {
    asked,
    hopOk(t) {
      asked.push([...t]);
      return accepted.some((a) => same(a, [...t]));
    },
  };
}

/**
 * A site memory with real reads committed by run-1 and the clicks between them recorded as edges:
 *   home --Open tickets--> tickets --Reports--> reports
 *   home --Old stuff / Archive / Account--> settings   (links that are not link_safe on home)
 *   items --Next--> items/new
 * `reaches`: link name -> number of distinct runs that followed it.
 */
function world(reaches = {}) {
  const home = mkdtempSync(join(tmpdir(), 'h-'));
  const store = openSiteMemory({
    home, workspaceId: 'ws1', env: { SCARLOOP_SITES: 'on' }, allowUnsigned: true, platform: 'linux', exec: () => '', now: () => T0,
  });
  // The reader and the edge/reach base use the store's own subkey and key id, so the store accepts their hashes.
  SUB = store.subkeyFor(SITE);
  const evidence = hashText(store.subkeyFor(SITE), 'evidence', 'a55 s3b step-facts fixture');
  const reader = createPageReader({ subkeyFor: (s) => store.subkeyFor(s), keyId: store.keyId, now: () => T0 });
  let clock = 0;
  const read = (s) => {
    clock += 1;
    const out = reader.read(s, { site: SITE, runId: 'run-1', auditSeq: clock, at: T0 + clock * 1000 });
    reader.commit(store, SITE, out, { persist: () => {} });
    return Array.isArray(out?.facts) ? out.facts : [];
  };
  const reads = { home: read(HOME), tickets: read(TICKETS), reports: read(REPORTS), settings: read(SETTINGS), items: read(ITEMS), itemsNew: read(ITEMS_NEW) };
  const ref = {};
  for (const [k, facts] of Object.entries(reads)) ref[k] = facts.find((f) => f.kind === 'page')?.args?.[1];
  const edges = [
    ['home', 'Open tickets', 'tickets'], ['tickets', 'Reports', 'reports'],
    ['home', 'Old stuff', 'settings'], ['home', 'Archive', 'settings'], ['home', 'Account', 'settings'],
    ['items', 'Next', 'itemsNew'],
  ];
  for (const [a, name, b] of edges) {
    clock += 1;
    recordEdge(store, SITE, {
      before: reads[a], after: reads[b], actionId: cid(name),
      base: { src: 'run', runId: 'run-1', auditSeq: clock, validFrom: T0 + clock * 1000, evidence, keyId: store.keyId },
    });
  }
  const reach = (name, runIds) => {
    for (const runId of runIds) {
      clock += 1;
      recordReach(store, SITE, {
        page: ref[LINK_PAGE[name]], id: cid(name), runId, at: T0 + clock * 1000,
        base: { src: 'run', auditSeq: clock, evidence, keyId: store.keyId },
      });
    }
  };
  for (const [name, n] of Object.entries(reaches)) reach(name, Array.from({ length: n }, (_, i) => `run-r${i + 1}`));
  const facts = () => {
    const l = store.load(SITE, { limit: MAX_LOAD_LIMIT });
    return Array.isArray(l?.facts) ? l.facts : [];
  };
  /** Every edge tuple of the world, for a rule that accepts them all. */
  const tuples = edges.map(([a, name, b]) => [ref[a], cid(name), ref[b]]);
  /** The fields of a read of a page in run `runId` that is NOT committed, at page generation `generation` (omitted when undefined). */
  const liveFields = (s, runId, generation) => {
    clock += 1;
    const out = reader.read(s, { site: SITE, runId, auditSeq: clock, at: T0 + clock * 1000 });
    const fs = Array.isArray(out?.facts) ? out.facts : [];
    return {
      runId, page: fs.find((f) => f.kind === 'page')?.args?.[1], structFp: fs.find((f) => f.kind === 'struct_fp')?.args?.[1],
      facts: fs, ok: true, ...(generation === undefined ? {} : { generation }),
    };
  };
  /** The live handle shadow.readLive returns: those fields minted (m-e), at generation G unless given. */
  const liveOf = (s, runId, generation = G) => asLive(liveFields(s, runId, generation));
  return { store, reader, reads, ref, reach, facts, tuples, liveOf, liveFields, rule: () => fakeRule(tuples) };
}

const retiredWhere = (facts, pick) => facts.map((f) => (pick(f) ? { ...f, validTo: T0 + 999_999 } : f));


describe('T10 readOnlyOf: which steps only read', () => {
  test('T10 navigate, tree and a link_safe link are read-only', () => {
    assert.deepEqual(readOnlyOf([{ kind: 'navigate' }]), { readOnly: true });
    assert.deepEqual(readOnlyOf([{ kind: 'tree' }]), { readOnly: true });
    assert.deepEqual(readOnlyOf([{ kind: 'link', link: { name: 'Open tickets', href: '/tickets' } }]), { readOnly: true });
    assert.deepEqual(readOnlyOf([
      { kind: 'navigate' }, { kind: 'tree' },
      { kind: 'link', link: { name: 'Next page', href: '/tickets', paramNames: ['page'], method: 'get' } },
    ]), { readOnly: true }, 'a list of only read-only actions is read-only');
  });

  test('T10 a press, select, type, submit or an unknown kind is not read-only, and says why', () => {
    assert.deepEqual(readOnlyOf([{ kind: 'navigate' }]), { readOnly: true }, 'control');
    for (const kind of ['press', 'select', 'type', 'submit', 'mystery']) {
      const r = readOnlyOf([{ kind: 'navigate' }, { kind }]);
      assert.equal(r.readOnly, false, `${kind} is not read-only`);
      assert.equal(typeof r.why, 'string');
      assert.ok(r.why.length > 0, `${kind}: why is not empty`);
    }
  });

  test('T10 a link that is not link_safe is not read-only, even as a link', () => {
    assert.deepEqual(readOnlyOf([{ kind: 'link', link: { name: 'Tickets', href: '/tickets' } }]), { readOnly: true }, 'control');
    const unsafe = [
      { name: 'Archive', href: '/tickets' },
      { name: 'Account', href: '/logout' },
      { name: 'Old stuff', href: '/tickets/1/archive' },
      { name: 'Open', href: '/tickets/1', method: 'delete' },
    ];
    for (const l of unsafe) {
      const r = readOnlyOf([{ kind: 'link', link: l }]);
      assert.equal(r.readOnly, false, `${JSON.stringify(l)} is not read-only`);
      assert.ok(typeof r.why === 'string' && r.why.length > 0, 'says why');
      for (const raw of ['/logout', '/tickets/1/archive']) assert.ok(!r.why.includes(raw), 'the why never echoes the href');
    }
  });

  test('T10 a malformed action, a non-list or an empty list is failed, never guessed', () => {
    assert.deepEqual(readOnlyOf([{ kind: 'tree' }]), { readOnly: true }, 'control');
    for (const bad of [[null], [{}], [{ link: { name: 'Tickets', href: '/tickets' } }], [{ kind: 7 }], null, undefined, 'navigate', { kind: 'navigate' }]) {
      const r = readOnlyOf(bad);
      assert.notEqual(r?.readOnly, true, `${JSON.stringify(bad)} is not read-only`);
      assert.equal(typeof r?.failed, 'string', `${JSON.stringify(bad)} is failed`);
      assert.ok(r.failed.length > 0);
    }
    assert.deepEqual(readOnlyOf([]), { failed: 'no action' }, 'an empty step is no action');
  });
});


describe('C1 link_safe reads, link_ok is followed blind: navPlan over navEdges only', () => {
  test('C1 a link_safe link with 0 reaches is read-only, but no stored path goes through it until 3 runs reached it', () => {
    const w = world();
    assert.ok(w.ref.home && w.ref.tickets, 'control: the pages were read');
    assert.ok(w.facts().some((f) => f.kind === 'link_safe_at' && f.args[0] === w.ref.home && f.args[1] === cid('Open tickets')),
      'control: the reader found Open tickets link_safe on home');
    assert.deepEqual(readOnlyOf([{ kind: 'link', link: { name: 'Open tickets', href: '/tickets' } }]), { readOnly: true },
      'the screen rung is unaffected: a link_safe link is read-only with no reach at all');
    const none = navPlan(w.facts(), w.ref.home, w.ref.tickets, w.rule());
    assert.equal(none.path, null, '0 reaches: no stored path');
    assert.ok(typeof none.why === 'string' && none.why.length > 0, 'says why');
    assert.equal(none.hops, 0);
    assert.equal(navOnlyOf(none), false);

    w.reach('Open tickets', ['run-a', 'run-b', 'run-b']);
    assert.equal(navPlan(w.facts(), w.ref.home, w.ref.tickets, w.rule()).path, null, '2 distinct runs (one twice) are not enough');

    w.reach('Open tickets', ['run-c']);
    const plan = navPlan(w.facts(), w.ref.home, w.ref.tickets, w.rule());
    assert.deepEqual(hopsOf(plan.path), [[w.ref.home, cid('Open tickets'), w.ref.tickets]], '3 distinct runs: the path is found');
    assert.equal(plan.hops, 1);
    assert.equal(navOnlyOf(plan), true);
  });

  test('C1 a path whose second hop has only 2 reaches: no stored path, nav_only false (navEdges only)', () => {
    const w = world({ 'Open tickets': 3, Reports: 2 });
    const all = planPath({ facts: w.facts(), from: w.ref.home, to: w.ref.reports, rule: w.rule() });
    assert.equal(hopsOf(all.path)?.length, 2, 'control: over the live edges (read-through) the 2-hop way exists');
    const first = navPlan(w.facts(), w.ref.home, w.ref.tickets, w.rule());
    assert.equal(hopsOf(first.path)?.length, 1, 'control: the first hop alone is link_ok');
    const r = navPlan(w.facts(), w.ref.home, w.ref.reports, w.rule());
    assert.equal(r.path, null, 'the second hop is not link_ok, so no stored path');
    assert.equal(navOnlyOf(r), false);

    w.reach('Reports', ['run-r3']);
    const ok = navPlan(w.facts(), w.ref.home, w.ref.reports, w.rule());
    assert.deepEqual(hopsOf(ok.path), [[w.ref.home, cid('Open tickets'), w.ref.tickets], [w.ref.tickets, cid('Reports'), w.ref.reports]]);
    assert.equal(ok.hops, 2);
    assert.equal(navOnlyOf(ok), true);
    for (const h of hopsOf(ok.path)) assert.ok(navEdges(w.facts()).some((e) => same(e, h)), 'every hop is a navEdges edge');
  });

  test('C1 navPlan asks the rule: a hop the rule does not accept is not taken', () => {
    const w = world({ 'Open tickets': 3 });
    const control = navPlan(w.facts(), w.ref.home, w.ref.tickets, w.rule());
    assert.equal(hopsOf(control.path)?.length, 1, 'control');
    const r = navPlan(w.facts(), w.ref.home, w.ref.tickets, fakeRule([]));
    assert.equal(r.path, null);
    assert.equal(navOnlyOf(r), false);
  });

  test('C1 navOnlyOf is false for no plan, a null path and an empty path', () => {
    const w = world({ 'Open tickets': 3 });
    assert.equal(navOnlyOf(navPlan(w.facts(), w.ref.home, w.ref.tickets, w.rule())), true, 'control');
    for (const p of [null, undefined, {}, { path: null }, { path: [] }, { path: 'x' }]) assert.equal(navOnlyOf(p), false, JSON.stringify(p));
  });
});


describe('T20 navPlan never goes through a link that changes something or signs out', () => {
  test('T20 /tickets/1/archive, /logout and a link named Archive with 5 reaches each: never on a stored path', () => {
    const w = world({ 'Open tickets': 3, 'Old stuff': 5, Archive: 5, Account: 5 });
    const control = navPlan(w.facts(), w.ref.home, w.ref.tickets, w.rule());
    assert.equal(hopsOf(control.path)?.length, 1, 'control: the safe link with 3 reaches is a stored path');
    const facts = w.facts();
    for (const name of ['Old stuff', 'Archive', 'Account']) {
      const ok = linkOk(facts, w.ref.home, cid(name));
      assert.equal(ok.reaches, 5, `control: ${name} was reached by 5 runs`);
      assert.equal(ok.ok, false, `${name} is not link_ok: it has no link_safe_at`);
    }
    const rule = fakeRule(w.tuples);
    const r = navPlan(facts, w.ref.home, w.ref.settings, rule);
    assert.equal(r.path, null, 'settings is reachable only through those links, so there is no stored path');
    assert.equal(navOnlyOf(r), false);
    const unsafeIds = ['Old stuff', 'Archive', 'Account'].map((n) => cid(n));
    assert.ok(!rule.asked.some((t) => unsafeIds.includes(t[1])), 'the rule is never even offered a hop through them');
    for (const [name, href] of [['Old stuff', '/tickets/1/archive'], ['Archive', '/tickets'], ['Account', '/logout']]) {
      assert.equal(readOnlyOf([{ kind: 'link', link: { name, href } }]).readOnly, false, `${name} is not read-only either`);
    }
  });
});


describe('T9 locatedOf: the first hop is found on a page read in this run, with the structure stored (D4, D11)', () => {
  const setup = () => {
    const w = world({ 'Open tickets': 3, Reports: 3, Next: 3 });
    const plan = navPlan(w.facts(), w.ref.home, w.ref.reports, w.rule());
    return { w, plan };
  };

  test('T9 all checks pass: located, no replan', () => {
    const { w, plan } = setup();
    assert.equal(hopsOf(plan.path)?.length, 2, 'control: a 2-hop stored path');
    const live = w.liveOf(HOME, 'run-9');
    assert.equal(live.page, w.ref.home, 'control: the live read is of the same page');
    const r = locatedOf({ plan, live, runId: 'run-9', facts: w.facts(), generation: G });
    assert.equal(r.located, true);
    assert.equal(r.replan, false);
  });

  test('T9 no live handle: not located, replan, why says there is no live read', () => {
    const { w, plan } = setup();
    assert.equal(locatedOf({ plan, live: w.liveOf(HOME, 'run-9'), runId: 'run-9', facts: w.facts(), generation: G }).located, true, 'control');
    for (const live of [undefined, null, {}]) {
      const r = locatedOf({ plan, live, runId: 'run-9', facts: w.facts(), generation: G });
      assert.equal(r.located, false);
      assert.equal(r.replan, true);
      if (live == null) assert.match(r.why, /no live read/);
    }
  });

  test('T9 a live handle from another run (an old read reused): not located, replan', () => {
    const { w, plan } = setup();
    const old = w.liveOf(HOME, 'run-old');
    assert.equal(locatedOf({ plan, live: old, runId: 'run-old', facts: w.facts(), generation: G }).located, true, 'control: in its own run it locates');
    const r = locatedOf({ plan, live: old, runId: 'run-9', facts: w.facts(), generation: G });
    assert.equal(r.located, false);
    assert.equal(r.replan, true);
    assert.match(r.why, /another run/);
  });

  test('T9 a live handle that is not ok: not located', () => {
    const { w, plan } = setup();
    const live = w.liveOf(HOME, 'run-9');
    assert.equal(locatedOf({ plan, live, runId: 'run-9', facts: w.facts(), generation: G }).located, true, 'control');
    const r = locatedOf({ plan, live: asLive({ ...live, ok: false, failed: 'the read failed' }), runId: 'run-9', facts: w.facts(), generation: G });
    assert.equal(r.located, false);
    assert.equal(r.replan, true);
  });

  test('T9 the live struct_fp differs from the stored one (a renamed button): replan, not located', () => {
    const { w, plan } = setup();
    assert.equal(locatedOf({ plan, live: w.liveOf(HOME, 'run-9'), runId: 'run-9', facts: w.facts(), generation: G }).located, true, 'control');
    const live = w.liveOf(HOME_RENAMED, 'run-9');
    assert.equal(live.page, w.ref.home, 'control: the same page');
    assert.ok(live.facts.some((f) => f.kind === 'locator' && f.args[0] === cid('Open tickets')), 'control: the target is still there, once');
    const r = locatedOf({ plan, live, runId: 'run-9', facts: w.facts(), generation: G });
    assert.equal(r.located, false);
    assert.equal(r.replan, true);
    assert.match(r.why, /struct_fp/);
  });

  test('T9 the first hop target is gone from the live read: replan', () => {
    const { w, plan } = setup();
    const live = w.liveOf(HOME, 'run-9');
    assert.equal(locatedOf({ plan, live, runId: 'run-9', facts: w.facts(), generation: G }).located, true, 'control');
    const C = cid('Open tickets');
    const gone = asLive({ ...live, facts: live.facts.filter((f) => !(f.args?.[0] === C || f.args?.[1] === C)) });
    const r = locatedOf({ plan, live: gone, runId: 'run-9', facts: w.facts(), generation: G });
    assert.equal(r.located, false);
    assert.equal(r.replan, true);
    assert.match(r.why, /gone/);
  });

  test('T9 two identical "Next" links on the live page (no locator for the component): replan, ambiguous', () => {
    const { w } = setup();
    const plan = navPlan(w.facts(), w.ref.items, w.ref.itemsNew, w.rule());
    assert.equal(hopsOf(plan.path)?.length, 1, 'control: a stored path through Next');
    const live = w.liveOf(ITEMS, 'run-9');
    const C = cid('Next');
    assert.ok(live.facts.some((f) => f.kind === 'component' && f.args[1] === C), 'control: Next is a component of the live read');
    assert.ok(!live.facts.some((f) => f.kind === 'locator' && f.args[0] === C), 'control: two elements, so no locator');
    const r = locatedOf({ plan, live, runId: 'run-9', facts: w.facts(), generation: G });
    assert.equal(r.located, false);
    assert.equal(r.replan, true);
    assert.match(r.why, /ambiguous/);
    // Sabotage: give the component one locator and it is located: the locator is what was missing.
    const loc = makeFact({
      kind: 'locator', args: [C, 2, 'id', 'a'.repeat(64)], src: 'read', builder: READER_B, runId: 'run-9', auditSeq: 1,
      validFrom: T0, evidence: EVIDENCE, keyId: KID,
    });
    assert.equal(locatedOf({ plan, live: asLive({ ...live, facts: [...live.facts, loc] }), runId: 'run-9', facts: w.facts(), generation: G }).located, true);
  });

  test('T9 located is never true when the plan has no path', () => {
    const { w, plan } = setup();
    const live = w.liveOf(HOME, 'run-9');
    assert.equal(locatedOf({ plan, live, runId: 'run-9', facts: w.facts(), generation: G }).located, true, 'control');
    const none = navPlan(w.facts(), w.ref.home, w.ref.settings, w.rule());
    assert.equal(none.path, null, 'control: no stored path to settings');
    for (const p of [none, { path: null }, { path: [] }, null, undefined]) {
      assert.equal(locatedOf({ plan: p, live, runId: 'run-9', facts: w.facts(), generation: G }).located, false, JSON.stringify(p));
    }
  });
});

// ------------------------------------------------------------------------------------------------------------- fresh

describe('m-e: only a handle minted by a live read counts (a capability, not a shape)', () => {
  const setup = () => {
    const w = world({ 'Open tickets': 3, Reports: 3 });
    const plan = navPlan(w.facts(), w.ref.home, w.ref.reports, w.rule());
    assert.equal(hopsOf(plan.path)?.length, 2, 'control: a 2-hop stored path');
    return { w, plan };
  };
  const at = (w, plan, live, generation = G) => locatedOf({ plan, live, runId: 'run-9', facts: w.facts(), generation });
  const notMade = (r, label) => {
    assert.equal(r.located, false, `${label}: not located`);
    assert.equal(r.replan, true, `${label}: replan`);
    assert.equal(typeof r.why, 'string');
    assert.match(r.why, /not made by a live read/, `${label}: the why says the read was not made by a live read (${r.why})`);
  };

  test('m-e mintLiveHandle returns a frozen registered copy; isLiveHandle knows only minted handles', () => {
    needMint();
    const { w } = setup();
    const fields = w.liveFields(HOME, 'run-9', G);
    assert.equal(SF.isLiveHandle(fields), false, 'the fields alone are not a live handle');
    const h = SF.mintLiveHandle(fields);
    assert.notEqual(h, fields, 'a copy, not the object given');
    assert.equal(Object.isFrozen(h), true, 'frozen');
    assert.equal(SF.isLiveHandle(h), true, 'the minted copy is a live handle');
    assert.equal(SF.isLiveHandle(fields), false, 'minting a copy does not register the original');
    assert.throws(() => { h.generation = G + 1; }, TypeError, 'its generation cannot be moved on afterwards');
    assert.throws(() => { h.runId = 'run-other'; }, TypeError, 'nor its run');
    for (const x of [{ ...h }, JSON.parse(JSON.stringify(h)), Object.assign({}, h), null, undefined, 'h', 7]) {
      assert.equal(SF.isLiveHandle(x), false, `${typeof x}: not a live handle`);
    }
  });

  test('m-e a hand-built handle from the stored facts is not located; minted, the same object is', () => {
    needMint();
    const { w, plan } = setup();
    // The review's probe: a `live` object built from what the site memory stored, never read live.
    const hand = {
      runId: 'run-9', ok: true, page: w.ref.home,
      structFp: w.reads.home.find((f) => f.kind === 'struct_fp')?.args?.[1], facts: [...w.reads.home], generation: G,
    };
    assert.equal(at(w, plan, SF.mintLiveHandle(hand)).located, true, 'control: minted, the same content locates');
    notMade(at(w, plan, hand), 'hand-built');
  });

  test('m-e a spread copy of a real handle is not located', () => {
    needMint();
    const { w, plan } = setup();
    const real = w.liveOf(HOME, 'run-9');
    assert.equal(at(w, plan, real).located, true, 'control: the real handle locates');
    notMade(at(w, plan, { ...real }), 'spread copy');
  });

  test('m-e a JSON round trip of a real handle is not located', () => {
    needMint();
    const { w, plan } = setup();
    const real = w.liveOf(HOME, 'run-9');
    assert.equal(at(w, plan, real).located, true, 'control: the real handle locates');
    notMade(at(w, plan, JSON.parse(JSON.stringify(real))), 'JSON round trip');
  });

  test('m-e only shadow.mjs mints live handles under src/site-memory', () => {
    const dir = fileURLToPath(new URL('../src/site-memory/', import.meta.url));
    const files = [];
    const walk = (d, rel) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const r = rel ? `${rel}/${name}` : name;
        if (statSync(p).isDirectory()) walk(p, r);
        else if (/\.(mjs|js|cjs|ts|mts)$/.test(name)) files.push({ p, r });
      }
    };
    walk(dir, '');
    assert.ok(files.some((f) => f.r === 'step-facts.mjs'), 'control: the walk sees step-facts.mjs');
    const users = files.filter((f) => f.r !== 'step-facts.mjs' && /\bmintLiveHandle\b/.test(readFileSync(f.p, 'utf8'))).map((f) => f.r);
    assert.deepEqual(users, ['shadow.mjs'], `only shadow.mjs (readLive) mints a live handle; found: ${users.join(', ') || 'none'}`);
  });
});

describe('m-d: a live handle holds only for the page generation it was read at', () => {
  const setup = () => {
    const w = world({ 'Open tickets': 3, Reports: 3 });
    const plan = navPlan(w.facts(), w.ref.home, w.ref.reports, w.rule());
    assert.equal(hopsOf(plan.path)?.length, 2, 'control: a 2-hop stored path');
    return { w, plan };
  };
  const at = (w, plan, live, generation) => locatedOf({ plan, live, runId: 'run-9', facts: w.facts(), ...(generation === undefined ? {} : { generation }) });
  const notLocated = (r, re, label) => {
    assert.equal(r.located, false, `${label}: not located`);
    assert.equal(r.replan, true, `${label}: replan`);
    assert.equal(typeof r.why, 'string');
    assert.match(r.why, re, `${label}: ${r.why}`);
  };

  test('m-d a real handle read at the step\'s generation is located', () => {
    needMint();
    const { w, plan } = setup();
    const live = w.liveOf(HOME, 'run-9', 5);
    assert.equal(live.generation, 5, 'the handle holds the generation it was read at');
    const r = at(w, plan, live, 5);
    assert.equal(r.located, true);
    assert.equal(r.replan, false);
  });

  test('m-d the generation moved on after the read: not located, replan, the page changed', () => {
    needMint();
    const { w, plan } = setup();
    const live = w.liveOf(HOME, 'run-9', 5);
    assert.equal(at(w, plan, live, 5).located, true, 'control');
    notLocated(at(w, plan, live, 6), /page changed since the live read/, 'bumped');
  });

  test('m-d the same handle reused in a later step of the same run after a bump: not located', () => {
    needMint();
    const { w, plan } = setup();
    const live = w.liveOf(HOME, 'run-9', 1);
    assert.equal(at(w, plan, live, 1).located, true, 'step 1, right after the read: located');
    notLocated(at(w, plan, live, 2), /page changed since the live read/, 'step 2 after a navigation');
    notLocated(at(w, plan, live, 9), /page changed since the live read/, 'a much later step');
  });

  test('m-d a handle older (or newer) than the step\'s generation: not located', () => {
    needMint();
    const { w, plan } = setup();
    assert.equal(at(w, plan, w.liveOf(HOME, 'run-9', 5), 5).located, true, 'control');
    notLocated(at(w, plan, w.liveOf(HOME, 'run-9', 2), 5), /page changed since the live read/, 'older handle');
    notLocated(at(w, plan, w.liveOf(HOME, 'run-9', 7), 5), /page changed since the live read|page generation/, 'newer handle');
  });

  test('m-d a step with no page generation: not located, no page generation', () => {
    needMint();
    const { w, plan } = setup();
    const live = w.liveOf(HOME, 'run-9', 0);
    assert.equal(at(w, plan, live, 0).located, true, 'control: generation 0 is a generation');
    notLocated(at(w, plan, live, undefined), /no page generation/, 'spec without pageGeneration');
    notLocated(at(w, plan, live, null), /no page generation/, 'pageGeneration null');
  });

  test('m-d a handle with no generation: not located, no page generation', () => {
    needMint();
    const { w, plan } = setup();
    assert.equal(at(w, plan, w.liveOf(HOME, 'run-9', 4), 4).located, true, 'control');
    const bare = SF.mintLiveHandle(w.liveFields(HOME, 'run-9', undefined));
    assert.equal('generation' in bare && bare.generation !== undefined, false, 'fixture sanity: no generation on the handle');
    notLocated(at(w, plan, bare, 4), /no page generation/, 'handle without generation');
  });

  test('m-d a non-integer or negative generation is not a generation, on the handle or the step', () => {
    needMint();
    const { w, plan } = setup();
    assert.equal(at(w, plan, w.liveOf(HOME, 'run-9', 4), 4).located, true, 'control');
    for (const g of [-1, 1.5, '3', NaN, Infinity, 2 ** 53, true, {}]) {
      const label = `generation ${typeof g === 'object' ? 'object' : String(g)}`;
      notLocated(at(w, plan, w.liveOf(HOME, 'run-9', g), g), /page generation|page changed/, `${label} on both`);
      notLocated(at(w, plan, w.liveOf(HOME, 'run-9', 4), g), /page generation|page changed/, `${label} on the step`);
      notLocated(at(w, plan, w.liveOf(HOME, 'run-9', g), 4), /page generation|page changed/, `${label} on the handle`);
    }
  });
});

describe('freshOf: every edge of the plan and struct_fp(from) are live facts', () => {
  test('fresh when all are live; one retired edge or a retired struct_fp(from) is not fresh', () => {
    const w = world({ 'Open tickets': 3, Reports: 3 });
    const facts = w.facts();
    const plan = navPlan(facts, w.ref.home, w.ref.reports, w.rule());
    assert.equal(hopsOf(plan.path)?.length, 2, 'control: a 2-hop plan');
    assert.equal(freshOf({ plan, facts }), true);
    const edgeGone = retiredWhere(facts, (f) => f.kind === 'edge' && f.args[1] === cid('Reports'));
    assert.ok(edgeGone.some((f) => f.validTo !== undefined), 'control: an edge was retired');
    assert.equal(freshOf({ plan, facts: edgeGone }), false, 'the second edge is retired');
    const fpGone = retiredWhere(facts, (f) => f.kind === 'struct_fp' && f.args[0] === w.ref.home);
    assert.equal(freshOf({ plan, facts: fpGone }), false, 'struct_fp(from) is retired');
    const fpMissing = facts.filter((f) => !(f.kind === 'struct_fp' && f.args[0] === w.ref.home));
    assert.equal(freshOf({ plan, facts: fpMissing }), false, 'struct_fp(from) is missing');
    const edgeMissing = facts.filter((f) => !(f.kind === 'edge' && f.args[1] === cid('Open tickets')));
    assert.equal(freshOf({ plan, facts: edgeMissing }), false, 'the first edge is missing');
  });

  test('fresh is false with no path', () => {
    const w = world({ 'Open tickets': 3 });
    const facts = w.facts();
    assert.equal(freshOf({ plan: navPlan(facts, w.ref.home, w.ref.tickets, w.rule()), facts }), true, 'control');
    assert.equal(freshOf({ plan: navPlan(facts, w.ref.home, w.ref.settings, w.rule()), facts }), false);
    assert.equal(freshOf({ plan: { path: null }, facts }), false);
    assert.equal(freshOf({ plan: null, facts }), false);
  });

  test('a retire through the real store makes the plan not fresh', () => {
    const w = world({ 'Open tickets': 3 });
    const plan = navPlan(w.facts(), w.ref.home, w.ref.tickets, w.rule());
    assert.equal(freshOf({ plan, facts: w.facts() }), true, 'control');
    const e = w.facts().find((f) => f.kind === 'edge' && f.args[1] === cid('Open tickets'));
    w.store.retire(SITE, factKey(e), e.validFrom + 1);
    assert.equal(freshOf({ plan, facts: w.facts() }), false);
  });
});
