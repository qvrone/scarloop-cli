// The runner's Observer on a FAKE Playwright page (an EventEmitter with fake request and response objects). No
// browser, no network, no model. The Observer is bundled for tests by scripts/build-observe.mjs into
// test/dist/observe-testing.mjs (from infrastructure/browser-runner/observe-testing.ts; never shipped).
//
// The fake page is driven the way the runner drives the real one:
//   - before every act or navigation the runner calls `noteAct({ verb, target, element, generation })` (`element` is
//     the ONE element the target resolved to, `{ tag, href }` with href resolved, or null when it resolved to 0 or 2+);
//   - a main-frame COMMIT (a new document) is a navigation request, its response, `framenavigated`, and the runner's
//     `noteCommit(url)`; a pushState is `framenavigated` ALONE (same document: never a commit, R1);
//   - every other request is `request` then `response` then `requestfinished`.
// Assumptions this file fixes for the code round (names are the round's API): `new Observer({ page, now, readBody,
// bodyTimeoutMs })`, the generation is the caller's number (declare and noteAct are compared, never the Observer's own
// count), `candidate` is static or on the instance, `params` is a list of `{ name, type }` (or a name -> type map).
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';

const TESTING = new URL('./dist/observe-testing.mjs', import.meta.url);
async function load() {
  let mod;
  try {
    mod = await import(TESTING.href);
  } catch (error) {
    assert.fail(`test/dist/observe-testing.mjs could not be loaded (node scripts/build-observe.mjs): ${String(error?.message ?? error).split('\n')[0]}`);
  }
  assert.equal(typeof mod.Observer, 'function', 'observe-testing does not export Observer');
  return mod;
}

const SITE = 'app.example';
const ORIGIN = `https://${SITE}`;
const ownHost = (h) => h === SITE || h.endsWith(`.${SITE}`);
const SALT = 'a1'.repeat(32);
const G = 1;
const CANARY = Object.freeze({
  cookie: 'unitCanaryCookie4k', header: 'unitCanaryHeader6m', query: 'unitCanaryQuery2p', json: 'unitCanaryJson8s',
  setCookie: 'unitCanarySetCookie3v', notJson: 'unitCanaryNotJson5x', requestBody: 'unitCanaryPost7z',
  key: 'unit.canary.key@example.com', thirdParty: 'cdn.other.example',
});
const MIB = 1024 * 1024;
const abs = (u) => (u.startsWith('https://') ? u : `${ORIGIN}${u}`);
const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** The salted 64-bit tag of a leaf (C4), under the salt's bytes or its hex text (the design fixes the input, not this). */
const tagsFor = (leaf) => [Buffer.from(SALT, 'hex'), SALT]
  .map((key) => createHmac('sha256', key).update(`qvrone.observe.v1|${leaf}`).digest('hex').slice(0, 16));

class FakeFrame {
  constructor(url, parent = null) { this._url = url; this._parent = parent; }
  url() { return this._url; }
  parentFrame() { return this._parent; }
  isDetached() { return false; }
  name() { return ''; }
}

class FakePage extends EventEmitter {
  constructor() {
    super();
    this.main = new FakeFrame('about:blank');
    this.widget = new FakeFrame('https://widget.other.example/', this.main);
  }
  mainFrame() { return this.main; }
  frames() { return [this.main, this.widget]; }
  url() { return this.main.url(); }
  isClosed() { return false; }
}

function makeRequest(page, { url, method = 'GET', nav = false, frame }) {
  const f = frame ?? page.main;
  const cookie = `sid=${CANARY.cookie}`;
  return {
    url: () => url, method: () => method, isNavigationRequest: () => nav, frame: () => f,
    resourceType: () => (nav ? 'document' : 'fetch'),
    headers: () => ({ cookie }), allHeaders: async () => ({ cookie }),
    headersArray: async () => [{ name: 'cookie', value: cookie }],
    headerValue: async (n) => (String(n).toLowerCase() === 'cookie' ? cookie : null),
    postData: () => (method === 'POST' ? `{"secret":"${CANARY.requestBody}"}` : null),
    postDataBuffer: () => (method === 'POST' ? Buffer.from(`{"secret":"${CANARY.requestBody}"}`) : null),
    redirectedFrom: () => null, redirectedTo: () => null, failure: () => null, timing: () => ({}),
    response: async () => null, serviceWorker: () => null,
  };
}

