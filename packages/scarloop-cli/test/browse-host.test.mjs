// Test T3a: the browse host core.
//
//   rows with a real headless Chromium (fixture pages on https://fixture.scarloop.test, no network, no model, no window):
//     arrival (I6): 2xx, settled, a new document, the asked full address; 404, 500, null status, a page that keeps changing,
//     a script redirect after domcontentloaded, the 1 s render (skeleton, then data), a 204 (C7), a credential in the address (C9)
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSE_FIXTURE_PAGES, LINK_TOKEN } from '../../../infrastructure/browser-runner/fixtures/browse-pages.mjs';
import { createScreenSlots } from '../src/screen-slots.mjs';
import { BROWSE_LIMITS, BROWSE_TOKEN_ALLOWANCE, HIDDEN_ADDRESS, WORDS, browseHalf, createBrowseHost, hostsFor } from '../src/browse-host.mjs';

process.env.NODE_ENV = 'test';
const root = new URL('..', import.meta.url).pathname;
const CHROMIUM = '/opt/homebrew/bin/chromium';
process.env.SCARLOOP_CHROMIUM = CHROMIUM;
const FIXTURE = 'https://fixture.scarloop.test';
const SOURCE = readFileSync(new URL('../src/browse-host.mjs', import.meta.url), 'utf8');
// The declared reply budget is derived by the library's function, not typed (D16).
const runtime = await import('../dist/runtime.mjs');
const REPLY_BUDGET = runtime.contextResultBudgetChars(BROWSE_TOKEN_ALLOWANCE);
const html = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

/** Pages of this test (the shared fixture file is the runner's and stays as W1a left it). */
const MINE = {
  '/not-found': { response: { status: 404, contentType: 'text/html; charset=utf-8', body: html('Gone', '<h1>Gone</h1><p>No such page</p>') } },
  '/broken': { response: { status: 500, contentType: 'text/html; charset=utf-8', body: html('Broken', '<h1>Broken</h1><p>Server fault</p>') } },
  '/no-content': { response: { status: 204, contentType: 'text/plain', body: '' } },
  // keeps changing: a counter that moves every 100 ms, never two equal reads
  '/ticker': html('Ticker', '<p id="t">0</p><script>let n = 0; setInterval(() => { n += 1; document.getElementById("t").textContent = String(n); }, 100);</script>'),
  // a script redirect after domcontentloaded
  '/moved': html('Moved', '<p>moving</p><script>setTimeout(() => { location.href = "/docs/a"; }, 400);</script>'),
  // a redirect to another site (the screen's route layer refuses it)
  '/off-site': { redirect: 'https://other.example/x' },
  // a credential-shaped path segment (C9) and a link to one
  [`/reset/${LINK_TOKEN}`]: html('Reset', `<h1>Reset</h1><a href="/reset?token=${LINK_TOKEN}">Use link</a><a href="/docs/a">Plain link</a>`),
  '/long-title': html('L'.repeat(5_000), '<h1>Long</h1>'),
  '/with-query': html('With query', '<h1>With query</h1><a href="/docs/a?secretvalue=1">Next</a>'),
};

const parents = [];
const freshDir = (p) => { const d = mkdtempSync(join(tmpdir(), p)); parents.push(d); return d; };
process.on('exit', () => { for (const d of parents) rmSync(d, { recursive: true, force: true }); });

test('T3a.0 the browser parts exist: Chromium, playwright-core and the built runner and host bundle', () => {
  assert.ok(existsSync(CHROMIUM), `no Chromium at ${CHROMIUM}`);
  assert.ok(existsSync(join(root, 'node_modules/playwright-core/package.json')), 'playwright-core is missing (npm run build links it)');
  assert.ok(existsSync(join(root, 'dist/browser-runner.mjs')), 'dist/browser-runner.mjs is missing (npm run build)');
  assert.ok(existsSync(join(root, 'dist/browser-host.mjs')), 'dist/browser-host.mjs is missing (npm run build)');
});

// ------------------------------------------------------------------ the real screen

