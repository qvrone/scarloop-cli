// round Tc: the facts the host makes from the runner's observe collect reply.
//
// Why it exists: the runner hands the host only shapes and salted tags of one visit. From those the host must learn
// "this page fires data call K, it has shape H, it was seen on these visits, and it fills table T", so a later run can
// read the page's own data instead of the screen. Each of these is a place where content could leak (a tenant slug in
// the path, a JSON key, a cell value, a tag) or where a call that changes state could be taken as a read (a POST, a
// /mark-read, a request after a press). These tests pin both: what is learned, and that nothing else is kept.
//
// Pins beyond the brief (so the code round can match them):
//  - skeletonOf of an empty pathShape is '/'; route words match exactly (no case folding: 'Tickets' is ':v').
//  - readClass1(record, {skeleton, history, key, shapeHash, runId}): history is a list of facts; only live call_seen
//    facts with args[0] === key and args[1] === shapeHash count, by DISTINCT run id (args[2]), and a fact of the
//    current runId never counts. `why` is a non-empty string whenever candidate is false.
//  - callFacts also takes `history` (the stored facts) for the candidate count; `candidates` is a list of distinct K
//    strings; facts carry src from base, runId, validFrom = at, auditSeq and evidence from base, and kid = base.keyId on
//    hashed facts; one call_seen per (K, H) per visit however often the record repeats.
//  - feedsOf takes records that carry `key` (K) besides the collect fields; each result item has exactly {K, T}.
//  - writeObserve's line: tool 'sites.observe', ruleId 'sites.observe:<site>', ruleVersion 1, state READ, decision
//    allow, readbackDigest null, actionDigest a 64-hex digest; `reason` holds `name=value` for each FIXED count name
//    given (seen parsed kept capped cut failed no_length third_party not_json too_big timeout not_get_200
//    declare_no_commit) and nothing else: an unknown count name, a non-integer count or a shapes digest that is not 64
//    hex never reaches the file.
//  - shadow.observeVisit derives K's skeleton from ROUTE_WORDS and the site's clear texts itself; with the fixtures
//    here ('api' is not a route word) the candidate K is the K of the visit's own call fact.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyAuditFiles } from '../src/audit.mjs';
import { BUILDER_OF, factKey, factProblem, makeFact } from '../src/site-memory/facts.mjs';
import { ROUTE_WORDS } from '../src/site-memory/page-reader.mjs';
import { callFacts, callKey, feedsOf, readClass1, skeletonOf } from '../src/site-memory/observe-host.mjs';
import { createSiteAuditWriter, rebuildLedgerFromAudit } from '../src/site-memory/site-audit.mjs';
import { createSiteShadow } from '../src/site-memory/shadow.mjs';
import { siteSubkey } from '../src/site-memory/subkey.mjs';

const T0 = 1_764_000_000_000;
const SITE = 'desk.example';
const WS = 'ws1';
const DEVICE = 'dev-s4a-test';
const KID = 'a1b2c3d4e5f60718';
const HEX64 = /^[0-9a-f]{64}$/;
const sha = (x) => createHash('sha256').update(x).digest('hex');
const okExec = () => ({ status: 0, stderr: '' });
const attempt = (fn) => { try { return { ok: true, value: fn() }; } catch (error) { return { ok: false, error }; } };
const newSalt = () => randomBytes(32).toString('hex');
const newSubkey = () => siteSubkey(randomBytes(32), SITE);
const BASE = Object.freeze({ src: 'run', auditSeq: 7, evidence: sha('evidence'), keyId: KID });
const OBSERVE_BUILDER = Object.freeze({ name: 'observe_host', version: '1' });

// The runner's salted tag (observe-shape.ts tagOf), written here independently: first 64 bits of
// HMAC-SHA256(key = salt bytes, 'qvrone.observe.v1|' + canonical form).
const tag = (salt, canon) => createHmac('sha256', Buffer.from(salt, 'hex')).update('qvrone.observe.v1|' + canon).digest('hex').slice(0, 16);
const leafTag = (salt, v) => tag(salt, typeof v === 'number' ? (v === 0 ? '0' : String(v)) : String(v).slice(0, 256));

