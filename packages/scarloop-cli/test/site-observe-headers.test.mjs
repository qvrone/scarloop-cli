// The two header helpers of infrastructure/browser-runner/observe-headers.ts, the only header lookups in the code
// base.
//   hasHeader(response, name)  presence only, the name compared case-insensitively; a boolean, never a value.
//   responseKind(response)     {media, declaredTooBig, hasLength} from content-type and content-length, read inside.
//   hasHeaderAsync, responseKindAsync  the same answers from `await allHeaders()` when the response has it (real
//                              Playwright: headers() never holds set-cookie, only the raw allHeaders() does), falling
//                              back to headers() when allHeaders is missing or throws/rejects.
// Pure: fake responses are plain objects with a headers() method (Playwright's Response is duck-typed the same way).
// The bundle is built once in `before` by scripts/build-observe.mjs.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let ob = null;

before(async () => {
  execFileSync(process.execPath, ['scripts/build-observe.mjs'], { cwd: ROOT, stdio: 'pipe' });
  ob = await import('./dist/observe-testing.mjs');
});

const res = (headers) => ({ headers: () => headers });
const kind = (headers) => ob.responseKind(res(headers));
const MIB2 = 2_097_152;

test('the module exports the five helpers as functions', () => {
  for (const name of ['hasHeader', 'hasHeaderAsync', 'headersReadable', 'responseKind', 'responseKindAsync']) {
    assert.equal(typeof ob[name], 'function', `${name} is not exported`);
  }
});

test('hasHeader: presence, the name compared case-insensitively, an empty value still present', () => {
  const r = res({ 'set-cookie': 'sid=1', 'Content-Type': 'application/json', 'x-empty': '' });
  assert.equal(ob.hasHeader(r, 'set-cookie'), true);
  assert.equal(ob.hasHeader(r, 'Set-Cookie'), true);
  assert.equal(ob.hasHeader(r, 'SET-COOKIE'), true);
  assert.equal(ob.hasHeader(r, 'content-type'), true);
  assert.equal(ob.hasHeader(r, 'x-empty'), true);
  assert.equal(ob.hasHeader(r, 'authorization'), false);
  assert.equal(ob.hasHeader(r, 'set-cookie2'), false);
  assert.equal(ob.hasHeader(r, 'set'), false);
});

test('hasHeader: odd input gives false, never a throw', () => {
  const throwing = { headers: () => { throw new Error('boom CANARY-THROW'); } };
  assert.equal(ob.hasHeader(throwing, 'set-cookie'), false);
  assert.equal(ob.hasHeader(res(null), 'set-cookie'), false);
  assert.equal(ob.hasHeader(res('set-cookie'), 'set-cookie'), false);
  assert.equal(ob.hasHeader(null, 'set-cookie'), false);
  assert.equal(ob.hasHeader(undefined, 'set-cookie'), false);
  assert.equal(ob.hasHeader({}, 'set-cookie'), false);
  assert.equal(ob.hasHeader(res({ 'set-cookie': 'x' }), undefined), false);
  assert.equal(ob.hasHeader(res({ 'set-cookie': 'x' }), 42), false);
  assert.equal(ob.hasHeader(res({ 'set-cookie': 'x' }), ''), false);
});

test('responseKind: media classes from content-type, parameters and case ignored', () => {
  const rows = [
    ['application/json', 'json'],
    ['application/json; charset=utf-8', 'json'],
    ['Application/JSON', 'json'],
    ['  application/json ; charset=UTF-8', 'json'],
    ['application/vnd.api+json', 'json'],
    ['application/problem+json; charset=utf-8', 'json'],
    ['text/json', 'json'],
    ['text/html', 'html'],
    ['text/html; charset=utf-8', 'html'],
    ['application/xhtml+xml', 'html'],
    ['text/plain', 'text'],
    ['text/csv; header=present', 'text'],
    ['text/javascript', 'text'],
    ['application/octet-stream', 'other'],
    ['image/png', 'other'],
    ['application/jsonp', 'other'],
    ['application/json5', 'other'],
    ['application/xml', 'other'],
    ['multipart/form-data; boundary=x', 'other'],
  ];
  for (const [ct, media] of rows) {
    assert.equal(kind({ 'content-type': ct, 'content-length': '10' }).media, media, ct);
  }
  assert.equal(kind({ 'Content-Type': 'application/json', 'content-length': '10' }).media, 'json', 'header name case');
  assert.equal(kind({ 'content-length': '10' }).media, 'none', 'no content-type');
  assert.equal(kind({}).media, 'none', 'no headers');
});

