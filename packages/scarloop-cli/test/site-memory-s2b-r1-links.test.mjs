// The AI judges whether a link is safe to follow PER PAGE, so a link that is safe on one page cannot make the
// same-looking link on another page (same role, container and name, so the same component id) count as safe. And the
// link classifier reads more of the ways a link can change something or end the session: log-out / logoff / sign-off
// spellings, camelCase and snake_case verbs, destroy and unfollow, and a data-method or data-turbo-method other than
// GET.
//
// Decided shapes (the code round implements them):
//  - link_safe_at(P, C) = [ref, id], builder link_class@1, emitted by the page reader per page P for each safe link C.
//  - link_safe(C) (one id) is a LEGACY shape: an old site file holding it still loads, but it is never live, never
//    offered to a purge predicate, never returned by load, never makes an edge live, and the next compaction drops it.
//  - A read that finds link C on page P unsafe lists {page: P, id: C} in result.unsafeLinks, and reader.commit retires a
//    live link_safe_at(P, C) from that read's time (a fact not live is not an error). A later safe read asserts it anew.
//  - liveEdges keeps edge(P1, A, P2) only with a live link_safe_at(P1, A).
// Zero model, zero network, temp homes only; facts of the new kind are built by hand here, so today's code fails these
// tests by assertion, not by a refused makeFact.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeFact } from '../src/site-memory/facts.mjs';
import { hashText, siteKeyFromUrl, siteSubkey } from '../src/site-memory/subkey.mjs';
import { MAX_LOAD_LIMIT, openSiteMemory } from '../src/site-memory/store.mjs';
import { createPageReader } from '../src/site-memory/page-reader.mjs';
import { liveEdges, recordEdge } from '../src/site-memory/edges.mjs';
import { LINK_VERBS, linkSafe } from '../src/site-memory/link-class.mjs';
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
const LEGACY_ID = 'c0123456789ab';

const P = (name) => `${ORIGIN}/${name}`;
const base = (over = {}) => ({ src: 'run', runId: 'run-1', auditSeq: 1, validFrom: T0, evidence: EVIDENCE, ...over });
const fact = (kind, args, builder, over = {}) => makeFact({ kind, args, builder, ...base(over) });
const page = (ref) => fact('page', [SITE, ref], READER);
const edge = (p1, a, p2, over) => fact('edge', [p1, a, p2], EDGE_B, over);
/** link_safe_at(P, C) by hand, in the exact shape makeFact gives (no hash, so no kid). */
const safeAt = (p, a, over = {}) => ({
  kind: 'link_safe_at', args: [p, a], src: 'run', builder: { ...LINK_B }, runId: 'run-1', auditSeq: 1, validFrom: T0,
  evidence: EVIDENCE, hashed: false, ...over,
});
/** The legacy shape link_safe(C), by hand. */
const legacySafe = (a) => ({
  kind: 'link_safe', args: [a], src: 'run', builder: { ...LINK_B }, runId: 'run-1', auditSeq: 1, validFrom: T0,
  evidence: EVIDENCE, hashed: false,
});
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hops = (path) => (Array.isArray(path) ? path.map((h) => [h?.from, h?.action, h?.to]) : path);
const factsOf = (r) => (Array.isArray(r?.facts) ? r.facts : []);
const isLinkSafeAt = (f, p, c) => f?.kind === 'link_safe_at' && Array.isArray(f.args) && f.args[0] === p && f.args[1] === c;

/** A fake site rule that accepts exactly the listed hops. */
function fakeRule(accepted) {
  return { hopOk: (t) => accepted.some((a) => same(a, t)) };
}