// Canaries: content a response or a page holds. None of them may reach a fact, a store, a tally, a log or the audit.
const CANARY_SUBJECTS = ['Printer jam QVCANARYa', 'Refund for QVCANARYb', 'Login loop QVCANARYc', 'VPN down QVCANARYd', 'Invoice QVCANARYe', 'Laptop QVCANARYf'];
const CANARY_PEOPLE = ['Zelda QVCANARYp', 'Yusuf QVCANARYq', 'Xena QVCANARYr', 'Wim QVCANARYs', 'Vera QVCANARYt', 'Uma QVCANARYu'];
const CANARY_KEY = 'qvcanaryKey';
const CANARY_PARAM = 'qvcanaryparam';
const TENANTS = ['qvtenantacme', 'qvtenantglobex', 'qvtenantinitech', 'qvtenantumbrella', 'qvtenanthooli'];

const IDS = [101, 102, 103, 104, 105, 106];
const TOTALS = [1234.5, 99, 15.25, 3000, 42, 7.5];
const DATES = ['2024-05-17', '2024-05-18', '2024-06-01', '2024-06-02', '2024-07-09', '2024-07-10'];
const STATUSES = ['Open', 'Closed', 'Open', 'Open', 'Closed', 'Open'];
const VALUES = [...IDS, ...CANARY_SUBJECTS, ...TOTALS, ...DATES, ...STATUSES, 1, 2, 3];
const SHAPE = Object.freeze([
  '$:object', '$/items:array', '$/items/[]:object', '$/items/[]/due:string', '$/items/[]/id:number',
  `$/items/[]/${CANARY_KEY}:string`, '$/items/[]/status:string', '$/items/[]/subject:string', '$/items/[]/total:number',
  '$/page:number',
]);
const ROUTE = new Set([...ROUTE_WORDS, 'api']);

/** A record as the runner's collect gives it (observe.ts ObserveRecord), built from clear test inputs. */
function record(salt, o = {}) {
  const path = o.path ?? [TENANTS[0], 'api', 'tickets'];
  return {
    method: o.method ?? 'GET',
    status: o.status ?? 200,
    stamp: o.stamp ?? 'navigate',
    media: o.media ?? 'json',
    setCookie: o.setCookie ?? false,
    own: o.own ?? true,
    ...(o.thirdParty ? { thirdParty: true } : {}),
    pathShape: path.map((seg) => (/\d/.test(seg) ? ':id' : tag(salt, seg))),
    params: o.params ?? [{ name: 'status', type: 'text' }, { name: CANARY_PARAM, type: 'number' }],
    shape: [...(o.shape ?? SHAPE)],
    leaves: (o.values ?? VALUES).map((v) => leafTag(salt, v)),
    cut: o.cut ?? false,
  };
}
const ofKind = (facts, kind) => (Array.isArray(facts) ? facts.filter((f) => f?.kind === kind) : []);
const seenFact = (K, H, R) => makeFact({
  kind: 'call_seen', args: [K, H, R], src: 'run', builder: OBSERVE_BUILDER, runId: R, auditSeq: 1, validFrom: T0, evidence: sha('e'), keyId: KID,
});
function visit(input) {
  return callFacts({ site: SITE, routeWordsClear: ROUTE, at: T0, base: BASE, history: [], ...input });
}

