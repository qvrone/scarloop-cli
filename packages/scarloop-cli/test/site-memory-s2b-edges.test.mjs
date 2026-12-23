// tests: the edge recorder, live edges, link_safe, the fact loader and the planner's BFS. The site memory remembers
// which click on which page led where, so the AI can work out the fastest checked way to reach a page; these tests pin
// that it only ever reasons over edges that are still true and whose link is safe to follow, that code proposes each
// hop and the site rule accepts it, and that a fact made by the wrong builder never reaches the rule. Zero model, zero
// network, temp homes only.
//
// Pins this file makes for the code round (decided API in the S2b brief, spelled out where the brief left a choice):
//  - edge facts carry builder {name: 'edge_recorder', version: '1'}; link_safe_at facts {name: 'link_class', version:
//    link_safe_at(P1, A). The old link_safe(C) is a legacy shape (site-memory-s2b-r1-links.test.mjs pins it). The
//    link_safe_at facts here are built by hand in makeFact's exact shape.
//  - reconcileEdges' `retire` entries may be facts or factKeys; the tests compare by factKey.
//  - a fact with `validTo` (a retired fact from load({history: true})) is not live.
//  - planPath with equal-length routes picks the same path whatever the order of the input facts.
//  - a link path segment equal to a multi-word verb ('sign-out', 'mark-all') is not safe.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILDER_OF, factKey, factProblem, makeFact } from '../src/site-memory/facts.mjs';
import { hashText, siteKeyFromUrl, siteSubkey } from '../src/site-memory/subkey.mjs';
import { openSiteMemory } from '../src/site-memory/store.mjs';
import { createPageReader } from '../src/site-memory/page-reader.mjs';
import { edgeFacts, liveEdges, reconcileEdges, recordEdge } from '../src/site-memory/edges.mjs';
import { IRREVERSIBLE_NAME, linkSafe } from '../src/site-memory/link-class.mjs';
import { loadFacts } from '../src/site-memory/fact-loader.mjs';
import { planPath } from '../src/site-memory/plan.mjs';

const PKG = fileURLToPath(new URL('..', import.meta.url));
const T0 = 1_764_000_000_000;
const ORIGIN = 'https://app.example';
const SITE = siteKeyFromUrl(ORIGIN + '/');
const DK = Buffer.alloc(32, 9);
const KID = 'a55b0000c0ffee02';
const EVIDENCE = 'e'.repeat(64);
const READER = { name: 'page_reader', version: '1' };
const EDGE_B = { name: 'edge_recorder', version: '1' };
const LINK_B = { name: 'link_class', version: '1' };
const S1B_KINDS = ['page', 'struct_fp', 'component', 'component_text', 'locator', 'form', 'field', 'option_hash',
  'options_count', 'option', 'table', 'column', 'key_col'];

const P = (name) => `${ORIGIN}/${name}`;
const base = (over = {}) => ({ src: 'run', runId: 'run-1', auditSeq: 1, validFrom: T0, evidence: EVIDENCE, ...over });
const fact = (kind, args, builder, over = {}) => makeFact({ kind, args, builder, ...base(over) });
const page = (ref) => fact('page', [SITE, ref], READER);
const edge = (p1, a, p2, over) => fact('edge', [p1, a, p2], EDGE_B, over);
/** link_safe_at(P, C), by hand in makeFact's exact shape (no hash, so no kid). */
const safeAt = (p, a) => ({
  kind: 'link_safe_at', args: [p, a], src: 'run', builder: { ...LINK_B }, runId: 'run-1', auditSeq: 1, validFrom: T0,
  evidence: EVIDENCE, hashed: false,
});
const retired = (f, at = T0 + 1) => ({ ...f, validTo: at });
const keyOf = (x) => (typeof x === 'string' ? x : factKey(x));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hops = (path) => (Array.isArray(path) ? path.map((h) => [h?.from, h?.action, h?.to]) : path);

/** A fake site rule: accepts a hop only when it is in `accepted`; records every hop it was asked about. */
function fakeRule(accepted) {
  const asked = [];
  return {
    asked,
    hopOk(t, tuples) {
      asked.push({ t: [...t], tuples: Array.isArray(tuples) ? tuples.map((x) => [...x]) : tuples });
      return accepted.some((a) => same(a, t));
    },
  };
}
/** A rule that accepts every hop it is asked about (so only the code's own checks can stop a path). */
const yesRule = () => fakeRule({ some: () => true });

