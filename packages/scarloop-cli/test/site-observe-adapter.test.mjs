// The CLI side of the runner's `observe` op, on a real headless Chromium through `launchLocalBrowser`, fixture pages
// only (infrastructure/browser-runner/fixtures/local-pages.mjs OBSERVE_SCREEN_PAGES). No model, no network.
//
// What the code round must meet (decided here):
//   - the agent's channel (`adapter`, browser-local.mjs `adapterChannel`) stays tree/act/navigate only: `observe`,
//     `declare` and `fixture_hits` sent through it are BAD_REQUEST before the runner (browser-local.mjs:360);
//   - the host's own site-memory path is `screen.observe({ action, ... })` (start, collect, stop), returning the
//     runner's reply; it is not on the adapter;
//   - `launchLocalBrowser({ linkOkTargets: [{ role, name, path, href }] })`: the adapter channel's OWN code sends the
//     runner `{ op: 'observe', action: 'declare', target, href, generation }` right before it forwards a click whose
//     target equals one of them; for any other target it sends none; the request the adapter itself builds (what the
//     model's committed action becomes) never carries a declare.
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OBSERVE_SCREEN_PAGES } from '../../../infrastructure/browser-runner/fixtures/local-pages.mjs';

process.env.NODE_ENV = 'test';
const root = new URL('..', import.meta.url).pathname;
const CHROMIUM = '/opt/homebrew/bin/chromium';
process.env.SCARLOOP_CHROMIUM = CHROMIUM;
const FIXTURE = 'https://fixture.scarloop.test';
const SITE = 'fixture.scarloop.test';
const ALLOWED = 'allowed.example';

test('the browser parts exist: Chromium and packages/scarloop-cli/node_modules/playwright-core', () => {
  assert.ok(existsSync(CHROMIUM), `no Chromium at ${CHROMIUM}`);
  assert.ok(existsSync(join(root, 'node_modules/playwright-core/package.json')),
    'playwright-core is missing at packages/scarloop-cli/node_modules/playwright-core');
});

const local = () => import('../src/browser-local.mjs');
const hostBundle = () => import(join(root, 'dist/browser-host.mjs'));
const salt = () => randomBytes(32).toString('hex');
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

async function withScreen(options, body) {
  const { launchLocalBrowser } = await local();
  const parent = mkdtempSync(join(tmpdir(), 'qv-obs-screens-'));
  let screen = null;
  try {
    screen = await launchLocalBrowser({
      slug: 'fixture', hosts: [ALLOWED], slot: 0, fixtures: OBSERVE_SCREEN_PAGES, parentDir: parent, ...options,
    });
    await body({ screen, host: await hostBundle() });
  } finally {
    await screen?.close().catch(() => undefined);
    rmSync(parent, { recursive: true, force: true });
  }
}

/** One gated action (as test/signup-browser-local.test.mjs `gated`). A click that navigates may end TARGET_CHANGED_DURING_INPUT. */
async function gated(host, screen, verb, pick, value) {
  const cap = await screen.adapter.capture('browser');
  const snapshot = host.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root, windowRedacted: cap.windowRedacted });
  const el = snapshot.elements.find(pick);
  assert.ok(el, `no element for ${verb} on ${screen.adapter.page.url}`);
  const verdict = host.evaluateGate({
    snapshot,
    action: { verb, ref: el.ref, perceivedRole: el.role, perceivedName: el.name, ...(value !== undefined ? { payload: { value } } : {}), reversibility: 'reversible' },
    policy: undefined,
    autonomy: { level: 3, caps: { maxActionsPerHour: 1_000 } },
  });
  assert.equal(verdict.allowed, true, verdict.reason);
  const committed = { verb, target: { role: el.role, name: el.name, path: el.path }, ...(value !== undefined ? { payload: value } : {}), receipt: verdict.receipt };
  try {
    await screen.adapter.perform(committed);
  } catch (error) {
    if (verb !== 'click' || error?.code !== 'TARGET_CHANGED_DURING_INPUT') throw error;
  }
  return el;
}
const goto = (host, screen, path) => gated(host, screen, 'navigate', (e) => e.role === 'addressbar', FIXTURE + path);

async function waitWindow(screen, title, ms = 10_000) {
  const end = Date.now() + ms;
  let last = null;
  for (;;) {
    try {
      const cap = await screen.adapter.capture('browser');
      if (cap?.window === title) return cap;
      last = cap?.window;
    } catch (e) { last = e?.code; }
    if (Date.now() > end) assert.fail(`timed out waiting for the page "${title}" (last: ${last})`);
    await settle(100);
  }
}

const paramNames = (r) => (Array.isArray(r?.params)
  ? r.params.map((p) => (typeof p === 'string' ? p : p?.name))
  : (r?.params && typeof r.params === 'object' ? Object.keys(r.params) : []));
function stampOf(c, name) {
  const rs = (c?.records ?? []).filter((r) => paramNames(r).includes(name));
  assert.equal(rs.length, 1, `expected one record with the parameter ${name}, got ${rs.length}`);
  return rs[0].stamp;
}