describe('A55 S4a host: the route skeleton (M2)', () => {
  test('a salted tag becomes its clear route word only when the host already holds the word clear', () => {
    const s = newSalt();
    assert.equal(skeletonOf(record(s), { salt: s, routeWordsClear: ROUTE }), '/:v/api/tickets');
    assert.equal(skeletonOf(record(s, { path: [TENANTS[0], 'api', 'tickets', '4521'] }), { salt: s, routeWordsClear: ROUTE }), '/:v/api/tickets/:id');
    assert.equal(skeletonOf(record(s), { salt: s, routeWordsClear: new Set(ROUTE_WORDS) }), '/:v/:v/tickets', "'api' not held clear: ':v'");
    assert.equal(skeletonOf(record(s, { path: ['Tickets'] }), { salt: s, routeWordsClear: ROUTE }), '/:v', 'matched exactly, no case folding');
    assert.equal(skeletonOf(record(s, { path: [] }), { salt: s, routeWordsClear: ROUTE }), '/');
  });

  test('a tag made under another visit\'s salt is never translated (the tags die with the salt)', () => {
    const s1 = newSalt();
    const s2 = newSalt();
    assert.equal(skeletonOf(record(s1), { salt: s2, routeWordsClear: ROUTE }), '/:v/:v/:v');
  });

  test('the skeleton never holds a tag or a slug', () => {
    const s = newSalt();
    const r = record(s);
    const sk = skeletonOf(r, { salt: s, routeWordsClear: ROUTE });
    assert.equal(typeof sk, 'string');
    assert.ok(sk.startsWith('/'), 'a path pattern');
    for (const t of r.pathShape) assert.ok(!sk.includes(t), 'no salted tag in the skeleton');
    assert.ok(!sk.includes(TENANTS[0]), 'no tenant slug');
  });
});

describe('A55 S4a host: the call key K', () => {
  test('K is k + 12 hex; two tenants on two visits give the same K', () => {
    const sub = newSubkey();
    const s1 = newSalt();
    const s2 = newSalt();
    const a = record(s1, { path: [TENANTS[0], 'api', 'tickets'] });
    const b = record(s2, { path: [TENANTS[1], 'api', 'tickets'] });
    const ka = callKey(a, skeletonOf(a, { salt: s1, routeWordsClear: ROUTE }), sub);
    const kb = callKey(b, skeletonOf(b, { salt: s2, routeWordsClear: ROUTE }), sub);
    assert.match(ka, /^k[0-9a-f]{12}$/);
    assert.equal(ka, kb, '/acme/api/tickets and /globex/api/tickets are one call');
  });

  test('K follows method, skeleton and the SET of parameter names, and the site subkey', () => {
    const sub = newSubkey();
    const s = newSalt();
    const sk = '/:v/api/tickets';
    const k0 = callKey(record(s), sk, sub);
    assert.match(k0, /^k[0-9a-f]{12}$/);
    assert.notEqual(callKey(record(s, { method: 'POST' }), sk, sub), k0, 'method');
    assert.notEqual(callKey(record(s), '/:v/api/tickets/:id', sub), k0, 'skeleton');
    assert.notEqual(callKey(record(s, { params: [{ name: 'status', type: 'text' }] }), sk, sub), k0, 'parameter names');
    const swapped = [{ name: CANARY_PARAM, type: 'number' }, { name: 'status', type: 'text' }];
    assert.equal(callKey(record(s, { params: swapped }), sk, sub), k0, 'parameter order does not matter');
    const retyped = [{ name: 'status', type: 'empty' }, { name: CANARY_PARAM, type: 'text' }];
    assert.equal(callKey(record(s, { params: retyped }), sk, sub), k0, 'value types are not part of K');
    assert.notEqual(callKey(record(s), sk, newSubkey()), k0, 'another device or site: another K');
  });
});