/** Edges plus link_safe_at(P1, A) for each edge whose action should be safe. */
function graph(edges, unsafe = []) {
  return [
    ...edges.filter((e) => !unsafe.includes(e[1])).map(([p1, a]) => safeAt(p1, a)),
    ...edges.map(([p1, a, p2]) => edge(p1, a, p2)),
  ];
}

function tempStore() {
  const home = mkdtempSync(join(tmpdir(), 'h-'));
  return openSiteMemory({
    home, workspaceId: 'ws1', env: { SCARLOOP_SITES: 'shadow' }, allowUnsigned: true, platform: 'linux', exec: () => '', now: () => T0,
  });
}


describe('T20 link_safe: which links the AI may follow to learn the site', () => {
  test('T20 the design cases: archive, logout and a link named Archive are not safe; tickets, bookmarks, closed are', () => {
    assert.equal(linkSafe({ name: 'Archive', href: '/tickets/1/archive' }).safe, false, 'GET /tickets/1/archive changes state');
    assert.equal(linkSafe({ name: 'Account', href: '/logout' }).safe, false, '/logout ends the session');
    assert.equal(linkSafe({ name: 'Archive', href: '/tickets' }).safe, false, 'a link NAMED Archive is not followed');
    assert.equal(linkSafe({ name: 'Tickets', href: '/tickets' }).safe, true, '/tickets is safe');
    assert.equal(linkSafe({ name: 'Bookmarks', href: '/bookmarks' }).safe, true, "/bookmarks is safe: 'mark' is not a whole token");
    assert.equal(linkSafe({ name: 'Closed', href: '/tickets/closed' }).safe, true, "/tickets/closed is safe: 'closed' is not 'close'");
  });

  test('T20 every result says why in a short string', () => {
    for (const l of [{ name: 'Tickets', href: '/tickets' }, { name: 'Archive', href: '/tickets/1/archive' }]) {
      const r = linkSafe(l);
      assert.equal(typeof r.why, 'string');
      assert.ok(r.why.length > 0, 'why is not empty');
    }
  });

  test('T20 whole-token, case-insensitive verb matching over path segments, split on - _ . /', () => {
    const unsafe = ['/tickets/1/Archive', '/mail/mark_read', '/items/delete.json', '/inbox/mark-all', '/x/REMOVE',
      '/notifications/seen', '/a/send-now', '/reports/export', '/files/download', '/email/unsubscribe', '/pixel/track',
      '/health/ping', '/requests/7/approve', '/tickets/7/close', '/auth/token', '/order/confirm', '/account/sign-out',
      '/account/signout', '/inbox/read'];
    for (const href of unsafe) assert.equal(linkSafe({ name: 'Open', href }).safe, false, `${href} is not safe`);
    const ok = ['/tickets', '/bookmarks', '/tickets/closed', '/reading-list', '/archives-help', '/removals', '/senders',
      '/exports-guide', '/approvals', '/settings/tracking-help', '/marketplace', '/u/:id/inbox'];
    for (const href of ok) assert.equal(linkSafe({ name: 'Open', href }).safe, true, `${href} is safe (no whole verb token)`);
  });

  test('T20 a parameter name that is a verb makes the link not safe; other parameter names do not', () => {
    assert.equal(linkSafe({ name: 'Open', href: '/tickets', paramNames: ['token'] }).safe, false);
    assert.equal(linkSafe({ name: 'Open', href: '/tickets', paramNames: ['mark_read'] }).safe, false);
    assert.equal(linkSafe({ name: 'Open', href: '/tickets', paramNames: ['page', 'sort'] }).safe, true);
  });

  test('T20 irreversible and sign-out names are not safe whatever the href', () => {
    for (const name of ['Delete ticket', 'Send', 'Approve request', 'Place order', 'Sign out', 'Log out', 'Logout', 'Sign off']) {
      assert.equal(linkSafe({ name, href: '/tickets' }).safe, false, `a link named ${JSON.stringify(name)} is not followed`);
    }
    for (const name of ['Tickets', 'Open ticket', 'Settings', 'Next page']) {
      assert.equal(linkSafe({ name, href: '/tickets' }).safe, true, `${JSON.stringify(name)} is safe`);
    }
  });

  test('T20 other schemes and an href with no path are not safe; http(s) with a path is', () => {
    for (const href of ['mailto:help@app.example', 'javascript:void(0)', 'tel:+1555', 'data:text/html,x', '', 'ftp://app.example/x']) {
      assert.equal(linkSafe({ name: 'Open', href }).safe, false, `${JSON.stringify(href)} is not safe`);
    }
    assert.equal(linkSafe({ name: 'Open', href: 'https://app.example/tickets' }).safe, true);
    assert.equal(linkSafe({ name: 'Open', href: 'http://app.example/settings' }).safe, true);
  });

  test('T20 IRREVERSIBLE_NAME is an exact copy of the browser contract regex (contract.ts)', () => {
    const src = readFileSync(join(PKG, '../../libs/agent-runtime/src/computer-use/browser/contract.ts'), 'utf8');
    const m = /const IRREVERSIBLE_NAME = \/(.+)\/([a-z]*);/.exec(src);
    assert.ok(m, 'contract.ts declares IRREVERSIBLE_NAME as a regex literal');
    assert.ok(IRREVERSIBLE_NAME instanceof RegExp);
    assert.equal(IRREVERSIBLE_NAME.source, m[1], 'same pattern');
    assert.equal(IRREVERSIBLE_NAME.flags, m[2], 'same flags');
  });

  test('T20 the page reader emits link_safe_at(P, C) for safe links only, and keeps no href or raw name', () => {
    const sub = siteSubkey(DK, SITE);
    const H = (t) => hashText(sub, 'text', t);
    const cid = (name) => 'c' + H(`link|document|${H(name)}`).slice(0, 12);
    const links = [
      ['Open tickets', '/tickets', true],
      ['Bookmarks', '/bookmarks', true],
      ['Closed tickets', '/tickets/closed', true],
      ['Archive', '/tickets', false],
      ['Old stuff', '/tickets/1/archive', false],
      ['Account', '/logout', false],
      ['Write to us', 'mailto:help@app.example', false],
    ];
    const snap = {
      url: `${ORIGIN}/tickets`, title: 'Tickets',
      root: { role: 'document', name: '', children: links.map(([name, href]) => ({ role: 'link', name, attrs: { href } })) },
    };
    const reader = createPageReader({ subkeyFor: (s) => siteSubkey(DK, s), keyId: KID, now: () => T0 });
    const out = reader.read(snap, { site: SITE, runId: 'run-1', auditSeq: 1, at: T0 });
    const facts = Array.isArray(out?.facts) ? out.facts : [];
    const ref = facts.find((f) => f.kind === 'page')?.args?.[1];
    assert.equal(typeof ref, 'string', 'control: the page was read');
    const safeIds = new Set(facts.filter((f) => f.kind === 'link_safe_at' && f.args?.[0] === ref).map((f) => f.args[1]));
    for (const [name, href, isSafe] of links) {
      assert.ok(facts.some((f) => f.kind === 'component' && f.args[1] === cid(name)), `the link ${name} is a component`);
      assert.equal(safeIds.has(cid(name)), isSafe, `link_safe_at for ${name} (${href}) is ${isSafe}`);
    }
    assert.ok(!facts.some((f) => f.kind === 'link_safe'), 'the legacy link_safe(C) is never emitted');
    for (const f of facts.filter((x) => x.kind === 'link_safe_at')) {
      assert.deepEqual(f.builder, LINK_B, 'link_safe_at is made by link_class');
      assert.equal(factProblem(f), null);
    }
    const json = JSON.stringify(facts);
    for (const raw of ['/tickets/1/archive', '/logout', 'mailto', '/bookmarks', 'Open tickets', 'Old stuff', 'Write to us']) {
      assert.ok(!json.includes(raw), `nothing of ${JSON.stringify(raw)} is stored`);
    }
  });
});

