// rows V1-V12, V4b, V4c, V6b, V7b, V7c, V7d: the live tiles inside Scarloop. Everything runs headless: the mini screens
// (the local runner is always headless) and the person's browser that opens the viewer page (Playwright, headless). No
// model, no network: fixture pages only (https://fixture.scarloop.test, served by the runner) and the viewer on
// 127.0.0.1. Rows that test only the HTTP server (V4, V4b, V5, V8, V10) run on a fake screen and need no Chromium.
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  CLICKED_NAME, COUNTER_NAME, ECHO_NAME, FIXTURE, LIVE_BOXES, SIGNUP_FIXTURE_PAGES, centre,
} from '../../../infrastructure/browser-runner/fixtures/signup-pages.mjs';

process.env.NODE_ENV = 'test';
// V1: the runner must be headless WITHOUT the old switch, so it is not set anywhere in this file.
delete process.env.SCARLOOP_RUNNER_HEADLESS;
const root = new URL('..', import.meta.url).pathname;
const CHROMIUM = '/opt/homebrew/bin/chromium';
process.env.SCARLOOP_CHROMIUM = CHROMIUM;
const EMAIL = 'priya@acme.com';
const PERSON_TEXT = 'hello from the person 7731';

const SKIP = !existsSync(CHROMIUM)
  ? `A29 live tiles tests skipped: no Chromium at ${CHROMIUM}`
  : !existsSync(join(root, 'node_modules/playwright-core/package.json'))
    ? 'A29 live tiles tests skipped: playwright-core is not installed (packages/scarloop-cli/node_modules/playwright-core; `npm run build` links it in a repo checkout)'
    : !existsSync(join(root, 'dist/browser-runner.mjs')) || !existsSync(join(root, 'dist/browser-host.mjs'))
      ? 'A29 live tiles tests skipped: the CLI is not built (npm run build)'
      : false;
if (SKIP) process.stdout.write(`# ${SKIP}\n`);

const screenMod = () => import('../src/signup-screen.mjs');
const screensMod = () => import('../src/signup-screens.mjs');
const localMod = () => import('../src/browser-local.mjs');
const viewerMod = () => import('../src/signup-viewer.mjs');
const commandMod = () => import('../src/signup-command.mjs');

// ------------------------------------------------------------------ helpers

async function waitFor(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p)); else out.push(p);
  }
  return out;
}

/** One HTTP request with full control of Host (or none). Resolves { status, headers, body: Buffer }. */
function call(port, { method = 'GET', path = '/', headers = {}, body, host, noHost = false, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (!noHost) h.host = host ?? `127.0.0.1:${port}`;
    if (body !== undefined) h['content-type'] = 'application/json';
    const req = request({ host: '127.0.0.1', port, method, path, headers: h, setHost: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${method} ${path} did not answer in ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)));
  });
}
const auth = (token) => ({ 'x-live-view-token': token });
const bootOf = (link) => new URL(link).hash.slice(1);
async function sessionFor(port, link) {
  const r = await call(port, { method: 'POST', path: '/session', headers: { 'x-live-view-bootstrap': bootOf(link) } });
  assert.equal(r.status, 200, `the bootstrap was refused: ${r.body}`);
  return JSON.parse(r.body.toString('utf8')).token;
}
const post = (port, token, path, body) => call(port, { method: 'POST', path, headers: auth(token), ...(body !== undefined ? { body } : {}) });

/** Width and height from a JPEG's SOF marker. */
function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

function eventLog() {
  const events = [];
  const waiters = [];
  const onEvent = (e) => {
    events.push(e);
    for (const w of [...waiters]) {
      if (events.length - 1 >= w.from && w.pred(e)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(e); }
    }
  };
  const brief = () => events.filter((e) => e.type !== 'check' && e.type !== 'gate').slice(-12)
    .map((e) => `${e.screen}:${e.type}:${e.state ?? e.name ?? e.reason ?? ''}`).join(' | ');
  const until = (pred, what, { from = 0, ms = 30_000 } = {}) => {
    const hit = events.slice(from).find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = { pred, from, resolve, timer: setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`timed out waiting for ${what}; last events: ${brief()}`));
      }, ms) };
      waiters.push(w);
    });
  };
  return { events, onEvent, until };
}
const isState = (s) => (e) => e.type === 'state' && e.state === s;
const agentActs = (events, from = 0) => events.slice(from).filter((e) => e.type === 'act' && e.verb !== 'navigate');

async function fixtureRecipe(over = {}) {
  const { loadRecipes } = await screenMod();
  const base = loadRecipes().find((r) => r.slug === 'fixture');
  assert.ok(base, 'the fixture recipe is missing');
  return { ...base, ...over };
}