/**
 * A fake response. `length`: 'auto' (the body's byte length), a number (declared, whatever the body is) or null (no
 * content-length header). `bodyFn` replaces the body read (a never-settling promise, an oversized decoded body).
 */
function makeResponse(request, { status = 200, contentType = 'application/json', body = '{}', length = 'auto', setCookie = null, rawSetCookie = null, bodyFn = null } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const h = { 'x-trace': CANARY.header };
  if (contentType) h['content-type'] = contentType;
  if (length === 'auto') h['content-length'] = String(buf.length);
  else if (length !== null) h['content-length'] = String(length);
  if (setCookie) h['set-cookie'] = setCookie;
  // Real Playwright: headers() never holds set-cookie (a security-related header); only allHeaders() (the raw headers,
  // async) does. `rawSetCookie` puts it in allHeaders() alone, the way a real response hands it over.
  const raw = rawSetCookie ? { ...h, 'set-cookie': rawSetCookie } : h;
  const read = async () => { r.reads += 1; return bodyFn ? bodyFn() : buf; };
  const r = {
    reads: 0,
    url: () => request.url(), status: () => status, statusText: () => '', ok: () => status >= 200 && status < 300,
    request: () => request, frame: () => request.frame(), fromServiceWorker: () => false,
    headers: () => ({ ...h }), allHeaders: async () => ({ ...raw }),
    headersArray: async () => Object.entries(h).map(([name, value]) => ({ name, value })),
    headerValue: async (n) => h[String(n).toLowerCase()] ?? null,
    headerValues: async (n) => (h[String(n).toLowerCase()] === undefined ? [] : [h[String(n).toLowerCase()]]),
    body: read,
    text: async () => (await read()).toString('utf8'),
    json: async () => JSON.parse((await read()).toString('utf8')),
    finished: async () => null, serverAddr: async () => null, securityDetails: async () => null,
  };
  return r;
}

/** One Observer on one fake page, driven as the runner drives the real one. */
async function rig({ bodyTimeoutMs = 3_000, readBody } = {}) {
  const mod = await load();
  const page = new FakePage();
  let clock = 1_000_000;
  const bodyReads = [];
  const observer = new mod.Observer({
    page, now: () => clock, bodyTimeoutMs,
    readBody: readBody ?? (async (response) => { bodyReads.push(response); return response.body(); }),
  });
  const candidate = typeof mod.Observer.candidate === 'function'
    ? (r) => mod.Observer.candidate(r) : (r) => observer.candidate(r);
  const begin = (url, req = {}) => {
    const rq = makeRequest(page, { url: abs(url), ...req });
    page.emit('request', rq);
    return rq;
  };
  const end = (rq, res = {}) => {
    const rs = makeResponse(rq, res);
    page.emit('response', rs);
    page.emit('requestfinished', rq);
    return rs;
  };
  const fire = (url, res = {}, req = {}) => end(begin(url, req), res);
  /** A main-frame commit of a new document at `url`. */
  const commit = (url) => {
    const rq = begin(url, { nav: true });
    page.main._url = abs(url);
    end(rq, { contentType: 'text/html; charset=utf-8', body: '<p>page</p>' });
    page.emit('framenavigated', page.main);
    page.emit('domcontentloaded', page);
    observer.noteCommit(abs(url));
  };
  /** The runner's navigate op. */
  const navigate = (url) => { observer.noteAct({ verb: 'navigate', target: null, element: null, generation: G }); commit(url); };
  /** A pushState: the URL changes on the same document; no commit. */
  const pushState = (url) => { page.main._url = abs(url); page.emit('framenavigated', page.main); };
  const act = (verb, target, element, generation = G) => observer.noteAct({ verb, target, element, generation });
  const start = () => observer.start({ salt: SALT, site: SITE, ownHost });
  const collect = async () => { await flush(); return observer.collect(); };
  return {
    mod, page, observer, candidate, begin, end, fire, commit, navigate, pushState, act, start, collect, bodyReads,
    tick: (ms) => { clock += ms; },
  };
}

const paramNames = (r) => (Array.isArray(r?.params)
  ? r.params.map((p) => (typeof p === 'string' ? p : p?.name))
  : (r?.params && typeof r.params === 'object' ? Object.keys(r.params) : []));