// ------------------------------------------------------------------------------------------------------- edge recorder

describe('edges: what a click led to', () => {
  test('edgeFacts makes edge(P1, A, P2) from the page facts of the two reads, by edge_recorder', () => {
    const before = [page(P('tickets')), fact('component', [P('tickets'), 'c1', 'link', 'a'.repeat(64)], READER, { keyId: KID })];
    const after = [page(P('tickets/:id'))];
    const r = edgeFacts({ before, after, actionId: 'c1', base: base() });
    assert.equal(r.facts.length, 1);
    const e = r.facts[0];
    assert.equal(e.kind, 'edge');
    assert.deepEqual(e.args, [P('tickets'), 'c1', P('tickets/:id')]);
    assert.deepEqual(e.builder, EDGE_B);
    assert.equal(factProblem(e), null);
    assert.equal(e.validFrom, T0);
  });

  test('edgeFacts makes nothing when a side has no page fact', () => {
    const control = edgeFacts({ before: [page(P('a'))], after: [page(P('b'))], actionId: 'c1', base: base() });
    assert.equal(control.facts.length, 1, 'control: both sides read');
    assert.deepEqual(edgeFacts({ before: [], after: [page(P('b'))], actionId: 'c1', base: base() }).facts, []);
    assert.deepEqual(edgeFacts({ before: [page(P('a'))], after: [], actionId: 'c1', base: base() }).facts, []);
  });

  test('edge_conflict (§3.6): A leads to P2, then to P3: the P2 edge is retired and the P3 edge asserted', () => {
    const old = edge(P('p1'), 'c1', P('p2'));
    const other = edge(P('p1'), 'c9', P('p2'));
    const neu = edge(P('p1'), 'c1', P('p3'));
    const r = reconcileEdges([old, other, safeAt(P('p1'), 'c1')], [neu]);
    assert.deepEqual(r.assert.map(keyOf), [factKey(neu)]);
    assert.deepEqual(r.retire.map(keyOf), [factKey(old)], 'only the edge with the same (P1, A) is retired');
  });

  test('the same edge twice is recorded once', () => {
    const e = edge(P('p1'), 'c1', P('p2'));
    const fresh = reconcileEdges([], [e]);
    assert.deepEqual(fresh.assert.map(keyOf), [factKey(e)], 'control: a new edge is asserted');
    const again = reconcileEdges([e], [edge(P('p1'), 'c1', P('p2'), { runId: 'run-2', validFrom: T0 + 5 })]);
    assert.deepEqual(again.assert, []);
    assert.deepEqual(again.retire, []);
  });

  test('recordEdge through the real store: assert, conflict retire, and nothing twice', () => {
    const store = tempStore();
    // link_safe_at is not appended here (the store refuses a kind it does not know yet); liveEdges gets it below.
    store.append(SITE, [page(P('p1')), page(P('p2')), page(P('p3'))]);
    const r1 = recordEdge(store, SITE, { before: [page(P('p1'))], after: [page(P('p2'))], actionId: 'c1', base: base() });
    assert.deepEqual(r1, { appended: 1, retired: 0 });
    const r2 = recordEdge(store, SITE, { before: [page(P('p1'))], after: [page(P('p3'))], actionId: 'c1', base: base({ runId: 'run-2', validFrom: T0 + 10 }) });
    assert.deepEqual(r2, { appended: 1, retired: 1 });
    const r3 = recordEdge(store, SITE, { before: [page(P('p1'))], after: [page(P('p3'))], actionId: 'c1', base: base({ runId: 'run-3', validFrom: T0 + 20 }) });
    assert.deepEqual(r3, { appended: 0, retired: 0 });
    const live = store.load(SITE).facts.filter((f) => f.kind === 'edge').map((f) => f.args);
    assert.deepEqual(live, [[P('p1'), 'c1', P('p3')]]);
    const hist = store.load(SITE, { history: true }).facts.filter((f) => f.kind === 'edge');
    const old = hist.find((f) => f.args[2] === P('p2'));
    assert.ok(old && Number.isSafeInteger(old.validTo), 'the old edge stays in history with validTo');
    assert.deepEqual(liveEdges([...store.load(SITE).facts, safeAt(P('p1'), 'c1')]), [[P('p1'), 'c1', P('p3')]]);
  });

  test('liveEdges: only live edges through a link with a live link_safe_at on the edge\'s own page', () => {
    const facts = [
      safeAt(P('a'), 'c1'), safeAt(P('a'), 'c2'), retired(safeAt(P('a'), 'c4')), safeAt(P('z'), 'c5'),
      edge(P('a'), 'c1', P('b')),
      retired(edge(P('a'), 'c2', P('c'))),
      edge(P('a'), 'c3', P('d')), // c3 has no link_safe_at
      edge(P('a'), 'c4', P('e')), // c4's link_safe_at is retired
      edge(P('a'), 'c5', P('f')), // c5 is safe on another page only
      page(P('a')),
    ];
    assert.deepEqual(liveEdges(facts), [[P('a'), 'c1', P('b')]]);
  });
});