/** A host over a real pool and real headless screens serving the fixture pages; closed and cleaned in `finally`. */
async function withRealHost(body, { limits, pool } = {}) {
  const { launchLocalBrowser } = await import('../src/browser-local.mjs');
  const parentDir = freshDir('qv-bh-');
  const slots = pool ?? createScreenSlots({ dir: join(freshDir('qv-bh-slots-'), 'screens'), exitHook: false });
  const launches = [];
  const launched = [];
  const launch = async (opts) => {
    launches.push(opts);
    const screen = await launchLocalBrowser({ ...opts, fixtures: { ...BROWSE_FIXTURE_PAGES, ...MINE }, parentDir });
    launched.push(screen);
    return screen;
  };
  const host = createBrowseHost({ slots, launch, ...(limits ? { limits } : {}) });
  try {
    await body({ host, slots, launches, launched });
  } finally {
    await host.closeAll().catch(() => undefined);
    slots.releaseAll();
  }
}

test('T3a.1 I6 arrival: a 2xx, settled page on a new document at the asked address is `arrived`, read back from the screen, with its text and links', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/docs/a`);
    assert.equal(r.ok, true);
    assert.equal(r.arrived, true, JSON.stringify(r.words));
    assert.equal(r.status, 200);
    assert.equal(r.settled, true);
    assert.deepEqual(r.words, [WORDS.arrived]);
    assert.equal(r.readBack.sameOrigin, true);
    assert.equal(r.readBack.newDocument, true);
    assert.equal(r.readBack.redirected, false);
    assert.equal(r.url, `${FIXTURE}/docs/a`);
    assert.match(r.text, /Doc A/);
    assert.ok(r.links.some((l) => l.name === 'Back' && l.address === `${FIXTURE}/links`), 'the link back is listed with its path');
    // a read of the same screen gives the same page and the counters moved
    const again = await host.read('run-1');
    assert.equal(again.ok, true);
    assert.equal(again.settled, true);
    assert.match(again.text, /Doc A/);
    assert.deepEqual(host.counters('run-1'), { calls: 2, loads: 1, ms: host.counters('run-1').ms, chars: host.counters('run-1').chars, hosts: 1, screenOpen: true, host: 'fixture.scarloop.test' });
  });
});

test('T3a.2 I6 a 404 is not `arrived`: the site answered 404, the page text is still returned', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/not-found`);
    assert.equal(r.ok, true);
    assert.equal(r.status, 404);
    assert.equal(r.arrived, false);
    assert.ok(r.words.includes(WORDS.answered(404)), JSON.stringify(r.words));
    assert.equal(r.words.includes(WORDS.arrived), false);
    assert.match(r.text, /No such page/);
  });
});

test('T3a.3 I6 a 500 is not `arrived`: the site answered 500', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/broken`);
    assert.equal(r.status, 500);
    assert.equal(r.arrived, false);
    assert.ok(r.words.includes(WORDS.answered(500)), JSON.stringify(r.words));
    assert.match(r.text, /Server fault/);
  });
});

test('T3a.4 I6 a null status (a same-document navigation) is not `arrived`: the site sent no new page', async () => {
  await withRealHost(async ({ host }) => {
    const first = await host.navigate('run-1', `${FIXTURE}/docs/a`);
    assert.equal(first.arrived, true);
    const r = await host.navigate('run-1', `${FIXTURE}/docs/a#part`);
    assert.equal(r.ok, true);
    assert.equal(r.status, null);
    assert.equal(r.arrived, false);
    assert.equal(r.readBack.newDocument, false);
    assert.ok(r.words.includes(WORDS.noNewPage), JSON.stringify(r.words));
  });
});

test('T3a.5 I6 a page that keeps changing is returned unsettled after 8 reads, never `arrived`', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/ticker`);
    assert.equal(r.ok, true);
    assert.equal(r.settled, false);
    assert.equal(r.arrived, false);
    assert.equal(r.readsToSettle, BROWSE_LIMITS.settleMaxReads);
    assert.ok(r.words.includes(WORDS.notSettled), JSON.stringify(r.words));
    assert.equal(r.status, 200, 'the status was good: only the settling failed');
  });
});

test('T3a.6 I6 a script redirect after domcontentloaded is not `arrived`: redirected within the site, with the landed path', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/moved`);
    assert.equal(r.ok, true);
    assert.equal(r.arrived, false, 'the page the model asked for is not the one it is on');
    assert.equal(r.readBack.redirected, true);
    assert.ok(r.words.includes(WORDS.redirected('/docs/a')), JSON.stringify(r.words));
    assert.equal(r.url, `${FIXTURE}/docs/a`, 'the reply says where the screen really is');
    assert.match(r.text, /Doc A/);
  });
});