const paramType = (r, name) => (Array.isArray(r?.params)
  ? r.params.find((p) => p?.name === name)?.type
  : r?.params?.[name]);
const recordOf = (c, name) => (c?.records ?? []).filter((r) => paramNames(r).includes(name));
function one(c, name) {
  const rs = recordOf(c, name);
  assert.equal(rs.length, 1, `expected exactly one record with the parameter ${name}, got ${rs.length} (records: ${(c?.records ?? []).length})`);
  return rs[0];
}
const stampOf = (c, name) => one(c, name).stamp;
const PRESSED = ['press', 'after_press'];
function assertPressed(c, name, why) {
  const s = stampOf(c, name);
  assert.ok(PRESSED.includes(s), `${why}: the request ${name} is stamped ${s}, not press/after_press`);
}
function assertNoCanary(reply, canaries = Object.values(CANARY)) {
  const text = JSON.stringify(reply);
  for (const c of canaries) assert.equal(text.includes(c), false, `the canary ${c} is in a collect reply`);
}
const FORBIDDEN_RECORD_KEYS = ['url', 'path', 'host', 'origin', 'query', 'headers', 'body', 'cookies', 'cookie', 'text', 'requestBody'];

const LINK = Object.freeze({ role: 'link', name: 'Open B', path: ['Tickets'] });
const LINK_EL = Object.freeze({ tag: 'a', href: `${ORIGIN}/b` });
const OTHER = Object.freeze({ role: 'button', name: 'Refresh', path: ['Tickets'] });
const OTHER_EL = Object.freeze({ tag: 'button', href: null });
const FIELD = Object.freeze({ role: 'textfield', name: 'Search', path: ['Tickets'] });
const FIELD_EL = Object.freeze({ tag: 'input', href: null });
const TICKETS = {
  tickets: [{ id: 101, subject: CANARY.json, status: 'open' }, { id: 102, subject: 'Printer jam', status: 'closed' }],
  total: 2,
};

test('T11 unit: a navigate visit gives one record for the data call: GET, 200, json, no set-cookie, own, stamp navigate, its key shape and leaf tags; no body text, header value, cookie, query value or request body in the reply (T5)', async () => {
  const r = await rig();
  r.start();
  r.navigate('/tickets');
  r.fire(`/api/tickets?q=${CANARY.query}&page=2`, { body: TICKETS });
  const c = await r.collect();
  assert.ok(Array.isArray(c.records), 'collect returned no records list');
  const data = c.records.filter((x) => x.media === 'json');
  assert.equal(data.length, 1, `expected one JSON record, got ${data.length}`);
  const rec = data[0];
  assert.equal(rec.method, 'GET');
  assert.equal(rec.status, 200);
  assert.equal(rec.setCookie, false);
  assert.equal(rec.own, true);
  assert.equal(rec.stamp, 'navigate');
  assert.equal(rec.cut === true, false, 'a small body was marked cut');
  assert.deepEqual(paramNames(rec).sort(), ['page', 'q']);
  assert.equal(paramType(rec, 'page'), 'number');
  assert.equal(paramType(rec, 'q'), 'text');
  // pathShape: every segment is:id or a salted 16-hex tag, never the raw word.
  assert.ok(Array.isArray(rec.pathShape) && rec.pathShape.length === 2, `pathShape ${JSON.stringify(rec.pathShape)}`);
  for (const seg of rec.pathShape) assert.match(seg, /^(:id|[0-9a-f]{16})$/);
  // The key shape holds the response's keys (they pass the parameter-name rule), never a value.
  const shape = JSON.stringify(rec.shape);
  for (const key of ['tickets', 'subject', 'status', 'id', 'total']) assert.ok(shape.includes(`"${key}"`) || shape.includes(key), `key ${key} is not in the shape ${shape}`);
  assert.equal(shape.includes('Printer jam'), false, 'a value is in the shape');
  // Leaves: salted 64-bit tags of string and number leaves (C4), never the values.
  assert.ok(Array.isArray(rec.leaves) && rec.leaves.length > 0, 'no leaf tags');
  for (const t of rec.leaves) assert.match(t, /^[0-9a-f]{16}$/);
  for (const leaf of ['Printer jam', '101']) {
    assert.ok(tagsFor(leaf).some((t) => rec.leaves.includes(t)), `no salted tag for the leaf ${leaf}`);
  }
  for (const k of FORBIDDEN_RECORD_KEYS) assert.equal(k in rec, false, `a record carries ${k}`);
  assertNoCanary(c);
  assert.equal(JSON.stringify(c).includes('/api/tickets'), false, 'a raw path is in the reply');
  // The body was read once, by the Observer, through the seam; nothing was requested by the Observer itself.
  assert.equal(r.bodyReads.length, 1, `the data body was read ${r.bodyReads.length} times`);
});