// A fake screen for the HTTP-only rows: a handle with a state, and a launch result whose viewer answers at once.
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
function fakeScreen(state = 'agent') {
  const inputs = [];
  const handle = {
    state, since: Date.now(),
    takeOver: async () => { handle.state = 'person'; return { ok: true, state: 'person' }; },
    handBack: () => (handle.state === 'person' ? { ok: true } : { ok: false }),
  };
  const launched = {
    adapter: {}, close: async () => {}, frames: () => [],
    viewer: { frame: async () => TINY_JPEG, thumbnail: async () => TINY_JPEG, input: async (i) => { inputs.push(i); } },
  };
  return { handle, launched, inputs };
}
async function withFakeTiles(body, { now } = {}) {
  const { createLiveTiles, splitLaunch } = await viewerMod();
  const links = [];
  const tiles = createLiveTiles({ onLink: (l) => links.push(l), ...(now ? { now } : {}) });
  const fake = fakeScreen();
  try {
    tiles.add(1, { tile: splitLaunch(fake.launched).tile, handle: fake.handle, service: 'fixture', email: EMAIL });
    const port = await tiles.ready();
    assert.ok(Number.isInteger(port) && port > 0, 'the tiles server did not start');
    assert.equal(links.length, 1, 'the link was not handed out once');
    await body({ tiles, port, link: links[0], links, fake });
  } finally {
    await tiles.close();
  }
}

/**
 * One real screen through the manager, with live tiles; the session token is already exchanged. Always stopped and
 * cleaned in `finally`. `handle()` is the loop's handle, `screen()` the launch result (fixture changes only).
 */
async function withLive({ start, recipe = {}, values, confirm, timing, beforePerform, onLog }, body) {
  const { createScreenManager } = await screensMod();
  const { startSignupScreen } = await screenMod();
  const { launchLocalBrowser } = await localMod();
  const { createLiveTiles } = await viewerMod();
  const parent = mkdtempSync(join(tmpdir(), 'qv-tiles-'));
  const log = eventLog();
  const links = [];
  const tiles = createLiveTiles({ onLink: (l) => links.push(l) });
  let launched = null;
  let handle = null;
  const startedWith = [];
  const manager = createScreenManager({
    onEvent: log.onEvent, liveView: tiles,
    launch: async (o) => { launched = await launchLocalBrowser({ ...o, ...(onLog ? { onLog } : {}) }); return launched; },
    start: (o) => { startedWith.push(o); handle = startSignupScreen(o); return handle; },
  });
  try {
    const r = await fixtureRecipe({ signupUrl: FIXTURE + start, ...recipe });
    const testOpts = { ...(timing ? { timing } : {}), ...(beforePerform ? { beforePerform } : {}) };
    const s = manager.start({
      recipe: r, email: EMAIL, values, confirm, fixtures: SIGNUP_FIXTURE_PAGES, parentDir: parent,
      ...(Object.keys(testOpts).length ? { test: testOpts } : {}),
    });
    await waitFor(() => links.length > 0 && handle, 'the tiles link', 30_000);
    const port = tiles.port();
    const token = await sessionFor(port, links[0]);
    await body({
      ...log, manager, tiles, port, token, link: links[0], links, n: s.n, result: s.result, parent, startedWith,
      handle: () => handle, screen: () => launched,
    });
  } finally {
    manager.stopAll('test_end');
    await manager.idle();
    await tiles.close();
    rmSync(parent, { recursive: true, force: true });
  }
}

/**
 * The person's own browser on the viewer page: headless Playwright Chromium, no proxy. `link` must be unspent: each
 * link's key opens one session only (V4b), and withLive has already spent `links[0]`, so callers pass `tiles.link()`.
 */
async function withViewerPage(link, body) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: CHROMIUM });
  try {
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    const page = await context.newPage();
    const csp = [];
    const errors = [];
    const requests = [];
    page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('request', (r) => requests.push(r.url()));
    await page.goto(link);
    await body({ page, csp, errors, requests });
  } finally {
    await browser.close();
  }
}
/** Waits for the first tile's picture to be a real 1280x800 frame. */
async function tileFrame(page) {
  const img = page.locator('img.frame').first();
  await waitFor(async () => (await img.evaluate((el) => el.naturalWidth).catch(() => 0)) === 1280, 'a 1280-pixel frame on the tile', 20_000);
  return img;
}
/** A click on the tile at frame pixel (x, y), through the page's own scaling. */
async function clickTileAt(page, img, { x, y }) {
  const box = await img.boundingBox();
  assert.ok(box && box.width < 1280, 'the tile is not drawn smaller than the frame (the scaling would not be tested)');
  await page.mouse.click(box.x + (x * box.width) / 1280, box.y + (y * box.height) / 800);
}
const elementValue = (handle, name) => handle.elements().find((e) => e.name === name)?.value;