test('responseKind: hasLength only for a non-negative integer string; declaredTooBig over 2,097,152', () => {
  const rows = [
    ['0', true, false],
    ['123', true, false],
    ['00012', true, false],
    [String(MIB2), true, false],
    [String(MIB2 + 1), true, true],
    ['99999999999999999999', true, true],
    ['-1', false, false],
    ['12.5', false, false],
    ['1e3', false, false],
    ['+12', false, false],
    [' 12', false, false],
    ['12 ', false, false],
    ['abc', false, false],
    ['', false, false],
    ['10, 10', false, false],
    ['0x10', false, false],
  ];
  for (const [len, hasLength, declaredTooBig] of rows) {
    const k = kind({ 'content-type': 'application/json', 'content-length': len });
    assert.equal(k.hasLength, hasLength, `hasLength for ${JSON.stringify(len)}`);
    assert.equal(k.declaredTooBig, declaredTooBig, `declaredTooBig for ${JSON.stringify(len)}`);
  }
  const noLen = kind({ 'content-type': 'application/json' });
  assert.equal(noLen.hasLength, false);
  assert.equal(noLen.declaredTooBig, false);
  assert.equal(kind({ 'Content-Length': '5', 'content-type': 'text/html' }).hasLength, true, 'header name case');
});

test('responseKind: exactly three fields of the fixed types', () => {
  const k = kind({ 'content-type': 'application/json', 'content-length': '10' });
  assert.deepEqual(Object.keys(k).sort(), ['declaredTooBig', 'hasLength', 'media']);
  assert.deepEqual(k, { media: 'json', declaredTooBig: false, hasLength: true });
  assert.equal(typeof k.declaredTooBig, 'boolean');
  assert.equal(typeof k.hasLength, 'boolean');
});

test('responseKind: a throwing or odd response gives the neutral answer, never a throw', () => {
  const neutral = { media: 'none', declaredTooBig: false, hasLength: false };
  assert.deepEqual(ob.responseKind({ headers: () => { throw new Error('boom CANARY-THROW'); } }), neutral);
  assert.deepEqual(ob.responseKind(res(null)), neutral);
  assert.deepEqual(ob.responseKind(res(7)), neutral);
  assert.deepEqual(ob.responseKind(null), neutral);
  assert.deepEqual(ob.responseKind(undefined), neutral);
  assert.deepEqual(ob.responseKind({}), neutral);
  // A non-string value (a broken fake) is never coerced into a class or a length.
  assert.deepEqual(ob.responseKind(res({ 'content-type': 42, 'content-length': 10 })), { media: 'other', declaredTooBig: false, hasLength: false });
});

