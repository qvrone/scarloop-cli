// round Tt2 tests: stored_path in the shadow.
//
// Why these exist: a stored path follows remembered links WITHOUT reading each page first, so the site rule may pick it
// only when every fact it rests on was built by code in this run: the links were seen to work by >= 3 distinct runs
// (link_ok), the page the step starts from was read live in THIS run and still has the stored structure (struct_fp), the
// first link is on that live page and resolves to exactly one element, and every action of the step only reads. Any
// check that fails leaves the step to the screen (or to `look`/`writes_wait`), and the shadow line says which one and why.
// The shadow never acts: spec.act is never called.
//
// Pins this file makes (from the decided step spec): shadowStep(site, {step, runId, from, to, actions, live, policy,
// pageLive, located}); shadow.readLive(site, snapshot, {runId}) -> {runId, page, structFp, facts, ok, failed?};
// shadow.followed(site, {from, action, snapshotAfter, runId, at}) -> {edge, reach, committed}; the shadow line gains
// plan {hops, replan, why?} and guide (a plain sentence); the rule input gains read_only, nav_only, located,
// fresh(S, "stored_path") and live_edge with the plan's edges first.
//
// Round T2: readLive(site, snapshot, {runId, generation}) stores the page generation in a handle minted by
// step-facts.mintLiveHandle (isLiveHandle true, frozen); the step spec carries pageGeneration, and a step is located
// only when it equals the handle's generation. A hand-built handle, a spread copy or a JSON round trip of a real one
// is not a live read. The helpers below now read at generation GEN and every step carries pageGeneration GEN.
import './temp-root.mjs';
import test, { before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSiteShadow } from '../src/site-memory/shadow.mjs';
import { MAX_LOAD_LIMIT } from '../src/site-memory/store.mjs';
import { node, snapshot, SITE } from './fixtures/site-memory/corpus.mjs';

const PKG = fileURLToPath(new URL('..', import.meta.url));
const T0 = 1_764_000_000_000;
const WS = 'ws1';
const DEVICE = 'dev-s3b-test';
const STEP = 'open-tickets';
const LIVE_RUN = 'run-live';
const POLICY = Object.freeze({ mark: null, robotsText: '', aiDisallow: [], path: '/tickets' });
const okExec = () => ({ status: 0, stderr: '' });
const sha = (x) => createHash('sha256').update(x).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Page text that must never reach the shadow line or the rule input. */
const CANARIES = ['Zqv Morvel Brief', 'Zqv Tavrho Printer', 'Zqv Ildoss Router', 'Zqv Settings Note'];

let siteRule;
/** The step-fact builders of the other S3b builder (may still be a stub); only used to read a builder's reason. */
let stepFacts = {};
before(async () => {
  execFileSync(process.execPath, [join(PKG, 'scripts/build-site-rule.mjs')], { cwd: PKG, stdio: 'pipe' });
  ({ siteRule } = await import(pathToFileURL(join(PKG, 'dist/site-rule.mjs')).href));
  assert.equal(siteRule?.available, true, `the built site rule loads: ${siteRule?.reason}`);
  stepFacts = await import('../src/site-memory/step-facts.mjs').catch(() => ({}));
});

// ---------------------------------------------------------------------------------------------------------------------
// The scenario site: /home (a Tickets and a Settings link in the navigation, a Refresh button), /tickets (a list),
// /settings. Snapshots in the runner's tree shape with attrs.href; each link has a testid so it gets a locator (D4).
const TICKETS_LINK = Object.freeze({ name: 'Tickets', href: '/tickets' });
const linkNode = (l, testid) => node('link', l.name, [], { attrs: { href: l.href, testid } });
/**
 * @param {{tickets?: object|null, twoTickets?: boolean, button?: string}} o  tickets: the first nav link ({name, href}),
 *   null for none; twoTickets: the same link twice (no unique locator); button: the Refresh button's name.
 */
