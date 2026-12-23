// Test T3b: follow, the cross-host redirect reopen, hand-off and CAPTCHA screens, the derived result budget.
//
//   rows with a real headless Chromium (fixture pages on https://fixture.scarloop.test, no network, no model, no window):
//     follow goes to the exact address of a link the page showed (I3), never a click (I1), a sign-in and a CAPTCHA page
//     end the read with a closed word and nothing is typed or pressed (hand-off)
//   rows with a fake site (fast): a stale ref, the bounds of a follow, a bare -> www redirect that closes the old screen
//     and opens one for the landed host (I20), a redirect off the site, every text field counted against the budget
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSE_FIXTURE_PAGES } from '../../../infrastructure/browser-runner/fixtures/browse-pages.mjs';
import { createScreenSlots } from '../src/screen-slots.mjs';
import * as BH from '../src/browse-host.mjs';

// A namespace import, so a name the old code lacks fails its own row, not the whole file.
const { BROWSE_LIMITS, WORDS, createBrowseHost, hostsFor } = BH;
const BROWSE_TOKEN_ALLOWANCE = BH.BROWSE_TOKEN_ALLOWANCE;

process.env.NODE_ENV = 'test';
const root = new URL('..', import.meta.url).pathname;
const CHROMIUM = '/opt/homebrew/bin/chromium';
process.env.SCARLOOP_CHROMIUM = CHROMIUM;
const FIXTURE = 'https://fixture.scarloop.test';
const runtime = await import('../dist/runtime.mjs');
const WS = '11111111-1111-4111-8111-111111111111';
const html = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

const MINE = {
  // links a person may follow, and ones that change something or leave the site
  '/nav': html('Nav', `<h1>Nav</h1>
    <a href="/docs/a">Doc A</a>
    <a href="/docs/a">Doc A again</a>
    <a href="/logout">Leave now</a>
    <a href="/tickets/1/archive">Old tickets</a>
    <a href="/items/1" data-method="delete">Open item one</a>
    <a href="https://other.example/x">Elsewhere</a>
    <a href="/plain">Plain</a>`),
  '/plain': html('Plain', '<h1>Plain page</h1><p>nothing to press</p>'),
  // the person's pages
  '/sign-in': html('Sign in', '<h1>Welcome back</h1><form><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label><button type="button">Continue</button></form>'),
  '/captcha-title': html('Security check', '<p>Checking your browser before you go on</p>'),
  '/captcha-name': html('One moment', '<h1>One moment</h1><button type="button">I\'m not a robot</button>'),
  // a page that only talks about signing in is a page
  '/mentions': html('Mentions', '<h1>Account help</h1><p>Sign in to your account to see more.</p><a href="/docs/a">Sign in help</a>'),
};

const parents = [];
const freshDir = (p) => { const d = mkdtempSync(join(tmpdir(), p)); parents.push(d); return d; };
process.on('exit', () => { for (const d of parents) rmSync(d, { recursive: true, force: true }); });

test('T3b.0 the browser parts exist: Chromium, playwright-core, the built runner and host bundle, the built runtime with the budget function', () => {
  assert.ok(existsSync(CHROMIUM), `no Chromium at ${CHROMIUM}`);
  assert.ok(existsSync(join(root, 'node_modules/playwright-core/package.json')), 'playwright-core is missing');
  assert.ok(existsSync(join(root, 'dist/browser-runner.mjs')), 'dist/browser-runner.mjs is missing (npm run build)');
  assert.ok(existsSync(join(root, 'dist/browser-host.mjs')), 'dist/browser-host.mjs is missing (npm run build)');
  assert.equal(typeof runtime.contextResultBudgetChars, 'function', 'dist/runtime.mjs does not export contextResultBudgetChars (npm run build)');
});

// ------------------------------------------------------------------ the real screen, with a spy on what the host asks of it