test('M1 unit: a map keyed by emails collapses to one {*} node: no key of it is in the reply; more than 64 keys collapses too', async () => {
  const r = await rig();
  r.start();
  r.navigate('/tickets');
  r.fire('/api/watchers?k_map=1', { body: { watchers: { [CANARY.key]: { seen: true }, 'someone@example.org': { seen: false } } } });
  const wide = {};
  for (let i = 0; i < 65; i += 1) wide[`col${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`] = i;
  r.fire('/api/wide?k_wide=1', { body: { wide } });
  const c = await r.collect();
  const map = one(c, 'k_map');
  const shape = JSON.stringify(map.shape);
  assert.ok(shape.includes('{*}'), `the email-keyed map did not collapse: ${shape}`);
  assert.equal(shape.includes('example.org'), false);
  assertNoCanary(c);
  const w = JSON.stringify(one(c, 'k_wide').shape);
  assert.ok(w.includes('{*}'), `an object of 65 keys did not collapse: ${w}`);
  assert.equal(w.includes('colaa'), false, 'a key of a collapsed object crossed');
});

test('T12 unit: set-cookie, not JSON, HTML, 201, 404, POST and a third-party host are records with their flags and never candidates; the plain own JSON GET after a navigation is one', async () => {
  const r = await rig();
  r.start();
  r.navigate('/mix');
  r.fire('/mark-read?k_mark=1', { body: { ok: true } });
  r.fire('/api/session?k_cookie=1', { body: { ok: true }, setCookie: `sid=${CANARY.setCookie}; Path=/; Secure; HttpOnly` });
  r.fire('/api/broken?k_broken=1', { body: `not json ${CANARY.notJson} {` });
  r.fire('/api/page?k_html=1', { contentType: 'text/html; charset=utf-8', body: '<p>x</p>' });
  r.fire('/api/created?k_201=1', { status: 201, body: { id: 7 } });
  r.fire('/api/missing?k_404=1', { status: 404, body: { error: 'none' } });
  r.fire('/api/items?k_post=1', { body: { ok: true } }, { method: 'POST' });
  const tp = r.fire(`https://${CANARY.thirdParty}/data.json?k_tp=1`, { body: { secret: CANARY.json } });
  r.fire('/api/good?k_good=1', { body: { items: [{ id: 1, name: 'alpha' }] } });
  const c = await r.collect();

  const good = one(c, 'k_good');
  assert.equal(r.candidate(good), true, 'the plain own JSON GET after a navigation is not a candidate');

  const mark = one(c, 'k_mark');
  // The verb check is host-side (read_class@1): here the record holds only its shapes, never the raw path.
  assert.equal(mark.method, 'GET');
  assert.ok(Array.isArray(mark.pathShape) && mark.pathShape.every((s) => /^(:id|[0-9a-f]{16})$/.test(s)));
  // The parameter NAME k_mark legitimately stays in the record; the raw path segment must not.
  const markPath = JSON.stringify(mark.pathShape);
  assert.equal(markPath.includes('mark-read'), false, `the raw verb path crossed: ${markPath}`);
  assert.equal(markPath.includes('mark'), false, `a raw path segment crossed: ${markPath}`);
  assert.equal(JSON.stringify(c).includes('mark-read'), false, 'the raw path segment mark-read crossed in the collect reply');

  const cookie = one(c, 'k_cookie');
  assert.equal(cookie.setCookie, true);
  assert.equal(r.candidate(cookie), false, 'a set-cookie response is a candidate');

  const broken = one(c, 'k_broken');
  assert.notEqual(broken.media, 'json', 'a body labelled JSON that does not parse is still media json');
  assert.equal(broken.shape === undefined || broken.shape === null, true, 'an unparsed body has a shape');
  assert.equal(r.candidate(broken), false);

  const html = one(c, 'k_html');
  assert.equal(html.media, 'html');
  assert.equal(r.candidate(html), false);

  assert.equal(one(c, 'k_201').status, 201);
  assert.equal(r.candidate(one(c, 'k_201')), false);
  assert.equal(one(c, 'k_404').status, 404);
  assert.equal(r.candidate(one(c, 'k_404')), false);
  assert.equal(one(c, 'k_post').method, 'POST');
  assert.equal(r.candidate(one(c, 'k_post')), false);

  const third = one(c, 'k_tp');
  assert.equal(third.own, false);
  assert.equal(r.candidate(third), false);
  assert.equal(tp.reads, 0, 'a third-party body was read');
  assert.equal(JSON.stringify(third).includes('other.example'), false, 'a third-party record names its host');

  for (const rec of c.records) for (const k of FORBIDDEN_RECORD_KEYS) assert.equal(k in rec, false, `a record carries ${k}`);
  assertNoCanary(c);
});