function homePage(o = {}) {
  const t = o.tickets === undefined ? TICKETS_LINK : o.tickets;
  const nav = [];
  if (t) nav.push(linkNode(t, 'nav-tickets'));
  if (t && o.twoTickets) nav.push(linkNode(t, 'nav-tickets'));
  nav.push(linkNode({ name: 'Settings', href: '/settings' }, 'nav-settings'));
  return snapshot('/home', 'Home | Desk', [
    node('heading', 'Home'),
    node('navigation', 'Main', nav),
    node('button', o.button ?? 'Refresh', [], { attrs: { testid: 'refresh' } }),
    node('text', CANARIES[0]),
  ]);
}
const ticketsPage = () => snapshot('/tickets', 'Tickets | Desk', [
  node('heading', 'Tickets'),
  node('list', 'Queue', [
    node('listitem', '', [node('text', CANARIES[1])]),
    node('listitem', '', [node('text', CANARIES[2])]),
  ]),
]);
const settingsPage = () => snapshot('/settings', 'Settings | Desk', [node('heading', 'Settings'), node('text', CANARIES[3])]);

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55s3b-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
function keys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey, privateKey };
}
function shadowOn(home, k, rule, env = { SCARLOOP_SITES: 'shadow' }) {
  return createSiteShadow({
    home, workspaceId: WS, auditFile: join(home, 'audit.jsonl'), privateKey: k.privateKey, publicKey: k.publicKey, rule,
    now: () => T0, env, exec: okExec, deviceId: DEVICE,
  });
}
const attempt = (fn) => { try { return { ok: true, value: fn() }; } catch (error) { return { ok: false, error }; } };
const factsOf = (sh) => {
  const l = sh.store.load(SITE, { limit: MAX_LOAD_LIMIT });
  return Array.isArray(l?.facts) ? l.facts : [];
};
const live = (f) => f.validTo === undefined;
const pagesOf = (sh) => factsOf(sh).filter((f) => live(f) && f.kind === 'page').map((f) => f.args[1]);
const shadowLog = (home) => join(home, 'data', 'sites', WS, SITE + '.shadow.jsonl');
const shadowLines = (home) => (existsSync(shadowLog(home)) ? readFileSync(shadowLog(home), 'utf8').split('\n').filter((l) => l !== '') : []);
const lastLine = (home) => {
  const l = shadowLines(home);
  assert.ok(l.length > 0, 'a shadow line was written');
  return { raw: l[l.length - 1], rec: JSON.parse(l[l.length - 1]) };
};

let seq = 0;
const ctxOf = (runId) => { seq += 1; return { site: SITE, runId, auditSeq: seq, at: T0 + seq * 1000 }; };
/** Learns one page and returns its page ref (the one page fact the read added). */
function learnRef(sh, snap, label) {
  const beforePages = new Set(pagesOf(sh));
  const r = attempt(() => sh.learn(SITE, snap, ctxOf(`learn-${label}`)));
  assert.equal(r.ok, true, `learn ${label}: ${r.error?.message}`);
  const added = pagesOf(sh).filter((p) => !beforePages.has(p));
  assert.equal(added.length, 1, `fixture sanity: learning ${label} adds one page`);
  return added[0];
}
/** The component id of the live `role` named `name` on page `page` (component(P, C, role, H(name)), D4 ids). */
function componentId(sh, page, role, name) {
  const sub = sh.store.subkeyFor(SITE);
  const nameHash = createHmac('sha256', sub).update('text|' + name).digest('hex');
  const f = factsOf(sh).find((x) => live(x) && x.kind === 'component' && x.args[0] === page && x.args[2] === role && x.args[3] === nameHash);
  assert.ok(f, `fixture sanity: the ${role} ${name} is a component of the page`);
  return f.args[1];
}
const reachRuns = (sh, page, id) => new Set(factsOf(sh)
  .filter((f) => live(f) && f.kind === 'link_reach' && f.args[0] === page && f.args[1] === id).map((f) => f.args[2]));
