// Why: for site app.example.com the sibling api.example.com (the usual API host) is the same site and its JSON must be
// readable; alice.github.io and bob.github.io are two sites; a site key that is itself a public suffix (github.io) or
// an IP address or a dotless name owns only exactly itself.
//
// The decided shape (round Tm):
//   site-memory/psl.mjs     ownHostRule(siteKey) -> { domain: registrableDomain(siteKey), exactOnly }
//   browser-local.mjs       observeStartRequest({ salt, site }) -> { op:'observe', action:'start', salt, site, domain,
//                           exactOnly }, built with ownHostRule (the host computes; the runner holds no list);
//                           screen.observe({ action: 'start', ... }) sends it
//   browser-runner/observe.ts  ownHostMatcher({ site, domain, exactOnly }) -> (host) => boolean, or null when the site
//                           does not lie under the domain or the domain is not a host name
//   runner.ts observe start validates salt, site, domain and exactOnly; BAD_REQUEST (no request value in the message)
//                           when ownHostMatcher gives null or domain/exactOnly are missing
//
// m1: these tests run the browser and FAIL (never skip) when Chromium or playwright-core is missing, and the linked
// playwright-core must be the version package.json pins.
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OBSERVE_FIXTURE_PAGES } from '../../../infrastructure/browser-runner/fixtures/local-pages.mjs';
import { ownHostRule } from '../src/site-memory/psl.mjs';
import { RAW_CHROMIUM, withRawRunner } from './raw-runner.mjs';

process.env.NODE_ENV = 'test';
const root = new URL('..', import.meta.url).pathname;
const CHROMIUM = process.env.SCARLOOP_CHROMIUM ?? RAW_CHROMIUM;
const FIXTURE = 'https://fixture.scarloop.test';
const SITE = 'fixture.scarloop.test';
const TESTING = new URL('./dist/observe-testing.mjs', import.meta.url);

async function matcherFn() {
  let mod;
  try {
    mod = await import(TESTING.href);
  } catch (error) {
    assert.fail(`test/dist/observe-testing.mjs could not be loaded (node scripts/build-observe.mjs): ${String(error?.message ?? error).split('\n')[0]}`);
  }
  assert.equal(typeof mod.ownHostMatcher, 'function', 'observe-testing does not export ownHostMatcher');
  return mod.ownHostMatcher;
}

const salt = () => randomBytes(32).toString('hex');

// ---------------------------------------------------------------------------------------------------------------------
// m1: the browser parts.

test('m1: the browser parts exist: Chromium and packages/scarloop-cli/node_modules/playwright-core', () => {
  assert.ok(existsSync(CHROMIUM), `no Chromium at ${CHROMIUM}`);
  assert.ok(existsSync(join(root, 'node_modules/playwright-core/package.json')),
    'playwright-core is missing at packages/scarloop-cli/node_modules/playwright-core');
});

test('m1: the linked playwright-core is 1.64.1, the version package.json optionalDependencies pins', () => {
  const pinned = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).optionalDependencies?.['playwright-core'];
  assert.equal(pinned, '1.64.1', `package.json pins playwright-core ${pinned}`);
  const file = join(root, 'node_modules/playwright-core/package.json');
  assert.ok(existsSync(file), 'playwright-core is missing at packages/scarloop-cli/node_modules/playwright-core');
  const linked = JSON.parse(readFileSync(file, 'utf8')).version;
  assert.equal(linked, pinned, `node_modules/playwright-core is ${linked}, package.json pins ${pinned}`);
});

// ---------------------------------------------------------------------------------------------------------------------
// (a) ownHostRule: the pinned list decides.