describe('A55 S4a host: callFacts', () => {
  test('call, call_shape and call_seen, made by observe_host and valid through makeFact', () => {
    const sub = newSubkey();
    const s = newSalt();
    const r = record(s);
    const out = visit({ records: [r, r], subkey: sub, salt: s, runId: 'run-1' });
    const facts = Array.isArray(out?.facts) ? out.facts : [];
    assert.ok(facts.length > 0, 'facts were made');
    const calls = ofKind(facts, 'call');
    const shapes = ofKind(facts, 'call_shape');
    const seen = ofKind(facts, 'call_seen');
    assert.equal(calls.length, 1);
    assert.equal(shapes.length, 1);
    assert.equal(seen.length, 1, 'one call_seen per visit, however often the record repeats');
    const K = callKey(r, '/:v/api/tickets', sub);
    assert.deepEqual(calls[0]?.args, [K, 'GET', '/:v/api/tickets']);
    assert.equal(shapes[0]?.args?.[0], K);
    assert.match(String(shapes[0]?.args?.[1]), HEX64, 'H is a site-subkey HMAC of the canonical shape');
    assert.deepEqual(seen[0]?.args, [K, shapes[0]?.args?.[1], 'run-1']);
    assert.equal(new Set(facts.map(factKey)).size, facts.length, 'no duplicate fact');
    for (const f of facts) {
      assert.equal(factProblem(f), null, `${f.kind} passes the fact check`);
      assert.deepEqual(f.builder, OBSERVE_BUILDER);
      assert.equal(BUILDER_OF[f.kind], 'observe_host');
      assert.equal(f.src, 'run');
      assert.equal(f.runId, 'run-1');
      assert.equal(f.validFrom, T0);
      assert.equal(f.auditSeq, BASE.auditSeq);
      assert.equal(f.evidence, BASE.evidence);
      if (f.hashed) assert.equal(f.kid, KID);
    }
    assert.deepEqual(ofKind(facts, 'call_proven'), [], 'call_proven is never made');
  });

  test('H is the same on two visits with other salts and the same shape, and differs for another shape', () => {
    const sub = newSubkey();
    const s1 = newSalt();
    const s2 = newSalt();
    const h1 = ofKind(visit({ records: [record(s1)], subkey: sub, salt: s1, runId: 'run-1' }).facts, 'call_shape')[0]?.args?.[1];
    const h2 = ofKind(visit({ records: [record(s2, { path: [TENANTS[1], 'api', 'tickets'] })], subkey: sub, salt: s2, runId: 'run-2' }).facts, 'call_shape')[0]?.args?.[1];
    const other = ofKind(visit({ records: [record(s2, { shape: [...SHAPE, '$/next:string'] })], subkey: sub, salt: s2, runId: 'run-3' }).facts, 'call_shape')[0]?.args?.[1];
    assert.match(String(h1), HEX64);
    assert.equal(h1, h2);
    assert.match(String(other), HEX64);
    assert.notEqual(other, h1);
  });

  test('a third-party or non-own record makes no fact; a cut shape makes call only', () => {
    const sub = newSubkey();
    const s = newSalt();
    const none = visit({ records: [record(s, { own: false, thirdParty: true, path: [] }), record(s, { own: false })], subkey: sub, salt: s, runId: 'run-1' });
    assert.deepEqual(none?.facts, [], 'nothing from another registrable domain');
    assert.deepEqual(none?.candidates, []);
    const cut = visit({ records: [record(s, { cut: true })], subkey: sub, salt: s, runId: 'run-2' });
    const kinds = (cut?.facts ?? []).map((f) => f.kind);
    assert.deepEqual(kinds, ['call'], 'a cut shape: call only, never call_shape or call_seen');
  });

  test('T12 counts: with 3 earlier visits of the same K and shape the call is a candidate, with 2 it is not', () => {
    const sub = newSubkey();
    let history = [];
    const outs = [];
    for (let i = 1; i <= 4; i += 1) {
      const s = newSalt();
      const out = visit({ records: [record(s, { path: [TENANTS[i], 'api', 'tickets'] })], subkey: sub, salt: s, runId: `run-${i}`, history });
      outs.push(out);
      history = [...history, ...(out?.facts ?? [])];
    }
    const K = ofKind(outs[0]?.facts, 'call')[0]?.args?.[0];
    assert.match(String(K), /^k[0-9a-f]{12}$/, 'the first visit made the call');
    assert.deepEqual(outs[2]?.candidates, [], 'third visit: 2 earlier visits are not enough');
    assert.deepEqual(outs[3]?.candidates, [K], 'fourth visit: 3 earlier visits make a candidate');
    assert.equal(new Set(ofKind(history, 'call_seen').map((f) => f.args[2])).size, 4, 'one call_seen per visit');
    assert.deepEqual(ofKind(history, 'call_proven'), [], 'call_proven is never made (S4b)');
  });

  test('T5: no tag, key name, parameter name, slug or value is in any fact', () => {
    const sub = newSubkey();
    const s = newSalt();
    const r = record(s);
    const text = JSON.stringify(visit({ records: [r], subkey: sub, salt: s, runId: 'run-1' }));
    assert.ok(text.length > 40, 'facts were made');
    for (const t of [...r.leaves, ...r.pathShape.filter((x) => x !== ':id')]) assert.ok(!text.includes(t), 'no salted tag');
    for (const c of [CANARY_KEY, CANARY_PARAM, TENANTS[0], ...CANARY_SUBJECTS, 'subject', '$/items']) assert.ok(!text.includes(c), `no ${c}`);
  });

  test('a map keyed by emails reaches the host only as {*}, and the host adds nothing in clear', () => {
    const sub = newSubkey();
    const s = newSalt();
    // The runner collapsed the map (observe-shape.ts): no email key crosses, only '{*}' paths.
    const r = record(s, { shape: ['$:object', '$/{*}:object', '$/{*}/name:string', '$/{*}/seen:number'], values: ['jane@example.com', 'Jane QVCANARYm', 17] });
    const out = visit({ records: [r], subkey: sub, salt: s, runId: 'run-1' });
    const text = JSON.stringify(out);
    assert.equal(ofKind(out?.facts, 'call_shape').length, 1, 'the shape is kept as its hash');
    assert.ok(!text.includes('@') && !text.includes('{*}') && !text.includes('QVCANARYm'), 'nothing of the map in clear');
  });
});