test('T5: planted header values reach no returned value', () => {
  const headers = {
    'set-cookie': 'sid=CANARY-SET-COOKIE; HttpOnly',
    cookie: 'session=CANARY-COOKIE',
    authorization: 'Bearer CANARY-AUTH',
    'content-type': 'application/json; charset=CANARY-CT',
    'content-length': '2048',
    'x-canary': 'CANARY-X',
  };
  const r = res(headers);
  const outputs = [
    ob.responseKind(r),
    ...['set-cookie', 'cookie', 'authorization', 'content-type', 'content-length', 'x-canary', 'absent'].map((n) => ob.hasHeader(r, n)),
    ob.responseKind({ headers: () => { throw new Error('CANARY-THROW'); } }),
    ob.hasHeader({ headers: () => { throw new Error('CANARY-THROW'); } }, 'cookie'),
  ];
  for (const out of outputs) {
    assert.ok(typeof out === 'boolean' || (typeof out === 'object' && out !== null), 'a boolean or the kind object');
    assert.doesNotMatch(JSON.stringify(out), /CANARY/);
  }
  assert.deepEqual(outputs[0], { media: 'json', declaredTooBig: false, hasLength: true });
  assert.deepEqual(outputs.slice(1, 8), [true, true, true, true, true, true, false]);
});

test('only headers() is used: no other header method of the response is touched', () => {
  const touched = new Set();
  const base = {
    headers: () => ({ 'content-type': 'application/json', 'content-length': '3', 'set-cookie': 'a=1' }),
  };
  const spy = new Proxy(base, {
    get(target, prop) {
      touched.add(String(prop));
      if (prop === 'headers') return target.headers;
      return () => { throw new Error(`touched ${String(prop)}`); };
    },
  });
  assert.equal(ob.hasHeader(spy, 'set-cookie'), true);
  assert.deepEqual(ob.responseKind(spy), { media: 'json', declaredTooBig: false, hasLength: true });
  for (const p of touched) assert.equal(p, 'headers', `only headers() may be read, saw ${p}`);
});

// ---- The async variants: the raw headers of real Playwright (allHeaders) ----

/** A real-Playwright-like fake: headers() lacks set-cookie (and here content-type/length); allHeaders() has them. */
const rawRes = (visible, raw) => ({ headers: () => visible, allHeaders: async () => raw });

test('hasHeaderAsync reads allHeaders(): set-cookie only in the raw headers is true; the sync hasHeader says false', async () => {
  const r = rawRes({ 'content-type': 'application/json' }, { 'content-type': 'application/json', 'set-cookie': 'sid=1' });
  assert.equal(ob.hasHeader(r, 'set-cookie'), false, 'the sync helper reads headers() only');
  assert.equal(await ob.hasHeaderAsync(r, 'set-cookie'), true);
  assert.equal(await ob.hasHeaderAsync(r, 'Set-Cookie'), true, 'the name compared case-insensitively');
  assert.equal(await ob.hasHeaderAsync(r, 'authorization'), false);
  assert.equal(await ob.hasHeaderAsync(r, 'set-cookie2'), false);
});

test('hasHeaderAsync / responseKindAsync: a fake with only headers() works through the async variants', async () => {
  const r = res({ 'set-cookie': 'sid=1', 'content-type': 'application/json', 'content-length': '10' });
  assert.equal(await ob.hasHeaderAsync(r, 'set-cookie'), true);
  assert.equal(await ob.hasHeaderAsync(r, 'authorization'), false);
  assert.deepEqual(await ob.responseKindAsync(r), { media: 'json', declaredTooBig: false, hasLength: true });
  const big = res({ 'content-type': 'text/html', 'content-length': String(MIB2 + 1) });
  assert.deepEqual(await ob.responseKindAsync(big), { media: 'html', declaredTooBig: true, hasLength: true });
});

test('allHeaders rejecting, throwing or giving an odd map falls back to headers()', async () => {
  const visible = { 'set-cookie': 'sid=1', 'content-type': 'application/json', 'content-length': '3' };
  const fakes = {
    rejecting: { headers: () => visible, allHeaders: () => Promise.reject(new Error('boom CANARY-REJECT')) },
    throwing: { headers: () => visible, allHeaders: () => { throw new Error('boom CANARY-THROW'); } },
    'not a function': { headers: () => visible, allHeaders: 7 },
  };
  for (const [why, r] of Object.entries(fakes)) {
    assert.equal(await ob.hasHeaderAsync(r, 'set-cookie'), true, `${why}: no fallback to headers()`);
    assert.deepEqual(await ob.responseKindAsync(r), { media: 'json', declaredTooBig: false, hasLength: true }, why);
  }
});