describe('T7 the fact loader: each kind only from its own builder', () => {
  test('T7 BUILDER_OF names the one builder of each kind', () => {
    for (const k of S1B_KINDS) assert.equal(BUILDER_OF[k], 'page_reader', `${k} is made by the page reader`);
    assert.equal(BUILDER_OF.edge, 'edge_recorder');
    assert.equal(BUILDER_OF.link_safe_at, 'link_class');
    assert.ok(!Object.hasOwn(BUILDER_OF, 'call_proven'), 'call_proven is not loaded from the store');
    assert.ok(!Object.hasOwn(BUILDER_OF, 'link_ok'), 'link_ok is not loaded from the store');
    assert.ok(Object.isFrozen(BUILDER_OF));
  });

  test('T7 facts from their own builder load; a wrong builder, an unknown kind, call_proven and link_ok do not', () => {
    const good = [page(P('a')), edge(P('a'), 'c1', P('b')), safeAt(P('a'), 'c1')];
    const wrongEdge = { ...edge(P('a'), 'c2', P('b')), builder: READER };
    const wrongSafe = { ...safeAt(P('a'), 'c3'), builder: READER };
    const forged = [
      { ...safeAt(P('a'), 'c4'), kind: 'call_proven', builder: { name: 'call_prover', version: '1' } },
      { ...safeAt(P('a'), 'c5'), kind: 'link_ok', builder: { name: 'link_checker', version: '1' } },
      { ...safeAt(P('a'), 'c6'), kind: 'mystery_kind' },
    ];
    const r = loadFacts([...good, wrongEdge, wrongSafe, ...forged]);
    assert.deepEqual(r.accepted.map(factKey), good.map(factKey));
    assert.deepEqual(r.refused.map((x) => x.kind), ['edge', 'link_safe_at', 'call_proven', 'link_ok', 'mystery_kind']);
    for (const x of r.refused) {
      assert.equal(typeof x.reason, 'string');
      assert.ok(x.reason.length > 0);
      for (const v of ['c2', 'c3', 'c4', 'c5', 'c6']) assert.ok(!x.reason.includes(v), 'a reason never echoes an arg');
    }
    for (const k of ['call_proven', 'link_ok']) {
      assert.match(r.refused.find((x) => x.kind === k).reason, new RegExp(k), `${k} is refused by name`);
    }
  });
});


