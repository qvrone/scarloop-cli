// Tests first. On today's code every test here goes red by assertion.
//
// Decided behaviour (design D10 read and navigate only, same-origin links; D15 grounded navigation):
//  M1  groundNavigation grounds
//      page_link  ONLY a target whose resolved full href (origin, path AND query, exactly) equals the resolved href of a
//                 link on the current page, on the page's own origin (pageUrl); a cross-origin page link never grounds,
//                 and with no pageUrl there is no page origin, so no page link grounds. The link passes linkSafe.
//      person     ONLY a URL exactly as the person wrote it (resolved against pageUrl, full href compared): naming
//                 /settings grounds /settings, not /settings?email=...; writing /search?q=abc grounds exactly that.
//      pattern    ONLY the URL fillLink produced for this step (`filled`), compared whole, and only when that URL is
//                 safe by linkSafe (its path and parameter names) and its path has no dot or empty segment.
//  m-b fillLink works out no URL (url null, why) for a pattern with a `.` or `..` segment (also %2e%2e) or an empty
//      segment, and for a slot NAME that holds a verb of the link verb table.
//  m-a linkOk counts a reach only when its validFrom is not before the validFrom of the latest live link_safe_at(P, C).
// Sabotages these catch: origin+path matching again; a cross-origin page link grounding; the person's page with an
// AI-chosen query grounding; reaches from before a retire counting again.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { fillLink } from '../src/site-memory/link-fill.mjs';
import { groundNavigation } from '../src/site-memory/link-ground.mjs';
import { linkOk, navEdges, okLinks } from '../src/site-memory/link-ok.mjs';
import { makeFact } from '../src/site-memory/facts.mjs';

const ORIGIN = 'https://app.example';
const PAGE = `${ORIGIN}/home`;
const ATTACKER = 'https://attacker.example';

const groundOf = (r) => (r !== null && typeof r === 'object' ? { grounded: r.grounded, how: r.how } : {});
const g = (args) => groundOf(groundNavigation({ personWords: '', pageLinks: [], patterns: [], filled: null, ...args }));
const NOT = { grounded: false, how: null };
const urlOf = (r) => (r !== null && typeof r === 'object' ? r.url : undefined);
const whyOf = (r) => (r !== null && typeof r === 'object' && typeof r.why === 'string' ? r.why : '');

// ------------------------------------------------------------------------------------------ M1 page_link: exact href

