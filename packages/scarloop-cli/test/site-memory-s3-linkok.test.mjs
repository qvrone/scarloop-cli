// And the link table reads more spellings of signing off (log-off, log_off, LogOff, logout2, signout3).
//
// Decided shapes (the code round implements them in src/site-memory/link-ok.mjs and link-class.mjs):
//  - link_reach(P, C, R) = [ref, id, id] (page, component id, run id), builder link_class@1, stored by
//    recordReach(store, site, {page: P, id: C, runId, at, base}) -> {appended}; one per run, the same run again adds
//    nothing.
//  - linkOk(facts, P, C, {needed = 3}) -> {ok, reasons, reaches}: reaches = distinct runs with a live reach on (P, C).
//  - okLinks(facts) -> the [P, C] pairs that are link_ok (an array or a Set of pairs; compared as a sorted list).
//  - liveEdges stays link_safe_at-based (S2b); navEdges(facts) -> the live edges whose (P1, A) is link_ok.
//  - link_ok is never stored: loadFacts refuses it by name.
// Zero model, zero network, temp homes only.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILDER_OF, factProblem, makeFact } from '../src/site-memory/facts.mjs';
import { siteKeyFromUrl } from '../src/site-memory/subkey.mjs';
import { MAX_LOAD_LIMIT, openSiteMemory } from '../src/site-memory/store.mjs';
import { createPageReader } from '../src/site-memory/page-reader.mjs';
import { liveEdges, recordEdge } from '../src/site-memory/edges.mjs';
import { LINK_VERBS, linkSafe } from '../src/site-memory/link-class.mjs';
import { loadFacts } from '../src/site-memory/fact-loader.mjs';
import { linkOk, navEdges, okLinks, recordReach } from '../src/site-memory/link-ok.mjs';

const T0 = 1_764_000_000_000;
const ORIGIN = 'https://app.example';
const SITE = siteKeyFromUrl(ORIGIN + '/');
const EVIDENCE = 'e'.repeat(64);
const READER = { name: 'page_reader', version: '1' };
const EDGE_B = { name: 'edge_recorder', version: '1' };
const LINK_B = { name: 'link_class', version: '1' };

const P = (name) => `${ORIGIN}/${name}`;
const base = (over = {}) => ({ src: 'run', runId: 'run-1', auditSeq: 1, validFrom: T0, evidence: EVIDENCE, ...over });
const fact = (kind, args, builder, over = {}) => makeFact({ kind, args, builder, ...base(over) });
const page = (ref) => fact('page', [SITE, ref], READER);
const edge = (p1, a, p2) => fact('edge', [p1, a, p2], EDGE_B);
/** link_safe_at(P, C) by hand, in makeFact's exact shape (no hash, so no kid). */
const safeAt = (p, c) => ({
  kind: 'link_safe_at', args: [p, c], src: 'run', builder: { ...LINK_B }, runId: 'run-1', auditSeq: 1, validFrom: T0,
  evidence: EVIDENCE, hashed: false,
});
/** link_reach(P, C, R) by hand, in makeFact's exact shape, made by run R. */
const reach = (p, c, r, at = T0) => ({
  kind: 'link_reach', args: [p, c, r], src: 'run', builder: { ...LINK_B }, runId: r, auditSeq: 1, validFrom: at,
  evidence: EVIDENCE, hashed: false,
});
const retired = (f, at = T0 + 1) => ({ ...f, validTo: at });
const reaches = (p, c, runs) => runs.map((r, i) => reach(p, c, r, T0 + i));
const RUNS3 = ['run-a', 'run-b', 'run-c'];
const factsOf = (r) => (Array.isArray(r?.facts) ? r.facts : []);
const okOf = (facts, p, c, opts) => linkOk(facts, p, c, opts)?.ok === true;
const pairs = (x) => (x && typeof x[Symbol.iterator] === 'function' ? [...x] : [])
  .map((p) => (Array.isArray(p) ? [p[0], p[1]] : p)).map((p) => JSON.stringify(p)).sort();