test('T3a.7 I6 the 1 s render: a skeleton whose data lands after a second is read only once it has landed (no main-frame request in flight, quiet for 500 ms)', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/skeleton`);
    assert.equal(r.ok, true);
    assert.equal(r.settled, true, JSON.stringify(r.words));
    assert.equal(r.arrived, true, JSON.stringify(r.words));
    assert.match(r.text, /the data landed/);
    assert.equal(/Loading/.test(r.text), false, 'the skeleton was returned');
    assert.ok(r.readsToSettle > 3, `settled in ${r.readsToSettle} reads: the skeleton was taken for the page`);
  });
});

test('T3a.8 C7 a 204 (Chromium aborts the navigation): the site sent no new page, never `arrived`; the screen stays usable', async () => {
  await withRealHost(async ({ host }) => {
    const ok = await host.navigate('run-1', `${FIXTURE}/docs/a`);
    assert.equal(ok.arrived, true);
    const r = await host.navigate('run-1', `${FIXTURE}/no-content`);
    assert.equal(r.ok, true);
    assert.equal(r.arrived, false);
    assert.ok(r.words.includes(WORDS.noNewPage), JSON.stringify(r.words));
    assert.equal(r.words.includes(WORDS.notLoaded), false, 'an abort is not a failure to load: the site chose to send nothing');
    const after = await host.read('run-1');
    assert.match(after.text, /Doc A/, 'the previous page is still the one read');
  });
});

test('T3a.9 C9 a credential-shaped address never reaches the model: the landed address and a link address are hidden, query values never shown', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/reset/${LINK_TOKEN}`);
    assert.equal(r.ok, true);
    assert.equal(r.arrived, true, JSON.stringify(r.words));
    assert.ok(r.url.includes(HIDDEN_ADDRESS), r.url);
    assert.equal(JSON.stringify(r).includes(LINK_TOKEN), false, 'the credential is in the reply');
    const hiddenLink = r.links.find((l) => l.name === 'Use link');
    assert.equal(hiddenLink.address, HIDDEN_ADDRESS);
    assert.ok(hiddenLink.ref, 'a hidden link keeps its ref (it can still be followed)');
    assert.equal(r.links.find((l) => l.name === 'Plain link').address, `${FIXTURE}/docs/a`);
    // names only for a query: the value is never in the reply
    const q = await host.navigate('run-2', `${FIXTURE}/with-query`);
    const next = q.links.find((l) => l.name === 'Next');
    assert.equal(next.address, `${FIXTURE}/docs/a?secretvalue`);
    assert.equal(JSON.stringify(q).includes('secretvalue=1'), false);
  });
});

test('T3a.10 I6 a redirect to another site loads nothing of it: not `arrived`, and the screen never read that site', async () => {
  await withRealHost(async ({ host }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/off-site`);
    assert.equal(r.arrived, false);
    assert.equal(JSON.stringify(r).includes('other.example'), false, 'a page of another site reached the model');
  });
});

test('T3a.11 D1, D2 the screen is launched through the pool for exactly hostsFor(host), headless and for browse; act on it is refused before the runner (I1 at the host)', async () => {
  const slots = createScreenSlots({ dir: join(freshDir('qv-bh-slots-'), 'screens'), exitHook: false });
  await withRealHost(async ({ host, launches, launched }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/press`);
    assert.equal(r.arrived, true, JSON.stringify(r.words));
    assert.equal(launches.length, 1);
    const l = launches[0];
    assert.deepEqual(l.hosts, hostsFor('fixture.scarloop.test'));
    assert.equal(l.purpose, 'browse');
    assert.equal(l.headless, undefined, 'the host never asks for a window');
    assert.deepEqual(slots.heldSlots(), [l.slot], 'the screen holds the place the pool gave');
    // a press through the real adapter of the screen the host launched: refused before the runner, page unchanged
    const screen = launched[0];
    const { browserRules } = await import('../src/browser-local.mjs');
    const rules = await browserRules();
    const cap = await screen.adapter.capture('browser');
    const snapshot = rules.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root, windowRedacted: cap.windowRedacted });
    const el = snapshot.elements.find((e) => e.role === 'button');
    assert.ok(el, 'no button on the press page');
    const verdict = rules.evaluateGate({
      snapshot, policy: undefined, autonomy: { level: 3, caps: { maxActionsPerHour: 1_000 } },
      action: { verb: 'click', ref: el.ref, perceivedRole: el.role, perceivedName: el.name, reversibility: 'reversible' },
    });
    assert.equal(verdict.allowed, true, verdict.reason);
    await assert.rejects(
      screen.adapter.perform({ verb: 'click', target: { role: el.role, name: el.name, path: el.path }, receipt: verdict.receipt }),
      (e) => e.code === 'BAD_REQUEST' && /browse screen reads and navigates only/.test(e.message),
    );
    const after = await host.read('run-1');
    assert.match(after.text, /not pressed/, 'a press reached the page');
  }, { pool: slots });
});

