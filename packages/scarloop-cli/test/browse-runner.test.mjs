// Test T1: the local runner and its host side for a screen launched with `purpose: 'browse'`, on a real headless
// Chromium, fixture pages only (https://fixture.scarloop.test, infrastructure/browser-runner/fixtures/browse-pages.mjs).
// No model, no network.
//
//   D7 (a) a browse read carries link addresses: https only, no user:password, at most 512 characters; a credential-shaped
//          address part is marked `hrefRedacted` (the exact href stays for the host's follow, D7 a), a credential-shaped
//          id / name / for / data-testid / method is not sent at all
//   D7 (b) a browse read is cut, never refused, at 2,000 elements or 4 MiB of tree, in document order, and says so
//          (`truncated` in the reply and on the root); a sign-up screen never cuts (the runner refuses `truncate` there)
//   D7 (c) `navigate` replies { url, status } and the adapter's guarded perform returns it
//   D7 (d) on a browse screen the node limit has its own code and words; a sign-up screen keeps SNAPSHOT_TOO_LARGE for both
//   D7 (e) a browse read says how many main-frame requests are in flight and how long the page has been quiet
//   D2     the CLI refuses `act` on a browse screen before the runner (I1 is a runtime guard)
//   and a cut read is never learned: the page reader refuses it Sign-up screens are the runner's existing callers:
// every row that names one shows its behaviour is unchanged.
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BIG_VALUE_CHARS, BROWSE_FIXTURE_PAGES, FIVE_HUNDRED, LATE_DATA_MS, LINK_TOKEN, LONG_QUERY, MANY_LINKS, SECRET_ID,
} from '../../../infrastructure/browser-runner/fixtures/browse-pages.mjs';
import { withRawRunner } from './raw-runner.mjs';

process.env.NODE_ENV = 'test';
const root = new URL('..', import.meta.url).pathname;
const CHROMIUM = '/opt/homebrew/bin/chromium';
process.env.SCARLOOP_CHROMIUM = CHROMIUM;
const FIXTURE = 'https://fixture.scarloop.test';
const SITE = 'fixture.scarloop.test';
const MIB = 1024 * 1024;

// These rows are meant to run the browser: a missing part fails (never skips).
test('the browser parts exist: Chromium, playwright-core and the built runner', () => {
  assert.ok(existsSync(CHROMIUM), `no Chromium at ${CHROMIUM}`);
  assert.ok(existsSync(join(root, 'node_modules/playwright-core/package.json')), 'playwright-core is missing (npm run build links it)');
  assert.ok(existsSync(join(root, 'dist/browser-runner.mjs')), 'dist/browser-runner.mjs is missing (npm run build)');
});

const local = () => import('../src/browser-local.mjs');
const hostBundle = () => import(join(root, 'dist/browser-host.mjs'));

/** One screen for one test (purpose 'browse' or the sign-up default), closed and its parent removed in `finally`. */
async function withScreen(purpose, body) {
  const { launchLocalBrowser } = await local();
  const parent = mkdtempSync(join(tmpdir(), 'qv-browse-'));
  let screen = null;
  try {
    screen = await launchLocalBrowser({
      slug: 'fixture', hosts: ['allowed.example'], slot: 0, fixtures: BROWSE_FIXTURE_PAGES, parentDir: parent,
      ...(purpose ? { purpose } : {}),
    });
    await body({ screen, host: await hostBundle() });
  } finally {
    await screen?.close().catch(() => undefined);
    rmSync(parent, { recursive: true, force: true });
  }
}

const AUTONOMY = { level: 3, caps: { maxActionsPerHour: 1_000 } };

/** A gated navigation through the adapter's guarded perform, as the browse host will do it; returns perform's result. */
async function navigate(host, screen, url) {
  const cap = await screen.adapter.capture('browser');
  const snapshot = host.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root, windowRedacted: cap.windowRedacted });
  const bar = snapshot.elements.find((e) => e.role === 'addressbar');
  assert.ok(bar, 'no address bar');
  const verdict = host.evaluateGate({
    snapshot, policy: undefined, autonomy: AUTONOMY,
    action: { verb: 'navigate', ref: bar.ref, perceivedRole: bar.role, perceivedName: bar.name, payload: { value: url }, reversibility: 'reversible' },
  });
  assert.equal(verdict.allowed, true, verdict.reason);
  return screen.adapter.performAt(screen.adapter.page)({
    verb: 'navigate', target: { role: bar.role, name: bar.name, path: bar.path }, payload: url, receipt: verdict.receipt,
  });
}