/** A host over a real pool and real headless screens; `spy.verbs` is every verb the host sent to a screen's adapter. */
async function withRealHost(body, { limits } = {}) {
  const { launchLocalBrowser } = await import('../src/browser-local.mjs');
  const parentDir = freshDir('qv-bf-');
  const slots = createScreenSlots({ dir: join(freshDir('qv-bf-slots-'), 'screens'), exitHook: false });
  const spy = { verbs: [], targets: [] };
  const launch = async (opts) => {
    const screen = await launchLocalBrowser({ ...opts, fixtures: { ...BROWSE_FIXTURE_PAGES, ...MINE }, parentDir });
    const real = screen.adapter;
    const seen = (a) => { spy.verbs.push(a.verb); if (a.verb === 'navigate') spy.targets.push(a.payload); };
    const adapter = new Proxy(real, {
      get(target, key) {
        if (key === 'performAt') return (page) => { const f = target.performAt(page); return (a) => { seen(a); return f(a); }; };
        if (key === 'perform') return (a) => { seen(a); return target.perform(a); };
        const v = Reflect.get(target, key, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    return { ...screen, adapter };
  };
  const host = createBrowseHost({ slots, launch, contextResultBudgetChars: runtime.contextResultBudgetChars, ...(limits ? { limits } : {}) });
  try {
    await body({ host, slots, spy });
  } finally {
    await host.closeAll().catch(() => undefined);
    slots.releaseAll();
  }
}
const linkNamed = (page, name) => page.links.find((l) => l.name === name);

test('T3b.1 I3 follow goes to the exact address of a link the page showed: loaded, read back, arrived, with the link named in the reply', async () => {
  await withRealHost(async ({ host, spy }) => {
    const first = await host.navigate('r', `${FIXTURE}/nav`);
    assert.equal(first.arrived, true, JSON.stringify(first.words));
    const l = linkNamed(first, 'Plain');
    assert.ok(l?.ref, 'the page showed no ref for its Plain link');
    const r = await host.follow('r', l.ref);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.arrived, true, JSON.stringify(r.words));
    assert.deepEqual(r.words, [WORDS.arrived]);
    assert.equal(r.url, `${FIXTURE}/plain`);
    assert.match(r.text, /Plain page/);
    assert.equal(r.followed.name, 'Plain');
    assert.equal(r.followed.address, `${FIXTURE}/plain`);
    assert.deepEqual(spy.targets, [`${FIXTURE}/nav`, `${FIXTURE}/plain`], 'the follow loaded exactly the link\'s address');
    assert.equal(host.counters('r').loads, 2);
    // the refs of the page left behind are not the new page's
    const stale = await host.follow('r', l.ref);
    assert.equal(stale.ok, false, 'a ref of the page the run left is still followable');
  });
});

test('T3b.2 I3 a link that changes something is refused and nothing is loaded: a sign-out path, an archive path, a data-method delete', async () => {
  await withRealHost(async ({ host, spy }) => {
    const first = await host.navigate('r', `${FIXTURE}/nav`);
    const before = spy.targets.length;
    for (const name of ['Leave now', 'Old tickets', 'Open item one']) {
      const l = linkNamed(first, name);
      assert.ok(l?.ref, `no ref for ${name}`);
      const r = await host.follow('r', l.ref);
      assert.equal(r.ok, false, `${name} was followed: ${JSON.stringify(r)}`);
      assert.equal(r.bound, 'link_unsafe', `${name}: ${JSON.stringify(r)}`);
    }
    assert.equal(spy.targets.length, before, 'a refused link reached the screen');
    assert.equal(host.counters('r').loads, 1, 'a refused link counted as a load');
  });
});

test('T3b.3 I3 a link to another site and an address the page did not show are refused; the exact address of a shown link is accepted, a lookalike is not', async () => {
  await withRealHost(async ({ host, spy }) => {
    const first = await host.navigate('r', `${FIXTURE}/nav`);
    assert.ok(first.links.some((l) => l.otherSite === 'https://other.example'), 'the other site is shown as a site, with no ref');
    assert.equal(linkNamed(first, 'Elsewhere').ref, undefined);
    const before = spy.targets.length;
    for (const link of ['https://other.example/x', 'l99', `${FIXTURE}/admin`, `${FIXTURE}/plain?x=1`, `${FIXTURE}/plain#top`, '']) {
      const r = await host.follow('r', link);
      assert.equal(r.ok, false, `${JSON.stringify(link)} was followed: ${JSON.stringify(r)}`);
      assert.equal(r.bound, 'link', `${JSON.stringify(link)}: ${JSON.stringify(r)}`);
    }
    assert.equal(spy.targets.length, before, 'an address the page did not show reached the screen');
    const ok = await host.follow('r', `${FIXTURE}/plain`);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.arrived, true, JSON.stringify(ok.words));
  });
});

test('T3b.4 I3 follow with nothing open is refused naming what to do', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.follow('r', 'l1');
    assert.equal(r.ok, false);
    assert.equal(r.bound, 'nothing_open');
  });
});

test('T3b.5 I1 read, navigate and follow send the screen only navigations: no press, no typing, whatever the page offers; the press page stays unpressed', async () => {
  await withRealHost(async ({ host, spy }) => {
    const press = await host.navigate('r', `${FIXTURE}/press`);
    assert.equal(press.arrived, true, JSON.stringify(press.words));
    await host.read('r');
    const nav = await host.navigate('r', `${FIXTURE}/nav`);
    await host.follow('r', linkNamed(nav, 'Plain').ref);
    await host.read('r');
    assert.ok(spy.verbs.length >= 3, `control: the spy saw ${spy.verbs.length} verbs`);
    assert.deepEqual([...new Set(spy.verbs)], ['navigate'], `a verb other than navigate reached the screen: ${spy.verbs.join(',')}`);
    const back = await host.navigate('r', `${FIXTURE}/press`);
    assert.match(back.text, /not pressed/);
  });
});