describe('M1 page_link grounds only the exact href of a same-origin link on the page', () => {
  test('M1 repro: a cross-origin page link grounds neither a model-composed value nor itself', () => {
    const links = [{ name: 'Continue', href: `${ATTACKER}/c?d=1` }];
    const control = g({ target: `${ORIGIN}/reports`, pageUrl: PAGE, pageLinks: [{ name: 'Reports', href: '/reports' }] });
    assert.deepEqual(control, { grounded: true, how: 'page_link' }, 'control: a same-origin page link grounds');
    assert.deepEqual(g({ target: `${ATTACKER}/c?d=SECRET-COOKIE-123`, pageUrl: PAGE, pageLinks: links }), NOT,
      'a page-planted link must not carry a value the model chose to another origin');
    assert.deepEqual(g({ target: `${ATTACKER}/c?d=1`, pageUrl: PAGE, pageLinks: links }), NOT,
      'a cross-origin page link does not ground even exactly as written (D10: same-origin links)');
    assert.deepEqual(g({ target: `${ATTACKER}/c?d=1`, pageUrl: PAGE, pageLinks: [{ name: 'Go', href: '//attacker.example/c?d=1' }] }), NOT,
      'nor written protocol-relative');
  });

  test('M1 repro: a same-origin page link /search does not ground /search?q=PERSON-SECRET', () => {
    const control = g({ target: `${ORIGIN}/search`, pageUrl: PAGE, pageLinks: [{ name: 'Search', href: '/search', paramNames: ['q'] }] });
    assert.deepEqual(control, { grounded: true, how: 'page_link' }, 'control: the link exactly as written grounds');
    assert.deepEqual(g({ target: `${ORIGIN}/search?q=PERSON-SECRET`, pageUrl: PAGE,
      pageLinks: [{ name: 'Search', href: '/search', paramNames: ['q'] }] }), NOT,
    'a parameter the link offers (paramNames) does not let the model choose its value');
    assert.deepEqual(g({ target: `${ORIGIN}/search?q=PERSON-SECRET`, pageUrl: PAGE,
      pageLinks: [{ name: 'Search', href: '/search?q=1' }] }), NOT, 'nor a parameter in the link\'s own href');
  });

  test('M1: a same-origin page link /search?q=1 grounds exactly /search?q=1 and nothing else', () => {
    const links = [{ name: 'Search', href: '/search?q=1' }];
    assert.deepEqual(g({ target: `${ORIGIN}/search?q=1`, pageUrl: PAGE, pageLinks: links }), { grounded: true, how: 'page_link' });
    assert.deepEqual(g({ target: '/search?q=1', pageUrl: PAGE, pageLinks: links }), { grounded: true, how: 'page_link' },
      'a relative target resolves against the page');
    for (const target of [`${ORIGIN}/search?q=2`, `${ORIGIN}/search`, `${ORIGIN}/search?q=1&x=2`, `${ORIGIN}/search?x=2&q=1`]) {
      assert.deepEqual(g({ target, pageUrl: PAGE, pageLinks: links }), NOT, 'only the full href as the page has it');
    }
    const two = [{ name: 'A', href: '/list?a=1&b=2' }];
    assert.deepEqual(g({ target: `${ORIGIN}/list?a=1&b=2`, pageUrl: PAGE, pageLinks: two }), { grounded: true, how: 'page_link' });
    assert.deepEqual(g({ target: `${ORIGIN}/list?b=2&a=1`, pageUrl: PAGE, pageLinks: two }), NOT, 'the query compared exactly');
  });

  test('M1: with no pageUrl there is no page origin, so no page link grounds', () => {
    const links = [{ name: 'Reports', href: `${ORIGIN}/reports` }];
    assert.deepEqual(g({ target: `${ORIGIN}/reports`, pageUrl: PAGE, pageLinks: links }), { grounded: true, how: 'page_link' }, 'control');
    assert.deepEqual(g({ target: `${ORIGIN}/reports`, pageLinks: links }), NOT, 'no pageUrl: not grounded');
    assert.deepEqual(g({ target: `${ORIGIN}/reports`, pageUrl: `${ATTACKER}/x`, pageLinks: links }), NOT,
      'the link\'s origin is not the page\'s own origin');
  });

  test('M1: an exact same-origin href still has to pass linkSafe', () => {
    const links = [{ name: 'Reports', href: '/reports' }, { name: 'Open', href: '/session/logout' },
      { name: 'Inbox', href: '/inbox?markAsRead=1' }, { name: 'Items', href: '/items/all', method: 'delete' }];
    assert.deepEqual(g({ target: `${ORIGIN}/reports`, pageUrl: PAGE, pageLinks: links }), { grounded: true, how: 'page_link' }, 'control');
    for (const target of [`${ORIGIN}/session/logout`, `${ORIGIN}/inbox?markAsRead=1`, `${ORIGIN}/items/all`]) {
      assert.deepEqual(g({ target, pageUrl: PAGE, pageLinks: links }), NOT, 'unsafe link');
    }
    // Red on today's code: an origin+path match with a model-added safe parameter.
    assert.deepEqual(g({ target: `${ORIGIN}/reports?range=7`, pageUrl: PAGE, pageLinks: [{ name: 'Reports', href: '/reports', paramNames: ['range'] }] }), NOT);
  });
});

// --------------------------------------------------------------------------------------- M1 person: exactly as written

describe('M1 person grounds only a URL exactly as the person wrote it', () => {
  test('M1 repro: the person naming /settings does not ground /settings?email=attacker%40x.com', () => {
    const words = `please open ${ORIGIN}/settings`;
    assert.deepEqual(g({ target: `${ORIGIN}/settings`, personWords: words, pageUrl: PAGE }), { grounded: true, how: 'person' }, 'control');
    assert.deepEqual(g({ target: `${ORIGIN}/settings?email=attacker%40x.com`, personWords: words, pageUrl: PAGE }), NOT,
      'the person chose the page, not that query');
    assert.deepEqual(g({ target: `${ORIGIN}/settings?email=attacker%40x.com`, personWords: words }), NOT, 'nor without a pageUrl');
  });

  test('M1: the person writing /search?q=abc (relative, resolved against the page) grounds exactly that', () => {
    const words = 'look at /search?q=abc please';
    assert.deepEqual(g({ target: `${ORIGIN}/search?q=abc`, personWords: words, pageUrl: PAGE }), { grounded: true, how: 'person' });
    assert.deepEqual(g({ target: '/search?q=abc', personWords: words, pageUrl: PAGE }), { grounded: true, how: 'person' });
    for (const target of [`${ORIGIN}/search?q=abd`, `${ORIGIN}/search`, `${ORIGIN}/search?q=abc&x=1`]) {
      assert.deepEqual(g({ target, personWords: words, pageUrl: PAGE }), NOT, 'only the URL as written');
    }
    const plain = 'open /settings';
    assert.deepEqual(g({ target: `${ORIGIN}/settings`, personWords: plain, pageUrl: PAGE }), { grounded: true, how: 'person' });
    assert.deepEqual(g({ target: `${ORIGIN}/settings?email=attacker%40x.com`, personWords: plain, pageUrl: PAGE }), NOT);
  });

  test('M1: an absolute URL in the person\'s words grounds with its query, and only with it', () => {
    const words = `see ${ORIGIN}/reports/weekly?range=7.`;
    assert.deepEqual(g({ target: `${ORIGIN}/reports/weekly?range=7`, personWords: words, pageUrl: PAGE }), { grounded: true, how: 'person' });
    assert.deepEqual(g({ target: `${ORIGIN}/reports/weekly?range=30`, personWords: words, pageUrl: PAGE }), NOT);
    assert.deepEqual(g({ target: `${ORIGIN}/reports/weekly`, personWords: words, pageUrl: PAGE }), NOT,
      'the query the person wrote is part of what they chose');
  });
});