test('V1 no window: the local runner\'s command line holds --headless, with no SCARLOOP_RUNNER_HEADLESS anywhere', { skip: SKIP }, async () => {
  assert.equal(process.env.SCARLOOP_RUNNER_HEADLESS, undefined);
  const { launchLocalBrowser } = await localMod();
  const parent = mkdtempSync(join(tmpdir(), 'qv-v1-'));
  let screen = null;
  try {
    // The real path: no fixture pages (no test switch of any kind).
    screen = await launchLocalBrowser({ slug: 'fixture', hosts: ['fixture.scarloop.test'], parentDir: parent });
    const { commandLine } = await screen.info();
    // Sabotage (run the runner headful): no --headless here, and this fails.
    assert.ok(commandLine.some((a) => a.startsWith('--headless')), `no --headless in ${commandLine.slice(0, 8).join(' ')}`);
  } finally {
    await screen?.close().catch(() => undefined);
    rmSync(parent, { recursive: true, force: true });
  }
});


test('V2 agent has no pixels: while the viewer serves frames, no agent event, chat line or runner log holds a JPEG or base64 over 1 KB', { skip: SKIP }, async () => {
  const { eventLine } = await commandMod();
  const logs = [];
  await withLive({ start: '/signup', values: { name: 'Priya Rao' }, confirm: async () => true, onLog: (l) => logs.push(l), timing: { intervalMs: 300 } },
    async ({ events, until, port, token, n }) => {
      let served = 0;
      for (let i = 0; i < 6; i += 1) {
        const r = await call(port, { path: `/frame/${n}`, headers: auth(token) });
        if (r.status === 200) {
          assert.equal(r.headers['content-type'], 'image/jpeg');
          assert.ok(r.body[0] === 0xff && r.body[1] === 0xd8, 'not a JPEG');
          served += 1;
        }
        await sleep(600);
      }
      assert.ok(served >= 3, `only ${served} frames were served`);
      await until(isState('your_turn:sign_in'), 'the hand-off');
      const lines = events.map(eventLine).filter(Boolean);
      const text = [JSON.stringify(events), ...lines, ...logs].join('\n');
      // Sabotage (forward a frame into an agent event): the event carries the picture and this fails.
      assert.equal(/image\/jpeg/i.test(text), false, 'a JPEG reached the agent\'s events, the chat or a log');
      assert.equal(/[A-Za-z0-9+/=]{1024,}/.test(text), false, 'base64 over 1 KB reached the agent\'s events, the chat or a log');
      assert.equal(events.some((e) => Object.values(e).some((v) => Buffer.isBuffer(v) || v instanceof Uint8Array)), false);
    });
});


test('V3 split (source scan): only signup-viewer.mjs uses the viewer; the loop never imports it; no model-facing file does', async () => {
  const src = join(root, 'src');
  const files = [...filesUnder(src).filter((f) => /\.(mjs|js|cjs)$/.test(f)), ...filesUnder(join(root, 'runtime')).filter((f) => /\.ts$/.test(f))];
  assert.ok(files.length > 10);
  const allowedToImport = new Set(['signup-screens.mjs', 'signup-command.mjs', 'repl.mjs']);
  for (const f of files) {
    const name = basename(f);
    if (name === 'signup-viewer.mjs' || name === 'browser-local.mjs') continue;
    const text = readFileSync(f, 'utf8');
    assert.equal(/\.viewer\b/.test(text), false, `${f} reads a launch result's viewer`);
    assert.equal(/\{[^}]*\bviewer\b[^}]*\}\s*=/.test(text), false, `${f} destructures a viewer`);
    if (/signup-viewer/.test(text)) assert.ok(allowedToImport.has(name) && f.startsWith(src), `${f} imports signup-viewer.mjs`);
    if (f.includes('/runtime/')) assert.equal(/splitLaunch|createLiveTiles|PERSON_HALVES/.test(text), false, `${f} reaches the tiles`);
  }
  // Sabotage (import the viewer in signup-screen.mjs): the word is there and this fails.
  const loop = readFileSync(join(src, 'signup-screen.mjs'), 'utf8');
  assert.equal(/viewer/i.test(loop), false, 'the sign-up loop names the viewer');
  assert.equal(/launchLocalBrowser/.test(loop), false, 'the sign-up loop launches its own browser');
  // The person's halves stay private to the module.
  const viewer = readFileSync(join(src, 'signup-viewer.mjs'), 'utf8');
  assert.match(viewer, /^const PERSON_HALVES = new WeakMap\(\);$/m);
  assert.equal(/export\s+[^\n]*PERSON_HALVES/.test(viewer), false);
  assert.equal(Object.keys(await viewerMod()).includes('PERSON_HALVES'), false);
});

test('V3 split (run time): the loop receives exactly { adapter, close } and frame host names, never the viewer', { skip: SKIP }, async () => {
  await withLive({ start: '/signup/password' }, async ({ until, startedWith }) => {
    await until(isState('your_turn:sign_in'), 'the hand-off');
    assert.equal(startedWith.length, 1);
    const opts = startedWith[0];
    // Sabotage (pass the whole launch result): viewer, info, frames, … are keys here and this fails.
    assert.deepEqual(Object.keys(opts.browser).sort(), ['adapter', 'close']);
    assert.ok(Object.isFrozen(opts.browser));
    assert.equal('viewer' in opts, false);
    for (const v of Object.values(opts)) {
      if (v && typeof v === 'object') assert.equal('viewer' in v, false, 'a viewer travels inside the loop\'s options');
    }
    const hosts = opts.pageHosts();
    assert.ok(Array.isArray(hosts) && hosts.every((h) => typeof h === 'string'));
  });
});