/** The real built site rule, or null with why (the test then skips). */
async function realRule() {
  const dist = join(PKG, 'dist/site-rule.mjs');
  const script = join(PKG, 'scripts/build-site-rule.mjs');
  if (!existsSync(dist) && existsSync(script)) spawnSync(process.execPath, [script], { cwd: PKG, stdio: 'ignore', timeout: 120_000 });
  if (!existsSync(dist)) return { rule: null, why: 'dist/site-rule.mjs is not built' };
  const mod = await import(pathToFileURL(dist).href);
  const rule = mod.siteRule;
  if (!rule?.available) return { rule: null, why: `the site rule is not available: ${rule?.reason ?? 'no siteRule export'}` };
  return { rule, why: '' };
}

function tempStore() {
  const home = mkdtempSync(join(tmpdir(), 'h-'));
  return openSiteMemory({
    home, workspaceId: 'ws1', env: { SCARLOOP_SITES: 'on' }, allowUnsigned: true, platform: 'linux', exec: () => '', now: () => T0,
  });
}

/** A snapshot: links as [name, href, moreAttrs?] under the document, then any other nodes. */
const snap = (path, links = [], extra = []) => ({
  url: ORIGIN + path, title: 'App',
  root: {
    role: 'document', name: '',
    children: [...links.map(([name, href, more]) => ({ role: 'link', name, attrs: { href, ...(more ?? {}) } })), ...extra],
  },
});

/** One visit through the real page reader and the real store: read, then commit. */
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
const LOGIN_PAGE = [{ role: 'heading', name: 'Sign in' }];
const ACCOUNT_PAGE = [{ role: 'heading', name: 'Your account' }];

// -------------------------------------------------------------------------------------------- M1: safe per page