describe('A55 S4a host: read_class@1 (T12)', () => {
  const K = 'k0123456789ab';
  const H = sha('shape-h');
  const SK = '/:v/api/tickets';
  const three = [seenFact(K, H, 'run-1'), seenFact(K, H, 'run-2'), seenFact(K, H, 'run-3')];
  const judge = (r, o = {}) => readClass1(r, { skeleton: SK, history: three, key: K, shapeHash: H, runId: 'run-9', ...o });

  test('GET 200 json own, no set-cookie, navigate or link, not cut, 3 earlier visits: a candidate', () => {
    const s = newSalt();
    for (const stamp of ['navigate', 'link']) {
      const v = judge(record(s, { stamp }));
      assert.equal(v?.candidate, true, `stamp ${stamp}: ${v?.why}`);
    }
  });

  test('each property alone keeps a call out', () => {
    const s = newSalt();
    const rows = [
      ['a post', record(s, { method: 'POST' })],
      ['status 201', record(s, { status: 201 })],
      ['status 304', record(s, { status: 304 })],
      ['an HTML response', record(s, { media: 'html' })],
      ['a body labelled JSON that did not parse', record(s, { media: 'other' })],
      ['a set-cookie response', record(s, { setCookie: true })],
      ['not own', record(s, { own: false })],
      ['a press', record(s, { stamp: 'press' })],
      ['after a press', record(s, { stamp: 'after_press' })],
      ['a cut shape', record(s, { cut: true })],
      ['a verb as a parameter name', record(s, { params: [{ name: 'markAll', type: 'bool' }] })],
      ['a sign-out parameter name', record(s, { params: [{ name: 'logout', type: 'empty' }] })],
    ];
    for (const [label, r] of rows) {
      const v = judge(r);
      assert.equal(v?.candidate, false, `${label} is never a candidate`);
      assert.ok(typeof v?.why === 'string' && v.why.length > 0, `${label}: the why is given`);
    }
    // GET /mark-read: the verb is in a clear route word.
    const mr = record(s, { path: ['api', 'mark-read'] });
    const v = judge(mr, { skeleton: '/api/mark-read' });
    assert.equal(v?.candidate, false, 'GET /mark-read is never a candidate');
    assert.ok(typeof v?.why === 'string' && v.why.length > 0);
    // Whole tokens only: /bookmarks is not 'mark'.
    assert.equal(judge(record(s, { path: ['api', 'bookmarks'] }), { skeleton: '/api/bookmarks' })?.candidate, true, '/bookmarks holds no verb token');
  });

  test('the visit count: distinct earlier runs of the same K and shape only', () => {
    const s = newSalt();
    const r = record(s);
    assert.equal(judge(r, { history: three.slice(0, 2) })?.candidate, false, 'two visits are not enough');
    assert.equal(judge(r, { history: [seenFact(K, H, 'run-1'), seenFact(K, H, 'run-1'), seenFact(K, H, 'run-1')] })?.candidate, false, 'one run three times is one visit');
    assert.equal(judge(r, { history: [...three.slice(0, 2), seenFact(K, H, 'run-9')] })?.candidate, false, 'the current visit does not count itself');
    assert.equal(judge(r, { history: [...three.slice(0, 2), seenFact(K, sha('other-shape'), 'run-3')] })?.candidate, false, 'another shape does not count');
    assert.equal(judge(r, { history: [...three.slice(0, 2), seenFact('k0000000000ff', H, 'run-3')] })?.candidate, false, 'another call does not count');
    assert.equal(judge(r, { history: [] })?.candidate, false, 'a first visit');
  });
});