test('T12 unit (real Playwright headers): a set-cookie only in allHeaders(), absent from headers(), still gives setCookie true and is never a candidate', async () => {
  const r = await rig();
  r.start();
  r.navigate('/mix');
  r.fire('/api/session?k_rawcookie=1', { body: { ok: true }, rawSetCookie: `sid=${CANARY.setCookie}; Path=/; Secure; HttpOnly` });
  r.fire('/api/good?k_good=1', { body: { items: [{ id: 1, name: 'alpha' }] } });
  const c = await r.collect();
  const cookie = one(c, 'k_rawcookie');
  assert.equal(cookie.setCookie, true, 'a set-cookie held only in the raw headers (allHeaders) was missed');
  assert.equal(r.candidate(cookie), false, 'a response that sets a cookie (raw headers) is a candidate');
  assert.equal(r.candidate(one(c, 'k_good')), true, 'the plain own JSON GET is not a candidate');
  assertNoCanary(c);
});

test('unreadable headers are treated as a cookie: headers() throws and allHeaders() rejects -> setCookie true, never a candidate, observe_failed 1', async () => {
  const r = await rig();
  r.start();
  r.navigate('/mix');
  const rq = r.begin('/api/session?k_unreadable=1');
  const rs = makeResponse(rq, { body: { ok: true } });
  rs.headers = () => { throw new Error(`boom ${CANARY.header}`); };
  rs.allHeaders = () => Promise.reject(new Error(`boom ${CANARY.setCookie}`));
  r.page.emit('response', rs);
  r.page.emit('requestfinished', rq);
  const c = await r.collect();
  const rec = one(c, 'k_unreadable');
  assert.equal(rec.setCookie, true, 'a response whose headers cannot be read was taken as setting no cookie');
  assert.equal(r.candidate(rec), false, 'a response with unreadable headers is a candidate');
  assert.equal(c.counts?.observe_failed, 1, `observe_failed ${c.counts?.observe_failed}`);
  assert.equal(rs.reads, 0, 'a body was read for a response whose headers cannot be read');
  assertNoCanary(c);
});

test('readable headers without set-cookie stay setCookie false (headers() fine; allHeaders() missing or rejecting)', async () => {
  const variants = {
    'allHeaders() missing': (rs) => { delete rs.allHeaders; },
    'allHeaders() rejects': (rs) => { rs.allHeaders = () => Promise.reject(new Error('boom')); },
    'both maps fine': () => {},
  };
  for (const [why, change] of Object.entries(variants)) {
    const r = await rig();
    r.start();
    r.navigate('/mix');
    const rq = r.begin('/api/good?k_plain=1');
    const rs = makeResponse(rq, { body: { items: [{ id: 1 }] } });
    change(rs);
    r.page.emit('response', rs);
    r.page.emit('requestfinished', rq);
    const c = await r.collect();
    const rec = one(c, 'k_plain');
    assert.equal(rec.setCookie, false, `${why}: setCookie`);
    assert.equal(r.candidate(rec), true, `${why}: the plain own JSON GET is not a candidate`);
    assert.equal(c.counts?.observe_failed ?? 0, 0, `${why}: observe_failed ${c.counts?.observe_failed}`);
  }
});