describe('M1 link safety is judged per page: link_safe_at(P, C)', () => {
  test('M1 the reviewer repro: a safe "Account" on /settings does not make the /logout "Account" on /home live', async (t) => {
    const store = tempStore();
    const reader = storeReader(store);
    const settings = visit(reader, store, '/settings', [['Account', '/account']], T0, 1);
    const account = visit(reader, store, '/account', [], T0 + 1, 2, ACCOUNT_PAGE);
    const home = visit(reader, store, '/home', [['Account', '/logout']], T0 + 2, 3);
    const login = visit(reader, store, '/login', [], T0 + 3, 4, LOGIN_PAGE);
    assert.equal(settings.linkIds.length, 1, 'control: /settings has one link component');
    assert.equal(home.linkIds.length, 1, 'control: /home has one link component');
    const C = settings.linkIds[0];
    assert.equal(home.linkIds[0], C, 'precondition: the two "Account" links have the same component id');
    assert.notEqual(settings.ref, home.ref, 'control: two different page refs');

    assert.ok(settings.facts.some((f) => isLinkSafeAt(f, settings.ref, C)), 'the reader emits link_safe_at(/settings, C)');
    assert.ok(!home.facts.some((f) => isLinkSafeAt(f, home.ref, C)), 'no link_safe_at(/home, C): it points to /logout');
    assert.ok(!settings.facts.some((f) => f.kind === 'link_safe'), 'the reader no longer emits the legacy link_safe(C)');
    const unsafe = Array.isArray(home.result?.unsafeLinks) ? home.result.unsafeLinks : [];
    assert.ok(unsafe.some((u) => u?.page === home.ref && u?.id === C), 'the /home read lists {page, id} in unsafeLinks');
    for (const v of [home.committed, settings.committed]) assert.equal(v?.error, undefined, 'commit has no error');

    const r1 = recordEdge(store, SITE, { before: settings.facts, after: account.facts, actionId: C, base: base({ validFrom: T0 + 1 }) });
    const r2 = recordEdge(store, SITE, { before: home.facts, after: login.facts, actionId: C, base: base({ validFrom: T0 + 3 }) });
    assert.equal(r1.appended, 1, 'control: the /settings edge is recorded');
    assert.equal(r2.appended, 1, 'control: the /home edge is recorded');

    const facts = loadAll(store);
    const live = liveEdges(facts);
    assert.ok(live.some((t) => same(t, [settings.ref, C, account.ref])), 'the /settings -> /account edge is live');
    assert.ok(!live.some((t) => t[0] === home.ref), 'no edge from /home through the /logout link is live');

    const both = [[settings.ref, C, account.ref], [home.ref, C, login.ref]];
    const fake = fakeRule(both);
    assert.equal(planPath({ facts, from: home.ref, to: login.ref, rule: fake }).path, null, 'no path through the /logout link');
    assert.deepEqual(hops(planPath({ facts, from: settings.ref, to: account.ref, rule: fake }).path), [both[0]]);

    const { rule, why } = await realRule();
    if (!rule) { t.skip(why); return; }
    assert.equal(planPath({ facts, from: home.ref, to: login.ref, rule }).path, null, 'the real rule gets no path through /logout');
    assert.deepEqual(hops(planPath({ facts, from: settings.ref, to: account.ref, rule }).path), [both[0]], 'the real rule: 1 hop');
  });

  test('M1 a later read that finds the link unsafe retires link_safe_at; a later safe read asserts it again', () => {
    const store = tempStore();
    const reader = storeReader(store);
    const s1 = visit(reader, store, '/settings', [['Account', '/account']], T0, 1);
    const account = visit(reader, store, '/account', [], T0 + 1, 2, ACCOUNT_PAGE);
    const C = s1.linkIds[0];
    assert.equal(typeof C, 'string', 'control: the link was read');
    recordEdge(store, SITE, { before: s1.facts, after: account.facts, actionId: C, base: base({ validFrom: T0 + 1 }) });
    const edgeT = [s1.ref, C, account.ref];
    assert.ok(loadAll(store).some((f) => isLinkSafeAt(f, s1.ref, C)), 'after read 1: link_safe_at(/settings, C) is live');
    assert.ok(liveEdges(loadAll(store)).some((t) => same(t, edgeT)), 'after read 1: the edge is live');

    // Read 2: the same "Account" link on /settings now points to /logout.
    const s2 = visit(reader, store, '/settings', [['Account', '/logout']], T0 + 10, 3);
    assert.equal(s2.ref, s1.ref, 'control: the same page ref');
    assert.equal(s2.linkIds[0], C, 'control: the same component id');
    const unsafe = Array.isArray(s2.result?.unsafeLinks) ? s2.result.unsafeLinks : [];
    assert.ok(unsafe.some((u) => u?.page === s1.ref && u?.id === C), 'read 2 lists the link in unsafeLinks');
    assert.equal(s2.committed?.error, undefined, 'commit 2 has no error');
    assert.ok(!loadAll(store).some((f) => isLinkSafeAt(f, s1.ref, C)), 'after read 2: link_safe_at(/settings, C) is not live');
    const hist = loadAll(store, true).filter((f) => isLinkSafeAt(f, s1.ref, C));
    assert.ok(hist.some((f) => f.validTo === T0 + 10), 'it is retired (kept in history) from the time of read 2');
    assert.ok(!liveEdges(loadAll(store)).some((t) => same(t, edgeT)), 'after read 2: the edge is no longer live');

    // Read 3: safe again.
    const s3 = visit(reader, store, '/settings', [['Account', '/account']], T0 + 20, 4);
    assert.equal(s3.committed?.error, undefined, 'commit 3 has no error');
    assert.ok(loadAll(store).some((f) => isLinkSafeAt(f, s1.ref, C)), 'after read 3: link_safe_at(/settings, C) is live again');
    assert.ok(liveEdges(loadAll(store)).some((t) => same(t, edgeT)), 'after read 3: the edge is live again');
  });

  test('M1 a safe page alone: /settings gives a live edge to /account', () => {
    const store = tempStore();
    const reader = storeReader(store);
    const s = visit(reader, store, '/settings', [['Account', '/account']], T0, 1);
    const a = visit(reader, store, '/account', [], T0 + 1, 2, ACCOUNT_PAGE);
    const C = s.linkIds[0];
    const r = recordEdge(store, SITE, { before: s.facts, after: a.facts, actionId: C, base: base({ validFrom: T0 + 1 }) });
    assert.equal(r.appended, 1);
    assert.deepEqual(liveEdges(loadAll(store)), [[s.ref, C, a.ref]]);
  });

  test('M1 liveEdges: only link_safe_at(P1, A) on the edge\'s own page makes it live; the legacy link_safe(A) never does', () => {
    const e = edge(P('a'), 'c1', P('b'));
    assert.deepEqual(liveEdges([safeAt(P('a'), 'c1'), e]), [[P('a'), 'c1', P('b')]], 'link_safe_at on P1 makes it live');
    assert.deepEqual(liveEdges([safeAt(P('z'), 'c1'), e]), [], 'link_safe_at on another page does not');
    assert.deepEqual(liveEdges([{ ...safeAt(P('a'), 'c1'), validTo: T0 + 1 }, e]), [], 'a retired link_safe_at does not');
    assert.deepEqual(liveEdges([legacySafe('c1'), e]), [], 'the legacy link_safe(C) does not');
    const yes = { hopOk: () => true };
    assert.equal(planPath({ facts: [page(P('a')), page(P('b')), legacySafe('c1'), e], from: P('a'), to: P('b'), rule: yes }).path, null,
      'no path over the legacy shape');
  });
});