/** A gated press of the element `pick` finds. */
async function press(host, screen, pick) {
  const cap = await screen.adapter.capture('browser');
  const snapshot = host.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root, windowRedacted: cap.windowRedacted });
  const el = snapshot.elements.find(pick);
  assert.ok(el, 'no element to press');
  const verdict = host.evaluateGate({
    snapshot, policy: undefined, autonomy: AUTONOMY,
    action: { verb: 'click', ref: el.ref, perceivedRole: el.role, perceivedName: el.name, reversibility: 'reversible' },
  });
  assert.equal(verdict.allowed, true, verdict.reason);
  return screen.adapter.perform({ verb: 'click', target: { role: el.role, name: el.name, path: el.path }, receipt: verdict.receipt });
}

const nodesOf = (n, out = []) => { out.push(n); for (const k of n.children ?? []) nodesOf(k, out); return out; };
const named = (rootNode, role, name) => nodesOf(rootNode).find((n) => n.role === role && n.name === name);
const codeOf = async (p) => { try { await p; return null; } catch (e) { return { code: e.code, message: e.message }; } };

async function readerOf() {
  const { createPageReader } = await import('../src/site-memory/page-reader.mjs');
  const sub = randomBytes(32);
  return createPageReader({ subkeyFor: () => sub, keyId: randomBytes(8).toString('hex') });
}
let seq = 0;
const ctx = () => ({ site: SITE, runId: 'w1a-test', auditSeq: seq++, at: Date.now() });

// ---------------------------------------------------------------------------------------------------------------
// D7 (a): link addresses and element attributes.