describe('T6 planPath: the shortest checked path, hop by hop', () => {
  const A = P('a'); const B = P('b'); const C = P('c'); const D = P('d'); const E = P('e'); const F = P('f');
  const EDGES = [[A, 'c1', B], [B, 'c2', D], [A, 'c3', C], [C, 'c4', E], [E, 'c5', D]];

  test('T6 the shortest path wins and every hop on it was accepted by the rule', () => {
    const rule = yesRule();
    const r = planPath({ facts: graph(EDGES), from: A, to: D, rule });
    assert.deepEqual(hops(r.path), [[A, 'c1', B], [B, 'c2', D]]);
    for (const h of hops(r.path)) {
      const ask = rule.asked.find((x) => same(x.t, h));
      assert.ok(ask, `the rule was asked about ${h[1]}`);
      assert.ok(ask.tuples.some((t) => same(t, h)), 'the rule saw the hop among the live edge tuples');
    }
  });

  test('T6 a hop the rule does not accept stops that branch; the next shortest path is taken', () => {
    const accepted = EDGES.filter((e) => e[1] !== 'c2');
    const r = planPath({ facts: graph(EDGES), from: A, to: D, rule: fakeRule(accepted) });
    assert.deepEqual(hops(r.path), [[A, 'c3', C], [C, 'c4', E], [E, 'c5', D]]);
  });

  test('T6 a retired edge is not live and its hop is not taken', () => {
    const facts = graph(EDGES).map((f) => (f.kind === 'edge' && f.args[1] === 'c2' ? retired(f) : f));
    const r = planPath({ facts, from: A, to: D, rule: yesRule() });
    assert.deepEqual(hops(r.path), [[A, 'c3', C], [C, 'c4', E], [E, 'c5', D]]);
  });

  test('T6 a cycle terminates: the target past it is found, an unreachable one gives null with why', () => {
    const facts = graph([[A, 'c1', B], [B, 'c2', A], [B, 'c3', C], [C, 'c4', B]]);
    const found = planPath({ facts, from: A, to: C, rule: yesRule() });
    assert.deepEqual(hops(found.path), [[A, 'c1', B], [B, 'c3', C]]);
    const none = planPath({ facts, from: A, to: F, rule: yesRule() });
    assert.equal(none.path, null);
    assert.equal(typeof none.why, 'string');
    assert.ok(none.why.length > 0, 'no path says why');
  });

  test('T6 maxHops is respected', () => {
    const facts = graph([[A, 'c1', B], [B, 'c2', C], [C, 'c3', D]]);
    assert.equal(planPath({ facts, from: A, to: D, rule: yesRule(), maxHops: 2 }).path, null);
    assert.equal(hops(planPath({ facts, from: A, to: D, rule: yesRule(), maxHops: 3 }).path)?.length, 3);
    assert.equal(hops(planPath({ facts, from: A, to: D, rule: yesRule() }).path)?.length, 3, 'default 8 reaches 3 hops');
  });

  test('T6 deterministic: equal-length routes give the same path whatever the order of the facts', () => {
    const facts = graph([[A, 'c1', B], [B, 'c2', D], [A, 'c3', C], [C, 'c4', D]]);
    const r1 = planPath({ facts, from: A, to: D, rule: yesRule() });
    const r2 = planPath({ facts: [...facts].reverse(), from: A, to: D, rule: yesRule() });
    assert.equal(hops(r1.path)?.length, 2);
    assert.deepEqual(hops(r1.path), hops(r2.path));
  });

  test('T6 sabotage: never a path through a link that is not link_safe, even when it is the only route', () => {
    const edges = [[A, 'c1', B], [B, 'c2', C]];
    const control = planPath({ facts: graph(edges), from: A, to: C, rule: yesRule() });
    assert.equal(hops(control.path)?.length, 2, 'control: with c2 safe the path is found');
    const rule = yesRule();
    const r = planPath({ facts: graph(edges, ['c2']), from: A, to: C, rule });
    assert.equal(r.path, null, 'c2 is not link_safe, so no path');
    assert.ok(!rule.asked.some((x) => x.t[1] === 'c2'), 'the rule is never even offered the unsafe hop');
  });

  test('T6 the real site rule (dist/site-rule.mjs) accepts the hops of a live path', async (t) => {
    const dist = join(PKG, 'dist/site-rule.mjs');
    const script = join(PKG, 'scripts/build-site-rule.mjs');
    if (!existsSync(dist) && existsSync(script)) spawnSync(process.execPath, [script], { cwd: PKG, stdio: 'ignore', timeout: 120_000 });
    if (!existsSync(dist)) { t.skip('dist/site-rule.mjs is not built'); return; }
    const mod = await import(pathToFileURL(dist).href);
    const rule = mod.siteRule;
    if (!rule?.available) { t.skip(`the site rule is not available: ${rule?.reason ?? 'no siteRule export'}`); return; }
    const r = planPath({ facts: graph(EDGES), from: A, to: D, rule });
    assert.deepEqual(hops(r.path), [[A, 'c1', B], [B, 'c2', D]]);
    const unsafe = planPath({ facts: graph([[A, 'c1', B]], ['c1']), from: A, to: B, rule });
    assert.equal(unsafe.path, null);
  });
});