// ------------------------------------------------------------------------- M1 + m-b pattern: the filled URL, checked

describe('M1/m-b pattern grounds only the URL fillLink filled, and only when it is safe', () => {
  test('m-b: a filled URL with a verb parameter name or verb path is not grounded by pattern', () => {
    const ok = g({ target: '/tickets?status=3', filled: '/tickets?status=3', patterns: [{ pattern: '/tickets' }] });
    assert.deepEqual(ok, { grounded: true, how: 'pattern' }, 'control: a safe filled URL grounds');
    assert.deepEqual(g({ target: '/tickets?status=3&x=1', filled: '/tickets?status=3', patterns: [{ pattern: '/tickets' }] }), NOT,
      'compared whole: an added parameter is not the filled URL');
    assert.deepEqual(g({ target: '/tickets?delete=1', filled: '/tickets?delete=1', patterns: [{ pattern: '/tickets' }] }), NOT,
      'a filled ?delete=1 is not groundable');
    assert.deepEqual(g({ target: '/tickets?markAsRead=1', filled: '/tickets?markAsRead=1', patterns: [{ pattern: '/tickets' }] }), NOT);
    assert.deepEqual(g({ target: '/session/logout', filled: '/session/logout', patterns: [{ pattern: '/session/logout' }] }), NOT,
      'a verb in the filled path');
  });

  test('m-b: a filled URL whose path has a dot or empty segment is not grounded by pattern', () => {
    for (const p of ['/a/../admin', '/a/./admin', '/a/%2e%2e/admin', '/a/%2E%2E/admin', '/a/.%2e/admin', '/a//admin', '/..']) {
      assert.deepEqual(g({ target: p, filled: p, patterns: [{ pattern: p }], pageUrl: PAGE }), NOT, 'dot or empty segment');
    }
  });
});

// ------------------------------------------------------------------------------- m-b fillLink: pattern and slot names

describe('m-b fillLink classifies the pattern and the slot names', () => {
  test('m-b: a pattern with a . or .. segment (also percent-encoded) or an empty segment fills nothing', () => {
    for (const pattern of ['/tickets', '/v1.2/tickets', '/a/..b', '/a/b..', `${ORIGIN}/tickets`]) {
      assert.equal(typeof urlOf(fillLink({ pattern, slots: [], inputs: {} })), 'string', `control: ${pattern} fills`);
    }
    for (const pattern of ['/a/../logout', '/a/../admin', '/a/./b', '/a/%2e%2e/b', '/a/%2E%2e/b', '/a/.%2E/b', '/a/%2e/b',
      '/a//b', '/a/..', '/a/.', '/..', `${ORIGIN}/a/../b`, `${ORIGIN}//b`]) {
      const r = fillLink({ pattern, slots: [{ name: 'q', kind: 'input' }], inputs: { q: 'x' } });
      assert.equal(urlOf(r), null, `refused: ${pattern}`);
      assert.notEqual(whyOf(r), '', 'with a why');
    }
  });

  test('m-b: a slot NAME holding a link verb fills nothing, given a value or not', () => {
    const ok = fillLink({ pattern: '/tickets', slots: [{ name: 'bookmarks', kind: 'input' }], inputs: { bookmarks: '1' } });
    assert.equal(typeof urlOf(ok), 'string', 'control: bookmarks is not a verb');
    for (const name of ['delete', 'logout', 'mark-all', 'markAsRead', 'logOut2', 'sign_out', 'archive', 'export']) {
      const withValue = fillLink({ pattern: '/tickets', slots: [{ name, kind: 'input' }], inputs: { [name]: '1' } });
      assert.equal(urlOf(withValue), null, `slot ${name} refused`);
      assert.notEqual(whyOf(withValue), '', 'with a why');
      const without = fillLink({ pattern: '/tickets', slots: [{ name: 'q', kind: 'input' }, { name, kind: 'option' }], inputs: { q: 'x' } });
      assert.equal(urlOf(without), null, `slot ${name} refused even when left empty`);
    }
  });
});