test('V4 token: no token, a wrong token, and the token in the query string each get 403; the header gets 200', async () => {
  await withFakeTiles(async ({ port, link }) => {
    const token = await sessionFor(port, link);
    assert.equal((await call(port, { path: '/screens' })).status, 403, 'no token');
    assert.equal((await call(port, { path: '/screens', headers: auth('x'.repeat(token.length)) })).status, 403, 'a wrong token');
    assert.equal((await call(port, { path: '/screens', headers: auth(`${token}x`) })).status, 403, 'a longer token');
    // Sabotage (accept the token from the query string): these are 200 and this fails.
    assert.equal((await call(port, { path: `/screens?x-live-view-token=${token}` })).status, 403, 'the token in the query');
    assert.equal((await call(port, { path: `/screens?token=${token}` })).status, 403, 'the token in the query');
    assert.equal((await call(port, { path: `/frame/1?token=${token}` })).status, 403, 'the token in the query');
    const ok = await call(port, { path: '/screens', headers: auth(token) });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body).screens.map((s) => [s.n, s.service, s.email, s.state]), [[1, 'fixture', EMAIL, 'agent']]);
  });
});

test('V4b replayed link: the bootstrap works once; a fresh link replaces the session token; a token lives 5 minutes', async () => {
  let clock = Date.now();
  await withFakeTiles(async ({ tiles, port, link }) => {
    const first = await sessionFor(port, link);
    // Sabotage (a reusable bootstrap): the replay is 200 and this fails.
    const replay = await call(port, { method: 'POST', path: '/session', headers: { 'x-live-view-bootstrap': bootOf(link) } });
    assert.equal(replay.status, 403, 'a replayed link was accepted');
    assert.equal((await call(port, { path: '/screens', headers: auth(first) })).status, 200);
    // /screens prints a fresh link: a new single-use key, and its session replaces the old one.
    const fresh = tiles.link();
    assert.notEqual(bootOf(fresh), bootOf(link));
    const second = await sessionFor(port, fresh);
    assert.equal((await call(port, { path: '/screens', headers: auth(first) })).status, 403, 'the older token still works');
    assert.equal((await call(port, { path: '/screens', headers: auth(second) })).status, 200);
    // The page renews with its token; the renewed one replaces it.
    const renew = await call(port, { method: 'POST', path: '/session', headers: auth(second) });
    assert.equal(renew.status, 200);
    const third = JSON.parse(renew.body).token;
    assert.equal((await call(port, { path: '/screens', headers: auth(second) })).status, 403);
    clock += 5 * 60_000 + 1;
    assert.equal((await call(port, { path: '/screens', headers: auth(third) })).status, 403, 'a token outlived 5 minutes');
  }, { now: () => clock });
});