function tempStore() {
  const home = mkdtempSync(join(tmpdir(), 'h-'));
  return openSiteMemory({
    home, workspaceId: 'ws1', env: { SCARLOOP_SITES: 'on' }, allowUnsigned: true, platform: 'linux', exec: () => '', now: () => T0,
  });
}
const snap = (path, links = [], extra = []) => ({
  url: ORIGIN + path, title: 'App',
  root: { role: 'document', name: '', children: [...links.map(([name, href]) => ({ role: 'link', name, attrs: { href } })), ...extra] },
});
function visit(reader, store, path, links, at, seq, extra) {
  const result = reader.read(snap(path, links, extra), { site: SITE, runId: `run-${seq}`, auditSeq: seq, at });
  const facts = factsOf(result);
  const ref = facts.find((f) => f.kind === 'page')?.args?.[1];
  const linkIds = facts.filter((f) => f.kind === 'component' && f.args[2] === 'link').map((f) => f.args[1]);
  const committed = reader.commit(store, SITE, result);
  return { result, facts, ref, linkIds, committed };
}
const storeReader = (store) => createPageReader({ subkeyFor: (s) => store.subkeyFor(s), keyId: store.keyId, now: () => T0 });
const loadAll = (store, history = false) => factsOf(store.load(SITE, { limit: MAX_LOAD_LIMIT, history }));
const ACCOUNT_PAGE = [{ role: 'heading', name: 'Your account' }];
const isReach = (f, p, c) => f?.kind === 'link_reach' && Array.isArray(f.args) && f.args[0] === p && f.args[1] === c;

// ------------------------------------------------------------------------------------------------ the new fact kind

describe('C1 link_reach is a stored kind made only by link_class; link_ok never is', () => {
  test('C1 link_reach(P, C, R) is [ref, id, id] and passes the fact check; BUILDER_OF names link_class', () => {
    const f = reach(P('settings'), 'c1', 'run-a');
    assert.equal(factProblem(f), null, 'a hand-made link_reach passes the fact check');
    assert.equal(BUILDER_OF.link_reach, 'link_class');
    assert.ok(!Object.hasOwn(BUILDER_OF, 'link_ok'), 'link_ok has no builder: it is never stored');
    assert.notEqual(factProblem({ ...f, args: [P('settings'), 'c1'] }), null, 'two args are refused');
  });

  test('C1 loadFacts: link_reach from link_class loads; from another builder it does not; link_ok is refused by name', () => {
    const good = reach(P('a'), 'c1', 'run-a');
    const wrong = { ...reach(P('a'), 'c1', 'run-b'), builder: { ...READER } };
    const forged = { ...safeAt(P('a'), 'c1'), kind: 'link_ok' };
    const r = loadFacts([good, wrong, forged]);
    assert.deepEqual(r.accepted, [good]);
    assert.deepEqual(r.refused.map((x) => x.kind), ['link_reach', 'link_ok']);
    assert.match(r.refused[1].reason, /link_ok/, 'link_ok is refused by name');
  });
});

// ---------------------------------------------------------------------------------------------------- linkOk counts

