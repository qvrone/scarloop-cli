// Pure shape extraction of a page's own JSON response and the salted leaf tags
// (infrastructure/browser-runner/observe-shape.ts).
//   shapeOf(value, {salt}) -> {shape, leaves, cut, counts}; tagOf(salt, value); canonicalLeaf(value).
// The shape grammar pinned here (see the observe-shape.ts header): sorted distinct entries `<path>:<type>`, path '$'
// then '/<key>' per object key, '/[]' per array element, '/{*}' per value of a collapsed map; root depth 0, nodes
// below depth 4 not described or tagged; at most 500 entries and 5,000 distinct leaf tags; arrays merge their first
// 50 elements. The tag is the first 16 hex of HMAC-SHA256(Buffer.from(salt, 'hex'), 'qvrone.observe.v1|' + canon).
// Pure: no temp files, network or model. The bundle is built once in `before` by scripts/build-observe.mjs.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let ob = null;

before(async () => {
  execFileSync(process.execPath, ['scripts/build-observe.mjs'], { cwd: ROOT, stdio: 'pipe' });
  ob = await import('./dist/observe-testing.mjs');
});

const SALT = 'a1'.repeat(32);
const SALT2 = '5c'.repeat(32);
const expectTag = (salt, canon) => createHmac('sha256', Buffer.from(salt, 'hex'))
  .update(`qvrone.observe.v1|${canon}`).digest('hex').slice(0, 16);
const shape = (v, salt = SALT) => ob.shapeOf(v, { salt });
const sorted = (a) => [...a].sort();
const keysObj = (n, f) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, f(i)]));

test('the module exports shapeOf, tagOf and canonicalLeaf as functions', () => {
  for (const n of ['shapeOf', 'tagOf', 'canonicalLeaf']) assert.equal(typeof ob[n], 'function', n);
});

test('canonicalLeaf: numbers as the shortest decimal string, strings cut at 256, others null', () => {
  assert.equal(ob.canonicalLeaf(1234.50), '1234.5');
  assert.equal(ob.canonicalLeaf(1.2345e3), '1234.5');
  assert.equal(ob.canonicalLeaf(JSON.parse('1234.50')), '1234.5');
  assert.equal(ob.canonicalLeaf(-0), '0');
  assert.equal(ob.canonicalLeaf(0), '0');
  assert.equal(ob.canonicalLeaf(100), '100');
  assert.equal(ob.canonicalLeaf(1000000), '1000000');
  assert.equal(ob.canonicalLeaf(0.1), '0.1');
  assert.equal(ob.canonicalLeaf(-2.5), '-2.5');
  assert.equal(ob.canonicalLeaf('abc'), 'abc');
  assert.equal(ob.canonicalLeaf(''), '');
  assert.equal(ob.canonicalLeaf('1,234.50'), '1,234.50', 'strings are not reformatted (the host normalises cells)');
  assert.equal(ob.canonicalLeaf('a'.repeat(300)), 'a'.repeat(256));
  assert.equal(ob.canonicalLeaf('b'.repeat(256)), 'b'.repeat(256));
  for (const v of [true, false, null, undefined, {}, [], [1]]) assert.equal(ob.canonicalLeaf(v), null, JSON.stringify(v));
});

test('tagOf: the first 64 bits of the salted HMAC, as 16 lower-case hex', () => {
  const t = ob.tagOf(SALT, 'Jane Doe');
  assert.match(t, /^[0-9a-f]{16}$/);
  assert.equal(t, expectTag(SALT, 'Jane Doe'));
  assert.equal(ob.tagOf(SALT, 1234.50), expectTag(SALT, '1234.5'));
  assert.equal(ob.tagOf(SALT, 1234.5), ob.tagOf(SALT, '1234.5'), 'a number and its decimal string agree');
  assert.equal(ob.tagOf(SALT, 1.2345e3), ob.tagOf(SALT, 1234.5));
  assert.equal(ob.tagOf(SALT, -0), ob.tagOf(SALT, 0));
  assert.equal(ob.tagOf(SALT, 'a'.repeat(300)), ob.tagOf(SALT, 'a'.repeat(256)), 'strings cut at 256');
  assert.notEqual(ob.tagOf(SALT, 'Jane Doe'), ob.tagOf(SALT2, 'Jane Doe'), 'a different salt gives a different tag');
  assert.notEqual(ob.tagOf(SALT, 'Jane Doe'), ob.tagOf(SALT, 'Jane Doe '));
});

test('a nested value: sorted entries of path and type; string and number leaves tagged', () => {
  const r = shape({ b: 'x', a: 1, c: true, d: null, e: { f: 'y' } });
  assert.deepEqual(r.shape, sorted(['$:object', '$/a:number', '$/b:string', '$/c:bool', '$/d:null', '$/e:object', '$/e/f:string']));
  assert.deepEqual(sorted(r.leaves), sorted([expectTag(SALT, '1'), expectTag(SALT, 'x'), expectTag(SALT, 'y')]));
  assert.equal(r.cut, false);
});