const hasEdge = (sh, p1, a, p2) => factsOf(sh).some((f) => live(f) && f.kind === 'edge'
  && f.args[0] === p1 && f.args[1] === a && f.args[2] === p2);

/**
 * The scenario: home, tickets and settings learned, then `reaches` runs follow the home link to the tickets page
 * through shadow.followed (each with its own runId).
 */
function scenario(rule, o = {}) {
  const home = freshHome();
  const k = keys();
  const sh = shadowOn(home, k, rule);
  assert.notEqual(sh.mode, 'off');
  const link = o.link ?? TICKETS_LINK;
  const homeRef = learnRef(sh, homePage({ tickets: link }), 'home');
  const ticketsRef = learnRef(sh, o.after ?? ticketsPage(), 'tickets');
  learnRef(sh, settingsPage(), 'settings');
  const C = componentId(sh, homeRef, 'link', link.name);
  const follows = [];
  for (let r = 1; r <= (o.reaches ?? 3); r += 1) {
    follows.push(attempt(() => sh.followed(SITE, {
      from: homeRef, action: C, snapshotAfter: o.after ?? ticketsPage(), runId: `run-follow-${r}`, at: T0 + (100 + r) * 1000,
    })));
  }
  for (const f of follows) assert.equal(f.ok, true, `followed does not throw: ${f.error?.message}`);
  return { home, k, sh, homeRef, ticketsRef, C, link, follows };
}
/** The page generation the live reads are made at and the steps carry (m-d). */
const GEN = 4;
/** Passed as the generation to read with none. */
const NO_GEN = Symbol('no generation');
/** A live read of `snap` in run `runId` at page generation `generation` (D11: a read of THIS run, never committed). */
function readLive(sh, snap, runId = LIVE_RUN, generation = GEN) {
  const ctx = { runId, auditSeq: 900, at: T0 + 900_000, ...(generation === NO_GEN ? {} : { generation }) };
  const r = attempt(() => sh.readLive(SITE, snap, ctx));
  assert.equal(r.ok, true, `readLive does not throw: ${r.error?.message}`);
  return r.value;
}
function stepOf(acts, o) {
  return { step: STEP, runId: LIVE_RUN, pageLive: true, pageGeneration: GEN, policy: { ...POLICY }, act: (...a) => { acts.push(a); }, ...o };
}
const linkAction = (l = TICKETS_LINK) => ({ kind: 'link', link: { name: l.name, href: l.href } });
function echoRule() {
  const calls = [];
  return {
    calls,
    rule: {
      available: true,
      ruleSha256: sha('echo site rule'),
      decide(input) {
        calls.push(JSON.parse(JSON.stringify(input)));
        return Object.freeze({ outcome: 'look', rung: null, clause: null, source: 'engine' });
      },
    },
  };
}
function noPageText(text, label) {
  for (const c of CANARIES) assert.ok(!text.includes(c), `${label}: no page text (${c})`);
  assert.ok(!text.includes('Tickets'), `${label}: the link's name is page text`);
}