describe('A55 S4a host: feeds(K, T) per column (m7)', () => {
  const K = 'k00000000000a';
  const fmt = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const col = {
    ids: IDS.map(String),
    subjects: CANARY_SUBJECTS,
    totals: TOTALS.map(fmt),
    dates: DATES,
    status: STATUSES,
    people: CANARY_PEOPLE,
    small: ['1', '2', '3', '1', '2', '3'],
  };
  const T = (id, columns) => ({ id, columns });
  const tables = [
    T('t1', [col.ids, col.subjects, col.totals, col.dates, col.status]), // every qualifying column matches
    T('t2', [col.people, col.status]), // only a low-variety column matches
    T('t3', [col.ids, col.people]), // 1 of 2 qualifying: half
    T('t4', [col.ids, col.people, col.people.map((p) => p + ' Jr')]), // 1 of 3: less than half
    T('t5', [[...IDS.slice(0, 4).map(String), 'QVCANARYz']]), // 4 of 5 distinct cells: 80%
    T('t6', [[...IDS.slice(0, 3).map(String), 'QVCANARYy', 'QVCANARYx']]), // 3 of 5: 60%
    T('t7', [['1', '2', '3', '1', '2', '3', '1'], col.status]), // only low variety, all matching
    T('t8', [IDS.slice(0, 4).map(String)]), // exactly 4 distinct values, all matching
  ];

  test('a table is fed when its qualifying columns match by salted tag; low variety never carries a match', () => {
    const s = newSalt();
    const r = { ...record(s), key: K };
    const got = feedsOf({ records: [r], tables, salt: s });
    assert.ok(Array.isArray(got), 'a list');
    const ts = got.map((x) => x?.T).sort();
    assert.deepEqual(ts, ['t1', 't3', 't5', 't8']);
    for (const x of got) {
      assert.deepEqual(Object.keys(x).sort(), ['K', 'T'], 'no value and no column name in the result');
      assert.equal(x.K, K);
    }
    const text = JSON.stringify(got);
    for (const c of [...CANARY_SUBJECTS, ...CANARY_PEOPLE, '1,234.50', '2024-05-17']) assert.ok(!text.includes(c));
  });

  test('numbers are normalised (1,234.50 = 1234.5) and an ISO date stays its string', () => {
    const s = newSalt();
    const only = (column) => feedsOf({ records: [{ ...record(s), key: K }], tables: [T('tn', [column])], salt: s }).map((x) => x.T);
    assert.deepEqual(only(TOTALS.map(fmt)), ['tn'], 'formatted totals match the JSON numbers');
    assert.deepEqual(only(DATES), ['tn'], 'ISO dates match the JSON strings');
  });

  test('cells hashed under another salt match nothing', () => {
    const s = newSalt();
    assert.deepEqual(feedsOf({ records: [{ ...record(s), key: K }], tables, salt: newSalt() }), []);
  });
});