describe('C1 linkOk: link_safe_at live AND reached by at least 3 distinct runs', () => {
  const A = P('a');

  test('C1 0, 1 and 2 reaches are not ok; 3 distinct runs are ok', () => {
    for (const n of [0, 1, 2]) {
      const r = linkOk([safeAt(A, 'c1'), ...reaches(A, 'c1', RUNS3.slice(0, n))], A, 'c1');
      assert.equal(r?.ok, false, `${n} reaches: not ok`);
      assert.equal(r?.reaches, n, `${n} reaches counted`);
    }
    const r = linkOk([safeAt(A, 'c1'), ...reaches(A, 'c1', RUNS3)], A, 'c1');
    assert.equal(r?.ok, true, '3 distinct runs: ok');
    assert.equal(r?.reaches, 3);
    assert.ok(Array.isArray(r?.reasons), 'reasons is a list');
  });

  test('C1 sabotage: 3 reaches by ONE run are 1 reach, not ok (distinct runs, not reach lines, are counted)', () => {
    const control = linkOk([safeAt(A, 'c1'), ...reaches(A, 'c1', RUNS3)], A, 'c1');
    assert.equal(control?.ok, true, 'control: three runs are ok');
    const one = [safeAt(A, 'c1'), reach(A, 'c1', 'run-a', T0), reach(A, 'c1', 'run-a', T0 + 1), reach(A, 'c1', 'run-a', T0 + 2)];
    const r = linkOk(one, A, 'c1');
    assert.equal(r?.ok, false, 'one run three times is not ok');
    assert.equal(r?.reaches, 1, 'one distinct run');
  });

  test('C1 sabotage: the threshold is 3 by default and `needed` moves it', () => {
    const two = [safeAt(A, 'c1'), ...reaches(A, 'c1', ['run-a', 'run-b'])];
    assert.equal(okOf(two, A, 'c1'), false, 'default needs 3');
    assert.equal(okOf(two, A, 'c1', { needed: 2 }), true, 'needed: 2 accepts 2');
    assert.equal(okOf([safeAt(A, 'c1'), ...reaches(A, 'c1', RUNS3)], A, 'c1', { needed: 4 }), false, 'needed: 4 refuses 3');
  });

  test('C1 a link first seen now: link_safe_at and 0 reaches; liveEdges has its edge, navEdges does not', () => {
    const facts = [page(A), page(P('b')), safeAt(A, 'c1'), edge(A, 'c1', P('b'))];
    assert.deepEqual(liveEdges(facts), [[A, 'c1', P('b')]], 'a plain read is not stuck: the edge is live');
    assert.deepEqual(navEdges(facts), [], 'stored_path waits: no nav edge yet');
    const later = [...facts, ...reaches(A, 'c1', RUNS3)];
    assert.deepEqual(navEdges(later), [[A, 'c1', P('b')]], 'after 3 runs the edge is a nav edge');
    assert.deepEqual(liveEdges(later), [[A, 'c1', P('b')]], 'liveEdges is unchanged by reaches');
  });

  test('C1 sabotage: a link with no link_safe_at is never ok, even with 10 reaches', () => {
    const ten = reaches(A, 'c1', Array.from({ length: 10 }, (_, i) => `run-${i}`));
    assert.equal(okOf([safeAt(A, 'c1'), ...ten], A, 'c1'), true, 'control: with link_safe_at it is ok');
    const r = linkOk(ten, A, 'c1');
    assert.equal(r?.ok, false, 'no link_safe_at: not ok');
    assert.deepEqual(navEdges([...ten, edge(A, 'c1', P('b'))]), [], 'and no nav edge');
  });

  test('C1 a retired link_safe_at (an unsafe read) makes it not ok whatever the reaches', () => {
    const ten = reaches(A, 'c1', Array.from({ length: 10 }, (_, i) => `run-${i}`));
    assert.equal(okOf([safeAt(A, 'c1'), ...ten], A, 'c1'), true, 'control: live link_safe_at is ok');
    assert.equal(okOf([retired(safeAt(A, 'c1')), ...ten], A, 'c1'), false, 'retired link_safe_at: not ok');
    assert.deepEqual(navEdges([retired(safeAt(A, 'c1')), ...ten, edge(A, 'c1', P('b'))]), []);
  });

  test('C1 retired reaches do not count', () => {
    const facts = [safeAt(A, 'c1'), reach(A, 'c1', 'run-a'), reach(A, 'c1', 'run-b'), retired(reach(A, 'c1', 'run-c'))];
    assert.equal(okOf([safeAt(A, 'c1'), ...reaches(A, 'c1', RUNS3)], A, 'c1'), true, 'control');
    assert.equal(okOf(facts, A, 'c1'), false, 'two live reaches are not enough');
  });

  test('C1 reaches on another page or another component do not count', () => {
    const facts = [
      safeAt(A, 'c1'), safeAt(P('z'), 'c1'), safeAt(A, 'c2'),
      reach(A, 'c1', 'run-a'), reach(A, 'c1', 'run-b'),
      reach(P('z'), 'c1', 'run-c'), // same component, other page
      reach(A, 'c2', 'run-d'), // same page, other component
    ];
    const r = linkOk(facts, A, 'c1');
    assert.equal(r?.ok, false, 'only 2 reaches are on (A, c1)');
    assert.equal(r?.reaches, 2);
    assert.equal(okOf([...facts, reach(A, 'c1', 'run-e')], A, 'c1'), true, 'control: a third on (A, c1) makes it ok');
  });

  test('C1 okLinks lists exactly the link_ok pairs; navEdges only their live edges', () => {
    const B = P('b');
    const facts = [
      safeAt(A, 'c1'), ...reaches(A, 'c1', RUNS3), // ok
      safeAt(A, 'c2'), ...reaches(A, 'c2', ['run-a', 'run-b']), // 2 runs
      ...reaches(A, 'c3', RUNS3), // no link_safe_at
      safeAt(B, 'c4'), ...reaches(B, 'c4', ['run-x', 'run-y', 'run-z']), // ok
      edge(A, 'c1', B), edge(A, 'c2', P('c')), edge(A, 'c3', P('d')), edge(B, 'c4', A),
    ];
    assert.deepEqual(pairs(okLinks(facts)), pairs([[A, 'c1'], [B, 'c4']]));
    assert.deepEqual(navEdges(facts), [[A, 'c1', B], [B, 'c4', A]]);
    assert.equal(liveEdges(facts).length, 3, 'control: liveEdges has c1, c2 and c4 (all with link_safe_at)');
  });
});

// ------------------------------------------------------------------------------------- through the real store + reader