// =====================================================================================================================
// T8: stored_path chosen when every fact holds
describe('T8 stored_path from link_ok links and a live read of this run', () => {
  test('(1) 3 reaches + a live read in this run + the stored struct_fp: the real rule chooses stored_path; nothing acts', () => {
    const s = scenario(siteRule);
    const handle = readLive(s.sh, homePage());
    assert.ok(isObj(handle), 'readLive returns a handle');
    assert.equal(handle.runId, LIVE_RUN, 'the handle names its run');
    assert.equal(handle.page, s.homeRef, 'the live page is the stored home page');
    assert.equal(handle.ok, true);
    assert.equal(typeof handle.structFp, 'string');
    const storedFp = factsOf(s.sh).find((f) => live(f) && f.kind === 'struct_fp' && f.args[0] === s.homeRef)?.args[1];
    assert.equal(handle.structFp, storedFp, 'the live struct_fp equals the stored one');
    assert.ok(Array.isArray(handle.facts) && handle.facts.length > 0, 'the handle holds the read\'s facts');
    assert.equal(reachRuns(s.sh, s.homeRef, s.C).size, 3, 'three distinct runs reached the link');

    const before = factsOf(s.sh).length;
    const acts = [];
    const got = attempt(() => s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions: [linkAction()], live: handle })));
    assert.equal(got.ok, true, `shadowStep: ${got.error?.message}`);
    assert.equal(got.value?.outcome, 'choose');
    assert.equal(got.value?.rung, 'stored_path', `the real rule works out stored_path (${got.value?.why ?? got.value?.words})`);
    assert.equal(acts.length, 0, 'shadow: spec.act is never called');
    assert.equal(factsOf(s.sh).length, before, 'the live read was never committed to the store');

    const { raw, rec } = lastLine(s.home);
    assert.equal(rec.outcome, 'choose');
    assert.equal(rec.rung, 'stored_path');
    assert.ok(isObj(rec.plan), 'the shadow line has a plan');
    assert.equal(rec.plan.hops, 1);
    assert.equal(rec.plan.replan, false);
    assert.equal(typeof rec.guide, 'string');
    assert.ok(rec.guide.length > 0, 'the guide is a plain sentence');
    noPageText(raw, 'the shadow line');
    s.sh.close();
  });

  test('(1b) the rule input: read_only, nav_only, located, fresh(S, stored_path) and the plan\'s edge first', () => {
    const { rule, calls } = echoRule();
    const s = scenario(rule);
    const handle = readLive(s.sh, homePage());
    const acts = [];
    s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions: [linkAction()], live: handle }));
    assert.equal(calls.length, 1, 'the rule was asked once');
    const f = calls[0].facts;
    assert.deepEqual(f.read_only, [[STEP]], 'read_only from the step\'s actions');
    assert.deepEqual(f.nav_only, [[STEP]], 'nav_only: every hop is a link_ok edge');
    assert.deepEqual(f.located, [[STEP]], 'located from the live read of this run');
    assert.ok((f.fresh ?? []).some((t) => t[0] === STEP && t[1] === 'stored_path'), 'fresh(S, "stored_path")');
    assert.deepEqual(f.live_edge?.[0], [s.homeRef, s.C, s.ticketsRef], 'the plan\'s edge comes first in live_edge');
    assert.equal(acts.length, 0);
    noPageText(JSON.stringify(calls[0]), 'the rule input');
    s.sh.close();
  });

  test('(2) 2 reaches: stored_path waits, the screen is chosen; the plan has no hop', () => {
    const s = scenario(siteRule, { reaches: 2 });
    assert.equal(reachRuns(s.sh, s.homeRef, s.C).size, 2, 'two distinct runs reached the link');
    const acts = [];
    const got = s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions: [linkAction()], live: readLive(s.sh, homePage()) }));
    assert.equal(got.outcome, 'choose');
    assert.equal(got.rung, 'screen', 'a link seen by 2 runs is read through, not followed blind');
    const { rec } = lastLine(s.home);
    assert.equal(rec.rung, 'screen');
    assert.ok(isObj(rec.plan), 'the shadow line has a plan');
    assert.equal(rec.plan.hops, 0, 'no path over link_ok links');
    assert.equal(acts.length, 0);
    s.sh.close();
  });
});