describe('A55 S4a host: the observe audit line', () => {
  const COUNT_NAMES = ['seen', 'parsed', 'kept', 'capped', 'cut', 'failed', 'no_length', 'third_party', 'not_json', 'too_big', 'timeout', 'not_get_200', 'declare_no_commit'];

  test('writeObserve writes ONE sealed READ line with the site and counts only, and the chain still verifies', () => {
    const home = mkdtempSync(join(tmpdir(), 'a55s4a-audit-'));
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const file = join(home, 'audit.jsonl');
    const writer = createSiteAuditWriter({ file, privateKey, deviceId: DEVICE, workspaceId: WS, now: () => T0 });
    assert.equal(typeof writer.writeObserve, 'function');
    writer.writeCommitted(SITE, sha('store-1'));
    const counts = Object.fromEntries(COUNT_NAMES.map((k, i) => [k, i + 2]));
    writer.writeObserve(SITE, { ...counts, [CANARY_KEY]: 7 }, sha('shapes')); // an unknown count name is dropped
    const r2 = attempt(() => writer.writeObserve(SITE, { seen: 'QVCANARYvalue' }, sha('shapes')));
    const r3 = attempt(() => writer.writeObserve(SITE, counts, 'QVCANARYdigest'));
    writer.writeIntent(SITE, sha('store-2'));
    writer.writeCommitted(SITE, sha('store-2'));

    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const lines = text.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
    const obs = lines.filter((x) => x.tool === 'sites.observe');
    assert.ok(obs.length >= 1, 'the observe line was written');
    const line = obs[0];
    assert.equal(line?.ruleId, 'sites.observe:' + SITE);
    assert.equal(line?.ruleVersion, 1);
    assert.equal(line?.state, 'READ');
    assert.equal(line?.decision, 'allow');
    assert.equal(line?.readbackDigest, null);
    assert.match(String(line?.actionDigest), HEX64);
    for (const k of COUNT_NAMES) assert.ok(String(line?.reason).includes(`${k}=${counts[k]}`), `the count ${k} is on the line`);
    for (const c of [CANARY_KEY, 'QVCANARY']) assert.ok(!text.includes(c), `no ${c} in the audit (r2 ok=${r2.ok}, r3 ok=${r3.ok})`);
    const v = verifyAuditFiles(file, publicKey);
    assert.equal(v.ok, true, `the chain verifies: ${v.error}`);
    const rebuilt = rebuildLedgerFromAudit(file, publicKey);
    assert.equal(rebuilt.ok, true, `observe lines do not disturb the site ledger: ${rebuilt.error}`);
    assert.equal(rebuilt.ledger.signedDigest(SITE), sha('store-2'));
    writer.close();
  });
});

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55s4a-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).map((p) => join(dir, p)).filter((p) => statSync(p).isFile());
}