test('T3b.6 hand-off: a sign-in page ends the read with the closed word and the person\'s name for it; no text, no links, nothing typed or pressed', async () => {
  await withRealHost(async ({ host, spy }) => {
    const r = await host.navigate('r', `${FIXTURE}/sign-in`);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.person, 'sign_in');
    assert.equal(r.arrived, false);
    assert.ok(r.words.includes(WORDS.signIn), JSON.stringify(r.words));
    assert.equal(r.words.includes(WORDS.arrived), false);
    assert.equal(r.text, '', 'the sign-in page was read as content');
    assert.deepEqual(r.links, []);
    assert.equal(JSON.stringify(r).includes('Welcome back'), false);
    // a later read says the same, and there is nothing to follow from it
    const again = await host.read('r');
    assert.equal(again.person, 'sign_in');
    assert.equal(again.text, '');
    assert.equal((await host.follow('r', 'l1')).ok, false);
    assert.deepEqual([...new Set(spy.verbs)], ['navigate'], 'something was typed or pressed on a person\'s page');
  });
});

test('T3b.7 hand-off: a CAPTCHA (named by the title, or by an element) ends the read with the closed word; it is never worked around', async () => {
  await withRealHost(async ({ host, spy }) => {
    for (const path of ['/captcha-title', '/captcha-name']) {
      const r = await host.navigate('r', `${FIXTURE}${path}`);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.person, 'captcha', `${path}: ${JSON.stringify(r)}`);
      assert.equal(r.arrived, false);
      assert.ok(r.words.includes(WORDS.humanCheck), JSON.stringify(r.words));
      assert.equal(r.text, '', `${path} was read as content`);
      assert.deepEqual(r.links, []);
    }
    assert.deepEqual([...new Set(spy.verbs)], ['navigate']);
  });
});

test('T3b.8 hand-off is not over-broad: a page that only talks about signing in is a page', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.navigate('r', `${FIXTURE}/mentions`);
    assert.equal(r.arrived, true, JSON.stringify(r.words));
    assert.equal(r.person, undefined);
    assert.match(r.text, /Sign in to your account/);
    assert.ok(r.links.length > 0);
  });
});

// ------------------------------------------------------------------ the fake site (fast rows)

/** A site of pages, served by screens that refuse a navigation to a host their launch did not list (as the adapter does). */
function fakeSite({ pages, redirects = {}, frames = [], bigTitle } = {}) {
  const launches = [];
  const screens = [];
  const launch = async (opts) => {
    launches.push(opts);
    const exact = opts.hosts.filter((h) => !h.startsWith('*.'));
    const st = { opts, doc: 0, url: 'about:blank', closed: 0, verbs: [], loads: [] };
    screens.push(st);
    const pageOf = () => pages[st.url] ?? { title: 'blank', text: '', links: [] };
    const adapter = {
      capture: async () => {
        const p = pageOf();
        const kids = [{ role: 'heading', name: p.text ?? '' }];
        for (const l of p.links ?? []) kids.push({ role: 'link', name: l.name, attrs: { href: l.href, ...(l.method ? { 'data-method': l.method } : {}) } });
        return { window: bigTitle ?? p.title, root: { role: 'document', name: 'Fake', children: kids }, windowRedacted: undefined };
      },
      get page() { return { origin: (() => { try { return new URL(st.url).origin; } catch { return 'null'; } })(), url: st.url, documentId: `d${st.doc}` }; },
      get readState() { return { inFlight: 0, quietMs: 1_000, truncated: false }; },
      performAt: () => async (a) => {
        st.verbs.push(a.verb);
        if (a.verb !== 'navigate') throw Object.assign(new Error('browse screens navigate only'), { code: 'BAD_REQUEST' });
        const u = new URL(a.payload);
        if (!exact.includes(u.hostname)) throw Object.assign(new Error('this screen does not list that host'), { code: 'NAVIGATION_NOT_ALLOWED' });
        st.doc += 1; st.url = redirects[a.payload] ?? a.payload; st.loads.push(a.payload);
        return { url: a.payload, status: 200 };
      },
    };
    return { adapter, close: async () => { st.closed += 1; }, frames: () => frames, pid: 1 };
  };
  return { launch, launches, screens };
}
const fakeRules = (extra = {}) => ({
  buildSnapshot: () => ({ elements: [{ role: 'addressbar', ref: 'e1', name: 'Address', path: [] }] }),
  evaluateGate: () => ({ allowed: true, receipt: {} }),
  nameRedactionReason: () => null,
  detectHandoff: () => null,
  detectHandoffScreen: () => null,
  ...extra,
});
function fakeHost(site, { limits, pool, rules = fakeRules() } = {}) {
  const slots = pool ?? createScreenSlots({ dir: join(freshDir('qv-bf-slots-'), 'screens'), exitHook: false });
  const host = createBrowseHost({
    slots, launch: site.launch, rules, sleep: async () => undefined,
    contextResultBudgetChars: runtime.contextResultBudgetChars, ...(limits ? { limits } : {}),
  });
  return { host, slots };
}
const A = 'https://example.org';
const W = 'https://www.example.org';