test('A29 amendment: observe, declare and fixture_hits sent through the agent\'s adapter are BAD_REQUEST before the runner; AGENT_OPS is still tree, act, navigate', async () => {
  const source = readFileSync(join(root, 'src/browser-local.mjs'), 'utf8');
  assert.match(source, /const AGENT_OPS = new Set\(\['tree', 'act', 'navigate'\]\);/, 'AGENT_OPS changed');
  await withScreen({}, async ({ screen, host }) => {
    await goto(host, screen, '/sa');
    // The adapter's channel is its private field (TypeScript-private, reachable at run time): the agent's path.
    const channel = screen.adapter.channel;
    assert.ok(channel && typeof channel.request === 'function', 'the adapter holds no channel');
    const requests = [
      { op: 'observe', action: 'start', salt: salt(), site: SITE, domain: 'scarloop.test', exactOnly: false },
      { op: 'observe', action: 'declare', target: { role: 'link', name: 'Open B', path: [] }, href: `${FIXTURE}/sb`, generation: 0 },
      { op: 'observe', action: 'collect' },
      { op: 'observe', action: 'stop' },
      { op: 'declare', target: { role: 'link', name: 'Open B', path: [] }, href: `${FIXTURE}/sb` },
      { op: 'fixture_hits' },
    ];
    for (const r of requests) {
      await assert.rejects(channel.request(r, 5_000), (e) => e.code === 'BAD_REQUEST', `${r.op}/${r.action ?? '-'} reached the runner through the agent's adapter`);
    }
    // The screen still works.
    assert.ok((await screen.adapter.capture('browser')).root);
  });
});

test('M4 who sends declare: the adapter\'s own code declares a click on a linkOkTargets link (its page\'s fetch stamps link) and nothing for another link (press); the host path is screen.observe; the adapter\'s own requests never carry a declare', async () => {
  // Probe: the link's path as the snapshot builds it (deterministic for the page).
  let linkB = null;
  await withScreen({}, async ({ screen, host }) => {
    await goto(host, screen, '/sa');
    const cap = await waitWindow(screen, 'SA ready');
    const snapshot = host.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root });
    const el = snapshot.elements.find((e) => e.role === 'link' && e.name === 'Open B');
    assert.ok(el, 'no Open B link');
    linkB = { role: el.role, name: el.name, path: el.path };
  });

  const linkOkTargets = [{ ...linkB, href: `${FIXTURE}/sb` }];
  await withScreen({ linkOkTargets }, async ({ screen, host }) => {
    assert.equal(typeof screen.observe, 'function', 'the screen has no host-side observe path (screen.observe)');
    assert.equal('observe' in screen.adapter, false, 'the agent\'s adapter has an observe method');

    // Spy on what the adapter itself sends (the committed action's request): only the agent's ops, never a declare.
    const inner = screen.adapter.channel;
    const sent = [];
    screen.adapter.channel = { request: (r, ms) => { sent.push(structuredClone(r)); return inner.request(r, ms); } };

    // A click on the link_ok link: the adapter channel declares it, so the next page's own fetch is `link`.
    await goto(host, screen, '/sa');
    await waitWindow(screen, 'SA ready');
    const started = await screen.observe({ action: 'start', salt: salt(), site: SITE });
    assert.ok(Number.isSafeInteger(started?.generation), `start gave no generation: ${JSON.stringify(started)}`);
    await gated(host, screen, 'click', (e) => e.role === 'link' && e.name === 'Open B');
    await waitWindow(screen, 'SB ready');
    await settle();
    let c = await screen.observe({ action: 'collect' });
    assert.equal(stampOf(c, 'k_b'), 'link', 'a click on a link_ok target was not declared by the adapter');
    await screen.observe({ action: 'stop' });

    // A click on any other link: no declare, so press.
    await goto(host, screen, '/sa');
    await waitWindow(screen, 'SA ready');
    await screen.observe({ action: 'start', salt: salt(), site: SITE });
    await gated(host, screen, 'click', (e) => e.role === 'link' && e.name === 'Open C');
    await waitWindow(screen, 'SC ready');
    await settle();
    c = await screen.observe({ action: 'collect' });
    assert.ok(['press', 'after_press'].includes(stampOf(c, 'k_c')), 'a click on a target that is not link_ok was declared');
    await screen.observe({ action: 'stop' });

    assert.ok(sent.some((r) => r.op === 'act'), 'the spy saw no act');
    for (const r of sent) {
      assert.ok(['tree', 'act', 'navigate'].includes(r.op), `the adapter sent ${r.op}`);
      const text = JSON.stringify(r);
      for (const word of ['declare', 'observe', 'generation', 'href', 'salt']) {
        assert.equal(text.includes(`"${word}"`), false, `the adapter's own ${r.op} request carries "${word}"`);
      }
    }
  });
});

test('linkOkTargets is checked at launch: not a list of { role, name, path, href } with an https href is LAUNCH_FAILED', async () => {
  const { launchLocalBrowser } = await local();
  const parent = mkdtempSync(join(tmpdir(), 'qv-obs-screens-'));
  try {
    for (const linkOkTargets of ['x', [{ role: 'link', name: 'Open B', path: [] }], [{ role: 'link', name: 'Open B', path: [], href: 'javascript:alert(1)' }]]) {
      let screen = null;
      let code = null;
      try {
        screen = await launchLocalBrowser({ slug: 'fixture', hosts: [ALLOWED], slot: 0, fixtures: OBSERVE_SCREEN_PAGES, parentDir: parent, linkOkTargets });
      } catch (error) {
        code = error?.code ?? 'thrown';
      } finally {
        await screen?.close().catch(() => undefined);
      }
      assert.equal(code, 'LAUNCH_FAILED', `linkOkTargets ${JSON.stringify(linkOkTargets)} was taken`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