describe('A55 S4a host: shadow.observeVisit', () => {
  test('off: {mode:"off"} and nothing is created', () => {
    const home = freshHome();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const sh = createSiteShadow({ home, workspaceId: WS, auditFile: join(home, 'audit.jsonl'), privateKey, publicKey, now: () => T0, env: {}, exec: okExec, deviceId: DEVICE });
    assert.equal(typeof sh.observeVisit, 'function', 'the shadow has observeVisit');
    const s = newSalt();
    assert.deepEqual(sh.observeVisit?.(SITE, { reply: { records: [record(s)], counts: {}, generation: 0, capped: false }, salt: s, tables: [], runId: 'run-1', at: T0 }), { mode: 'off' });
    assert.deepEqual(readdirSync(home), []);
  });

  test('shadow: four visits commit facts, write one audit line each, make a candidate on the fourth, keep no content (T5, T11, T12)', () => {
    const home = freshHome();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const auditFile = join(home, 'audit.jsonl');
    const sh = createSiteShadow({ home, workspaceId: WS, auditFile, privateKey, publicKey, now: () => T0, env: { SCARLOOP_SITES: 'shadow' }, exec: okExec, deviceId: DEVICE });
    assert.equal(typeof sh.observeVisit, 'function', 'the shadow has observeVisit');
    const tags = [];
    const outs = [];
    for (let i = 1; i <= 4; i += 1) {
      const s = newSalt();
      const own = record(s, { path: [TENANTS[i], 'api', 'tickets'] });
      const third = record(s, { own: false, thirdParty: true, path: [] });
      tags.push(...own.leaves, ...own.pathShape.filter((x) => x !== ':id'));
      const reply = { records: [own, third], counts: { seen: 3, parsed: 1, kept: 1, third_party: 1, no_length: 1 }, generation: i, capped: false };
      const tables = [{ id: 't1', columns: [IDS.map(String), CANARY_SUBJECTS, CANARY_PEOPLE] }];
      const got = attempt(() => sh.observeVisit?.(SITE, { reply, salt: s, tables, runId: `run-${i}`, at: T0 + i }));
      assert.equal(got.ok, true, `visit ${i}: ${got.error?.message}`);
      outs.push(got.value);
    }
    const K = ofKind(outs[0]?.facts, 'call')[0]?.args?.[0];
    assert.match(String(K), /^k[0-9a-f]{12}$/, 'the first visit made the call');
    assert.ok(outs[0]?.committed && typeof outs[0].committed === 'object', 'the facts were committed');
    assert.deepEqual(outs[2]?.candidates, [], 'third visit: not yet');
    assert.deepEqual(outs[3]?.candidates, [K], 'fourth visit: a candidate (shadow output only)');
    assert.ok(Array.isArray(outs[3]?.feeds) && outs[3].feeds.some((x) => x?.K === K && x?.T === 't1'), 'the ids and subjects feed t1');

    const loaded = attempt(() => sh.store.load(SITE));
    assert.equal(loaded.ok, true, `the store loads: ${loaded.error?.message}`);
    const stored = loaded.value?.facts ?? [];
    assert.ok(ofKind(stored, 'call').length >= 1 && ofKind(stored, 'call_shape').length >= 1, 'call and call_shape are stored');
    assert.equal(new Set(ofKind(stored, 'call_seen').map((f) => f.args[2])).size, 4, 'one call_seen per visit');

    const audit = existsSync(auditFile) ? readFileSync(auditFile, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l)) : [];
    assert.equal(audit.filter((x) => x.tool === 'sites.observe').length, 4, 'one observe line per visit');
    const v = verifyAuditFiles(auditFile, publicKey);
    assert.equal(v.ok, true, `the chain verifies: ${v.error}`);

    const canaries = [...CANARY_SUBJECTS, ...CANARY_PEOPLE, CANARY_KEY, CANARY_PARAM, ...TENANTS, 'QVCANARY'];
    const files = filesUnder(home).filter((f) => !f.endsWith('.key'));
    assert.ok(files.length >= 2, 'the store and the audit exist');
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const c of canaries) assert.ok(!text.includes(c), `${c} is not in ${f}`);
      for (const t of tags) assert.ok(!text.includes(t), `no salted tag in ${f}`);
      assert.ok(!text.includes('call_proven'), `call_proven is never produced (${f})`);
      assert.ok(!text.includes('$/items'), `no key path in ${f}`);
    }
    sh.close?.();
  });
});
