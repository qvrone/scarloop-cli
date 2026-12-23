// round Tb (design C5, C9, D15, R2-2, R2-3): link filling, grounded navigation, parameter names in link_param and app
// names in app:window refs. Written before the code: on the neutral stubs these go red by assertion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fillLink } from '../src/site-memory/link-fill.mjs';
import { groundNavigation } from '../src/site-memory/link-ground.mjs';
import { makeFact } from '../src/site-memory/facts.mjs';
import { siteSubkey } from '../src/site-memory/subkey.mjs';

const ORIGIN = 'https://app.example.com';
const SUBKEY = siteSubkey(Buffer.alloc(32, 7), 'app.example.com');

/** Parse a filled url (relative or absolute) against the site's origin; null when there is none. */
function parsed(url) {
  if (typeof url !== 'string' || url === '') return null;
  try { return new URL(url, ORIGIN); } catch { return null; }
}
const urlOf = (r) => (r !== null && typeof r === 'object' ? r.url : undefined);
const whyOf = (r) => (r !== null && typeof r === 'object' && typeof r.why === 'string' ? r.why : '');

const STATUS = [{ name: 'status', kind: 'option' }];
const OPTIONS = [
  { name: 'status', label: 'Open', value: 'open' },
  { name: 'status', label: 'Urgent', value: '3' },
  { name: 'status', label: 'Closed', value: 'closed' },
];
const Q = [{ name: 'q', kind: 'input' }];

// ---------------------------------------------------------------- (1) fillLink

test('C5: an option slot carries the VALUE of the live option whose label matches the person\'s word', () => {
  const r = fillLink({ pattern: '/tickets', slots: STATUS, inputs: { status: 'urgent' }, liveOptions: OPTIONS, subkey: SUBKEY });
  const u = parsed(urlOf(r));
  assert.ok(u, 'a url is filled');
  assert.equal(u.pathname, '/tickets');
  assert.deepEqual(u.searchParams.getAll('status'), ['3'], 'the value, not the label');
  assert.ok(!String(urlOf(r)).includes('Urgent'), 'the label never reaches the url');
});

test('C5: a label and value that differ only by case: the value is carried as the page gives it', () => {
  const opts = [{ name: 'status', label: 'Urgent', value: 'urgent' }];
  const r = fillLink({ pattern: '/tickets', slots: STATUS, inputs: { status: 'URGENT' }, liveOptions: opts, subkey: SUBKEY });
  assert.deepEqual(parsed(urlOf(r))?.searchParams.getAll('status'), ['urgent']);
});

test('C5: a word that matches no live label gives url null and a why naming the slot', () => {
  const ok = fillLink({ pattern: '/tickets', slots: STATUS, inputs: { status: 'open' }, liveOptions: OPTIONS, subkey: SUBKEY });
  assert.deepEqual(parsed(urlOf(ok))?.searchParams.getAll('status'), ['open'], 'control: a matching word fills');
  for (const word of ['urg', 'critical', 'Urgent!']) {
    const r = fillLink({ pattern: '/tickets', slots: STATUS, inputs: { status: word }, liveOptions: OPTIONS, subkey: SUBKEY });
    assert.equal(urlOf(r), null, `no label is ${JSON.stringify(word)}`);
    assert.ok(whyOf(r).includes('status'), 'the why names the slot');
  }
  const none = fillLink({ pattern: '/tickets', slots: STATUS, inputs: { status: 'open' }, liveOptions: [], subkey: SUBKEY });
  assert.equal(urlOf(none), null, 'no live options read in this run: nothing to match');
});