// ------------------------------------------------------------------ the fake screen (fast rows)

/** A screen with no browser: counts what the host asks of it, and how many asks overlap. */
function fakeScreen({ text = 'hello', status = 200, big = 0, title = 'Fake' } = {}) {
  const st = { doc: 1, url: 'about:blank', closed: 0, concurrent: 0, maxConcurrent: 0, loads: [], reads: 0 };
  const enter = async (fn) => {
    st.concurrent += 1; st.maxConcurrent = Math.max(st.maxConcurrent, st.concurrent);
    await new Promise((r) => setImmediate(r));
    try { return await fn(); } finally { st.concurrent -= 1; }
  };
  const adapter = {
    capture: () => enter(async () => {
      st.reads += 1;
      const kids = [{ role: 'heading', name: text }];
      if (big > 0) for (let i = 0; i < big; i += 1) kids.push({ role: 'text', name: `row ${i} ${'x'.repeat(40)}` });
      return { window: title, root: { role: 'document', name: 'Fake', children: kids }, windowRedacted: undefined };
    }),
    get page() { return { origin: 'https://fake.example', url: st.url, documentId: `d${st.doc}` }; },
    get readState() { return { inFlight: 0, quietMs: 1_000, truncated: false }; },
    performAt: () => (a) => enter(async () => { st.doc += 1; st.url = a.payload; st.loads.push(a.payload); return { url: a.payload, status }; }),
  };
  const launched = { adapter, close: async () => { st.closed += 1; }, frames: () => [], viewer: { frame: () => { throw new Error('the host reached for the person\'s half'); } }, pid: 1, info: () => { throw new Error('info'); } };
  return { st, launched };
}
const fakeRules = {
  buildSnapshot: () => ({ elements: [{ role: 'addressbar', ref: 'e1', name: 'Address', path: [] }] }),
  evaluateGate: () => ({ allowed: true, receipt: {} }),
  nameRedactionReason: () => null,
  detectHandoff: () => null,
  detectHandoffScreen: () => null,
};
/** A host over a real file pool and fake screens. `opts.screen` builds each screen. */
function fakeHost({ limits, screen = () => fakeScreen(), now, setTimer, clearTimer, slots } = {}) {
  const pool = slots ?? createScreenSlots({ dir: join(freshDir('qv-bh-slots-'), 'screens'), exitHook: false });
  const screens = [];
  const launches = [];
  const launch = async (opts) => { launches.push(opts); const s = screen(); screens.push(s); return s.launched; };
  const host = createBrowseHost({
    slots: pool, launch, rules: fakeRules, sleep: async () => undefined,
    ...(limits ? { limits } : {}), ...(now ? { now } : {}), ...(setTimer ? { setTimer, clearTimer } : {}),
  });
  return { host, pool, screens, launches };
}

test('T3a.12 D5 hostsFor: the exact host plus *.<registrable domain>, the exact host alone for an exact-only site', () => {
  assert.deepEqual(hostsFor('docs.python.org'), ['docs.python.org', '*.python.org']);
  assert.deepEqual(hostsFor('WWW.PostgreSQL.org'), ['www.postgresql.org', '*.postgresql.org']);
  assert.deepEqual(hostsFor('github.io'), ['github.io'], 'a public suffix owns only itself');
  assert.deepEqual(hostsFor('localhost'), ['localhost']);
  assert.deepEqual(hostsFor('10.1.2.3'), ['10.1.2.3']);
});