// =====================================================================================================================
// T9: replan when the live page is not the stored one (D11)
describe('T9 located only from a live read of this run that matches', () => {
  const cases = [
    ['a renamed button (struct_fp differs)', () => homePage({ button: 'Reload' }), LIVE_RUN, /struct_fp/i],
    ['the target link is gone', () => homePage({ tickets: null }), LIVE_RUN, /struct_fp|gone/i],
    ['two identical Tickets links (no unique locator)', () => homePage({ twoTickets: true }), LIVE_RUN, /ambiguous/i],
    ['a live read from another run', () => homePage(), 'run-other', /run/i],
  ];
  for (const [label, snap, runId, whyRe] of cases) {
    test(`(3) ${label}: not stored_path, plan.replan with why`, () => {
      const s = scenario(siteRule);
      const handle = readLive(s.sh, snap(), runId);
      assert.ok(isObj(handle), 'fixture sanity: readLive returns a handle');
      const acts = [];
      const got = s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions: [linkAction()], live: handle }));
      assert.notEqual(got.rung, 'stored_path', `${label}: never stored_path`);
      assert.equal(got.outcome, 'choose');
      assert.equal(got.rung, 'screen', 'the step falls back to the screen');
      const { raw, rec } = lastLine(s.home);
      assert.ok(isObj(rec.plan));
      assert.equal(rec.plan.replan, true, `${label}: replan`);
      assert.equal(typeof rec.plan.why, 'string');
      assert.match(rec.plan.why, whyRe, `${label}: the why names the check (${rec.plan.why})`);
      assert.equal(acts.length, 0);
      noPageText(raw, label);
      s.sh.close();
    });
  }

  test('(3) no live handle and no legacy located: not located, stored_path not chosen', () => {
    const s = scenario(siteRule);
    const acts = [];
    const got = s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions: [linkAction()] }));
    assert.equal(got.outcome, 'choose');
    assert.equal(got.rung, 'screen');
    const { rec } = lastLine(s.home);
    assert.ok(isObj(rec.plan));
    assert.equal(rec.plan.replan, true);
    assert.equal(typeof rec.plan.why, 'string');
    assert.equal(acts.length, 0);
    s.sh.close();
  });

  test('(3) legacy located is honoured only when both live and actions are absent', () => {
    const { rule, calls } = echoRule();
    const s = scenario(rule);
    s.sh.shadowStep(SITE, stepOf([], { located: true, readOnly: true }));
    assert.deepEqual(calls[0].facts.located, [[STEP]], 'no live and no actions: the legacy boolean holds');
    s.sh.shadowStep(SITE, stepOf([], { from: s.homeRef, to: s.ticketsRef, located: true, actions: [linkAction()] }));
    assert.equal(calls[1].facts.located, undefined, 'actions given: the legacy boolean is not taken');
    s.sh.shadowStep(SITE, stepOf([], { from: s.homeRef, to: s.ticketsRef, located: true, actions: [linkAction()], live: readLive(s.sh, homePage(), 'run-other') }));
    assert.equal(calls[2].facts.located, undefined, 'a live read of another run: not located');
    assert.equal(calls[2].facts.nav_only?.length, 1, 'fixture sanity: the plan itself holds');
    s.sh.close();
  });
});

// =====================================================================================================================
// T10: read_only from the actions
describe('T10 read_only comes from the step\'s actions', () => {
  test('(4) a press makes the step a write: writes_wait, and the guide gives the builder\'s reason', () => {
    const s = scenario(siteRule);
    const actions = [linkAction(), { kind: 'press', target: 'save' }];
    const ro = stepFacts.readOnlyOf?.(actions);
    assert.equal(ro?.readOnly, false, 'fixture sanity: readOnlyOf finds a press not read-only');
    assert.equal(typeof ro?.why, 'string');
    assert.ok(ro.why.length > 0);
    const acts = [];
    const got = s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions, live: readLive(s.sh, homePage()) }));
    assert.equal(got.outcome, 'writes_wait');
    const { raw, rec } = lastLine(s.home);
    assert.equal(rec.outcome, 'writes_wait');
    assert.equal(typeof rec.guide, 'string');
    assert.ok(rec.guide.includes(ro.why), `the guide names why the step is not read-only (${rec.guide})`);
    assert.equal(acts.length, 0);
    noPageText(raw, 'press');
    s.sh.close();
  });

  for (const [label, actions] of [['a null action', [null]], ['an action list that is not a list', 'navigate']]) {
    test(`(4) ${label}: writes_wait with the failed reason in the guide (no guess)`, () => {
      const s = scenario(siteRule);
      const ro = stepFacts.readOnlyOf?.(actions);
      assert.equal(typeof ro?.failed, 'string', 'fixture sanity: readOnlyOf names the malformed action');
      assert.ok(ro.failed.length > 0);
      const acts = [];
      const got = s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions, live: readLive(s.sh, homePage()) }));
      assert.equal(got.outcome, 'writes_wait');
      const { rec } = lastLine(s.home);
      assert.equal(typeof rec.guide, 'string');
      assert.ok(rec.guide.includes(ro.failed), `the guide gives the failed reason (${rec.guide})`);
      assert.equal(acts.length, 0);
      s.sh.close();
    });
  }

  test('(4) a safe-link-only step on a site with 0 reaches: read-only (link_safe is enough), the screen', () => {
    const s = scenario(siteRule, { reaches: 0 });
    assert.equal(reachRuns(s.sh, s.homeRef, s.C).size, 0);
    const acts = [];
    const got = s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions: [linkAction()], live: readLive(s.sh, homePage()) }));
    assert.equal(got.outcome, 'choose');
    assert.equal(got.rung, 'screen');
    assert.equal(acts.length, 0);
    s.sh.close();
  });
});