test('T3b.9 I3 a ref of an older read is refused: the page changed since it was read, and nothing is loaded', async () => {
  const site = fakeSite({ pages: { [`${A}/a`]: { title: 'A', text: 'page a', links: [{ name: 'Next', href: `${A}/b` }] }, [`${A}/b`]: { title: 'B', text: 'page b' } } });
  const { host } = fakeHost(site);
  const first = await host.navigate('r', `${A}/a`);
  const ref = first.links[0].ref;
  site.screens[0].doc += 1; // the page replaced itself under the model (a new document at the same address)
  const r = await host.follow('r', ref);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.bound, 'stale');
  assert.match(r.refused, /the page changed since that read: read it again/);
  assert.deepEqual(site.screens[0].loads, [`${A}/a`], 'a stale ref reached the screen');
  const read = await host.read('r');
  const ok = await host.follow('r', read.links[0].ref);
  assert.equal(ok.ok, true, 'after a fresh read the link is followable');
});

test('T3b.10 I7 a follow is a page load: the 21st load is refused naming the bound', async () => {
  const pages = { [`${A}/a`]: { title: 'A', text: 'a', links: [{ name: 'Self', href: `${A}/a` }] } };
  const site = fakeSite({ pages });
  const { host } = fakeHost(site, { limits: { maxLoads: 3, maxCalls: 50 } });
  let r = await host.navigate('r', `${A}/a`);
  for (let i = 0; i < 2; i += 1) { r = await host.follow('r', r.links[0].ref); assert.equal(r.ok, true, JSON.stringify(r)); }
  assert.equal(host.counters('r').loads, 3);
  const refused = await host.follow('r', r.links[0].ref);
  assert.equal(refused.ok, false);
  assert.equal(refused.bound, 'loads');
  assert.equal(site.screens[0].loads.length, 3, 'the refused follow reached the screen');
});

test('T3b.11 I20 a bare -> www redirect closes the old screen and opens one for www: the page is read there, the old screen\'s text is not returned, and a later follow succeeds', async () => {
  const site = fakeSite({
    pages: {
      [`${W}/`]: { title: 'WWW home', text: 'the www page', links: [{ name: 'Docs', href: `${W}/docs` }] },
      [`${W}/docs`]: { title: 'WWW docs', text: 'www docs page' },
    },
    redirects: { [`${A}/`]: `${W}/` },
  });
  const slots = createScreenSlots({ dir: join(freshDir('qv-bf-slots-'), 'screens'), exitHook: false });
  const { host } = fakeHost(site, { pool: slots });
  const r = await host.navigate('r', `${A}/`);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(site.launches.length, 2, 'the host did not open a screen for the landed host');
  assert.deepEqual(site.launches[0].hosts, hostsFor('example.org'));
  assert.deepEqual(site.launches[1].hosts, hostsFor('www.example.org'));
  assert.equal(site.screens[0].closed, 1, 'the old screen is still open');
  assert.equal(site.screens[1].closed, 0);
  assert.equal(slots.heldSlots().length, 1, 'both screens hold a place');
  assert.ok(r.words.includes(WORDS.movedTo('www.example.org')), JSON.stringify(r.words));
  assert.equal(r.arrived, false, 'the asked address is not the one the model is on');
  assert.equal(r.readBack.redirected, true);
  assert.deepEqual(r.moved, { host: 'www.example.org', arrived: true });
  assert.equal(r.url, `${W}/`);
  assert.match(r.text, /the www page/);
  assert.equal(site.screens[1].loads[0], `${W}/`, 'the landed address was loaded as read back');
  assert.equal(host.counters('r').host, 'www.example.org');
  assert.equal(host.counters('r').loads, 2, 'the reopen is one more page load');
  const f = await host.follow('r', r.links[0].ref);
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(f.arrived, true, JSON.stringify(f.words));
  assert.match(f.text, /www docs page/);
});