test('candidate is the structural part only: GET, 200, json, own, no set-cookie, stamp navigate or link, not cut; each other value is not one', async () => {
  const r = await rig();
  const base = { method: 'GET', status: 200, media: 'json', own: true, setCookie: false, stamp: 'navigate', cut: false, pathShape: [':id'], params: [] };
  assert.equal(r.candidate(base), true, 'the structural record is not a candidate');
  assert.equal(r.candidate({ ...base, stamp: 'link' }), true, 'a link-stamped record is not a candidate');
  for (const [k, v] of [['method', 'POST'], ['status', 201], ['status', 404], ['media', 'html'], ['media', 'other'], ['own', false],
    ['setCookie', true], ['stamp', 'press'], ['stamp', 'after_press'], ['cut', true]]) {
    assert.equal(r.candidate({ ...base, [k]: v }), false, `${k}=${v} is a candidate`);
  }
});

test('skip counts: no_length (never read), third_party (never read), not_json (canary nowhere), too_big by declared length and by decoded size, not_get_200; each counted by its reason', async () => {
  const r = await rig();
  r.start();
  r.navigate('/x');
  const noLen = r.fire('/api/nolen?k_nolen=1', { body: { a: 1 }, length: null });
  r.fire(`https://${CANARY.thirdParty}/x.json?k_tp=1`, { body: { a: 1 } });
  r.fire('/api/broken?k_broken=1', { body: `{"a": ${CANARY.notJson}` });
  const declaredBig = r.fire('/api/big?k_bigdecl=1', { body: { a: 1 }, length: 3 * MIB });
  r.fire('/api/x?k_404=1', { status: 404, body: { a: 1 } });
  r.fire('/api/x?k_post=1', { body: { a: 1 } }, { method: 'POST' });
  const c = await r.collect();
  assert.ok(c.counts && typeof c.counts === 'object', 'no counts');
  assert.equal(c.counts.no_length, 1, `no_length ${c.counts.no_length}`);
  assert.equal(noLen.reads, 0, 'a body with no content-length was read (m5: fail closed)');
  assert.equal(one(c, 'k_nolen').shape === undefined || one(c, 'k_nolen').shape === null, true);
  assert.equal(c.counts.third_party, 1, `third_party ${c.counts.third_party}`);
  assert.equal(c.counts.not_json, 1, `not_json ${c.counts.not_json}`);
  assert.equal(declaredBig.reads, 0, 'a body declared over 2 MiB was read');
  assert.equal(c.counts.too_big, 1, `too_big (declared) ${c.counts.too_big}`);
  assert.equal(c.counts.not_get_200, 2, `not_get_200 ${c.counts.not_get_200}`);
  assertNoCanary(c);

  // The declared length is the COMPRESSED size: a decoded body over 2 MiB is dropped unparsed (R2).
  r.start();
  r.navigate('/y');
  const big = Buffer.from(`[${'0,'.repeat(MIB + 16)}0]`);
  assert.ok(big.length > 2 * MIB);
  r.fire('/api/gz?k_gz=1', { body: { a: 1 }, length: 4_000, bodyFn: async () => big });
  const c2 = await r.collect();
  assert.equal(c2.counts.too_big, 1, `too_big (decoded) ${c2.counts.too_big}`);
  const gz = one(c2, 'k_gz');
  assert.equal(gz.shape === undefined || gz.shape === null, true, 'an oversized decoded body was parsed');
});

test('skip counts: a body that never settles is counted timeout and is no shape; the listener stays usable', async () => {
  const r = await rig({ bodyTimeoutMs: 50 });
  r.start();
  r.navigate('/x');
  r.fire('/api/poll?k_poll=1', { body: { a: 1 }, bodyFn: () => new Promise(() => {}) });
  // 50 ms when the timeout is injected; the DESIGN 3 s otherwise.
  await flush(3_300);
  r.fire('/api/after?k_ok=1', { body: { a: 1 } });
  const c = await r.collect();
  assert.equal(c.counts?.timeout, 1, `timeout ${c.counts?.timeout}`);
  const poll = recordOf(c, 'k_poll')[0];
  assert.ok(!poll || poll.shape === undefined || poll.shape === null, 'a body that timed out has a shape');
  assert.equal(r.candidate(one(c, 'k_ok')), true, 'the listener stopped working after a timeout');
});

