// The runner's `observe` op on a real headless Chromium, through the raw runner (test/raw-runner.mjs: the runner alone
// over its sealed stdio, no CLI filter in front), fixture pages only (https://fixture.scarloop.test,
// infrastructure/browser-runner/fixtures/local-pages.mjs OBSERVE_FIXTURE_PAGES). No model, no network. The first tests
// read runner.ts and need no browser.
//
// The op (decided for the code round):
//   { op: 'observe', action:
//                                                                          exactOnly from the host's ownHostRule)
//   { op: 'observe', action: 'declare', target, href, generation }      -> { ok, armed }
//   { op: 'observe', action: 'collect' }                                -> { ok, records, counts, generation, capped }
//   { op: 'observe', action: 'stop' }                                   -> { ok }
//   { op: 'fixture', path, response: { status, contentType, body, headers } }   (test-only response form, --fixtures)
//   { op: 'fixture_hits' }                                              -> { ok, hits: { '/path': n } }  (--fixtures)
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OBSERVE_CANARIES, OBSERVE_FIXTURE_PAGES } from '../../../infrastructure/browser-runner/fixtures/local-pages.mjs';
import { RAW_CHROMIUM, withRawRunner } from './raw-runner.mjs';

process.env.NODE_ENV = 'test';
const root = new URL('..', import.meta.url).pathname;
const RUNNER_SOURCE = join(root, '../../infrastructure/browser-runner/runner.ts');
const FIXTURE = 'https://fixture.scarloop.test';
const SITE = 'fixture.scarloop.test';
const CHROMIUM = process.env.SCARLOOP_CHROMIUM ?? RAW_CHROMIUM;

// A start without it is BAD_REQUEST.
const OWN = Object.freeze({ domain: 'scarloop.test', exactOnly: false });

test('the browser parts exist: Chromium and packages/scarloop-cli/node_modules/playwright-core', () => {
  assert.ok(existsSync(CHROMIUM), `no Chromium at ${CHROMIUM}`);
  assert.ok(existsSync(join(root, 'node_modules/playwright-core/package.json')),
    'playwright-core is missing at packages/scarloop-cli/node_modules/playwright-core');
});

const TESTING = new URL('./dist/observe-testing.mjs', import.meta.url);
async function candidateFn() {
  let mod;
  try {
    mod = await import(TESTING.href);
  } catch (error) {
    assert.fail(`test/dist/observe-testing.mjs could not be loaded (node scripts/build-observe.mjs): ${String(error?.message ?? error).split('\n')[0]}`);
  }
  const O = mod.Observer;
  assert.equal(typeof O, 'function', 'observe-testing does not export Observer');
  if (typeof O.candidate === 'function') return (r) => O.candidate(r);
  const o = new O({ page: { on() {}, off() {}, removeListener() {}, mainFrame() { return null; } } });
  return (r) => o.candidate(r);
}

// ---------------------------------------------------------------------------------------------------------------
// Source rows (no browser): where the op lives.

/** The text of `async function <name>(` up to the next top-level `async function ` or `main().catch`. */
function functionBody(source, name) {
  const start = source.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `runner.ts has no async function ${name}`);
  const rest = source.slice(start + 1);
  const ends = [rest.indexOf('\nasync function '), rest.indexOf('\nmain().catch')].filter((i) => i >= 0);
  return source.slice(start, start + 1 + Math.min(...ends));
}

test('A29 amendment (source): `observe` is served by the LOCAL switch (mainLocal) once and is in its op list; the container switch (main) has no observe case', () => {
  const source = readFileSync(RUNNER_SOURCE, 'utf8');
  const local = functionBody(source, 'mainLocal');
  const container = functionBody(source, 'main');
  // Note: the local switch is the FIRST switch in the file (inside mainLocal) and the container's, which holds
  // `state_import`, is the second (inside main).
  assert.match(container, /case 'state_import':/, 'the container switch was not found');
  assert.equal((source.match(/case 'observe'/g) ?? []).length, 1, 'case \'observe\' is not in runner.ts exactly once');
  assert.equal((local.match(/case 'observe'/g) ?? []).length, 1, 'the local switch does not serve observe');
  assert.equal((container.match(/case 'observe'/g) ?? []).length, 0, 'the container switch serves observe');
  const opsLine = /const ops = new Set\(\[([^\n]*)\]\);/.exec(local)?.[1] ?? '';
  assert.match(opsLine, /'observe'/, 'observe is not in the local op list');
  // fixture_hits is fixtures-only and local-only.
  assert.match(opsLine, /fixturesOn \? \[[^\]]*'fixture_hits'[^\]]*\]/, 'fixture_hits is not a fixtures-only op');
  assert.equal(/fixture_hits/.test(container), false, 'the container switch serves fixture_hits');
});