test('(a) ownHostRule: the registrable domain by the pinned list, exactOnly only for a suffix, an IP address or a dotless name', () => {
  const cases = [
    ['app.example.com', { domain: 'example.com', exactOnly: false }],
    ['example.com', { domain: 'example.com', exactOnly: false }],
    ['a.b.example.com', { domain: 'example.com', exactOnly: false }],
    ['app.example.co.uk', { domain: 'example.co.uk', exactOnly: false }],
    // A private-section suffix: the registrable domain is the tenant itself.
    ['alice.github.io', { domain: 'alice.github.io', exactOnly: false }],
    ['sub.alice.github.io', { domain: 'alice.github.io', exactOnly: false }],
    // A site key that is itself a public suffix (private and ICANN sections) owns only exactly itself.
    ['github.io', { domain: 'github.io', exactOnly: true }],
    ['co.uk', { domain: 'co.uk', exactOnly: true }],
    ['127.0.0.1', { domain: '127.0.0.1', exactOnly: true }],
    ['localhost', { domain: 'localhost', exactOnly: true }],
    // The fixture host (no list entry for `test`: the implicit `*` rule).
    ['fixture.scarloop.test', { domain: 'scarloop.test', exactOnly: false }],
    // Upper case and a trailing dot are normalised.
    ['App.Example.COM.', { domain: 'example.com', exactOnly: false }],
    ['ALICE.GitHub.IO', { domain: 'alice.github.io', exactOnly: false }],
    ['GitHub.io.', { domain: 'github.io', exactOnly: true }],
  ];
  for (const [site, want] of cases) assert.deepEqual(ownHostRule(site), want, `ownHostRule(${site})`);
});

// ---------------------------------------------------------------------------------------------------------------------
// (b) ownHostMatcher: the runner's test from the rule.

test('(b) ownHostMatcher, site app.example.com under example.com: the domain and its subdomains are own, look-alikes are not', async () => {
  const ownHostMatcher = await matcherFn();
  const own = ownHostMatcher({ site: 'app.example.com', domain: 'example.com', exactOnly: false });
  assert.equal(typeof own, 'function', 'no matcher for a site under its domain');
  for (const h of ['api.example.com', 'example.com', 'a.b.example.com', 'app.example.com']) assert.equal(own(h), true, `${h} is not own`);
  for (const h of ['evil-example.com', 'example.com.evil.net', 'example.org', 'com', '']) assert.equal(own(h), false, `${h} is own`);
});

test('(b) ownHostMatcher, site alice.github.io (private suffix): bob.github.io is another site; alice\'s subdomains are own', async () => {
  const ownHostMatcher = await matcherFn();
  const own = ownHostMatcher({ site: 'alice.github.io', domain: 'alice.github.io', exactOnly: false });
  assert.equal(typeof own, 'function', 'no matcher for alice.github.io');
  assert.equal(own('bob.github.io'), false, 'bob.github.io is own for alice.github.io');
  assert.equal(own('github.io'), false, 'the suffix itself is own');
  assert.equal(own('sub.alice.github.io'), true);
  assert.equal(own('alice.github.io'), true);
});

test('(b) ownHostMatcher, exactOnly: only the site itself is own (a suffix, an IP address, a dotless name)', async () => {
  const ownHostMatcher = await matcherFn();
  const suffix = ownHostMatcher({ site: 'github.io', domain: 'github.io', exactOnly: true });
  assert.equal(typeof suffix, 'function', 'no matcher for an exactOnly suffix');
  assert.equal(suffix('github.io'), true);
  assert.equal(suffix('x.github.io'), false, 'a tenant of the suffix is own');
  const ip = ownHostMatcher({ site: '127.0.0.1', domain: '127.0.0.1', exactOnly: true });
  assert.equal(typeof ip, 'function', 'no matcher for an IP address');
  assert.equal(ip('127.0.0.1'), true);
  assert.equal(ip('127.0.0.10'), false);
  const dotless = ownHostMatcher({ site: 'localhost', domain: 'localhost', exactOnly: true });
  assert.equal(typeof dotless, 'function', 'no matcher for localhost');
  assert.equal(dotless('localhost'), true);
  assert.equal(dotless('a.localhost'), false);
  // exactOnly with a site under a wider domain still means exactly the site.
  const exact = ownHostMatcher({ site: 'fixture.scarloop.test', domain: 'scarloop.test', exactOnly: true });
  assert.equal(typeof exact, 'function');
  assert.equal(exact('fixture.scarloop.test'), true);
  assert.equal(exact('scarloop.test'), false);
  assert.equal(exact('api.scarloop.test'), false);
});