test('T1 attrs: a browse read carries https link addresses only, resolved, no user:password, at most 512 characters; credential-shaped parts are marked or not sent; a sign-up read carries none', async () => {
  let browseRoot;
  await withScreen('browse', async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/links`);
    browseRoot = (await screen.adapter.capture('browser')).root;
    const link = (name) => named(browseRoot, 'link', name);
    // resolved against the page; ids and test ids kept
    assert.deepEqual(link('Plain').attrs, { href: `${FIXTURE}/docs/a`, id: 'nav-a', 'data-testid': 'go-a' });
    assert.equal(link('With query').attrs.href, `${FIXTURE}/docs/b?topic=x&lang=en`);
    // https only: no http, javascript, mailto or data address is ever sent
    for (const name of ['Plain http', 'Script link', 'Mail', 'Data link']) {
      assert.ok(link(name), `the link ${name} is not in the read`);
      assert.equal(link(name).attrs?.href, undefined, `${name} carries an address`);
    }
    // a user:password part is never sent: the link has no address at all
    assert.equal(link('Userinfo').attrs?.href, undefined, 'a user:password address was sent');
    // over 512 characters: not sent
    assert.equal(link('Long').attrs?.href, undefined, 'a 600-character address was sent');
    assert.equal(JSON.stringify(browseRoot).includes(LONG_QUERY), false);
    // a credential-shaped query value: the exact href stays (the host follows it), marked so it is never shown
    assert.equal(link('Reset').attrs.href, `${FIXTURE}/reset?token=${LINK_TOKEN}`);
    assert.equal(link('Reset').attrs.hrefRedacted, 'credential_pattern');
    assert.equal(link('Plain').attrs.hrefRedacted, undefined, 'a plain address was marked');
    assert.equal(link('With query').attrs.hrefRedacted, undefined, 'a plain query was marked');
    // review M2: the path and the fragment are what a person or model would read; a query is judged as name=value
    assert.equal(link('Reset path').attrs.href, `${FIXTURE}/reset/${LINK_TOKEN}`);
    assert.equal(link('Reset path').attrs.hrefRedacted, 'credential_pattern', 'a credential in the path was not marked');
    assert.equal(link('Callback').attrs.href, `${FIXTURE}/cb#access_token=${LINK_TOKEN}`);
    assert.equal(link('Callback').attrs.hrefRedacted, 'credential_pattern', 'a credential in the fragment was not marked');
    assert.equal(link('Query one').attrs.hrefRedacted, 'credential_pattern', '?token=abc123 was not marked');
    assert.equal(link('Query two').attrs.hrefRedacted, 'credential_pattern', '?password=hunter2 was not marked');
    // a method is sent with its link
    assert.equal(link('Delete').attrs['data-method'], 'delete');
    assert.equal(link('Turbo').attrs['data-turbo-method'], 'post');
    // for / id / name on a form
    assert.equal(named(browseRoot, 'label', 'Search')?.attrs?.for, 'q');
    const field = nodesOf(browseRoot).find((n) => n.role === 'textfield');
    assert.deepEqual(field.attrs, { id: 'q', name: 'q' });
    // a credential-shaped id is not sent; a long plain one (500 characters) is
    assert.equal(JSON.stringify(browseRoot).includes(SECRET_ID), false, 'a credential-shaped id was sent');
    assert.equal(named(browseRoot, 'div', 'Box')?.attrs, undefined);
    assert.equal(named(browseRoot, 'div', 'Long id')?.attrs?.id.length, 500);
  });
  // The page reader can now judge links: safe links are found on a browse read.
  const reader = await readerOf();
  const facts = reader.read({ url: `${FIXTURE}/links`, title: 'Links', root: browseRoot }, ctx()).facts ?? [];
  assert.ok(facts.filter((f) => f.kind === 'link_safe_at').length >= 2, 'no link_safe_at from a browse read');

  await withScreen(undefined, async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/links`);
    const signupRoot = (await screen.adapter.capture('browser')).root;
    assert.equal(nodesOf(signupRoot).some((n) => n.attrs !== undefined), false, 'a sign-up read carries attributes');
    const r = (await readerOf()).read({ url: `${FIXTURE}/links`, title: 'Links', root: signupRoot }, ctx());
    assert.equal((r.facts ?? []).filter((f) => f.kind === 'link_safe_at').length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// D7 (b): the cut read; a cut read is never learned.

test('T1 cut by elements: a browse read of 2,500 links is cut at 2,000 elements in document order and says so; the page reader refuses to learn it; a sign-up screen refuses the page whole', async () => {
  await withScreen('browse', async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/many`);
    const cap = await screen.adapter.capture('browser');
    assert.equal(screen.adapter.readState.truncated, true, 'the reply does not say the read was cut');
    assert.equal(cap.root.truncated, true, 'the cut read\'s root does not say it was cut');
    const snap = host.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root });
    assert.ok(snap.elements.length <= 2_000 && snap.elements.length > 1_900, `${snap.elements.length} elements after the cut`);
    // document order: the first links are kept, the last are cut
    assert.ok(named(cap.root, 'link', 'item 1'));
    assert.ok(named(cap.root, 'link', 'item 1500'));
    assert.equal(named(cap.root, 'link', `item ${MANY_LINKS}`), undefined);
    const learned = (await readerOf()).read({ url: `${FIXTURE}/many`, title: 'Many', root: cap.root }, ctx());
    // A count, not a deepEqual: the diff of thousands of facts is too large to print (it killed the test process).
    assert.equal(learned.facts?.length ?? 0, 0, `a cut read was learned (${learned.facts?.length} facts)`);
    assert.match(String(learned.failed), /cut/);
    // a page under the cut is read whole and is not marked
    await navigate(host, screen, `${FIXTURE}/five-hundred`);
    const whole = await screen.adapter.capture('browser');
    assert.equal(screen.adapter.readState.truncated, false);
    assert.equal(whole.root.truncated, undefined);
    assert.ok(named(whole.root, 'link', `item ${FIVE_HUNDRED}`));
    const uncut = (await readerOf()).read({ url: `${FIXTURE}/five-hundred`, title: 'Five hundred', root: whole.root }, ctx());
    assert.ok((uncut.facts ?? []).some((f) => f.kind === 'page'), 'an uncut read was not learned');
  });
  await withScreen(undefined, async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/five-hundred`);
    const refused = await codeOf(screen.adapter.capture('browser'));
    assert.equal(refused?.code, 'SNAPSHOT_TOO_LARGE');
    assert.match(refused.message, /elements \(limit 400\)/);
    assert.equal(screen.adapter.readState.truncated, null, 'a sign-up read reports a cut');
  });
});

test('T1 cut on a sign-up screen: the runner refuses a `truncate` request from a screen not launched for browse', async () => {
  await withRawRunner(async ({ req }) => {
    for (const [path, html] of Object.entries(BROWSE_FIXTURE_PAGES)) {
      if (typeof html === 'string') assert.equal((await req({ op: 'fixture', path, html })).ok, true);
    }
    assert.equal((await req({ op: 'navigate', url: `${FIXTURE}/many`, expectOrigin: 'about:blank' })).ok, true);
    const cut = await req({ op: 'tree', truncate: true });
    assert.equal(cut.ok, false, 'a sign-up screen served a cut read');
    assert.equal(cut.code, 'BAD_REQUEST');
    const plain = await req({ op: 'tree' });
    assert.equal(plain.code, 'SNAPSHOT_TOO_LARGE', 'the sign-up read of 2,500 links changed');
  });
});

test('T1 cut by bytes: a browse read over 4 MiB of tree is cut under 4 MiB, in document order, and says so', async () => {
  await withScreen('browse', async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/heavy`);
    const cap = await screen.adapter.capture('browser');
    const bytes = Buffer.byteLength(JSON.stringify(cap.root));
    assert.equal(screen.adapter.readState.truncated, true, 'a read over 4 MiB was not cut');
    assert.equal(cap.root.truncated, true);
    assert.ok(bytes <= 4 * MIB, `the cut read is ${bytes} bytes`);
    assert.ok(bytes > 3 * MIB, `the cut read is only ${bytes} bytes`);
    assert.ok(named(cap.root, 'div', 'row 0'), 'the first rows were cut');
    assert.equal(named(cap.root, 'div', 'row 8999'), undefined, 'the last row was kept');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// D7 (d): the size codes.