test('M3 stamps: navigate; a click without a declare is press and later acts after_press until the next navigation; a response keeps the stamp of its request start', async () => {
  const r = await rig();
  r.start();
  r.navigate('/list');
  r.fire('/api/x?k_nav=1');
  const early = r.begin('/api/x?k_early=1');
  r.act('click', OTHER, OTHER_EL);
  r.end(early);
  r.fire('/api/x?k_p1=1');
  r.act('type', FIELD, FIELD_EL);
  r.fire('/api/x?k_p2=1');
  const c = await r.collect();
  assert.equal(stampOf(c, 'k_nav'), 'navigate');
  assert.equal(stampOf(c, 'k_early'), 'navigate', 'a request that started before the press took the press stamp');
  assert.equal(stampOf(c, 'k_p1'), 'press');
  assert.equal(stampOf(c, 'k_p2'), 'after_press');
  for (const rec of c.records) assert.ok(['navigate', 'link', 'press', 'after_press'].includes(rec.stamp), `stamp ${rec.stamp}`);

  r.start();
  r.navigate('/list');
  r.fire('/api/x?k_nav2=1');
  const c2 = await r.collect();
  assert.equal(stampOf(c2, 'k_nav2'), 'navigate', 'a navigation did not end after_press');
});

test('M4 + R1: a declared click on exactly that <a href> whose commit is at the href stamps link after the commit; the old page\'s late fetch between click and commit is press (fragment ignored)', async () => {
  const r = await rig();
  r.start();
  r.navigate('/list');
  r.observer.declare({ target: LINK, href: `${ORIGIN}/b#top`, generation: G });
  r.act('click', LINK, LINK_EL);
  r.fire('/api/x?k_late=1');
  r.commit('/b');
  r.fire('/api/x?k_after=1');
  const c = await r.collect();
  assert.equal(stampOf(c, 'k_late'), 'press', 'a request of the old page between the click and the commit');
  assert.equal(stampOf(c, 'k_after'), 'link', 'a request after the declared link\'s commit');
  assert.equal(r.candidate(one(c, 'k_after')), true);
  assert.equal(c.counts?.declare_no_commit ?? 0, 0);
});

test('M4 void declares: a press on another element, a type, a stale generation, an unresolved or ambiguous locator, another href, a non-<a> element: the commit at the href is press', async () => {
  const cases = {
    'another element': (r) => { r.act('click', OTHER, OTHER_EL); r.act('click', LINK, LINK_EL); },
    'a type': (r) => { r.act('type', FIELD, FIELD_EL); r.act('click', LINK, LINK_EL); },
    'a stale generation': (r) => { r.act('click', LINK, LINK_EL, G + 1); },
    'an unresolved or ambiguous locator': (r) => { r.act('click', LINK, null); },
    'another href on the element': (r) => { r.act('click', LINK, { tag: 'a', href: `${ORIGIN}/elsewhere` }); },
    'not an <a> element': (r) => { r.act('click', LINK, { tag: 'button', href: `${ORIGIN}/b` }); },
    'a select on the link': (r) => { r.act('select', LINK, LINK_EL); },
  };
  for (const [why, between] of Object.entries(cases)) {
    const r = await rig();
    r.start();
    r.navigate('/list');
    r.observer.declare({ target: LINK, href: `${ORIGIN}/b`, generation: G });
    between(r);
    r.commit('/b');
    r.fire('/api/x?k_after=1');
    const c = await r.collect();
    assertPressed(c, 'k_after', why);
  }
});

test('M4 expiry: a declare expires at a navigation, at collect, at stop and at the next act; a later click on the link is press', async () => {
  const cases = {
    'after a navigation': (r) => { r.navigate('/list'); },
    'after collect': (r) => { r.observer.collect(); },
    'after stop': (r) => { r.observer.stop(); r.start(); },
    'after a later act': (r) => { r.act('check', OTHER, OTHER_EL); },
  };
  for (const [why, between] of Object.entries(cases)) {
    const r = await rig();
    r.start();
    r.navigate('/list');
    r.observer.declare({ target: LINK, href: `${ORIGIN}/b`, generation: G });
    between(r);
    r.act('click', LINK, LINK_EL);
    r.commit('/b');
    r.fire('/api/x?k_after=1');
    const c = await r.collect();
    assertPressed(c, 'k_after', why);
  }
});