test('V4c the session token is in no file, event, chat line or log', { skip: SKIP }, async () => {
  const { eventLine } = await commandMod();
  const home = mkdtempSync(join(tmpdir(), 'qv-v4c-home-'));
  const before = process.env.SCARLOOP_HOME;
  process.env.SCARLOOP_HOME = home;
  const logs = [];
  try {
    await withLive({ start: '/signup/password', onLog: (l) => logs.push(l) }, async ({ events, until, port, token, link, n, parent }) => {
      await until(isState('your_turn:sign_in'), 'the hand-off');
      assert.equal((await call(port, { path: '/screens', headers: auth(token) })).status, 200);
      assert.equal((await call(port, { path: `/frame/${n}`, headers: auth(token) })).status, 200);
      const text = [JSON.stringify(events), ...events.map(eventLine).filter(Boolean), ...logs].join('\n');
      assert.equal(text.includes(token), false, 'the session token is in an event, a chat line or a log');
      assert.equal(text.includes(bootOf(link)), false, 'the link\'s key is in an event, a chat line or a log');
      for (const f of [...filesUnder(home), ...filesUnder(parent)]) {
        let bytes;
        try {
          const st = statSync(f);
          if (!st.isFile() || st.size > 64 * 1024 * 1024) continue;
          bytes = readFileSync(f);
        } catch { continue; }
        assert.equal(bytes.includes(token), false, `the session token is in ${f}`);
      }
    });
  } finally {
    if (before === undefined) delete process.env.SCARLOOP_HOME; else process.env.SCARLOOP_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});


test('V5 host: evil Host, localhost Host, no Host and a foreign Origin each get 403; responses carry the security headers and no CORS', async () => {
  const { CSP } = await viewerMod();
  await withFakeTiles(async ({ port, link }) => {
    const token = await sessionFor(port, link);
    // Sabotage (skip the Host check): these are 200 and this fails.
    for (const host of ['evil.example', `evil.example:${port}`, `localhost:${port}`, '127.0.0.1']) {
      assert.equal((await call(port, { path: '/screens', headers: auth(token), host })).status, 403, `Host: ${host}`);
      assert.equal((await call(port, { path: '/', host })).status, 403, `the page for Host: ${host}`);
    }
    assert.equal((await call(port, { path: '/screens', headers: auth(token), noHost: true })).status, 403, 'no Host');
    assert.equal((await call(port, { path: '/screens', headers: { ...auth(token), origin: 'https://evil.example' } })).status, 403, 'a foreign Origin');
    assert.equal((await call(port, { method: 'POST', path: '/takeover/1', headers: { ...auth(token), origin: 'http://localhost' } })).status, 403);
    assert.equal((await call(port, { path: '/screens', headers: { ...auth(token), origin: `http://127.0.0.1:${port}` } })).status, 200, 'its own Origin');
    for (const path of ['/', '/viewer.js', '/viewer.css', '/screens']) {
      const r = await call(port, { path, headers: path === '/screens' ? auth(token) : {} });
      assert.equal(r.status, 200, path);
      assert.equal(r.headers['cache-control'], 'no-store', path);
      assert.equal(r.headers['referrer-policy'], 'no-referrer', path);
      assert.equal(r.headers['x-frame-options'], 'DENY', path);
      assert.equal(r.headers['content-security-policy'], CSP, path);
      assert.equal(Object.keys(r.headers).some((h) => h.startsWith('access-control-')), false, `${path} sends CORS headers`);
    }
    assert.match(CSP, /default-src 'self'; img-src 'self' blob:; connect-src 'self'/);
    assert.match(CSP, /frame-ancestors 'none'; base-uri 'none'; form-action 'none'/);
    // No third-party asset: the page names only its own two files.
    const page = (await call(port, { path: '/' })).body.toString('utf8');
    assert.equal(/https?:\/\//.test(page), false, 'the page links an outside asset');
  });
});


test('V6 input gate: 409 while the agent has the page; accepted in person and your_turn:sign_in; the page records exactly the person\'s text; no event holds it', { skip: SKIP }, async () => {
  const { eventLine } = await commandMod();
  await withLive({
    start: '/live/echo', recipe: { press: ['Next'], confirmPress: ['Next'] }, timing: { intervalMs: 300 },
    // Held: the agent waits on this confirm, so the state stays "agent".
    confirm: (_text, { signal } = {}) => new Promise((resolve) => { signal?.addEventListener('abort', () => resolve(false)); }),
  }, async ({ events, until, port, token, n, handle, screen }) => {
    await until((e) => e.type === 'confirm', 'the pending confirm');
    assert.equal(handle().state, 'agent');
    // Sabotage (allow input while in agent): this is 200 and this fails.
    assert.equal((await post(port, token, `/input/${n}`, { kind: 'type', text: 'not yet' })).status, 409);
    assert.equal((await post(port, token, `/input/${n}`, { kind: 'click', x: 10, y: 10 })).status, 409);
    assert.equal((await post(port, token, `/takeover/${n}`)).status, 200);
    assert.equal(handle().state, 'person');
    assert.equal((await post(port, token, `/input/${n}`, { kind: 'click', ...centre(LIVE_BOXES.words) })).status, 200);
    assert.equal((await post(port, token, `/input/${n}`, { kind: 'type', text: PERSON_TEXT })).status, 200);
    // Bad input is refused without echoing it.
    const bad = await post(port, token, `/input/${n}`, { kind: 'type', text: 'x'.repeat(257) });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.toString('utf8').includes('xxx'), false);
    await waitFor(() => elementValue(handle(), ECHO_NAME) === PERSON_TEXT, 'the page to record the person\'s text');
    assert.equal(elementValue(handle(), ECHO_NAME), PERSON_TEXT);
    // The page becomes the person's password page; handed back, it is a hand-off, and input is taken there too.
    await screen().fixture({ goto: '/signup/password' });
    assert.equal((await post(port, token, `/handback/${n}`)).status, 200);
    await until(isState('your_turn:sign_in'), 'your_turn:sign_in after the hand back');
    assert.equal((await post(port, token, `/input/${n}`, { kind: 'key', key: 'Tab' })).status, 200);
    const text = [JSON.stringify(events), ...events.map(eventLine).filter(Boolean)].join('\n');
    assert.equal(text.includes(PERSON_TEXT), false, 'the person\'s text reached the agent\'s events or the chat');
  });
});

test('V6b text box: autocomplete off, masked by default, sent by fetch (no form, no navigation), cleared on send; the keys reach the page', { skip: SKIP }, async () => {
  await withLive({ start: '/live/password', timing: { intervalMs: 300 } }, async ({ until, tiles, handle }) => {
    await until(isState('your_turn:sign_in'), 'your_turn:sign_in');
    await withViewerPage(tiles.link(), async ({ page }) => {
      const img = await tileFrame(page);
      const box = page.locator('input.text').first();
      await waitFor(async () => !(await box.isDisabled()), 'the text box to open for the person');
      // Sabotage (an unmasked box, or autocomplete on): these fail.
      assert.equal(await box.getAttribute('type'), 'password');
      assert.equal(await box.getAttribute('autocomplete'), 'off');
      assert.equal(await page.evaluate(() => document.forms.length), 0, 'the viewer page has a form');
      const url = page.url();
      await clickTileAt(page, img, centre(LIVE_BOXES.password));
      await sleep(300);
      await box.fill('abc');
      await page.getByRole('button', { name: 'Send' }).first().click();
      // Sabotage (keep the text after sending): this fails.
      assert.equal(await box.inputValue(), '', 'the box was not cleared on send');
      assert.equal(page.url(), url, 'sending navigated the page');
      await waitFor(() => Number(elementValue(handle(), COUNTER_NAME)) > 0, 'the typed keys to reach the password field');
    });
  });
});


test('V7 take over pauses the agent: zero acts for 3 s while fields are still unfilled; after hand back it resumes only after two clean checks', { skip: SKIP }, async () => {
  await withLive({ start: '/signup', values: { name: 'Priya Rao' }, confirm: async () => false, timing: { intervalMs: 300 } },
    async ({ events, until, port, token, n, handle }) => {
      // Taken at the first fill the agent decides (the email), so the name is still to be filled during the hold.
      await until((e) => e.type === 'gate' && e.verb === 'type' && e.allowed, 'the first fill');
      assert.equal((await post(port, token, `/takeover/${n}`)).status, 200);
      const okAt = events.length;
      assert.equal(handle().state, 'person');
      await sleep(3_000);
      // Sabotage (keep acting in person): the agent fills the name during the hold and this fails.
      assert.equal(agentActs(events, okAt).length, 0, 'the agent acted while the person had the page');
      assert.ok(!elementValue(handle(), 'Full name'), 'the page had nothing left to fill (the hold proves nothing)');
      assert.equal((await post(port, token, `/handback/${n}`)).status, 200);
      const handedBack = await until((e) => e.type === 'handback', 'the loop to take the hand back', { from: okAt });
      const back = events.indexOf(handedBack);
      await until(isState('agent'), 'the agent to get the page back', { from: back });
      const agentAt = events.findIndex((e, i) => i >= back && isState('agent')(e));
      const checks = events.slice(back, agentAt).filter((e) => e.type === 'check');
      assert.deepEqual(checks.map((c) => c.settled), [1, 2], 'not exactly two clean checks before the agent resumed');
      assert.equal(agentActs(events.slice(0, agentAt), back).length, 0, 'the agent acted before two clean checks');
      await until((e) => e.type === 'act' && e.name === 'Full name', 'the name to be filled after the hand back', { from: agentAt });
    });
});

test('V7b take over between the gate and the act: the allowed act is never performed; the 200 comes only after the loop acknowledged', { skip: SKIP }, async () => {
  // The loop's test hook (test.beforePerform) runs after the gate allowed an act and before the take-over check. For
  // the first fill it waits until the body has armed it, then requests the take over and lets the act go on only once
  // the screen has accepted the request. So the take over lands exactly in the window between verdict and perform.
  let arm;
  const armed = new Promise((resolve) => { arm = resolve; });
  let hookFired = null;
  const beforePerform = async (a) => {
    if (hookFired !== null || a.verb !== 'type') return;
    hookFired = { ...a };
    const takeOverNow = await armed;
    await takeOverNow();
  };
  await withLive({ start: '/signup', values: { name: 'Priya Rao' }, confirm: async () => false, timing: { intervalMs: 300 }, beforePerform },
    async ({ events, until, port, token, n, handle, screen }) => {
      // Count every performAt the loop makes (the act that spends the gate receipt).
      const adapter = screen().adapter;
      const realPerformAt = adapter.performAt;
      assert.equal(typeof realPerformAt, 'function', 'the adapter has no performAt');
      const performs = [];
      Object.defineProperty(adapter, 'performAt', {
        configurable: true, writable: true,
        value(page) { performs.push(Date.now()); return realPerformAt.call(this, page); },
      });
      // Know when the screen has accepted the request (the tiles server calls handle.takeOver()).
      const h = handle();
      const realTakeOver = h.takeOver;
      let accepted;
      const acceptedP = new Promise((resolve) => { accepted = resolve; });
      h.takeOver = function takeOverSpy(...args) { const out = realTakeOver.apply(this, args); accepted(); return out; };

      let pending = null;
      let performsAtHook = -1;
      arm(async () => {
        performsAtHook = performs.length;
        pending = post(port, token, `/takeover/${n}`);
        await acceptedP;
      });

      await waitFor(() => pending !== null, 'the hook to request the take over', 30_000);
      const r = await pending;
      const okAt = events.length;
      assert.equal(r.status, 200);
      assert.ok(hookFired, 'the hook never ran for an allowed fill');
      assert.ok(performsAtHook >= 0);
      await sleep(1_500);
      // Sabotage (drop the take-over check just before the act): the allowed fill is performed after the take over
      // was requested, so performs grows here and this fails.
      assert.equal(performs.length - performsAtHook, 0, 'performAt ran for the act after the take over was requested');
      assert.equal(events.some((e) => e.type === 'act' && e.verb === hookFired.verb && e.name === hookFired.name), false,
        'the act that was in flight was performed');
      assert.equal(handle().state, 'person');
      // Sabotage (answer /takeover before the loop acknowledges): the 200 comes before the takeover event and this fails.
      assert.ok(events.slice(0, okAt).some((e) => e.type === 'takeover'), 'the 200 came before the loop acknowledged');
      assert.equal(agentActs(events, okAt).length, 0, 'an act landed after the take over was answered');
    });
});

test('V7c take over refuses a pending confirm: the press is never made, even if the Enter comes later', { skip: SKIP }, async () => {
  let enter = null;
  await withLive({
    start: '/signup', recipe: { confirmPress: ['Next'] }, values: { name: 'Priya Rao' }, timing: { intervalMs: 300 },
    confirm: () => new Promise((resolve) => { enter = resolve; }),
  }, async ({ events, until, port, token, n, handle }) => {
    await until((e) => e.type === 'confirm', 'the pending confirm');
    // Sabotage (do not refuse the confirm): the loop stays in the confirm, never acknowledges, and this times out.
    const r = await post(port, token, `/takeover/${n}`, undefined);
    assert.equal(r.status, 200);
    assert.equal(handle().state, 'person');
    const refused = events.find((e) => e.type === 'confirmed');
    assert.ok(refused, 'the confirm was not answered');
    assert.equal(refused.yes, false);
    assert.equal(refused.why, 'take_over');
    const at = events.length;
    enter?.(true);
    await sleep(1_500);
    assert.equal(events.slice(at).some((e) => e.type === 'act' && e.verb === 'click'), false, 'the refused press was made');
    assert.equal(handle().state, 'person');
  });
});

test('V7d no instant timeout after a long hold: hand back resets the idle clock; person has its own limit', { skip: SKIP }, async () => {
  const LIMIT = 4_000;
  await withLive({ start: '/live/email-only', timing: { intervalMs: 200, limitMs: LIMIT } }, async ({ events, until, port, token, n, handle }) => {
    await until((e) => e.type === 'act' && e.name === 'Email', 'the email to be filled');
    const t0 = Date.now();
    await until(isState('waiting_page'), 'nothing left to do');
    await sleep(1_500);
    assert.equal((await post(port, token, `/takeover/${n}`)).status, 200);
    // Hold until the agent's last act is longer ago than the limit, while the hold itself stays under it.
    await sleep(Math.max(0, LIMIT + 600 - (Date.now() - t0)));
    assert.equal(handle().state, 'person', 'the hold itself timed out');
    const back = events.length;
    assert.equal((await post(port, token, `/handback/${n}`)).status, 200);
    await sleep(1_500);
    // Sabotage (no idleSince reset on hand back): the first check after it is stopped:timeout and this fails.
    assert.equal(events.slice(back).some((e) => e.type === 'state' && e.state === 'stopped:timeout'), false, 'the hand back timed out at once');
    assert.ok(['agent', 'waiting_page'].includes(handle().state), `state ${handle().state}`);
  });
  // And the person's own hold has the limit too (15 minutes in real use; 1.5 s here). Sabotage (no person limit):
  // the hold never ends and this times out.
  await withLive({ start: '/live/email-only', timing: { intervalMs: 200, limitMs: 1_500 } }, async ({ until, port, token, n }) => {
    await until(isState('waiting_page'), 'nothing left to do');
    assert.equal((await post(port, token, `/takeover/${n}`)).status, 200);
    await until(isState('stopped:timeout'), 'the person state to time out', { ms: 10_000 });
  });
});


test('V8 rate: a second frame within 500 ms gets 429; after 500 ms it is served again', async () => {
  await withFakeTiles(async ({ port, link }) => {
    const token = await sessionFor(port, link);
    const first = await call(port, { path: '/frame/1', headers: auth(token) });
    assert.equal(first.status, 200);
    assert.equal(first.headers['content-type'], 'image/jpeg');
    // Sabotage (remove the rate limit): this is 200 and this fails.
    assert.equal((await call(port, { path: '/frame/1', headers: auth(token) })).status, 429);
    await sleep(550);
    assert.equal((await call(port, { path: '/frame/1', headers: auth(token) })).status, 200);
    assert.equal((await call(port, { path: '/frame/9', headers: auth(token) })).status, 404);
  });
});


test('V9 nothing stored: after close the screen directory and the viewer leave no file, no frame is in the scarloop home or the temp folder, the server is gone', { skip: SKIP }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'qv-v9-home-'));
  const before = process.env.SCARLOOP_HOME;
  process.env.SCARLOOP_HOME = home;
  const tmpBefore = new Set(readdirSync(tmpdir()));
  try {
    await withLive({ start: '/signup/password' }, async ({ until, manager, port, token, n, result, parent }) => {
      await until(isState('your_turn:sign_in'), 'the hand-off');
      for (let i = 0; i < 3; i += 1) {
        assert.equal((await call(port, { path: `/frame/${n}`, headers: auth(token) })).status, 200);
        await sleep(550);
      }
      manager.stop(n);
      assert.match((await result).state, /^stopped:/);
      await waitFor(() => readdirSync(parent).length === 0, 'the screen directory to be removed', 10_000);
      // The tiles server closed with its last screen.
      await waitFor(() => new Promise((resolve) => {
        const s = connect({ host: '127.0.0.1', port });
        s.once('connect', () => { s.destroy(); resolve(false); });
        s.once('error', () => resolve(true));
      }), 'the tiles server to close', 10_000);
    });
    assert.deepEqual(filesUnder(home), [], 'something was written into the scarloop home');
    // Sabotage (write frames to disk): a new JPEG appears in the temp folder and this fails.
    for (const name of readdirSync(tmpdir()).filter((x) => !tmpBefore.has(x))) {
      for (const f of [join(tmpdir(), name), ...filesUnder(join(tmpdir(), name))]) {
        let st;
        try { st = statSync(f); } catch { continue; }
        if (!st.isFile() || st.size < 2 || st.size > 8 * 1024 * 1024) continue;
        const b = readFileSync(f);
        assert.equal(b[0] === 0xff && b[1] === 0xd8, false, `a frame was written to ${f}`);
      }
    }
    const viewer = readFileSync(join(root, 'src/signup-viewer.mjs'), 'utf8');
    assert.equal(/from 'node:fs'|writeFile|createWriteStream|appendFile/.test(viewer), false, 'the viewer can write files');
  } finally {
    if (before === undefined) delete process.env.SCARLOOP_HOME; else process.env.SCARLOOP_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});