// ------------------------------------------------------------------------------- M1: migrating an old site file

/** Appends one raw assert line of the legacy shape with a correct chain (the old writer's bytes, exactly). */
function appendLegacyLine(file, id) {
  const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
  const last = JSON.parse(lines[lines.length - 1]);
  const body = { v: 1, seq: last.seq + 1, op: 'assert', ...legacySafe(id), prev: last.h };
  const json = JSON.stringify(body);
  const h = createHash('sha256').update(json).digest('hex');
  appendFileSync(file, json.slice(0, -1) + ',"h":"' + h + '"}\n');
}

describe('M1 migration: an old site file holding link_safe(C)', () => {
  test('M1 it still loads; the legacy fact is never live, never offered, never makes an edge live; compact drops it', () => {
    const store = tempStore();
    const w = store.append(SITE, [page(P('a')), page(P('b')), edge(P('a'), LEGACY_ID, P('b'))]);
    const file = w?.file;
    assert.equal(typeof file, 'string', 'control: the append names its file');
    appendLegacyLine(file, LEGACY_ID);
    assert.ok(readFileSync(file, 'utf8').includes('"kind":"link_safe"'), 'control: the old line is on disk');

    let loaded = null;
    assert.doesNotThrow(() => { loaded = store.load(SITE, { limit: MAX_LOAD_LIMIT }); }, 'an old file still loads');
    const live = factsOf(loaded);
    assert.ok(live.some((f) => f.kind === 'edge'), 'control: the other facts load');
    assert.ok(!live.some((f) => f.kind === 'link_safe'), 'load returns no legacy link_safe');
    assert.ok(!loadAll(store, true).some((f) => f.kind === 'link_safe'), 'not in history either');
    assert.deepEqual(liveEdges(live), [], 'the edge is not live through the legacy shape');

    const offered = [];
    store.purgeMatching(SITE, (f) => { offered.push(f?.kind); return false; });
    assert.ok(offered.includes('edge'), 'control: the predicate saw the other facts');
    assert.ok(!offered.includes('link_safe'), 'the legacy fact is never offered to a purge predicate');

    store.compact(SITE);
    const after = readFileSync(file, 'utf8');
    assert.ok(!after.includes('"kind":"link_safe"'), 'compaction removed the legacy line\'s bytes');
    assert.ok(loadAll(store).some((f) => f.kind === 'edge'), 'the other facts survive compaction');
    assert.ok(!loadAll(store, true).some((f) => f.kind === 'link_safe'));
  });
});

// ---------------------------------------------------------------------------------------------- m1: link verbs