test('R1: a diverting click handler and a server redirect of the href commit elsewhere: press; a pushState-only change is no commit: press, and declare_no_commit is 1', async () => {
  for (const [why, to] of [['a diverting click handler', '/c'], ['a server redirect of the href', '/login?next=b']]) {
    const r = await rig();
    r.start();
    r.navigate('/list');
    r.observer.declare({ target: LINK, href: `${ORIGIN}/b`, generation: G });
    r.act('click', LINK, LINK_EL);
    r.commit(to);
    r.fire('/api/x?k_after=1');
    const c = await r.collect();
    assertPressed(c, 'k_after', why);
  }
  const r = await rig();
  r.start();
  r.navigate('/list');
  r.fire('/api/x?k_nav=1');
  r.observer.declare({ target: LINK, href: `${ORIGIN}/b`, generation: G });
  r.act('click', LINK, LINK_EL);
  r.pushState('/b');
  r.fire('/api/x?k_spa=1');
  const c = await r.collect();
  assert.equal(stampOf(c, 'k_nav'), 'navigate');
  assertPressed(c, 'k_spa', 'a pushState to the href (no commit)');
  assert.equal(c.counts?.declare_no_commit, 1, `declare_no_commit ${c.counts?.declare_no_commit}`);
});

test('scope: main frame only; caps at 200 records (capped); collect returns and clears; stop removes the listeners and records nothing; a listener error is counted and never thrown', async () => {
  const r = await rig();
  r.start();
  r.navigate('/list');
  r.fire('https://widget.other.example/w.json?k_iframe=1', {}, { frame: r.page.widget });
  r.fire('/api/x?k_iframe_own=1', {}, { frame: r.page.widget });
  r.fire('/api/x?k_main=1');
  let c = await r.collect();
  assert.equal(recordOf(c, 'k_main').length, 1, 'the main frame\'s response is not recorded');
  assert.equal(recordOf(c, 'k_iframe').length + recordOf(c, 'k_iframe_own').length, 0, 'an iframe\'s response was recorded');

  c = await r.collect();
  assert.equal(c.records.length, 0, 'collect did not clear');

  r.start();
  r.navigate('/list');
  for (let i = 0; i < 205; i += 1) r.fire(`/api/x?k_n${i}=1`, { status: 404 });
  c = await r.collect();
  assert.equal(c.records.length, 200);
  assert.equal(c.capped, true);
  assert.equal(typeof c.generation, 'number');

  r.start();
  r.navigate('/list');
  const bad = makeResponse(makeRequest(r.page, { url: abs('/api/x?k_bad=1') }), {});
  bad.status = () => { throw new Error(`boom ${CANARY.json}`); };
  bad.url = () => { throw new Error('boom'); };
  assert.doesNotThrow(() => r.page.emit('response', bad));
  r.fire('/api/x?k_after_bad=1');
  c = await r.collect();
  assert.ok((c.counts?.observe_failed ?? 0) >= 1, `observe_failed ${c.counts?.observe_failed}`);
  assert.equal(recordOf(c, 'k_after_bad').length, 1, 'the listener stopped after an error');
  assertNoCanary(c);

  assert.ok(r.page.listenerCount('response') >= 1, 'no response listener while started');
  r.observer.stop();
  assert.equal(r.page.listenerCount('response'), 0, 'a response listener is left after stop');
  assert.equal(r.page.listenerCount('request'), 0, 'a request listener is left after stop');
  r.fire('/api/x?k_stopped=1');
  c = await r.collect();
  assert.equal(recordOf(c, 'k_stopped').length, 0, 'a response after stop was recorded');
});

test('cuts (m8): a shape deeper than 4 is cut:true and never a candidate', async () => {
  const r = await rig();
  r.start();
  r.navigate('/list');
  r.fire('/api/deep?k_deep=1', { body: { a: { b: { c: { d: { e: { f: 1 } } } } } } });
  const c = await r.collect();
  const deep = one(c, 'k_deep');
  assert.equal(deep.cut, true, 'a depth-6 body is not cut');
  assert.equal(r.candidate(deep), false, 'a cut shape is a candidate');
});