test('C5: an input slot takes inputs[name], encoded into exactly one component', () => {
  const nasty = ['a/../b?x=1&y=2#f', '%2F', 'a b+c', '&q=other', '#top', '../../admin', 'ü€ 東京'];
  for (const v of nasty) {
    const r = fillLink({ pattern: '/search', slots: Q, inputs: { q: v }, liveOptions: [], subkey: SUBKEY });
    const u = parsed(urlOf(r));
    assert.ok(u, `a url for ${JSON.stringify(v)}`);
    assert.equal(u.origin, ORIGIN, 'no new origin');
    assert.equal(u.pathname, '/search', 'no new path segment');
    assert.deepEqual([...u.searchParams.keys()], ['q'], 'no new parameter');
    assert.deepEqual(u.searchParams.getAll('q'), [v], 'the value round-trips inside its one parameter');
    assert.equal(u.hash, '', 'no fragment');
    assert.ok(String(urlOf(r)).includes(encodeURIComponent(v)), 'encodeURIComponent of the value');
  }
});

test('C5: control characters and values over 256 characters give url null', () => {
  const ok = fillLink({ pattern: '/search', slots: Q, inputs: { q: 'x'.repeat(256) }, liveOptions: [], subkey: SUBKEY });
  assert.deepEqual(parsed(urlOf(ok))?.searchParams.getAll('q'), ['x'.repeat(256)], 'control: 256 fills');
  for (const v of ['x'.repeat(257), 'a\u0000b', 'a\nb', 'a\rb', 'a\u007fb', 'a\tb']) {
    const r = fillLink({ pattern: '/search', slots: Q, inputs: { q: v }, liveOptions: [], subkey: SUBKEY });
    assert.equal(urlOf(r), null, `refused: length ${v.length}`);
  }
});

test('C5: a parameter in inputs that no slot names is ignored', () => {
  const r = fillLink({ pattern: '/search', slots: Q, inputs: { q: 'abc', evil: 'x', logout: '1' }, liveOptions: [], subkey: SUBKEY });
  const u = parsed(urlOf(r));
  assert.ok(u, 'a url is filled');
  assert.deepEqual([...u.searchParams.keys()], ['q']);
  assert.ok(!String(urlOf(r)).includes('evil'));
});

test('C5: an option slot and an input slot together each fill their own parameter', () => {
  const r = fillLink({
    pattern: '/tickets', slots: [...STATUS, { name: 'q', kind: 'input' }],
    inputs: { status: 'Closed', q: 'printer' }, liveOptions: OPTIONS, subkey: SUBKEY,
  });
  const u = parsed(urlOf(r));
  assert.ok(u);
  assert.deepEqual(u.searchParams.getAll('status'), ['closed']);
  assert.deepEqual(u.searchParams.getAll('q'), ['printer']);
});

test('C5: two slots with the same name give url null', () => {
  const r = fillLink({
    pattern: '/search', slots: [{ name: 'q', kind: 'input' }, { name: 'q', kind: 'input' }],
    inputs: { q: 'abc' }, liveOptions: [], subkey: SUBKEY,
  });
  assert.equal(urlOf(r), null);
  const ok = fillLink({ pattern: '/search', slots: Q, inputs: { q: 'abc' }, liveOptions: [], subkey: SUBKEY });
  assert.equal(typeof urlOf(ok), 'string', 'control: one slot fills');
});