// =====================================================================================================================
// T20 at step level: a link that changes something or signs out is never part of a stored path
describe('T20 a stored path never goes through a link that is not link_safe', () => {
  const routes = [
    ['/tickets/1/archive', { name: 'Tickets', href: '/tickets/1/archive' }],
    ['/logout', { name: 'Tickets', href: '/logout' }],
    ['a link named Archive', { name: 'Archive', href: '/tickets' }],
  ];
  for (const [label, link] of routes) {
    test(`(5) the only route is ${label}, reached 5 times: never stored_path`, () => {
      const s = scenario(siteRule, { link, reaches: 5 });
      const handle = readLive(s.sh, homePage({ tickets: link }));
      const acts = [];
      // The step goes to the page by its address (read-only): only the route through the link could be a stored path.
      const nav = s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions: [{ kind: 'navigate' }], live: handle }));
      assert.notEqual(nav.rung, 'stored_path', `${label}: never stored_path`);
      assert.ok(nav.outcome === 'look' || (nav.outcome === 'choose' && nav.rung === 'screen'), `${label}: screen or look (${nav.outcome} ${nav.rung})`);
      const { rec } = lastLine(s.home);
      assert.ok(isObj(rec.plan), 'the shadow line has a plan');
      assert.equal(rec.plan.hops, 0, `${label}: no hop through the link`);
      // Following the link itself is not read-only (link_safe, C1), whatever the reaches say.
      const viaLink = s.sh.shadowStep(SITE, stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions: [linkAction(link)], live: handle }));
      assert.notEqual(viaLink.rung, 'stored_path', `${label}: never stored_path through the link`);
      assert.equal(viaLink.outcome, 'writes_wait', `${label}: the link may change something`);
      assert.equal(acts.length, 0);
      s.sh.close();
    });
  }
});