test('T3b.12 I20 the page the old screen read is withheld when the reopen cannot happen: the loads bound, the hosts bound', async () => {
  const redirects = { [`${A}/`]: `${W}/` };
  const pages = { [`${W}/`]: { title: 'WWW home', text: 'SECRET-OLD-SCREEN-TEXT', links: [{ name: 'L', href: `${W}/x` }] } };
  // loads bound: the reopen would be a second load
  {
    const site = fakeSite({ pages, redirects });
    const { host } = fakeHost(site, { limits: { maxLoads: 1 } });
    const r = await host.navigate('r', `${A}/`);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.bound, 'loads');
    assert.equal(JSON.stringify(r).includes('SECRET-OLD-SCREEN-TEXT'), false, 'text of a page the run could not open was returned');
    assert.equal(site.launches.length, 1, 'a screen was opened past the bound');
  }
  // hosts bound: the landed host would be the second
  {
    const site = fakeSite({ pages, redirects });
    const { host } = fakeHost(site, { limits: { maxHosts: 1 } });
    const r = await host.navigate('r', `${A}/`);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.bound, 'hosts');
    assert.equal(JSON.stringify(r).includes('SECRET-OLD-SCREEN-TEXT'), false);
    assert.equal(site.launches.length, 1);
    // nothing is left open on the page the run could not carry on to: a read returns no text of it
    assert.equal(site.screens[0].closed, 1, 'the old screen was left open');
    const later = await host.read('r');
    assert.equal(later.ok, false, JSON.stringify(later));
    assert.equal(later.bound, 'nothing_open');
    assert.equal(JSON.stringify(later).includes('SECRET-OLD-SCREEN-TEXT'), false);
  }
});

test('T3b.13 I20 a redirect to a host the screen did not list is not reopened and its page is not returned', async () => {
  const site = fakeSite({
    pages: { 'https://elsewhere.test/': { title: 'Else', text: 'ELSE-SITE-TEXT', links: [{ name: 'E', href: 'https://elsewhere.test/x' }] } },
    redirects: { [`${A}/`]: 'https://elsewhere.test/' },
  });
  const { host } = fakeHost(site);
  const r = await host.navigate('r', `${A}/`);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.arrived, false);
  assert.equal(site.launches.length, 1, 'a screen was opened for a host outside the site');
  assert.equal(JSON.stringify(r).includes('ELSE-SITE-TEXT'), false, 'a page of another site reached the model');
  assert.equal(JSON.stringify(r).includes('elsewhere.test'), false, 'the other site\'s address reached the model');
  assert.ok(r.words.includes(WORDS.notLoaded), JSON.stringify(r.words));
});

test('T3b.14 hand-off: a challenge frame (reCAPTCHA\'s host) ends the read with the closed word, on a fake site and on read', async () => {
  const site = fakeSite({ pages: { [`${A}/c`]: { title: 'Form', text: 'a form', links: [{ name: 'Next', href: `${A}/n` }] } }, frames: ['www.google.com'] });
  const { host } = fakeHost(site);
  const r = await host.navigate('r', `${A}/c`);
  assert.equal(r.person, 'captcha', JSON.stringify(r));
  assert.ok(r.words.includes(WORDS.humanCheck));
  assert.equal(r.text, '');
  assert.deepEqual(r.links, []);
  const again = await host.read('r');
  assert.equal(again.person, 'captcha');
  assert.equal(again.text, '');
});

test('T3b.15 hand-off: the person-only screens the rules find (a sign-in field, a one-time code) end the read; other reasons are read as pages', async () => {
  const pages = { [`${A}/p`]: { title: 'P', text: 'page text', links: [{ name: 'Next', href: `${A}/n` }] } };
  for (const [reason, word, person] of [['sign_in', WORDS.signIn, 'sign_in'], ['mfa', WORDS.signIn, 'mfa'], ['terms', null, undefined], ['payment', null, undefined]]) {
    const { host } = fakeHost(fakeSite({ pages }), { rules: fakeRules({ detectHandoff: () => ({ reason, refs: ['e2'] }) }) });
    const r = await host.navigate('r', `${A}/p`);
    assert.equal(r.person, person, `${reason}: ${JSON.stringify(r)}`);
    if (word) { assert.ok(r.words.includes(word)); assert.equal(r.text, ''); } else { assert.match(r.text, /page text/); }
  }
});