test('C5: the fill writes nowhere: no fs import, nothing to the console', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/site-memory/link-fill.mjs', import.meta.url)), 'utf8');
  assert.ok(!/from\s+['"](?:node:)?fs(?:\/promises)?['"]/.test(src), 'link-fill.mjs imports no fs');
  assert.ok(!/import\(\s*['"](?:node:)?fs/.test(src), 'no dynamic fs import');
  const seen = [];
  const saved = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    saved[k] = console[k];
    console[k] = (...a) => { seen.push(a); };
  }
  let r;
  try {
    r = fillLink({ pattern: '/search', slots: Q, inputs: { q: 'secret words' }, liveOptions: [], subkey: SUBKEY });
  } finally {
    for (const k of Object.keys(saved)) console[k] = saved[k];
  }
  assert.equal(seen.length, 0, 'nothing printed');
  assert.equal(typeof urlOf(r), 'string', 'the url is a plain string held only by the caller');
});

// ---------------------------------------------------------------- (2) groundNavigation

const groundOf = (r) => (r !== null && typeof r === 'object' ? { grounded: r.grounded, how: r.how } : {});
const PAGE_LINKS = [
  { name: 'Tickets', href: `${ORIGIN}/tickets?page=2`, paramNames: ['page'] },
  { name: 'Reports', href: `${ORIGIN}/reports` },
  { name: 'Sign out', href: `${ORIGIN}/logout` },
  { name: 'Archive', href: `${ORIGIN}/tickets/view` },
  { name: 'Remove item', href: `${ORIGIN}/items/list`, method: 'delete' },
  { name: 'Items', href: `${ORIGIN}/items/all`, method: 'delete' },
  { name: 'Inbox', href: `${ORIGIN}/inbox?markAsRead=1` },
  { name: 'Logout plain', href: `${ORIGIN}/session/logout` },
];

test('C9: a target equal to the link filled by fillLink for this step is grounded by pattern', () => {
  const r = fillLink({ pattern: '/tickets', slots: STATUS, inputs: { status: 'urgent' }, liveOptions: OPTIONS, subkey: SUBKEY });
  const filled = urlOf(r);
  assert.equal(typeof filled, 'string', 'fillLink filled');
  const g = groundNavigation({ target: filled, personWords: 'show urgent tickets', pageLinks: [], patterns: [{ pattern: '/tickets', slots: STATUS }], filled, subkey: SUBKEY });
  assert.deepEqual(groundOf(g), { grounded: true, how: 'pattern' });
});

const PAGE_URL = `${ORIGIN}/home`;

test('D15: a target whose exact URL is in the person\'s words is grounded by person; the same page with another query is not', () => {
  const exact = groundNavigation({ target: `${ORIGIN}/reports/weekly`, personWords: `please open ${ORIGIN}/reports/weekly today`, pageLinks: [], patterns: [], subkey: SUBKEY });
  assert.deepEqual(groundOf(exact), { grounded: true, how: 'person' });
  const withQuery = groundNavigation({ target: `${ORIGIN}/reports/weekly?range=7`, personWords: `look at ${ORIGIN}/reports/weekly`, pageLinks: [], patterns: [], subkey: SUBKEY });
  assert.equal(groundOf(withQuery).grounded, false, 'origin+path in the words does not ground a query the AI chose');
});

test('C9: a safe href on the current page, followed exactly as that link, is grounded by page_link (query compared exactly)', () => {
  const same = groundNavigation({ target: `${ORIGIN}/reports`, personWords: 'see the reports', pageLinks: PAGE_LINKS, patterns: [], pageUrl: PAGE_URL, subkey: SUBKEY });
  assert.deepEqual(groundOf(same), { grounded: true, how: 'page_link' });
  const exact = groundNavigation({ target: `${ORIGIN}/tickets?page=2`, personWords: 'next page', pageLinks: PAGE_LINKS, patterns: [], pageUrl: PAGE_URL, subkey: SUBKEY });
  assert.deepEqual(groundOf(exact), { grounded: true, how: 'page_link' }, 'the link\'s href exactly');
  const otherValue = groundNavigation({ target: `${ORIGIN}/tickets?page=3`, personWords: 'next page', pageLinks: PAGE_LINKS, patterns: [], pageUrl: PAGE_URL, subkey: SUBKEY });
  assert.equal(groundOf(otherValue).grounded, false, 'another query value is not the page\'s link');
});

test('C9: a model-composed URL in none of the three grounds is not grounded', () => {
  const control = groundNavigation({ target: `${ORIGIN}/reports`, personWords: '', pageLinks: PAGE_LINKS, patterns: [], pageUrl: PAGE_URL, subkey: SUBKEY });
  assert.equal(groundOf(control).grounded, true, 'control: a page link grounds');
  for (const target of [`${ORIGIN}/admin/users`, `${ORIGIN}/reports/secret`, 'https://evil.example/reports', `http://app.example.com/reports-x`]) {
    const g = groundNavigation({ target, personWords: 'show me the reports', pageLinks: PAGE_LINKS, patterns: [], filled: null, pageUrl: PAGE_URL, subkey: SUBKEY });
    assert.equal(groundOf(g).grounded, false, 'composed by the model');
  }
});

test('C9: an unsafe link is not grounded even though it is on the page', () => {
  const control = groundNavigation({ target: `${ORIGIN}/reports`, personWords: '', pageLinks: PAGE_LINKS, patterns: [], pageUrl: PAGE_URL, subkey: SUBKEY });
  assert.equal(groundOf(control).how, 'page_link', 'control');
  for (const target of [`${ORIGIN}/logout`, `${ORIGIN}/tickets/view`, `${ORIGIN}/items/list`, `${ORIGIN}/items/all`, `${ORIGIN}/inbox`, `${ORIGIN}/inbox?markAsRead=1`, `${ORIGIN}/session/logout`]) {
    const g = groundNavigation({ target, personWords: '', pageLinks: PAGE_LINKS, patterns: [], pageUrl: PAGE_URL, subkey: SUBKEY });
    assert.equal(groundOf(g).grounded, false, 'logout, a link named Archive, data-method delete and a markAsRead parameter name are not grounds');
  }
});

// ---------------------------------------------------------------- (3) link_param takes a parameter NAME

const fact = (kind, args) => makeFact({
  kind, args, src: 'read', builder: { name: 'link_recorder', version: '1' }, runId: 'run-1', auditSeq: 1,
  validFrom: 1_700_000_000_000, evidence: 'a'.repeat(64),
});

test('R2-2: link_param\'s second arg is a parameter name', () => {
  for (const name of ['q', '_page', 'filter[status]', 'page-size', 'sort.by', 'status', 'per_page', 'A'.repeat(64)]) {
    assert.doesNotThrow(() => fact('link_param', ['u1', name, 'option']), `name accepted (${name.length} chars)`);
  }
  for (const name of ['two words', 'a=b', 'a&b', 'a/b', '_'.padEnd(65, 'x'), '', '1abc', 'a?b', 'a#b']) {
    assert.throws(() => fact('link_param', ['u1', name, 'input']), `name refused (${name.length} chars)`);
  }
});

test('R2-2: link_param\'s first arg stays an id; existing id-shaped names still pass', () => {
  assert.doesNotThrow(() => fact('link_param', ['u1', 'c1.status', 'option']));
  assert.doesNotThrow(() => fact('link_param', ['u1', 'f1:priority', 'input']));
  for (const first of ['_page', 'filter[status]', 'a b']) {
    assert.throws(() => fact('link_param', [first, 'q', 'input']), 'the first arg is an id');
  }
});

// ---------------------------------------------------------------- (4) app names in app:window refs

const ref = (r) => fact('link', ['u1', r]);

test('R2-3: a lower- or mixed-case app name in an app:window ref is an app, not a scheme', () => {
  for (const r of ['iTerm2:window', 'vscode:window', 'zoom.us:window', 'System Settings:window', 'Finder:window', 'One Two Three Four Five:window']) {
    assert.doesNotThrow(() => ref(r), 'app ref accepted');
  }
});

test('R2-3: other schemes stay refused', () => {
  for (const r of ['mailto:x', 'tel:123', 'javascript:alert', 'data:text/plain,hi', 'file:///etc/passwd', 'ftp://x', 'vscode://open', 'javascript:window']) {
    assert.throws(() => ref(r), 'scheme refused');
  }
  assert.doesNotThrow(() => ref(`${ORIGIN}/tickets`), 'control: https is a ref');
});

test('R2-3: an app name of exactly 5 words passes, 6 words is refused', () => {
  assert.doesNotThrow(() => ref('a b c d e:window'));
  assert.throws(() => ref('a b c d e f:window'));
});

test('R2-3: whitespace in a URL, ? or @ in an app ref, or a 4-digit run stay refused', () => {
  for (const r of ['http:// x', 'http://a b/c', 'vscode:window?x', 'zoom.us:window?', 'iTerm2@host:window', 'vscode:win@dow',
    'App 1234:window', 'app1234:window', 'vscode:window1234', 'Zoom12345:window']) {
    assert.throws(() => ref(r), 'refused');
  }
});