test('leaves: distinct tags in first-seen order (sorted keys, document order)', () => {
  const r = shape({ b: ['p', 'q'], a: 'z', c: 'p' });
  assert.deepEqual(r.leaves, [expectTag(SALT, 'z'), expectTag(SALT, 'p'), expectTag(SALT, 'q')]);
  const dup = shape({ a: 1234.5, b: '1234.5', c: JSON.parse('1234.50') });
  assert.deepEqual(dup.leaves, [expectTag(SALT, '1234.5')]);
});

test('arrays merge their elements; every leaf type has its own entry', () => {
  const r = shape([1, 'a', null, true, { x: 1 }, [2]]);
  assert.deepEqual(r.shape, sorted([
    '$:array', '$/[]:number', '$/[]:string', '$/[]:null', '$/[]:bool', '$/[]:object', '$/[]/x:number', '$/[]:array', '$/[]/[]:number',
  ]));
  assert.deepEqual(shape([]).shape, ['$:array']);
  assert.deepEqual(shape({}).shape, ['$:object']);
  assert.deepEqual(shape('top').shape, ['$:string']);
  assert.deepEqual(shape('top').leaves, [expectTag(SALT, 'top')]);
});

test('a table-shaped list gives the same shape whatever its row count; only the first 50 elements merge', () => {
  const rows = (n) => ({ rows: Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `Customer ${i + 1}` })) });
  const want = sorted(['$:object', '$/rows:array', '$/rows/[]:object', '$/rows/[]/id:number', '$/rows/[]/name:string']);
  for (const n of [1, 3, 50, 120]) {
    const r = shape(rows(n));
    assert.deepEqual(r.shape, want, `${n} rows`);
    assert.equal(r.cut, false, `${n} rows is not a cut`);
  }
  const big = shape(rows(120));
  assert.ok(big.leaves.includes(expectTag(SALT, 'Customer 50')));
  assert.ok(!big.leaves.includes(expectTag(SALT, 'Customer 51')), 'the 51st element is not merged or tagged');
  const late = shape({ list: [...Array.from({ length: 50 }, () => 1), { extra: 'only-late' }] });
  assert.ok(!late.shape.includes('$/list/[]/extra:string'), 'a key only in element 51 is not in the shape');
});

test('key rule: names that follow the parameter-name rule cross', () => {
  const ok = { id: 1, user_name: 2, 'a.b-c[0]': 3, _x: 4, ['a'.repeat(64)]: 5, x123: 6, Z: 7 };
  const r = shape(ok);
  for (const k of Object.keys(ok)) assert.ok(r.shape.includes(`$/${k}:number`), k);
  assert.ok(!r.shape.some((e) => e.includes('{*}')));
});

test('key rule: any other key collapses its object to ONE map node; the key never appears', () => {
  for (const bad of ['alice@x.com', '2024-05-17', 'a'.repeat(65), '1abz', 'x1234', 'has space', '', 'ü', 'a/b', '[x]']) {
    const r = shape({ id: 1, [bad]: 2 });
    assert.deepEqual(r.shape, ['$/{*}:number', '$:object'].sort(), `key ${JSON.stringify(bad)}`);
    if (bad !== '') assert.ok(!JSON.stringify(r).includes(JSON.stringify(bad).slice(1, -1)), `key ${JSON.stringify(bad)} leaked`);
    assert.ok(!JSON.stringify(r).includes(':k'), 'the placeholder :k never reaches the output');
  }
});

test('a map keyed by emails: values merged under {*}, no email anywhere in the result', () => {
  const v = {
    'alice@example.com': { id: 1, role: 'admin' },
    'bob@example.org': { id: 2, team: 'blue' },
    'carol.smith@corp.example': { id: 3 },
  };
  const r = shape(v);
  assert.deepEqual(r.shape, sorted(['$:object', '$/{*}:object', '$/{*}/id:number', '$/{*}/role:string', '$/{*}/team:string']));
  const out = JSON.stringify(r);
  assert.doesNotMatch(out, /@/);
  for (const k of Object.keys(v)) assert.ok(!out.includes(k.split('@')[0]), k);
  assert.ok(r.leaves.includes(expectTag(SALT, 'admin')), 'map values are still tagged');
});

test('64 good keys cross; 65 collapse', () => {
  const r64 = shape(keysObj(64, (i) => i));
  assert.equal(r64.shape.length, 65);
  assert.ok(r64.shape.includes('$/k63:number'));
  const r65 = shape(keysObj(65, (i) => i));
  assert.deepEqual(r65.shape, sorted(['$:object', '$/{*}:number']));
  assert.equal(r65.cut, false);
  assert.ok(r65.leaves.includes(expectTag(SALT, '64')));
});