test('hasHeaderAsync / responseKindAsync: odd input gives the neutral answer, never a throw or rejection', async () => {
  const neutral = { media: 'none', declaredTooBig: false, hasLength: false };
  const both = { headers: () => { throw new Error('CANARY-THROW'); }, allHeaders: async () => { throw new Error('CANARY-REJECT'); } };
  for (const r of [null, undefined, {}, both, res(null), rawRes(null, null)]) {
    assert.equal(await ob.hasHeaderAsync(r, 'set-cookie'), false);
    assert.deepEqual(await ob.responseKindAsync(r), neutral);
  }
  const r = rawRes({}, { 'set-cookie': 'x' });
  assert.equal(await ob.hasHeaderAsync(r, undefined), false);
  assert.equal(await ob.hasHeaderAsync(r, ''), false);
  assert.equal(await ob.hasHeaderAsync(r, 42), false);
});

test('responseKindAsync reads content-type and content-length from allHeaders() when headers() lacks them', async () => {
  const r = rawRes({}, { 'content-type': 'application/json; charset=utf-8', 'content-length': '120' });
  assert.deepEqual(ob.responseKind(r), { media: 'none', declaredTooBig: false, hasLength: false }, 'the sync helper reads headers() only');
  const k = await ob.responseKindAsync(r);
  assert.deepEqual(k, { media: 'json', declaredTooBig: false, hasLength: true });
  assert.deepEqual(Object.keys(k).sort(), ['declaredTooBig', 'hasLength', 'media']);
  const big = rawRes({}, { 'Content-Type': 'application/json', 'Content-Length': String(MIB2 + 1) });
  assert.deepEqual(await ob.responseKindAsync(big), { media: 'json', declaredTooBig: true, hasLength: true });
});

test('T5 (async): planted raw header values reach no returned value', async () => {
  const raw = {
    'set-cookie': 'sid=CANARY-SET-COOKIE; HttpOnly',
    cookie: 'session=CANARY-COOKIE',
    authorization: 'Bearer CANARY-AUTH',
    'content-type': 'application/json; charset=CANARY-CT',
    'content-length': '2048',
    'x-canary': 'CANARY-X',
  };
  const r = rawRes({ 'x-visible': 'CANARY-VISIBLE' }, raw);
  const outputs = [
    await ob.responseKindAsync(r),
    ...(await Promise.all(['set-cookie', 'cookie', 'authorization', 'content-type', 'content-length', 'x-canary', 'absent']
      .map((n) => ob.hasHeaderAsync(r, n)))),
    await ob.responseKindAsync({ headers: () => ({}), allHeaders: async () => { throw new Error('CANARY-REJECT'); } }),
    await ob.hasHeaderAsync({ headers: () => { throw new Error('CANARY-THROW'); }, allHeaders: async () => { throw new Error('CANARY-REJECT'); } }, 'cookie'),
  ];
  for (const out of outputs) {
    assert.ok(typeof out === 'boolean' || (typeof out === 'object' && out !== null), 'a boolean or the kind object');
    assert.doesNotMatch(JSON.stringify(out), /CANARY/);
  }
  assert.deepEqual(outputs[0], { media: 'json', declaredTooBig: false, hasLength: true });
  assert.deepEqual(outputs.slice(1, 8), [true, true, true, true, true, true, false]);
});