// =====================================================================================================================
// Round T2, m-e and m-d: the live handle is a capability minted by readLive, bound to the page generation it read
describe('m-e, m-d: located only from a handle readLive minted, at the step\'s page generation', () => {
  /** One shadowStep through the link with `handle`; `extra` overrides the step spec (a key set to NO_GEN is left out). */
  function stepWith(s, handle, extra = {}) {
    const acts = [];
    const spec = stepOf(acts, { from: s.homeRef, to: s.ticketsRef, actions: [linkAction()], live: handle, ...extra });
    for (const [k, v] of Object.entries(spec)) if (v === NO_GEN) delete spec[k];
    const got = attempt(() => s.sh.shadowStep(SITE, spec));
    assert.equal(got.ok, true, `shadowStep: ${got.error?.message}`);
    const { raw, rec } = lastLine(s.home);
    assert.equal(acts.length, 0, 'shadow: spec.act is never called');
    return { decision: got.value, raw, rec };
  }
  const chosen = (r, label) => {
    assert.equal(r.decision?.outcome, 'choose', label);
    assert.equal(r.decision?.rung, 'stored_path', `${label}: stored_path (${r.rec?.plan?.why})`);
    assert.equal(r.rec.plan?.replan, false, `${label}: no replan`);
  };
  const screenWith = (r, re, label) => {
    assert.notEqual(r.decision?.rung, 'stored_path', `${label}: never stored_path`);
    assert.equal(r.decision?.outcome, 'choose', label);
    assert.equal(r.decision?.rung, 'screen', `${label}: the step falls back to the screen`);
    assert.ok(isObj(r.rec.plan), `${label}: the shadow line has a plan`);
    assert.equal(r.rec.plan.replan, true, `${label}: replan`);
    assert.equal(typeof r.rec.plan.why, 'string');
    assert.match(r.rec.plan.why, re, `${label}: the why names the check (${r.rec.plan.why})`);
    noPageText(r.raw, label);
  };

  test('(8) readLive mints a frozen live handle that holds the generation it was read at', () => {
    assert.equal(typeof stepFacts.isLiveHandle, 'function', 'step-facts.mjs exports isLiveHandle');
    const s = scenario(siteRule);
    const handle = readLive(s.sh, homePage(), LIVE_RUN, GEN);
    assert.equal(handle.ok, true, 'fixture sanity: the read finished');
    assert.equal(stepFacts.isLiveHandle(handle), true, 'readLive\'s handle is a minted live handle');
    assert.equal(Object.isFrozen(handle), true, 'frozen');
    assert.equal(handle.generation, GEN, 'the handle holds the page generation');
    assert.equal(stepFacts.isLiveHandle({ ...handle }), false, 'a copy of it is not');
    s.sh.close();
  });

  test('(8) a hand-built handle, a spread copy and a JSON round trip of a real one: not located, the screen', () => {
    const s = scenario(siteRule);
    const real = readLive(s.sh, homePage());
    chosen(stepWith(s, real), 'control: the real handle');
    const hand = { runId: real.runId, ok: true, page: real.page, structFp: real.structFp, facts: [...real.facts], generation: GEN };
    const copies = [['hand-built', hand], ['spread copy', { ...real }], ['JSON round trip', JSON.parse(JSON.stringify(real))]];
    for (const [label, h] of copies) screenWith(stepWith(s, h), /not made by a live read/, label);
    s.sh.close();
  });

  test('(8) the same handle reused in a later step after the generation moved on: not located, the page changed', () => {
    const s = scenario(siteRule);
    const handle = readLive(s.sh, homePage(), LIVE_RUN, GEN);
    chosen(stepWith(s, handle, { pageGeneration: GEN }), 'step 1 at the generation of the read');
    screenWith(stepWith(s, handle, { pageGeneration: GEN + 1 }), /page changed since the live read/, 'step 2 after a navigation');
    s.sh.close();
  });

  test('(8) a handle read at an older generation than the step\'s: not located', () => {
    const s = scenario(siteRule);
    chosen(stepWith(s, readLive(s.sh, homePage(), LIVE_RUN, GEN), { pageGeneration: GEN }), 'control');
    screenWith(stepWith(s, readLive(s.sh, homePage(), LIVE_RUN, GEN - 2), { pageGeneration: GEN }), /page changed since the live read/, 'older');
    s.sh.close();
  });

  test('(8) a step without pageGeneration: not located, no page generation', () => {
    const s = scenario(siteRule);
    const handle = readLive(s.sh, homePage());
    chosen(stepWith(s, handle), 'control');
    screenWith(stepWith(s, handle, { pageGeneration: NO_GEN }), /no page generation/, 'spec without pageGeneration');
    s.sh.close();
  });

  test('(8) a live read made with no generation: not located, no page generation', () => {
    const s = scenario(siteRule);
    chosen(stepWith(s, readLive(s.sh, homePage())), 'control');
    screenWith(stepWith(s, readLive(s.sh, homePage(), LIVE_RUN, NO_GEN)), /no page generation/, 'handle without generation');
    s.sh.close();
  });

  test('(8) a negative or non-integer generation given to readLive and the step: never stored_path', () => {
    const s = scenario(siteRule);
    chosen(stepWith(s, readLive(s.sh, homePage())), 'control');
    for (const g of [-1, 1.5, '4', NaN]) {
      const r = stepWith(s, readLive(s.sh, homePage(), LIVE_RUN, g), { pageGeneration: g });
      screenWith(r, /page generation|page changed/, `generation ${String(g)}`);
    }
    s.sh.close();
  });
});