test('T1 size codes: a browse screen words the node limit as DOM_TOO_LARGE "the page is too large to read"; a sign-up screen keeps SNAPSHOT_TOO_LARGE for both limits', async () => {
  await withScreen('browse', async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/huge`);
    const r = await codeOf(screen.adapter.capture('browser'));
    assert.deepEqual(r, { code: 'DOM_TOO_LARGE', message: 'the page is too large to read' });
  });
  await withScreen(undefined, async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/huge`);
    const r = await codeOf(screen.adapter.capture('browser'));
    assert.equal(r?.code, 'SNAPSHOT_TOO_LARGE');
    assert.match(r.message, /20000 visible nodes/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// D7 (c): navigate's status, returned through the guarded perform.

// A redirect chain cannot be served here: the fixture route never sees the request a 302 leads to, so "the last status
// of the chain" is shown live by the W0 phase b probe instead.
test('T1 status: the guarded perform returns { url, status }: 200, 404, and null for a same-document navigation; a sign-up screen\'s reply is { url } as before', async () => {
  await withScreen('browse', async ({ screen, host }) => {
    assert.deepEqual(await navigate(host, screen, `${FIXTURE}/docs/a`), { url: `${FIXTURE}/docs/a`, status: 200 });
    assert.deepEqual(await navigate(host, screen, `${FIXTURE}/nowhere`), { url: `${FIXTURE}/nowhere`, status: 404 });
    await navigate(host, screen, `${FIXTURE}/docs/a`);
    assert.deepEqual(await navigate(host, screen, `${FIXTURE}/docs/a#part`), { url: `${FIXTURE}/docs/a#part`, status: null });
  });
  await withScreen(undefined, async ({ screen, host }) => {
    assert.deepEqual(await navigate(host, screen, `${FIXTURE}/docs/a`), { url: `${FIXTURE}/docs/a` });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// D7 (e): main-frame requests in flight.

test('T1 in flight: a browse read of a skeleton counts its data request in flight (quiet 0), then 0 in flight and quiet for 500 ms once the data landed; a sign-up read reports neither', async () => {
  await withScreen('browse', async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/skeleton`);
    await screen.adapter.capture('browser');
    const first = screen.adapter.readState;
    assert.ok(first.inFlight >= 1, `the data request was not counted (inFlight ${first.inFlight})`);
    assert.equal(first.quietMs, 0);
    const end = Date.now() + LATE_DATA_MS + 5_000;
    let cap;
    for (;;) {
      cap = await screen.adapter.capture('browser');
      const s = screen.adapter.readState;
      if (s.inFlight === 0 && s.quietMs >= 500) break;
      assert.ok(Date.now() < end, `never quiet: ${JSON.stringify(s)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(named(cap.root, 'p', 'the data landed'), 'quiet before the data landed');
  });
  await withScreen(undefined, async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/skeleton`);
    await screen.adapter.capture('browser');
    assert.deepEqual(screen.adapter.readState, { truncated: null, inFlight: null, quietMs: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// D2 / I1: act is refused before the runner on a browse screen.

test('T1 act on a browse screen: the CLI refuses the press before the runner, and the page shows it never happened; the same press on a sign-up screen changes the page', async () => {
  await withScreen('browse', async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/press`);
    const r = await codeOf(press(host, screen, (e) => e.role === 'button' && e.name === 'Change'));
    assert.equal(r?.code, 'BAD_REQUEST');
    assert.match(r.message, /act is refused before the runner/, 'the refusal did not come from the CLI');
    const after = await screen.adapter.capture('browser');
    assert.equal(after.window, 'Press', 'the press reached the page');
    assert.ok(named(after.root, 'p', 'not pressed'));
  });
  await withScreen(undefined, async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/press`);
    await press(host, screen, (e) => e.role === 'button' && e.name === 'Change');
    const after = await screen.adapter.capture('browser');
    assert.equal(after.window, 'Pressed', 'the fixture cannot show a press');
  });
});

test('T1 runner refusal (review m2): a runner launched for browse refuses act and person itself; a sign-up runner still takes a person\'s input', async () => {
  await withRawRunner(async ({ req }) => {
    const act = await req({ op: 'act', verb: 'click', target: { role: 'button', name: 'x', path: [] }, expectOrigin: 'about:blank', expectUrl: 'about:blank', expectDocument: 'x' });
    assert.equal(act.ok, false);
    assert.equal(act.code, 'BAD_REQUEST');
    assert.match(act.message, /the runner refuses act and person on a browse screen/);
    const person = await req({ op: 'person', input: { kind: 'click', x: 1, y: 1 } });
    assert.equal(person.ok, false, 'a browse runner took a person\'s input');
    assert.match(person.message, /the runner refuses act and person on a browse screen/);
  }, { env: { SCARLOOP_SCREEN_PURPOSE: 'browse' } });
  await withRawRunner(async ({ req }) => {
    assert.equal((await req({ op: 'person', input: { kind: 'click', x: 1, y: 1 } })).ok, true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Review M1: what one read may hand the runner.

test('T1 read bound (review M1): a 20 MiB textarea value crosses as at most 2,000 characters and the page is read; a page whose walk passes 8 MiB is DOM_TOO_LARGE', async () => {
  await withScreen('browse', async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/big-value`);
    // Time is not asserted: laying out 20 MiB of text costs the page seconds (about 5 s here) whatever crosses over.
    const cap = await screen.adapter.capture('browser');
    const field = nodesOf(cap.root).find((n) => n.role === 'textarea');
    assert.ok(field, 'the textarea is not in the read');
    assert.ok(typeof field.value === 'string' && field.value.length > 0 && field.value.length <= 2_000,
      `the value crossed as ${field.value?.length} characters (of ${BIG_VALUE_CHARS})`);
    await navigate(host, screen, `${FIXTURE}/too-big`);
    const r = await codeOf(screen.adapter.capture('browser'));
    assert.deepEqual(r, { code: 'DOM_TOO_LARGE', message: 'the page is too large to read' });
  });
});

test('T1 blocked request (review m3): a request the route aborts leaves the in-flight count; the page goes quiet', async () => {
  await withScreen('browse', async ({ screen, host }) => {
    await navigate(host, screen, `${FIXTURE}/blocked`);
    await new Promise((r) => setTimeout(r, 1_500));
    const cap = await screen.adapter.capture('browser');
    assert.ok(named(cap.root, 'p', 'blocked'), 'the request was not refused');
    const s = screen.adapter.readState;
    assert.equal(s.inFlight, 0, `the aborted request is still counted in flight (${s.inFlight})`);
    assert.ok(s.quietMs >= 500, `quiet only ${s.quietMs} ms`);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Launch and source rows (no browser).

test('T1 purpose: only "browse" (or none, the sign-up default) launches', async () => {
  const { launchLocalBrowser } = await local();
  for (const purpose of ['other', 'Browse', 42, null]) {
    const r = await codeOf(launchLocalBrowser({ slug: 'fixture', hosts: ['allowed.example'], fixtures: {}, purpose }));
    assert.equal(r?.code, 'LAUNCH_FAILED', `purpose ${JSON.stringify(purpose)} launched`);
  }
});

test('T1 source: container mode and the sign-up path are untouched (the purpose is read in local mode only; the container builds its Runner without it)', () => {
  const runner = readFileSync(join(root, '../../infrastructure/browser-runner/runner.ts'), 'utf8');
  const fn = (name) => {
    const start = runner.indexOf(`async function ${name}(`);
    const rest = runner.slice(start + 1);
    const ends = [rest.indexOf('\nasync function '), rest.indexOf('\nmain().catch')].filter((i) => i >= 0);
    return runner.slice(start, start + 1 + Math.min(...ends));
  };
  assert.match(fn('main'), /new Runner\(context, page, fixturesOn\);/);
  assert.equal(fn('main').includes('SCARLOOP_SCREEN_PURPOSE'), false);
  assert.equal((runner.match(/process\.env\.SCARLOOP_SCREEN_PURPOSE/g) ?? []).length, 1);
  assert.ok(fn('mainLocal').includes('process.env.SCARLOOP_SCREEN_PURPOSE'));
  const bl = readFileSync(join(root, 'src/browser-local.mjs'), 'utf8');
  assert.match(bl, /purpose === 'browse' \? \{ SCARLOOP_SCREEN_PURPOSE: 'browse' \} : \{\}/);
});