test('T3b.16 I7 every text field counts against the reply budget: the title (and its copy in the read-back) and each link\'s name', async () => {
  const LONG = 'T'.repeat(5_000);
  const links = Array.from({ length: 150 }, (_, i) => ({ name: `link ${i} ${'n'.repeat(5_000)}`, href: `${A}/p/${i}` }));
  const pages = { [`${A}/p`]: { title: 'P', text: 'x'.repeat(3_000), links } };
  // the title: a small declared budget that the title and its copy would overrun if they were not counted
  {
    const { host } = fakeHost(fakeSite({ pages, bigTitle: LONG }), { limits: { replyBudgetChars: 1_200 } });
    const r = await host.navigate('r', `${A}/p`);
    assert.ok(r.title.length <= 200 && r.readBack.title.length <= 200, `title is ${r.title.length}`);
    assert.ok(JSON.stringify(r).length <= 1_200, `a reply of ${JSON.stringify(r).length} characters passed a budget of 1200`);
    assert.match(r.cut, /reply cut to fit 1200 characters/);
  }
  // link names: cut to 200 each and counted, so the list is trimmed to fit the declared budget
  {
    const { host } = fakeHost(fakeSite({ pages }), { limits: { replyBudgetChars: 6_000 } });
    const r = await host.navigate('r', `${A}/p`);
    for (const l of r.links) assert.ok(l.name.length <= 200, `a link name of ${l.name.length} characters`);
    assert.ok(JSON.stringify(r).length <= 6_000, `a reply of ${JSON.stringify(r).length} characters passed a budget of 6000`);
    assert.ok(r.links.length > 0 && r.links.length < 150);
    // a link the reply no longer lists was not shown, so it cannot be followed
    const cutRef = `l${r.links.length + 1}`;
    assert.equal(r.links.some((l) => l.ref === cutRef), false, 'control: that ref is not listed');
    const refused = await host.follow('r', cutRef);
    assert.equal(refused.ok, false, 'a link cut from the reply was followed');
    assert.equal(refused.bound, 'link');
  }
  // the default budget, a follow reply too (its `followed` copy of the name counts)
  {
    const { host } = fakeHost(fakeSite({ pages: { ...pages, [`${A}/p/3`]: { title: 'Q', text: 'q', links } } }));
    const first = await host.navigate('r', `${A}/p`);
    assert.ok(JSON.stringify(first).length <= BROWSE_LIMITS.maxReturnedChars);
    assert.ok(JSON.stringify(first).length <= await host.resultBudgetChars(), `a reply of ${JSON.stringify(first).length} characters passed the declared budget`);
    const f = await host.follow('r', first.links.find((l) => l.name.startsWith('link 3 ')).ref);
    assert.equal(f.ok, true, JSON.stringify(f).slice(0, 300));
    assert.ok(f.followed.name.length <= 200);
    assert.ok(JSON.stringify(f).length <= await host.resultBudgetChars(), `a follow reply of ${JSON.stringify(f).length} characters passed the declared budget`);
  }
});

// ------------------------------------------------------------------ I19: the model sees the declared length

const scripted = (script) => {
  const seen = [];
  let i = 0;
  return {
    seen,
    provider: {
      name: 'scripted',
      async chat(request) {
        seen.push(request);
        const step = script[Math.min(i++, script.length - 1)];
        const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
        return {
          content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted',
        };
      },
    },
  };
};

/** What the model's next request carries for the tool result: the tool message's content. */
const toolContent = (request) => {
  const m = [...(request.messages ?? [])].reverse().find((x) => x.role === 'tool');
  return typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
};

test('T3b.17 D16 the declared budget is derived from the token allowance by the library\'s function, and the host serves it', async () => {
  assert.equal(BROWSE_TOKEN_ALLOWANCE, 8_000);
  const { host } = fakeHost(fakeSite({ pages: {} }));
  const budget = await host.resultBudgetChars();
  assert.equal(budget, runtime.contextResultBudgetChars(BROWSE_TOKEN_ALLOWANCE));
  assert.equal(budget, 24_256);
  // the reply the host cuts to is the one it declares
  const big = fakeHost(fakeSite({ pages: { [`${A}/p`]: { title: 'P', text: 'x'.repeat(30_000), links: [] } } }));
  const r = await big.host.navigate('r', `${A}/p`);
  assert.ok(JSON.stringify(r).length <= budget);
});

test('T3b.18 I19 through the real ToolGateway and agent loop a 20,000-character browse reply reaches the model whole; without the declared budget it is spilled at 4,000', async () => {
  const { z } = await import('../../../node_modules/zod/index.js');
  const lines = Array.from({ length: 330 }, (_, i) => `row ${i} ${'y'.repeat(40)}`).join('\n');
  const links = Array.from({ length: 70 }, (_, i) => ({ name: `link number ${i}`, href: `${A}/p/${i}` }));
  const { host } = fakeHost(fakeSite({ pages: { [`${A}/p`]: { title: 'P', text: lines, links } } }));
  const page = await host.navigate('r', `${A}/p`);
  const size = JSON.stringify(page).length;
  assert.ok(size >= 19_000 && size <= 24_256, `control: the browse reply is ${size} characters`);

  const budget = await host.resultBudgetChars();
  async function modelSees(declared) {
    const notesDir = freshDir('qv-bf-notes-');
    const sink = { recordStarted: async () => {}, record: async () => {} };
    const { gateway } = await runtime.createLocalGateway({ workspaceId: WS, notesDir, fs: fsp, auditSink: sink });
    gateway.register({
      name: 'browse.read', description: 'read the page', argsSchema: z.object({ workspaceId: z.string().optional(), workspace_id: z.string().optional() }).strict(), vendor: 'scarloop', riskClass: 'read',
      reversibility: 'reversible', timeoutMs: 30_000, ...(declared === undefined ? {} : { resultBudgetChars: declared }),
      handler: async () => host.read('r'),
    });
    const model = scripted([{ calls: [['browse.read', {}]] }, { text: 'done' }]);
    await runtime.runLocalAgent({
      provider: model.provider, gateway, prompt: 'read the page', allowedTools: ['browse.read'],
      runContext: { workspaceId: WS, sessionId: 'device-test', idempotencyKey: `t3b-${Date.now()}-${Math.random()}` },
      readSuccessRow: async () => null,
    });
    assert.ok(model.seen.length >= 2, `control: the model was called ${model.seen.length} times`);
    return toolContent(model.seen[1]);
  }
  const whole = await modelSees(budget);
  assert.ok(whole.length >= 19_000, `${whole.slice(0, 300)} :: the model saw ${whole.length} characters of a ${size}-character reply`);
  assert.equal(/spillId/.test(whole), false, 'the reply was spilled although its budget was declared');
  assert.ok(whole.includes('row 329 ') || whole.includes('link number 69') || whole.includes('row 300 '), 'the end of the page is not in what the model saw');
  const spilled = await modelSees(undefined);
  assert.match(spilled, /spillId/, 'control: without a declared budget the same reply is spilled');
  assert.ok(spilled.length < 5_000, `control: spilled at ${spilled.length}`);
});