test('T3a.13 I4 browseHalf keeps exactly { adapter, close, frames, observe }, frozen; the host source never names the person\'s half; a launch result\'s extras are dropped', async () => {
  const { launched } = fakeScreen();
  const half = browseHalf({ ...launched, observe: async () => ({}) });
  assert.deepEqual(Object.keys(half).sort(), ['adapter', 'close', 'frames', 'observe']);
  assert.equal(Object.isFrozen(half), true);
  assert.equal('viewer' in half, false);
  assert.equal(/viewer/i.test(SOURCE), false, 'browse-host.mjs names the person\'s half of a screen');
  assert.throws(() => browseHalf({}), TypeError);
  // the host's per-run state never holds the person's half either
  const { host, screens } = fakeHost();
  await host.navigate('r', 'https://fake.example/a');
  assert.equal(screens.length, 1);
});

test('T3a.14 D6 a screen is started only on a place from the pool: held while open, the pool\'s slot is the launch\'s, given back at run end', async () => {
  const { host, pool, launches } = fakeHost();
  assert.deepEqual(pool.heldSlots(), []);
  const r = await host.navigate('r', 'https://fake.example/a');
  assert.equal(r.ok, true);
  assert.deepEqual(pool.heldSlots(), [launches[0].slot]);
  assert.equal(launches[0].purpose, 'browse');
  assert.equal(pool.list().find((x) => x.slot === launches[0].slot).purpose, 'browse');
  await host.endRun('r');
  assert.deepEqual(pool.heldSlots(), [], 'the place was not given back at run end');
  assert.equal(host.counters('r'), null);
});

test('T3a.15 D6 no place is free: the call waits its bound, then refuses with "the browser is busy" and starts nothing; a freed place is used', async () => {
  const pool = createScreenSlots({ dir: join(freshDir('qv-bh-slots-'), 'screens'), exitHook: false });
  const a = pool.tryTake({ purpose: 'signup' });
  const b = pool.tryTake({ purpose: 'signup' });
  assert.ok(a && b);
  const { host, launches } = fakeHost({ slots: pool, limits: { slotWaitMs: 150 } });
  const t0 = Date.now();
  const r = await host.navigate('r', 'https://fake.example/a');
  assert.equal(r.ok, false);
  assert.equal(r.bound, 'screens');
  assert.match(r.refused, /the browser is busy/);
  assert.ok(Date.now() - t0 >= 140, 'it did not wait for a place');
  assert.equal(launches.length, 0);
  a.release();
  const ok = await host.navigate('r', 'https://fake.example/a');
  assert.equal(ok.ok, true);
  assert.equal(launches.length, 1);
  await host.closeAll();
  b.release();
});

test('T3a.16 D5 one screen per run per host: a load on the same host reuses the screen; another host closes it, gives the place back and opens one for that host', async () => {
  const { host, pool, launches, screens } = fakeHost();
  await host.navigate('r', 'https://a.example/1');
  await host.navigate('r', 'https://a.example/2');
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].hosts, hostsFor('a.example'));
  await host.navigate('r', 'https://b.example/1');
  assert.equal(launches.length, 2);
  assert.deepEqual(launches[1].hosts, hostsFor('b.example'));
  assert.equal(screens[0].st.closed, 1, 'the first screen was not closed');
  assert.equal(pool.heldSlots().length, 1, 'two places are held for one run');
  await host.closeAll();
  assert.equal(pool.heldSlots().length, 0);
});

test('T3a.17 a launch that fails gives the place back and says why', async () => {
  const pool = createScreenSlots({ dir: join(freshDir('qv-bh-slots-'), 'screens'), exitHook: false });
  const host = createBrowseHost({ slots: pool, launch: async () => { const e = new Error('no'); e.code = 'NOT_INSTALLED'; throw e; }, rules: fakeRules, sleep: async () => undefined });
  const r = await host.navigate('r', 'https://a.example/1');
  assert.equal(r.ok, false);
  assert.match(r.refused, /NOT_INSTALLED/);
  assert.deepEqual(pool.heldSlots(), []);
});