test('V10 binding: the server listens on 127.0.0.1 only; a connect to the machine\'s LAN address fails', async (t) => {
  await withFakeTiles(async ({ tiles, port }) => {
    // Sabotage (bind 0.0.0.0): the address is 0.0.0.0 and this fails.
    assert.equal(tiles.address()?.address, '127.0.0.1');
    const lan = Object.values(networkInterfaces()).flat()
      .find((a) => a && (a.family === 'IPv4' || a.family === 4) && !a.internal)?.address;
    if (!lan) { t.diagnostic('no LAN address on this machine: only the bound address was checked'); return; }
    const error = await new Promise((resolve) => {
      const s = connect({ host: lan, port });
      s.setTimeout(3_000, () => { s.destroy(); resolve(new Error('timeout')); });
      s.once('connect', () => { s.destroy(); resolve(null); });
      s.once('error', (e) => resolve(e));
    });
    assert.ok(error, `the tiles server answered on the LAN address ${lan}`);
  });
});


test('V11 frame size and scaled clicks: a frame is 1280x800, and a click on the tile at a button\'s frame pixels presses it', { skip: SKIP }, async () => {
  await withLive({ start: '/live/press', timing: { intervalMs: 300 } }, async ({ until, port, token, tiles, n, handle }) => {
    await until(isState('waiting_page'), 'the agent to have nothing to do');
    const frame = await call(port, { path: `/frame/${n}`, headers: auth(token) });
    assert.equal(frame.status, 200);
    assert.deepEqual(jpegSize(frame.body), { width: 1280, height: 800 });
    await withViewerPage(tiles.link(), async ({ page }) => {
      const img = await tileFrame(page);
      await page.getByRole('button', { name: 'Take over' }).first().click();
      await waitFor(() => handle().state === 'person', 'the take over');
      // Sabotage (send the tile's own pixels, unscaled): the click lands left of and above the button and this fails.
      await clickTileAt(page, img, centre(LIVE_BOXES.pressMe));
      await waitFor(() => elementValue(handle(), CLICKED_NAME) === 'yes', 'the button to be pressed by the scaled click');
    });
  });
});

test('V12 the page: loads in headless Chromium with zero CSP errors, clears the fragment, loads nothing from outside, and shows a frame', { skip: SKIP }, async () => {
  await withLive({ start: '/signup/password' }, async ({ until, tiles, port }) => {
    await until(isState('your_turn:sign_in'), 'the hand-off');
    await withViewerPage(tiles.link(), async ({ page, csp, errors, requests }) => {
      await tileFrame(page);
      await page.getByText('click the field first', { exact: false }).first().waitFor();
      // Sabotage (an inline script or an outside asset): Chromium reports a CSP violation and this fails.
      assert.deepEqual(csp, [], 'CSP errors on the viewer page');
      assert.deepEqual(errors, [], 'script errors on the viewer page');
      assert.equal(page.url(), `http://127.0.0.1:${port}/`, 'the fragment (the one-time key) was not cleared');
      const outside = requests.filter((u) => !u.startsWith(`http://127.0.0.1:${port}/`) && !u.startsWith('blob:'));
      assert.deepEqual(outside, [], 'the page loaded something from outside');
    });
  });
});