describe('m1 link_class: more verb spellings and data-method', () => {
  test('m1 LINK_VERBS holds the new verbs and stays frozen', () => {
    assert.ok(Array.isArray(LINK_VERBS));
    for (const v of ['log-out', 'logoff', 'signoff', 'sign-off', 'destroy', 'unfollow']) {
      assert.ok(LINK_VERBS.includes(v), `LINK_VERBS holds ${v}`);
    }
    assert.ok(Object.isFrozen(LINK_VERBS));
  });

  test('m1 word tokens split on camelCase, snake_case, kebab-case, dot, slash, plus and tilde', () => {
    const unsafe = ['/log-out', '/log_out', '/logoff', '/signoff', '/sign-off', '/items/5/destroy', '/unfollow',
      '/markAsRead', '/mark_as_read', '/mark-as-read', '/inbox?markAll=1', '/inbox?mark_all=1', '/a/log.out',
      '/a/log+out', '/a/log~out', '/a/signOut', '/a/LogOut'];
    for (const href of unsafe) assert.equal(linkSafe({ name: 'Open', href }).safe, false, `${href} is not safe`);
    const ok = ['/bookmarks', '/tickets/closed', '/reading-list', '/unfollowers-list', '/marketplace', '/readme',
      '/tickets', '/logbook', '/signups'];
    for (const href of ok) assert.equal(linkSafe({ name: 'Open', href }).safe, true, `${href} is safe`);
  });

  test('m1 a method other than empty or GET (any case) makes the link not safe, and why names data-method', () => {
    for (const method of ['delete', 'DELETE', 'post', 'Put', 'patch']) {
      const r = linkSafe({ name: 'Open', href: '/tickets', method });
      assert.equal(r.safe, false, `method ${method} is not safe`);
      assert.match(String(r.why), /data-method/, 'why names data-method');
    }
    for (const method of ['GET', 'get', '', undefined]) {
      assert.equal(linkSafe({ name: 'Open', href: '/tickets', method }).safe, true, `method ${JSON.stringify(method)} is safe`);
    }
  });

  test('m1 the page reader passes dataMethod and dataTurboMethod to the classifier', () => {
    const sub = siteSubkey(DK, SITE);
    const H = (t) => hashText(sub, 'text', t);
    const cid = (name) => 'c' + H(`link|document|${H(name)}`).slice(0, 12);
    const links = [
      ['Open list', '/tickets', { dataMethod: 'delete' }, false],
      ['Help', '/help', { dataTurboMethod: 'post' }, false],
      ['Docs', '/docs', { dataMethod: 'GET' }, true],
      ['Guide', '/guide', {}, true],
      ['Old', '/log-out', {}, false],
    ];
    const reader = createPageReader({ subkeyFor: (s) => siteSubkey(DK, s), keyId: KID, now: () => T0 });
    const out = reader.read(snap('/tickets', links.map(([n, h, m]) => [n, h, m])), { site: SITE, runId: 'run-1', auditSeq: 1, at: T0 });
    const facts = factsOf(out);
    const ref = facts.find((f) => f.kind === 'page')?.args?.[1];
    assert.equal(typeof ref, 'string', 'control: the page was read');
    for (const [name, href, more, isSafe] of links) {
      assert.ok(facts.some((f) => f.kind === 'component' && f.args[1] === cid(name)), `control: ${name} is a component`);
      assert.equal(facts.some((f) => isLinkSafeAt(f, ref, cid(name))), isSafe,
        `link_safe_at for ${name} (${href}, ${JSON.stringify(more)}) is ${isSafe}`);
    }
    const unsafe = Array.isArray(out?.unsafeLinks) ? out.unsafeLinks : [];
    for (const [name, , , isSafe] of links) {
      assert.equal(unsafe.some((u) => u?.page === ref && u?.id === cid(name)), !isSafe, `unsafeLinks lists ${name}: ${!isSafe}`);
    }
    assert.ok(!JSON.stringify(facts).includes('delete'), 'the method is never stored');
  });
});