describe('C1 recordReach through the real store and the real page reader', () => {
  test('C1 a safe link learned on /settings becomes link_ok after three runs reach it; one run twice adds nothing', () => {
    const store = tempStore();
    const reader = storeReader(store);
    const s = visit(reader, store, '/settings', [['Account', '/account']], T0, 1);
    const a = visit(reader, store, '/account', [], T0 + 1, 2, ACCOUNT_PAGE);
    const C = s.linkIds[0];
    assert.equal(typeof C, 'string', 'control: the link was read');
    assert.ok(loadAll(store).some((f) => f.kind === 'link_safe_at' && f.args[0] === s.ref && f.args[1] === C), 'control: link_safe_at stored');
    recordEdge(store, SITE, { before: s.facts, after: a.facts, actionId: C, base: base({ validFrom: T0 + 1 }) });
    const E = [s.ref, C, a.ref];
    assert.deepEqual(liveEdges(loadAll(store)), [E], 'control: the edge is live from the first read');
    assert.deepEqual(navEdges(loadAll(store)), [], 'no reach yet: not a nav edge');

    const rec = (runId, at, seq) => recordReach(store, SITE, {
      page: s.ref, id: C, runId, at, base: { src: 'run', auditSeq: seq, evidence: EVIDENCE },
    });
    assert.equal(rec('run-11', T0 + 10, 11)?.appended, 1, 'run 11 records one reach');
    assert.equal(rec('run-11', T0 + 11, 12)?.appended, 0, 'run 11 again adds nothing');
    assert.equal(rec('run-12', T0 + 20, 13)?.appended, 1);
    const two = linkOk(loadAll(store), s.ref, C);
    assert.equal(two?.ok, false, 'two runs: not ok yet');
    assert.equal(two?.reaches, 2);
    assert.equal(rec('run-13', T0 + 30, 14)?.appended, 1);

    const stored = loadAll(store).filter((f) => isReach(f, s.ref, C));
    assert.equal(stored.length, 3, 'three reach facts, one per run');
    assert.deepEqual(stored.map((f) => f.args[2]).sort(), ['run-11', 'run-12', 'run-13'], 'R is the run id');
    for (const f of stored) {
      assert.deepEqual(f.builder, LINK_B, 'made by link_class');
      assert.equal(factProblem(f), null);
    }
    assert.ok(!loadAll(store).some((f) => f.kind === 'link_ok'), 'link_ok is never stored');
    const r = linkOk(loadAll(store), s.ref, C);
    assert.equal(r?.ok, true, 'three distinct runs: link_ok');
    assert.equal(r?.reaches, 3);
    assert.deepEqual(navEdges(loadAll(store)), [E], 'and the edge is a nav edge');
    assert.deepEqual(pairs(okLinks(loadAll(store))), pairs([[s.ref, C]]));
  });

  test('C1 an unsafe read of the same link retires link_safe_at: link_ok goes, the reaches stay', () => {
    const store = tempStore();
    const reader = storeReader(store);
    const s = visit(reader, store, '/settings', [['Account', '/account']], T0, 1);
    const C = s.linkIds[0];
    assert.equal(typeof C, 'string', 'control: the link was read');
    ['run-11', 'run-12', 'run-13'].forEach((runId, i) => recordReach(store, SITE, {
      page: s.ref, id: C, runId, at: T0 + 10 + i, base: { src: 'run', auditSeq: 11 + i, evidence: EVIDENCE },
    }));
    assert.equal(okOf(loadAll(store), s.ref, C), true, 'control: link_ok after three runs');

    const s2 = visit(reader, store, '/settings', [['Account', '/logout']], T0 + 100, 20);
    assert.equal(s2.linkIds[0], C, 'control: the same component id');
    assert.equal(s2.committed?.error, undefined, 'commit has no error');
    assert.equal(loadAll(store).filter((f) => isReach(f, s.ref, C)).length, 3, 'the reaches are still there');
    assert.equal(okOf(loadAll(store), s.ref, C), false, 'no longer link_ok');
  });
});

// ------------------------------------------------------------------------------------------------- m7: link verbs

describe('m7 link_class: log-off spellings and letters next to digits', () => {
  test('m7 LINK_VERBS holds log-off and log_off and stays frozen', () => {
    assert.ok(Array.isArray(LINK_VERBS));
    for (const v of ['log-off', 'log_off']) assert.ok(LINK_VERBS.includes(v), `LINK_VERBS holds ${v}`);
    assert.ok(Object.isFrozen(LINK_VERBS));
  });

  test('m7 unsafe: log-off spellings, and a verb followed by digits', () => {
    const unsafe = ['/log-off', '/log_off', '/LogOff', '/logOff', '/logout2', '/logOut2', '/LogOut2', '/signout3',
      '/account?logout2=1'];
    for (const href of unsafe) assert.equal(linkSafe({ name: 'Open', href })?.safe, false, `${href} is not safe`);
    assert.equal(linkSafe({ name: 'Log off', href: '/home' })?.safe, false, 'a link named "Log off" is not safe');
  });

  test('m7 safe: words that only contain log, or log alone', () => {
    // /blog-off-topic: tokens blog, off, topic; 'log' is not a token, so no 'log off' run.
    for (const href of ['/logs', '/logo', '/blog-off-topic', '/catalog', '/log']) {
      assert.equal(linkSafe({ name: 'Open', href })?.safe, true, `${href} is safe`);
    }
  });
});