test('the async variants touch only headers() and allHeaders() of the response', async () => {
  const touched = new Set();
  const base = {
    headers: () => ({}),
    allHeaders: async () => ({ 'content-type': 'application/json', 'content-length': '3', 'set-cookie': 'a=1' }),
  };
  const spy = new Proxy(base, {
    get(target, prop) {
      touched.add(String(prop));
      if (prop === 'headers' || prop === 'allHeaders') return target[prop];
      if (prop === 'then') return undefined; // a thenable probe by `await` is not a header read
      return () => { throw new Error(`touched ${String(prop)}`); };
    },
  });
  assert.equal(await ob.hasHeaderAsync(spy, 'set-cookie'), true);
  assert.deepEqual(await ob.responseKindAsync(spy), { media: 'json', declaredTooBig: false, hasLength: true });
  for (const p of touched) assert.ok(['headers', 'allHeaders', 'then'].includes(p), `only headers()/allHeaders() may be read, saw ${p}`);
});

// ---- headersReadable: can the headers be read at all (DECIDED: unreadable headers are treated as a cookie) ----

const throwingHeaders = () => { throw new Error('boom CANARY-THROW'); };
const rejectingAll = () => Promise.reject(new Error('boom CANARY-REJECT'));

test('headersReadable: true when allHeaders() resolves to a map or headers() returns one', async () => {
  const readable = {
    'both maps': rawRes({ a: '1' }, { 'set-cookie': 'sid=1' }),
    'only headers()': res({ 'content-type': 'application/json' }),
    'an empty headers() map': res({}),
    'allHeaders() rejects, headers() is a map': { headers: () => ({}), allHeaders: rejectingAll },
    'allHeaders() throws, headers() is a map': { headers: () => ({}), allHeaders: () => { throw new Error('boom CANARY-THROW'); } },
    'allHeaders() gives null, headers() is a map': rawRes({ a: '1' }, null),
    'headers() throws, allHeaders() is a map': { headers: throwingHeaders, allHeaders: async () => ({}) },
    'headers() gives null, allHeaders() is a map': rawRes(null, { 'set-cookie': 'x' }),
  };
  for (const [why, r] of Object.entries(readable)) assert.equal(await ob.headersReadable(r), true, why);
});

test('headersReadable: false when neither map can be read; never a throw or rejection', async () => {
  const unreadable = {
    'headers() throws, allHeaders() rejects': { headers: throwingHeaders, allHeaders: rejectingAll },
    'headers() throws, allHeaders() missing': { headers: throwingHeaders },
    'headers() throws, allHeaders() throws': { headers: throwingHeaders, allHeaders: () => { throw new Error('boom CANARY-THROW'); } },
    'headers() null, allHeaders() null': rawRes(null, null),
    'headers() a string, allHeaders() an array': rawRes('set-cookie', ['set-cookie']),
    'headers() a number, allHeaders() not a function': { headers: () => 7, allHeaders: 7 },
    'no header methods': {},
    null: null,
    undefined,
    'a string': 'set-cookie',
  };
  for (const [why, r] of Object.entries(unreadable)) {
    let out;
    await assert.doesNotReject(async () => { out = await ob.headersReadable(r); }, why);
    assert.equal(out, false, why);
  }
});

test('headersReadable returns a plain boolean (no value of the map) and touches only headers() and allHeaders()', async () => {
  const touched = new Set();
  const base = {
    headers: () => ({ 'x-canary': 'CANARY-X' }),
    allHeaders: async () => ({ 'set-cookie': 'sid=CANARY-SET-COOKIE' }),
  };
  const spy = new Proxy(base, {
    get(target, prop) {
      touched.add(String(prop));
      if (prop === 'headers' || prop === 'allHeaders') return target[prop];
      if (prop === 'then') return undefined;
      return () => { throw new Error(`touched ${String(prop)}`); };
    },
  });
  const out = await ob.headersReadable(spy);
  assert.equal(out, true);
  assert.equal(typeof out, 'boolean');
  for (const p of touched) assert.ok(['headers', 'allHeaders', 'then'].includes(p), `only headers()/allHeaders() may be read, saw ${p}`);
  const both = { headers: throwingHeaders, allHeaders: rejectingAll };
  assert.equal(typeof await ob.headersReadable(both), 'boolean');
});