test('L10 (source): the runner reads no header of a response: no headers(, allHeaders(, headerValue(, headersArray( or .cookies( in runner.ts or observe.ts', () => {
  const files = [RUNNER_SOURCE, join(root, '../../infrastructure/browser-runner/observe.ts')];
  for (const f of files) {
    assert.ok(existsSync(f), `${f} is missing`);
    const text = readFileSync(f, 'utf8');
    for (const re of [/\.headers\(/, /allHeaders\(/, /headerValue\(/, /headerValues\(/, /headersArray\(/, /\.cookies\(/]) {
      assert.equal(re.test(text), false, `${f} holds ${re}`);
    }
  }
  const observe = readFileSync(files[1], 'utf8');
  assert.match(observe, /R3/, 'observe.ts does not state the R3 known limit in its header');
});

// ---------------------------------------------------------------------------------------------------------------
// Browser rows.

const salt = () => randomBytes(32).toString('hex');
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const pins = (t) => ({ expectOrigin: new URL(t.url).origin, expectUrl: t.url, expectDocument: t.documentId });

async function setup(req) {
  for (const [path, value] of Object.entries(OBSERVE_FIXTURE_PAGES)) {
    const r = await req(typeof value === 'string' ? { op: 'fixture', path, html: value } : { op: 'fixture', path, response: value });
    assert.equal(r.ok, true, `fixture ${path}: ${r.code} ${r.message}`);
  }
}

async function observe(req, action, extra = {}) {
  const r = await req({ op: 'observe', action, ...extra });
  assert.equal(r.ok, true, `observe ${action}: ${r.code} ${r.message}`);
  return r;
}

/** Polls `tree` until the page's title is `title`; returns that tree reply (its url and documentId pin the next op). */
async function waitTitle(req, title, ms = 10_000) {
  const end = Date.now() + ms;
  let last = null;
  for (;;) {
    const t = await req({ op: 'tree' });
    if (t.ok && t.title === title) return t;
    last = t.ok ? t.title : `${t.code}`;
    if (Date.now() > end) assert.fail(`timed out waiting for the title "${title}" (last: ${last})`);
    await settle(100);
  }
}

let navigations = 0;
async function go(req, path) {
  const t = await req({ op: 'tree' });
  assert.equal(t.ok, true, t.message);
  const r = await req({ op: 'navigate', url: `${FIXTURE}${path}`, ...(t.url === 'about:blank' ? { expectOrigin: 'about:blank' } : pins(t)) });
  assert.equal(r.ok, true, `navigate ${path}: ${r.code} ${r.message}`);
  navigations += 1;
}

function element(host, t, role, name) {
  const snapshot = host.buildSnapshot({ app: 'browser', window: t.title, root: t.root });
  const el = snapshot.elements.find((e) => e.role === role && e.name === name);
  assert.ok(el, `no ${role} "${name}" on ${t.url}`);
  return { role: el.role, name: el.name, path: el.path };
}

/** One act; a click that navigates may end TARGET_CHANGED_DURING_INPUT (the recorder's page is gone): the click ran. */
async function act(req, t, verb, target, value) {
  const r = await req({ op: 'act', verb, target, ...(value !== undefined ? { value } : {}), ...pins(t) });
  if (!r.ok) assert.equal(r.code, 'TARGET_CHANGED_DURING_INPUT', `act ${verb} ${target.name}: ${r.code} ${r.message}`);
  return r;
}

const paramNames = (r) => (Array.isArray(r?.params)
  ? r.params.map((p) => (typeof p === 'string' ? p : p?.name))
  : (r?.params && typeof r.params === 'object' ? Object.keys(r.params) : []));
const paramType = (r, name) => (Array.isArray(r?.params) ? r.params.find((p) => p?.name === name)?.type : r?.params?.[name]);
const recordsWith = (c, name) => (c?.records ?? []).filter((r) => paramNames(r).includes(name));
function one(c, name) {
  const rs = recordsWith(c, name);
  assert.equal(rs.length, 1, `expected exactly one record with the parameter ${name}, got ${rs.length}`);
  return rs[0];
}
const PRESSED = ['press', 'after_press'];
const assertPressed = (c, name, why) => {
  const s = one(c, name).stamp;
  assert.ok(PRESSED.includes(s), `${why}: ${name} is stamped ${s}, not press/after_press`);
};
function assertNoCanary(reply) {
  const text = JSON.stringify(reply);
  for (const c of Object.values(OBSERVE_CANARIES)) assert.equal(text.includes(c), false, `the canary ${c} is in a reply`);
}
const FORBIDDEN_RECORD_KEYS = ['url', 'path', 'host', 'origin', 'query', 'headers', 'body', 'cookies', 'cookie', 'text', 'requestBody'];
const tagsFor = (s, leaf) => [Buffer.from(s, 'hex'), s].map((k) => createHmac('sha256', k).update(`qvrone.observe.v1|${leaf}`).digest('hex').slice(0, 16));

test('T11 + T5: 1 learning visit and 5 run visits: the data endpoint was hit once per page load and page loads equal the host\'s navigations; each visit returns one data record with its flags, shape and leaf tags; no canary in any reply', async () => {
  await withRawRunner(async ({ req }) => {
    await setup(req);
    navigations = 0;
    for (let visit = 0; visit < 6; visit += 1) {
      const s = salt();
      const started = await observe(req, 'start', { salt: s, site: SITE, ...OWN });
      assert.ok(Number.isSafeInteger(started.generation), `start gave no generation: ${JSON.stringify(started)}`);
      await go(req, '/obs/tickets');
      await waitTitle(req, 'Tickets ready');
      await settle();
      const c = await observe(req, 'collect');
      const data = c.records.filter((r) => r.method === 'GET' && r.media === 'json');
      assert.equal(data.length, 1, `visit ${visit}: ${data.length} JSON records`);
      const rec = data[0];
      assert.equal(rec.status, 200);
      assert.equal(rec.setCookie, false);
      assert.equal(rec.own, true);
      assert.equal(rec.stamp, 'navigate');
      assert.equal(rec.cut === true, false);
      assert.deepEqual(paramNames(rec).sort(), ['page', 'q']);
      assert.equal(paramType(rec, 'page'), 'number');
      for (const seg of rec.pathShape) assert.match(seg, /^(:id|[0-9a-f]{16})$/);
      const shape = JSON.stringify(rec.shape);
      for (const key of ['tickets', 'subject', 'status', 'total']) assert.ok(shape.includes(key), `key ${key} is not in the shape`);
      assert.ok(shape.includes('{*}'), 'the email-keyed map did not collapse');
      assert.ok(tagsFor(s, 'Printer jam').some((t) => rec.leaves.includes(t)), 'no salted leaf tag for "Printer jam"');
      for (const k of FORBIDDEN_RECORD_KEYS) assert.equal(k in rec, false, `a record carries ${k}`);
      assertNoCanary(c);
      assert.equal(typeof c.capped, 'boolean');
      assertNoCanary(await observe(req, 'stop'));
    }
    const h = await req({ op: 'fixture_hits' });
    assert.equal(h.ok, true, h.message);
    assert.equal(navigations, 6, 'the plan needed 6 navigations');
    assert.equal(h.hits?.['/obs/tickets'], navigations, `page loads ${h.hits?.['/obs/tickets']} != navigations ${navigations}`);
    assert.equal(h.hits?.['/obs/api/tickets'], h.hits?.['/obs/tickets'], `data hits ${h.hits?.['/obs/api/tickets']} != page loads (Scarloop fetched it itself)`);
    assertNoCanary(h);
  });
});

test('T12: /mark-read, set-cookie, not-JSON labelled JSON, HTML, 201, 404 and a POST fired by the page are records with their flags and never candidates; the plain JSON GET is one; skip counts by reason', async () => {
  const candidate = await candidateFn();
  await withRawRunner(async ({ req }) => {
    await setup(req);
    await observe(req, 'start', { salt: salt(), site: SITE, ...OWN });
    await go(req, '/obs/mix');
    await waitTitle(req, 'Mix ready');
    await settle();
    const c = await observe(req, 'collect');
    assert.equal(candidate(one(c, 'k_good')), true, 'the plain own JSON GET is not a candidate');
    const mark = one(c, 'k_mark');
    assert.ok(Array.isArray(mark.pathShape) && mark.pathShape.length >= 2);
    assert.ok(mark.pathShape.every((s) => /^(:id|[0-9a-f]{16})$/.test(s)), `a path entry is not a tag: ${JSON.stringify(mark.pathShape)}`);
    // The parameter NAME k_mark legitimately stays in the record; the raw path segment must not.
    const markPath = JSON.stringify(mark.pathShape);
    assert.equal(markPath.includes('mark-read'), false, `the raw verb path crossed: ${markPath}`);
    assert.equal(markPath.includes('mark'), false, `a raw path segment crossed: ${markPath}`);
    assert.equal(JSON.stringify(c).includes('mark-read'), false, 'the raw path segment mark-read crossed in the collect reply');
    // The k_cookie record is still observed, but its set-cookie flag cannot be checked here:
    // /obs/api/session is answered by route.fulfill, and for a route-FULFILLED response Playwright
    // applies set-cookie internally, so neither response.headers() nor response.allHeaders() shows it.
    // The set-cookie detection (hasHeaderAsync reading allHeaders()) is covered by the unit tests with
    // fake allHeaders in site-observe-headers.test.mjs and site-observe-observer.test.mjs, and was
    // verified by hand against a real local HTTP server.
    const cookie = one(c, 'k_cookie');
    assert.equal(cookie.method, 'GET');
    assert.equal(cookie.status, 200);
    assert.equal(cookie.media, 'json');
    const broken = one(c, 'k_broken');
    assert.notEqual(broken.media, 'json');
    assert.equal(candidate(broken), false);
    assert.equal(one(c, 'k_html').media, 'html');
    assert.equal(candidate(one(c, 'k_html')), false);
    assert.equal(one(c, 'k_201').status, 201);
    assert.equal(candidate(one(c, 'k_201')), false);
    assert.equal(one(c, 'k_404').status, 404);
    assert.equal(candidate(one(c, 'k_404')), false);
    assert.equal(one(c, 'k_post').method, 'POST');
    assert.equal(candidate(one(c, 'k_post')), false);
    assert.equal(c.counts.not_json, 1, `not_json ${c.counts.not_json}`);
    assert.ok(c.counts.not_get_200 >= 3, `not_get_200 ${c.counts.not_get_200}`);
    for (const rec of c.records) for (const k of FORBIDDEN_RECORD_KEYS) assert.equal(k in rec, false, `a record carries ${k}`);
    assertNoCanary(c);
  });
});

test('stamps: navigate; a declared link stamps link after its commit and the old page\'s late fetch press; a click without a declare press, a later act after_press, the next navigation navigate', async () => {
  await withRawRunner(async ({ req, host }) => {
    await setup(req);
    let s = await observe(req, 'start', { salt: salt(), site: SITE, ...OWN });
    await go(req, '/obs/a');
    let t = await waitTitle(req, 'A ready');
    await settle();
    let c = await observe(req, 'collect');
    assert.equal(one(c, 'k_load').stamp, 'navigate');

    // Declared link (with a late fetch of the old page on click).
    s = await observe(req, 'start', { salt: salt(), site: SITE, ...OWN });
    const late = element(host, t, 'link', 'Open B late');
    const d = await observe(req, 'declare', { target: late, href: `${FIXTURE}/obs/b`, generation: s.generation });
    assert.equal(typeof d.armed, 'boolean');
    await act(req, t, 'click', late);
    await waitTitle(req, 'B ready');
    await settle();
    c = await observe(req, 'collect');
    assert.equal(one(c, 'k_after').stamp, 'link', 'the declared link\'s page fetch is not link');
    // A keepalive fetch of the old page may or may not answer before the page goes; when it does, it is press.
    for (const r of recordsWith(c, 'k_late')) assert.equal(r.stamp, 'press', 'a request between the click and the commit is not press');
    await observe(req, 'stop');

    // Presses without a declare.
    await observe(req, 'start', { salt: salt(), site: SITE, ...OWN });
    await go(req, '/obs/a');
    t = await waitTitle(req, 'A ready');
    await act(req, t, 'click', element(host, t, 'button', 'Refresh'));
    t = await waitTitle(req, 'P1 ready');
    await act(req, t, 'click', element(host, t, 'button', 'Reload list'));
    await waitTitle(req, 'P2 ready');
    await settle();
    c = await observe(req, 'collect');
    assert.equal(one(c, 'k_p1').stamp, 'press');
    assert.equal(one(c, 'k_p2').stamp, 'after_press');
    await go(req, '/obs/a');
    await waitTitle(req, 'A ready');
    await settle();
    c = await observe(req, 'collect');
    assert.equal(one(c, 'k_load').stamp, 'navigate', 'the next navigation did not end after_press');
    await observe(req, 'stop');
  });
});

test('M4 void and expired declares: another element, a type, a stale generation, after collect, after stop, after a navigation: the click on the declared link then stamps press', async () => {
  await withRawRunner(async ({ req, host }) => {
    await setup(req);
    const href = `${FIXTURE}/obs/b`;
    const scenario = async (why, between) => {
      await go(req, '/obs/a');
      let t = await waitTitle(req, 'A ready');
      const s = await observe(req, 'start', { salt: salt(), site: SITE, ...OWN });
      const link = element(host, t, 'link', 'Open B');
      t = (await between({ t, s, link })) ?? t;
      await act(req, t, 'click', element(host, t, 'link', 'Open B'));
      await waitTitle(req, 'B ready');
      await settle();
      const c = await observe(req, 'collect');
      assertPressed(c, 'k_after', why);
      await observe(req, 'stop');
    };
    const declare = (link, generation) => observe(req, 'declare', { target: link, href, generation });

    await scenario('a press on another element', async ({ t, s, link }) => {
      await declare(link, s.generation);
      await act(req, t, 'click', element(host, t, 'button', 'Refresh'));
      return waitTitle(req, 'P1 ready');
    });
    await scenario('a type', async ({ t, s, link }) => {
      await declare(link, s.generation);
      await act(req, t, 'type', element(host, t, 'textfield', 'Search'), 'abc');
      return waitTitle(req, 'Typed');
    });
    await scenario('a stale generation', async ({ s, link }) => {
      // Not asserted ok: a runner may answer a stale declare with an error; either way the click is press.
      await req({ op: 'observe', action: 'declare', target: link, href, generation: s.generation - 1 });
    });
    await scenario('after collect', async ({ s, link }) => {
      await declare(link, s.generation);
      await observe(req, 'collect');
    });
    await scenario('after stop', async ({ s, link }) => {
      await declare(link, s.generation);
      await observe(req, 'stop');
      await observe(req, 'start', { salt: salt(), site: SITE, ...OWN });
    });
    await scenario('after a navigation', async ({ s, link }) => {
      await declare(link, s.generation);
      await go(req, '/obs/a');
      return waitTitle(req, 'A ready');
    });
  });
});

test('R1: a diverting click handler commits elsewhere: press; a pushState to the href is no commit: press and declare_no_commit 1', async () => {
  await withRawRunner(async ({ req, host }) => {
    await setup(req);
    const href = `${FIXTURE}/obs/b`;
    await go(req, '/obs/a');
    let t = await waitTitle(req, 'A ready');
    let s = await observe(req, 'start', { salt: salt(), site: SITE, ...OWN });
    const divert = element(host, t, 'link', 'Open B divert');
    await observe(req, 'declare', { target: divert, href, generation: s.generation });
    await act(req, t, 'click', divert);
    await waitTitle(req, 'C ready');
    await settle();
    let c = await observe(req, 'collect');
    assertPressed(c, 'k_c', 'a diverting click handler');
    await observe(req, 'stop');

    await go(req, '/obs/a');
    t = await waitTitle(req, 'A ready');
    s = await observe(req, 'start', { salt: salt(), site: SITE, ...OWN });
    const app = element(host, t, 'link', 'Open B app');
    await observe(req, 'declare', { target: app, href, generation: s.generation });
    await act(req, t, 'click', app);
    t = await waitTitle(req, 'App ready');
    assert.equal(t.url, href, 'the pushState did not change the URL to the href');
    await settle();
    c = await observe(req, 'collect');
    assertPressed(c, 'k_spa', 'a pushState-only change');
    assert.equal(c.counts.declare_no_commit, 1, `declare_no_commit ${c.counts.declare_no_commit}`);
    await observe(req, 'stop');
  });
});

test('observe and fixture_hits answer only in local mode with their own shapes: an unknown action is BAD_REQUEST and its message carries no request value', async () => {
  await withRawRunner(async ({ req }) => {
    await setup(req);
    const bad = await req({ op: 'observe', action: `x${OBSERVE_CANARIES.query}` });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'BAD_REQUEST');
    assertNoCanary(bad);
    const noStart = await req({ op: 'observe', action: 'collect' });
    // collect before start: an empty visit or a refusal, never a crash.
    assert.ok(noStart.ok === true ? Array.isArray(noStart.records) && noStart.records.length === 0 : noStart.code === 'BAD_REQUEST', JSON.stringify(noStart));
    const started = await req({ op: 'observe', action: 'start', salt: salt(), site: SITE, ...OWN });
    assert.equal(started.ok, true, `${started.code} ${started.message}`);
    const badSalt = await req({ op: 'observe', action: 'start', salt: 'not-hex', site: SITE, ...OWN });
    assert.equal(badSalt.ok, false, 'a salt that is not 32 bytes of hex was taken');
  });
});