test('T3b.19 the host\'s source names no click and no press: follow is a navigation', () => {
  const src = readFileSync(new URL('../src/browse-host.mjs', import.meta.url), 'utf8');
  assert.equal(/verb:\s*['"](?:click|press|type|fill|select|check)/.test(src), false, 'browse-host.mjs sends a verb that is not navigate');
});

// ------------------------------------------------------------------ review round 1: addresses the page controls, non-https landings, the redirect bound

const ADDRESS_MAX = 330; // BROWSE_LIMITS.addressChars (300) plus the cut marker

test('T3b.20 I7 an address the page controls is clipped where it is shown and counted: a redirect to a 100,000-character path (cross-host and same-host) fits the budget and the run\'s total', async () => {
  const LONGPATH = `/${'p'.repeat(100_000)}`;
  const budget = runtime.contextResultBudgetChars(BROWSE_TOKEN_ALLOWANCE);
  // across hosts: example.org/ -> www.example.org/<100,000 characters>
  {
    const site = fakeSite({
      pages: { [`${W}${LONGPATH}`]: { title: 'Long', text: 'the long page', links: [{ name: 'Up', href: `${W}/up` }] } },
      redirects: { [`${A}/`]: `${W}${LONGPATH}` },
    });
    const { host } = fakeHost(site);
    const r = await host.navigate('r', `${A}/`);
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
    assert.ok(JSON.stringify(r).length <= budget, `a reply of ${JSON.stringify(r).length} characters passed a budget of ${budget}`);
    assert.ok(r.url.length <= ADDRESS_MAX, `url is ${r.url.length}`);
    assert.ok(r.readBack.url.length <= ADDRESS_MAX, `readBack.url is ${r.readBack.url.length}`);
    assert.ok(host.counters('r').chars <= budget, `the run was charged ${host.counters('r').chars}`);
    const again = await host.navigate('r', `${A}/`);
    assert.ok(host.counters('r').chars <= 2 * budget && again.ok === true, 'two calls used up the run\'s cap');
  }
  // inside the site: the redirect word carries the path
  {
    const site = fakeSite({
      pages: { [`${A}${LONGPATH}`]: { title: 'Long', text: 'the long page', links: [] } },
      redirects: { [`${A}/a`]: `${A}${LONGPATH}` },
    });
    const { host } = fakeHost(site);
    const r = await host.navigate('r', `${A}/a`);
    assert.equal(r.ok, true);
    assert.ok(r.words.some((w) => w.startsWith('redirected within the site to ')), JSON.stringify(r.words).slice(0, 300));
    for (const w of r.words) assert.ok(w.length <= ADDRESS_MAX + 60, `a word of ${w.length} characters`);
    assert.ok(JSON.stringify(r).length <= budget);
  }
  // a followed link: the address in `followed` is clipped too
  {
    const site = fakeSite({
      pages: {
        [`${A}/a`]: { title: 'A', text: 'a', links: [{ name: 'Far', href: `${A}/far/${'p'.repeat(1_500)}` }] },
        [`${A}/far/${'p'.repeat(1_500)}`]: { title: 'Far', text: 'far', links: [] },
      },
    });
    const { host } = fakeHost(site);
    const first = await host.navigate('r', `${A}/a`);
    assert.ok(first.links[0].address.length <= ADDRESS_MAX, `a link address of ${first.links[0].address.length}`);
    const f = await host.follow('r', first.links[0].ref);
    assert.equal(f.ok, true, JSON.stringify(f).slice(0, 300));
    assert.ok(f.followed.address.length <= ADDRESS_MAX, `followed.address is ${f.followed.address.length}`);
    assert.ok(f.url.length <= ADDRESS_MAX);
    assert.ok(JSON.stringify(f).length <= budget);
  }
});

test('T3b.21 I7 generic guard: a page that makes EVERY field huge (title, address, redirect word, link names, link addresses, other-site origins, text) never passes the budget', async () => {
  const HUGE = 50_000;
  const longPath = `/${'q'.repeat(HUGE)}`;
  const links = [
    { name: 'Follow me', href: `${A}/far/${'p'.repeat(1_500)}` },
    ...Array.from({ length: 40 }, (_, i) => ({ name: `n${i}${'n'.repeat(HUGE)}`, href: `${A}/l/${i}${'x'.repeat(1_500)}` })),
    ...Array.from({ length: 5 }, (_, i) => ({ name: 'o'.repeat(HUGE), href: `https://${'h'.repeat(60)}${i}.other.example/${'y'.repeat(1_500)}` })),
  ];
  const mk = () => fakeSite({
    pages: { [`${A}${longPath}`]: { title: 'P', text: 'z'.repeat(HUGE), links } },
    redirects: { [`${A}/a`]: `${A}${longPath}` },
    bigTitle: 'T'.repeat(HUGE),
  });
  for (const replyBudgetChars of [undefined, 6_000, 1_200]) {
    const { host } = fakeHost(mk(), { limits: replyBudgetChars === undefined ? {} : { replyBudgetChars } });
    const budget = await host.resultBudgetChars();
    const r = await host.navigate('r', `${A}/a`);
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
    assert.ok(JSON.stringify(r).length <= budget, `budget ${budget}: a reply of ${JSON.stringify(r).length} characters`);
    // a follow reply too (grounding fails closed on a page whose own address is over 2,048 characters, so this one has a normal address)
    {
      const small = fakeHost(fakeSite({ pages: { [`${A}/b`]: { title: 'P', text: 'z'.repeat(HUGE), links } }, bigTitle: 'T'.repeat(HUGE) }), { limits: replyBudgetChars === undefined ? {} : { replyBudgetChars } });
      const first = await small.host.navigate('r', `${A}/b`);
      assert.ok(first.links[0].ref, 'control: the link to follow is listed');
      const f = await small.host.follow('r', first.links[0].ref);
      assert.equal(f.ok, true, JSON.stringify(f).slice(0, 300));
      assert.ok(JSON.stringify(f).length <= budget, `budget ${budget}: a follow reply of ${JSON.stringify(f).length} characters`);
      assert.ok(JSON.stringify(first).length <= budget, `budget ${budget}: a reply of ${JSON.stringify(first).length} characters`);
    }
    assert.ok(host.counters('r').chars <= 2 * budget, `budget ${budget}: the run was charged ${host.counters('r').chars}`);
  }
});

test('T3b.22 I20 a page the browser landed on over plain http is withheld with a reason in words: no text, no links, not arrived', async () => {
  const site = fakeSite({
    pages: { 'http://www.example.org/': { title: 'Plain http', text: 'PLAIN-HTTP-TEXT', links: [{ name: 'H', href: 'http://www.example.org/x' }] } },
    redirects: { [`${A}/`]: 'http://www.example.org/' },
  });
  const { host } = fakeHost(site);
  const r = await host.navigate('r', `${A}/`);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.arrived, false);
  assert.equal(r.text, '');
  assert.deepEqual(r.links, []);
  assert.equal(JSON.stringify(r).includes('PLAIN-HTTP-TEXT'), false, 'the text of an http page reached the model');
  assert.equal(JSON.stringify(r).includes('http://'), false, 'an http address reached the model');
  assert.ok(r.words.includes(WORDS.notHttps), JSON.stringify(r.words));
  assert.equal(site.launches.length, 1, 'a screen was opened for an http page');
});

const SA = 'https://a.example.org';
const SB = 'https://b.example.org';

test('T3b.23 I20 the redirect bound: an A -> B -> A loop stops at the bound, says so in words, and leaves no place held', async () => {
  const site = fakeSite({
    pages: { [`${SA}/`]: { title: 'A', text: 'LOOP-TEXT-A' }, [`${SB}/`]: { title: 'B', text: 'LOOP-TEXT-B' } },
    redirects: { [`${SA}/`]: `${SB}/`, [`${SB}/`]: `${SA}/` },
  });
  const slots = createScreenSlots({ dir: join(freshDir('qv-bf-slots-'), 'screens'), exitHook: false });
  const { host } = fakeHost(site, { pool: slots });
  const r = await host.navigate('r', `${SA}/`);
  assert.equal(r.ok, false, JSON.stringify(r).slice(0, 300));
  assert.equal(r.bound, 'redirects');
  assert.match(r.refused, new RegExp(`moved you across hosts ${BROWSE_LIMITS.maxReopens + 1} times`));
  assert.equal(site.launches.length, BROWSE_LIMITS.maxReopens + 1, 'the loop reopened more than the bound');
  assert.equal(host.counters('r').loads, BROWSE_LIMITS.maxReopens + 1);
  assert.equal(slots.heldSlots().length, 0, 'a place is still held after the loop stopped');
  assert.equal(JSON.stringify(r).includes('LOOP-TEXT'), false);
});