test('(b) ownHostMatcher is null when the site does not lie under the domain or the domain is not a host name', async () => {
  const ownHostMatcher = await matcherFn();
  const nulls = [
    { site: 'app.example.com', domain: 'example.org', exactOnly: false },
    { site: 'app.example.com', domain: 'ample.com', exactOnly: false },
    { site: 'example.com', domain: 'app.example.com', exactOnly: false },
    { site: 'fixture.scarloop.test', domain: 'other.test', exactOnly: false },
    { site: 'fixture.scarloop.test', domain: 'other.test', exactOnly: true },
    { site: 'app.example.com', domain: '', exactOnly: false },
    { site: 'app.example.com', domain: 'example.com/x', exactOnly: false },
    { site: 'app.example.com', domain: 'exa mple.com', exactOnly: false },
    { site: 'app.example.com', domain: 42, exactOnly: false },
    { site: 'app.example.com', domain: undefined, exactOnly: false },
  ];
  for (const rule of nulls) assert.equal(ownHostMatcher(rule), null, `a matcher for ${JSON.stringify(rule)}`);
});

// ---------------------------------------------------------------------------------------------------------------------
// (c) observeStartRequest: the host builds the start from ownHostRule.

test('(c) observeStartRequest builds exactly { op, action, salt, site, domain, exactOnly } from ownHostRule', async () => {
  const { observeStartRequest } = await import('../src/browser-local.mjs');
  assert.equal(typeof observeStartRequest, 'function', 'browser-local.mjs does not export observeStartRequest');
  const s = salt();
  for (const site of ['app.example.com', 'alice.github.io', 'github.io', SITE]) {
    const want = { op: 'observe', action: 'start', salt: s, site, ...ownHostRule(site) };
    assert.deepEqual(observeStartRequest({ salt: s, site }), want, `observeStartRequest for ${site}`);
  }
  assert.deepEqual(observeStartRequest({ salt: s, site: 'app.example.com' }),
    { op: 'observe', action: 'start', salt: s, site: 'app.example.com', domain: 'example.com', exactOnly: false });
  assert.deepEqual(observeStartRequest({ salt: s, site: 'alice.github.io' }),
    { op: 'observe', action: 'start', salt: s, site: 'alice.github.io', domain: 'alice.github.io', exactOnly: false });
  assert.deepEqual(observeStartRequest({ salt: s, site: 'github.io' }),
    { op: 'observe', action: 'start', salt: s, site: 'github.io', domain: 'github.io', exactOnly: true });
});

// ---------------------------------------------------------------------------------------------------------------------
// (e) the pinned list is in the live path (source).

test('(e) source: browser-local.mjs imports ownHostRule from the psl module, observeStartRequest calls it and screen.observe\'s start uses observeStartRequest', () => {
  const source = readFileSync(join(root, 'src/browser-local.mjs'), 'utf8');
  assert.match(source, /import\s*\{[^}]*\bownHostRule\b[^}]*\}\s*from\s*'\.\/site-memory\/psl\.mjs'/,
    'browser-local.mjs does not import ownHostRule from ./site-memory/psl.mjs');
  const fnStart = source.indexOf('export function observeStartRequest(');
  assert.ok(fnStart >= 0, 'no observeStartRequest function');
  const fnBody = source.slice(fnStart, source.indexOf('\n}\n', fnStart));
  assert.match(fnBody, /ownHostRule\(/, 'observeStartRequest does not call ownHostRule');
  const obsStart = source.indexOf('const observe = async');
  assert.ok(obsStart >= 0, 'no screen.observe in launchLocalBrowser');
  const obsBody = source.slice(obsStart, source.indexOf('\n  };\n', obsStart));
  assert.match(obsBody, /observeStartRequest\(/, 'screen.observe does not build its start with observeStartRequest');
});

// ---------------------------------------------------------------------------------------------------------------------
// (d) the runner path, real headless Chromium.

async function setup(req) {
  for (const [path, value] of Object.entries(OBSERVE_FIXTURE_PAGES)) {
    const r = await req(typeof value === 'string' ? { op: 'fixture', path, html: value } : { op: 'fixture', path, response: value });
    assert.equal(r.ok, true, `fixture ${path}: ${r.code} ${r.message}`);
  }
}