// =====================================================================================================================
// followed(): the record a run leaves when it follows a link and reads the page back
describe('followed() learns the page after, the edge and one reach per run', () => {
  test('(6) learn(snapshotAfter) commits; edge from -> after; one reach per distinct run', () => {
    const home = freshHome();
    const k = keys();
    const sh = shadowOn(home, k, siteRule);
    const homeRef = learnRef(sh, homePage(), 'home');
    const C = componentId(sh, homeRef, 'link', 'Tickets');
    const before = new Set(pagesOf(sh));

    const r1 = attempt(() => sh.followed(SITE, { from: homeRef, action: C, snapshotAfter: ticketsPage(), runId: 'run-a', at: T0 + 10_000 }));
    assert.equal(r1.ok, true, `followed: ${r1.error?.message}`);
    assert.ok(isObj(r1.value), 'followed returns a result');
    assert.ok(isObj(r1.value.edge), 'the result has the edge record');
    assert.ok(isObj(r1.value.reach), 'the result has the reach record');
    assert.ok(isObj(r1.value.committed) && r1.value.committed.mode !== 'off', 'the page after was learned and committed');
    const added = pagesOf(sh).filter((p) => !before.has(p));
    assert.equal(added.length, 1, 'the page the link led to is now stored');
    const ticketsRef = added[0];
    assert.ok(hasEdge(sh, homeRef, C, ticketsRef), 'edge(from, link, after) is stored');
    assert.deepEqual([...reachRuns(sh, homeRef, C)], ['run-a']);

    sh.followed(SITE, { from: homeRef, action: C, snapshotAfter: ticketsPage(), runId: 'run-a', at: T0 + 11_000 });
    assert.equal(reachRuns(sh, homeRef, C).size, 1, 'the same run again adds no reach');
    sh.followed(SITE, { from: homeRef, action: C, snapshotAfter: ticketsPage(), runId: 'run-b', at: T0 + 12_000 });
    assert.deepEqual([...reachRuns(sh, homeRef, C)].sort(), ['run-a', 'run-b'], 'a second run adds one reach');
    assert.equal(factsOf(sh).filter((f) => live(f) && f.kind === 'edge' && f.args[0] === homeRef && f.args[1] === C).length, 1,
      'one live edge for the link, however often it is followed');
    sh.close();
  });
});

// =====================================================================================================================
// off: nothing is created
describe('the sites switch off', () => {
  test('(7) readLive and followed are no-ops returning {mode:"off"}; nothing is created', () => {
    const home = freshHome();
    const k = keys();
    const off = shadowOn(home, k, siteRule, {});
    assert.equal(off.mode, 'off');
    assert.deepEqual(off.readLive(SITE, homePage(), { runId: LIVE_RUN }), { mode: 'off' });
    assert.deepEqual(off.followed(SITE, { from: 'https://desk.example/home', action: 'c000000000000', snapshotAfter: ticketsPage(), runId: 'run-a', at: T0 }), { mode: 'off' });
    const acts = [];
    assert.deepEqual(off.shadowStep(SITE, stepOf(acts, { actions: [linkAction()] })), { mode: 'off' });
    assert.deepEqual(readdirSync(home), [], 'the switch off creates nothing under home');
    assert.equal(acts.length, 0);
  });
});