test('T3a.18 I7 the 41st call is refused, naming the bound; the 40th is served', async () => {
  const { host } = fakeHost();
  await host.navigate('r', 'https://a.example/1');
  for (let i = 0; i < 39; i += 1) assert.equal((await host.read('r')).ok, true, `call ${i + 2}`);
  assert.equal(host.counters('r').calls, 40);
  const r = await host.read('r');
  assert.equal(r.ok, false);
  assert.equal(r.bound, 'calls');
  assert.match(r.refused, /40 browse calls/);
  assert.equal(host.counters('r').calls, 40, 'a refused call was counted');
});

test('T3a.19 I7 the 21st load is refused, naming the bound, and loads nothing; the 20th is served', async () => {
  const { host, screens } = fakeHost();
  for (let i = 1; i <= 20; i += 1) assert.equal((await host.navigate('r', `https://a.example/${i}`)).ok, true, `load ${i}`);
  assert.equal(host.counters('r').loads, 20);
  const r = await host.navigate('r', 'https://a.example/21');
  assert.equal(r.ok, false);
  assert.equal(r.bound, 'loads');
  assert.match(r.refused, /20 pages/);
  assert.equal(screens[0].st.loads.length, 20, 'the 21st load reached the screen');
});

test('T3a.20 I7 the 5th host is refused and a 4th run host is served; a host already used is still reachable', async () => {
  const { host, launches } = fakeHost();
  for (const h of ['a', 'b', 'c', 'd']) assert.equal((await host.navigate('r', `https://${h}.example/1`)).ok, true, h);
  const r = await host.navigate('r', 'https://e.example/1');
  assert.equal(r.ok, false);
  assert.equal(r.bound, 'hosts');
  assert.match(r.refused, /4 different sites/);
  assert.equal(launches.length, 4, 'a screen was opened for the 5th host');
  assert.equal(host.counters('r').hosts, 4);
  assert.equal((await host.navigate('r', 'https://a.example/2')).ok, true, 'a host already used was refused');
  assert.equal(host.counters('r').hosts, 4);
});

test('T3a.21 I7 a reply over the declared budget is cut with a note naming the bound; a page longer than the text cap is cut too', async () => {
  const { host } = fakeHost({ screen: () => fakeScreen({ big: 3_000 }) });
  const r = await host.navigate('r', 'https://a.example/1');
  assert.equal(r.ok, true);
  assert.ok(JSON.stringify(r).length <= REPLY_BUDGET, `reply is ${JSON.stringify(r).length} characters`);
  assert.equal(r.cut, 'page text cut to 16000 characters');
  // a smaller declared budget: the reply is trimmed to it and says so
  const small = fakeHost({ screen: () => fakeScreen({ big: 3_000 }), limits: { replyBudgetChars: 5_000 } });
  const s = await small.host.navigate('r', 'https://a.example/1');
  assert.ok(JSON.stringify(s).length <= 5_000, `reply is ${JSON.stringify(s).length} characters`);
  assert.match(s.cut, /reply cut to fit 5000 characters/);
});

test('T3a.22 I7 at most 150 links are listed, with a note; at most 400,000 characters are returned in a run: the next call is refused', async () => {
  const links = Array.from({ length: 400 }, (_, i) => ({ role: 'link', name: `l${i}`, attrs: { href: `https://a.example/p/${i}` } }));
  const screen = () => {
    const s = fakeScreen();
    s.launched.adapter.capture = async () => ({ window: 'Fake', root: { role: 'document', name: 'Fake', children: links }, windowRedacted: undefined });
    return s;
  };
  const { host } = fakeHost({ screen, limits: { maxReturnedChars: 20_000, replyBudgetChars: 8_000 } });
  const r = await host.navigate('r', 'https://a.example/1');
  assert.equal(r.links.length <= 150, true);
  assert.match(r.cut, /links cut to 150/);
  assert.ok(JSON.stringify(r).length <= 8_000);
  let last = r;
  for (let i = 0; i < 6 && last.ok; i += 1) last = await host.read('r');
  assert.equal(last.ok, false, 'a run kept being sent pages past its total');
  assert.equal(last.bound, 'chars');
  assert.match(last.refused, /20000 characters/);
});