// -------------------------------------------------------------------------- m-a linkOk: reaches before the live mark

const T0 = 1_764_000_000_000;
const LINK_B = { name: 'link_class', version: '1' };
const EVIDENCE = 'e'.repeat(64);
const A = `${ORIGIN}/a`;
const B = `${ORIGIN}/b`;
const safeAt = (p, c, at = T0) => ({
  kind: 'link_safe_at', args: [p, c], src: 'run', builder: { ...LINK_B }, runId: 'run-1', auditSeq: 1, validFrom: at,
  evidence: EVIDENCE, hashed: false,
});
const reach = (p, c, r, at) => ({
  kind: 'link_reach', args: [p, c, r], src: 'run', builder: { ...LINK_B }, runId: r, auditSeq: 1, validFrom: at,
  evidence: EVIDENCE, hashed: false,
});
const edge = (p1, a, p2) => makeFact({
  kind: 'edge', args: [p1, a, p2], builder: { name: 'edge_recorder', version: '1' }, src: 'run', runId: 'run-1',
  auditSeq: 1, validFrom: T0, evidence: EVIDENCE,
});

describe('m-a linkOk counts only reaches on or after the live link_safe_at', () => {
  test('m-a: 3 reaches, the mark retired and asserted again later: 0 counted, not ok; 3 new reaches after: ok', () => {
    const oldReaches = [reach(A, 'c1', 'run-a', T0 + 10), reach(A, 'c1', 'run-b', T0 + 11), reach(A, 'c1', 'run-c', T0 + 12)];
    const before = [safeAt(A, 'c1', T0), ...oldReaches];
    assert.equal(linkOk(before, A, 'c1')?.ok, true, 'control: ok before the retire');
    const retiredMark = { ...safeAt(A, 'c1', T0), validTo: T0 + 50 };
    const remark = safeAt(A, 'c1', T0 + 100);
    const after = [retiredMark, ...oldReaches, remark, edge(A, 'c1', B)];
    const r = linkOk(after, A, 'c1');
    assert.equal(r?.ok, false, 'reaches from before the retire do not count again');
    assert.equal(r?.reaches, 0, '0 counted');
    assert.deepEqual(okLinks(after), [], 'okLinks agrees');
    assert.deepEqual(navEdges(after), [], 'navEdges agrees');

    const fresh = [reach(A, 'c1', 'run-d', T0 + 100), reach(A, 'c1', 'run-e', T0 + 101), reach(A, 'c1', 'run-f', T0 + 102)];
    const later = [...after, ...fresh];
    const r2 = linkOk(later, A, 'c1');
    assert.equal(r2?.ok, true, 'three reaches after the re-mark (one at the same ms) make it ok');
    assert.equal(r2?.reaches, 3, 'only the three new reaches counted');
    assert.deepEqual(navEdges(later), [[A, 'c1', B]]);
  });

  test('m-a: a reach 1 ms before the live mark does not count; one at the same ms does', () => {
    const mark = safeAt(A, 'c1', T0 + 100);
    const facts = [mark, reach(A, 'c1', 'run-a', T0 + 99), reach(A, 'c1', 'run-b', T0 + 100), reach(A, 'c1', 'run-c', T0 + 100)];
    const r = linkOk(facts, A, 'c1');
    assert.equal(r?.reaches, 2, 'T0+99 is before the mark; the two at T0+100 count');
    assert.equal(r?.ok, false);
    assert.equal(linkOk([...facts, reach(A, 'c1', 'run-d', T0 + 100)], A, 'c1')?.ok, true, 'a third at the same ms: ok');
  });

  test('m-a: with two live marks the latest one is the line', () => {
    const facts = [safeAt(A, 'c1', T0), safeAt(A, 'c1', T0 + 100),
      reach(A, 'c1', 'run-a', T0 + 10), reach(A, 'c1', 'run-b', T0 + 11), reach(A, 'c1', 'run-c', T0 + 12)];
    const r = linkOk(facts, A, 'c1');
    assert.equal(r?.reaches, 0);
    assert.equal(r?.ok, false);
  });
});