test('depth 4: a leaf at depth 4 is described and tagged; below it nothing is, and cut is true', () => {
  const at4 = shape({ a: { b: { c: { d: 'deep4' } } } });
  assert.ok(at4.shape.includes('$/a/b/c/d:string'));
  assert.ok(at4.leaves.includes(expectTag(SALT, 'deep4')));
  assert.equal(at4.cut, false);
  const at5 = shape({ a: { b: { c: { d: { e: 'deep5' } } } }, top: 'shallow' });
  assert.ok(at5.shape.includes('$/a/b/c/d:object'));
  assert.ok(!at5.shape.some((e) => e.startsWith('$/a/b/c/d/')));
  assert.ok(!at5.leaves.includes(expectTag(SALT, 'deep5')));
  assert.ok(at5.leaves.includes(expectTag(SALT, 'shallow')));
  assert.equal(at5.cut, true);
  const arr5 = shape([[[[['x']]]]]);
  assert.ok(arr5.shape.includes('$/[]/[]/[]/[]:array'));
  assert.equal(arr5.cut, true);
});

test('a very deep value does not exhaust the stack', () => {
  const v = JSON.parse(`${'['.repeat(5_000)}1${']'.repeat(5_000)}`);
  const r = shape(v);
  assert.equal(r.cut, true);
  assert.ok(r.shape.length <= 5);
});

test('at most 500 shape entries: more is a cut', () => {
  const r = shape(keysObj(64, () => keysObj(64, () => 1)));
  assert.ok(r.shape.length > 0 && r.shape.length <= 500, `${r.shape.length} entries`);
  assert.equal(r.cut, true);
});

test('at most 5,000 leaf tags: more is a cut', () => {
  let n = 0;
  const v = keysObj(64, () => Array.from({ length: 50 }, () => ({ a: n++, b: `s${n++}` })));
  const r = shape(v);
  assert.equal(r.leaves.length, 5_000);
  assert.equal(new Set(r.leaves).size, 5_000);
  assert.equal(r.cut, true);
  assert.equal(r.leaves[0], expectTag(SALT, '0'), 'the cut keeps the first leaves in order');
});

test('counts: non-negative integers that agree with the arrays', () => {
  const r = shape({ rows: [{ id: 1, name: 'n' }] });
  assert.ok(Object.keys(r.counts).length > 0);
  for (const [k, v] of Object.entries(r.counts)) assert.ok(Number.isSafeInteger(v) && v >= 0, k);
  assert.equal(r.counts.paths, r.shape.length);
  assert.equal(r.counts.leaves, r.leaves.length);
  assert.deepEqual(Object.keys(r).sort(), ['counts', 'cut', 'leaves', 'shape']);
});

test('deterministic: same value and salt, same output whatever the key order; another salt, same shape and other tags', () => {
  const a = { b: [{ y: 2, x: 'one' }], a: 'two', c: { 'z@z.z': 3 } };
  const b = { c: { 'z@z.z': 3 }, a: 'two', b: [{ x: 'one', y: 2 }] };
  assert.deepEqual(shape(a), shape(a));
  assert.deepEqual(shape(a), shape(b));
  const other = shape(a, SALT2);
  assert.deepEqual(other.shape, shape(a).shape);
  assert.equal(other.leaves.length, shape(a).leaves.length);
  assert.ok(other.leaves.length > 0);
  for (const t of other.leaves) assert.ok(!shape(a).leaves.includes(t));
});

test('T5: a planted secret leaf is in no output field, only its salted tag; the salt is not in the output', () => {
  const canary = 'SECRET-COOKIE-123';
  const v = { token: canary, nested: { sid: canary, list: [canary] }, [`k_${canary}`.replace(/-/g, '_')]: 1 };
  const r = shape(v);
  const out = JSON.stringify(r);
  assert.ok(!out.includes(canary));
  assert.ok(!out.includes(SALT));
  assert.ok(r.leaves.includes(expectTag(SALT, canary)));
  assert.ok(r.shape.includes('$/token:string'));
});

test('a __proto__ key from JSON.parse is an ordinary key, never a prototype', () => {
  const r = shape(JSON.parse('{"__proto__": {"polluted": "yes"}, "id": 1}'));
  assert.ok(r.shape.includes('$/__proto__:object'));
  assert.ok(r.shape.includes('$/__proto__/polluted:string'));
  assert.equal(({}).polluted, undefined);
});

test('the salt is the only key: no device key or site subkey parameter exists', () => {
  assert.ok(ob.shapeOf.length <= 2);
  assert.ok(ob.tagOf.length <= 2);
  // Extra options are ignored, never mixed into a tag.
  const plain = ob.shapeOf({ a: 'x' }, { salt: SALT });
  const extra = ob.shapeOf({ a: 'x' }, { salt: SALT, deviceKey: 'ff'.repeat(32), siteKey: 'app.example' });
  assert.deepEqual(extra, plain);
  assert.deepEqual(plain.leaves, [expectTag(SALT, 'x')]);
});