test('T3a.23 I7 a run that has used its browse minutes is refused (monotonic time, summed over calls)', async () => {
  let t = 0;
  const { host } = fakeHost({ now: () => { t += 4 * 60_000; return t; }, limits: { maxBrowseMs: 10 * 60_000 } });
  assert.equal((await host.navigate('r', 'https://a.example/1')).ok, true); // 4 min
  assert.equal((await host.read('r')).ok, true); // 8 min
  assert.equal((await host.read('r')).ok, true); // 12 min
  const r = await host.read('r');
  assert.equal(r.ok, false);
  assert.equal(r.bound, 'time');
  assert.match(r.refused, /10 minutes/);
});

test('T3a.24 I7 the declared bounds are the design\'s numbers', () => {
  assert.equal(BROWSE_LIMITS.maxCalls, 40);
  assert.equal(BROWSE_LIMITS.maxLoads, 20);
  assert.equal(BROWSE_LIMITS.maxHosts, 4);
  assert.equal(BROWSE_LIMITS.maxBrowseMs, 600_000);
  assert.equal(BROWSE_LIMITS.maxReturnedChars, 400_000);
  assert.equal(REPLY_BUDGET, 24_256);
  assert.equal(BROWSE_LIMITS.textChars, 16_000);
  assert.equal(BROWSE_LIMITS.maxLinks, 150);
  assert.equal(BROWSE_LIMITS.slotWaitMs, 60_000);
  assert.equal(BROWSE_LIMITS.settleMaxReads, 8);
  assert.equal(BROWSE_LIMITS.settleGapMs, 300);
  assert.equal(BROWSE_LIMITS.settleQuietMs, 500);
  assert.equal(BROWSE_LIMITS.idleCloseMs, 300_000);
});

test('T3a.25 D16 an address that is not https, or has a user name, is refused with nothing loaded', async () => {
  const { host, launches } = fakeHost();
  for (const bad of ['http://a.example/1', 'https://user:pw@a.example/1', 'javascript:alert(1)', 'not a url']) {
    const r = await host.navigate('r', bad);
    assert.equal(r.ok, false, bad);
    assert.equal(r.bound, 'address', bad);
  }
  assert.equal(launches.length, 0);
});

test('T3a.26 D16 one browse call at a time per run: three calls started together never overlap on the screen; two runs do not wait for each other', async () => {
  const { host, screens } = fakeHost();
  await host.navigate('r', 'https://a.example/1');
  await Promise.all([host.read('r'), host.read('r'), host.read('r')]);
  assert.equal(screens[0].st.maxConcurrent, 1, 'two asks overlapped on one screen');
  await host.endRun('r');
  const res = await Promise.all([host.navigate('x', 'https://a.example/1'), host.navigate('y', 'https://b.example/1')]);
  assert.ok(res.every((x) => x.ok));
});

test('T3a.27 D6 a screen idle for 5 minutes is closed and its place given back; the next call there says nothing is open, and a navigation opens a fresh one', async () => {
  const timers = [];
  const setTimer = (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; };
  const clearTimer = (t) => { t.cleared = true; };
  const { host, pool, screens } = fakeHost({ setTimer, clearTimer });
  await host.navigate('r', 'https://a.example/1');
  const live = timers.filter((t) => !t.cleared);
  assert.equal(live.length, 1);
  assert.equal(live[0].ms, 300_000);
  live[0].cleared = true;
  live[0].fn();
  await new Promise((r) => setImmediate(r));
  await host.read('x').catch(() => undefined);
  assert.equal(screens[0].st.closed, 1, 'the idle screen was not closed');
  assert.deepEqual(pool.heldSlots(), []);
  const nothing = await host.read('r');
  assert.equal(nothing.ok, false);
  assert.equal(nothing.bound, 'nothing_open');
  assert.equal((await host.navigate('r', 'https://a.example/2')).ok, true);
  assert.equal(screens.length, 2);
  // each call re-arms the timer: the earlier one was cleared
  assert.equal(timers.filter((t) => !t.cleared).length, 1);
  await host.closeAll();
});