async function waitTitle(req, title, ms = 10_000) {
  const end = Date.now() + ms;
  let last = null;
  for (;;) {
    const t = await req({ op: 'tree' });
    if (t.ok && t.title === title) return t;
    last = t.ok ? t.title : `${t.code}`;
    if (Date.now() > end) assert.fail(`timed out waiting for the title "${title}" (last: ${last})`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function go(req, path) {
  const t = await req({ op: 'tree' });
  assert.equal(t.ok, true, t.message);
  const pins = t.url === 'about:blank'
    ? { expectOrigin: 'about:blank' }
    : { expectOrigin: new URL(t.url).origin, expectUrl: t.url, expectDocument: t.documentId };
  const r = await req({ op: 'navigate', url: `${FIXTURE}${path}`, ...pins });
  assert.equal(r.ok, true, `navigate ${path}: ${r.code} ${r.message}`);
}

/** One visit of /obs/tickets under the given start; returns the one JSON data record. */
async function dataRecord(req, start) {
  const s = await req({ op: 'observe', action: 'start', ...start });
  assert.equal(s.ok, true, `observe start ${JSON.stringify({ ...start, salt: '…' })}: ${s.code} ${s.message}`);
  await go(req, '/obs/tickets');
  await waitTitle(req, 'Tickets ready');
  await new Promise((r) => setTimeout(r, 400));
  const c = await req({ op: 'observe', action: 'collect' });
  assert.equal(c.ok, true, `collect: ${c.code} ${c.message}`);
  const data = c.records.filter((r) => r.method === 'GET' && r.media === 'json');
  assert.equal(data.length, 1, `${data.length} JSON records`);
  const stop = await req({ op: 'observe', action: 'stop' });
  assert.equal(stop.ok, true, stop.message);
  return data[0];
}

test('(d) runner: start with the PSL rule (domain scarloop.test) is taken and the fixture data call is own; exactOnly keeps the fixture host own', async () => {
  await withRawRunner(async ({ req }) => {
    await setup(req);
    const wide = await dataRecord(req, { salt: salt(), site: SITE, domain: 'scarloop.test', exactOnly: false });
    assert.equal(wide.own, true, 'the fixture data call is not own under domain scarloop.test');
    const exact = await dataRecord(req, { salt: salt(), site: SITE, domain: 'scarloop.test', exactOnly: true });
    assert.equal(exact.own, true, 'the fixture data call is not own with exactOnly');
  }, { hosts: [SITE] });
});

test('(d) runner: a start whose site is not under its domain, or with no domain, or a bad exactOnly, is BAD_REQUEST and its message carries no request value', async () => {
  await withRawRunner(async ({ req }) => {
    await setup(req);
    const s = salt();
    const bad = [
      [{ salt: s, site: SITE, domain: 'other.test', exactOnly: false }, 'a domain the site is not under'],
      [{ salt: s, site: SITE, domain: 'other.test', exactOnly: true }, 'a domain the site is not under (exactOnly)'],
      [{ salt: s, site: SITE }, 'no domain (an old caller)'],
      [{ salt: s, site: SITE, exactOnly: false }, 'no domain'],
      [{ salt: s, site: SITE, domain: 'scarloop.test' }, 'no exactOnly'],
      [{ salt: s, site: SITE, domain: 'scarloop.test', exactOnly: 'yes' }, 'an exactOnly that is not a boolean'],
      [{ salt: s, site: SITE, domain: 'scarloop.test/other.test', exactOnly: false }, 'a domain that is not a host name'],
      [{ salt: s, site: SITE, domain: 42, exactOnly: false }, 'a domain that is not a string'],
    ];
    for (const [start, why] of bad) {
      const r = await req({ op: 'observe', action: 'start', ...start });
      assert.equal(r.ok, false, `${why}: the start was taken`);
      assert.equal(r.code, 'BAD_REQUEST', `${why}: ${r.code}`);
      const text = JSON.stringify(r);
      for (const v of ['other.test', 'scarloop.test/', s]) assert.equal(text.includes(v), false, `${why}: the reply echoes ${v}`);
    }
    // The screen still observes after the refusals.
    const ok = await req({ op: 'observe', action: 'start', salt: salt(), site: SITE, domain: 'scarloop.test', exactOnly: false });
    assert.equal(ok.ok, true, `${ok.code} ${ok.message}`);
  }, { hosts: [SITE] });
});