test('T3a.28 D3 gate: a load the gate does not allow is refused and never reaches the screen', async () => {
  const pool = createScreenSlots({ dir: join(freshDir('qv-bh-slots-'), 'screens'), exitHook: false });
  const s = fakeScreen();
  const host = createBrowseHost({
    slots: pool, launch: async () => s.launched, sleep: async () => undefined,
    rules: { ...fakeRules, evaluateGate: () => ({ allowed: false, code: 'no_way' }) },
  });
  const r = await host.navigate('r', 'https://a.example/1');
  assert.equal(r.ok, false);
  assert.match(r.refused, /not allowed \(no_way\)/);
  assert.equal(s.st.loads.length, 0, 'a load the gate refused reached the screen');
  await host.closeAll();
});

// ------------------------------------------------------------------ review round 1

const HUGE_TITLE = 'T'.repeat(500_000);

test('T3a.29 R1 a huge page title is clipped to 200 characters with a marker, in the title and the read-back, and the reply stays within its budget', async () => {
  const { host } = fakeHost({ screen: () => fakeScreen({ title: HUGE_TITLE }) });
  const r = await host.navigate('r', 'https://a.example/1');
  assert.equal(r.ok, true);
  assert.ok(r.title.length <= 200, `title is ${r.title.length} characters`);
  assert.ok(r.readBack.title.length <= 200, `readBack.title is ${r.readBack.title.length} characters`);
  assert.match(r.title, /\.\.\.$/);
  assert.match(r.readBack.title, /\.\.\.$/);
  assert.ok(JSON.stringify(r).length <= REPLY_BUDGET, `reply is ${JSON.stringify(r).length} characters`);
  const again = await host.read('r');
  assert.ok(again.title.length <= 200 && JSON.stringify(again).length <= REPLY_BUDGET);
});

test('T3a.30 R1 the run counter counts the title the model was sent: it equals the length of the reply', async () => {
  const { host } = fakeHost({ screen: () => fakeScreen({ title: HUGE_TITLE }) });
  const r = await host.navigate('r', 'https://a.example/1');
  assert.equal(r.ok, true);
  assert.equal(host.counters('r').chars, JSON.stringify(r).length);
  assert.ok(host.counters('r').chars < 30_000, `the run was charged ${host.counters('r').chars}`);
});

test('T3a.31 R1 a launch result browseHalf cannot take: the screen is closed and the place is free afterwards', async () => {
  const pool = createScreenSlots({ dir: join(freshDir('qv-bh-slots-'), 'screens'), exitHook: false });
  let closed = 0;
  const host = createBrowseHost({ slots: pool, launch: async () => ({ close: async () => { closed += 1; } }), rules: fakeRules, sleep: async () => undefined });
  const r = await host.navigate('r', 'https://a.example/1');
  assert.equal(r.ok, false);
  assert.match(r.refused, /the browser could not start/);
  assert.equal(closed, 1, 'the screen was not closed');
  assert.deepEqual(pool.heldSlots(), [], 'the place was not given back');
  assert.equal(host.counters('r').screenOpen, false);
});

test('T3a.32 R1 local and private addresses are refused in words before a place is taken or a browser started', async () => {
  const { host, launches, pool } = fakeHost();
  for (const bad of ['https://localhost/', 'https://LOCALHOST./x', 'https://127.0.0.1/', 'https://10.1.2.3/a', 'https://[::1]/', 'https://[fe80::1]/', 'https://2130706433/', 'https://app.localhost/', 'https://localhost.localdomain/']) {
    const r = await host.navigate('r', bad);
    assert.equal(r.ok, false, bad);
    assert.equal(r.bound, 'address', bad);
    assert.match(r.refused, /local or private addresses are not browsed/, bad);
  }
  assert.equal(launches.length, 0, 'a browser was started');
  assert.deepEqual(pool.heldSlots(), [], 'a place was taken');
  assert.equal(host.counters('r').loads, 0);
  // a public name that merely contains "localhost" is still browsed
  assert.equal((await host.navigate('r', 'https://localhost-news.example/')).ok, true);
});

test('T3a.33 R1 the runner clips the title at its source: a 5,000-character title arrives as at most 200 characters', async () => {
  await withRealHost(async ({ host, launched }) => {
    const r = await host.navigate('run-1', `${FIXTURE}/long-title`);
    assert.equal(r.ok, true);
    const cap = await launched[0].adapter.capture('browser');
    assert.ok(typeof cap.window === 'string' && cap.window.length <= 200, `the runner gave ${cap.window?.length} characters`);
    assert.ok(r.title.length <= 200);
  });
});
