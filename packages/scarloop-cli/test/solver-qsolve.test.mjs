// slice A1a: qsolve/1 validation and expansion (design D4, D5.1, B4; guards S8, S19, S20).
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseFacts } from '../src/solver/facts.mjs';
import { QSOLVE_LIMITS, canonicalJson, validateQsolve, validateQsolveText } from '../src/solver/qsolve.mjs';

const clone = (v) => JSON.parse(JSON.stringify(v));
const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');

function facts(relations) {
  const r = parseFacts(JSON.stringify({ relations }));
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.facts;
}

// A tiny rota: three people, three nights, an hours column on each assignable (person, night).
const ROTA_RELS = {
  people: { args: ['person', 'max_hours'], rows: [['ravi', 16], ['mala', 8], ['joe', 16]] },
  nights: { args: ['night'], rows: [['mon'], ['tue'], ['wed']] },
  consecutive: { args: ['first', 'second'], rows: [['mon', 'tue'], ['tue', 'wed']] },
  assignable: {
    args: ['person', 'night', 'hours'],
    rows: [['ravi', 'mon', 8], ['ravi', 'tue', 8], ['mala', 'mon', 6], ['mala', 'wed', 6], ['joe', 'tue', 8], ['joe', 'wed', 8]],
  },
};
const ROTA = facts(ROTA_RELS);
const WORKS = { family: 'works', over: 'assignable', kind: 'bool' };
const c = (v) => ({ const: v });

const COVER = { name: 'cover', for_each: [{ rel: 'nights', bind: ['d'] }], kind: 'exactly_one', family: 'works', args: ['_', 'd', '_'] };
const REST = {
  name: 'rest_rule',
  for_each: [{ rel: 'consecutive', bind: ['d1', 'd2'] }, { rel: 'people', bind: ['p', 'cap'] }],
  may_be_empty: false,
  kind: 'linear',
  terms: [
    [1, 'works', ['p', 'd1', 'h1'], { sum_over: { rel: 'assignable', bind: ['p', 'd1', 'h1'] } }],
    [1, 'works', ['p', 'd2', 'h2'], { sum_over: { rel: 'assignable', bind: ['p', 'd2', 'h2'] } }],
  ],
  op: '<=',
  rhs: 1,
};
const MAX_HOURS = {
  name: 'max_hours',
  for_each: [{ rel: 'people', bind: ['p', 'cap'] }],
  kind: 'linear',
  terms: [[{ from: 'h' }, 'works', ['p', 'd', 'h'], { sum_over: { rel: 'assignable', bind: ['p', 'd', 'h'] } }]],
  op: '<=',
  rhs: { from: 'cap' },
};
const ROTA_MODEL = {
  schema: 'qsolve/1',
  families: [WORKS],
  constraints: [COVER, REST, MAX_HOURS],
  objective: {
    sense: 'max',
    terms: [
      [2, 'works', [c('ravi'), c('mon'), c(8)]],
      [3, 'works', [c('ravi'), c('mon'), c(8)]],
      [1, 'works', [c('joe'), c('wed'), c(8)]],
    ],
  },
};
const rota = (constraints, extra = {}) => ({ schema: 'qsolve/1', families: [WORKS], constraints, ...extra });

function refusedWith(r, code, re) {
  assert.equal(r.ok, false, `expected refusal ${code}, got ${JSON.stringify(r).slice(0, 300)}`);
  assert.equal(r.code, code, r.message);
  assert.equal(typeof r.message, 'string');
  assert.ok(r.message.length > 0);
  assert.equal(r.ground, undefined);
  assert.equal(r.canonical, undefined);
  assert.equal(r.hash, undefined);
  if (re) assert.match(r.message, re);
}

const lit = (terms, rhs = 1, op = '<=') => ({ t: 'linear', terms, op, rhs, src: { coef: terms.map(() => 'literal'), rhs: 'literal' } });
const fromFacts = (terms, rhs, op = '<=') => ({ t: 'linear', terms, op, rhs, src: { coef: terms.map(() => 'fact'), rhs: 'fact' } });

// ---------- valid expansion ----------

test('rota: exact ground output', () => {
  const r = validateQsolve(clone(ROTA_MODEL), ROTA);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.ground, {
    schema: 'qsolve-ground/1',
    vars: ROTA_RELS.assignable.rows.map((args, i) => ({ i, family: 'works', args, lo: 0, hi: 1 })),
    constraints: [
      {
        name: 'cover',
        kind: 'exactly_one',
        applies: 3,
        rows: [{ t: 'exactly_one', vars: [0, 2] }, { t: 'exactly_one', vars: [1, 4] }, { t: 'exactly_one', vars: [3, 5] }],
      },
      {
        name: 'rest_rule',
        kind: 'linear',
        applies: 6,
        rows: [lit([[1, 0], [1, 1]]), lit([[1, 2]]), lit([[1, 4]]), lit([[1, 1]]), lit([[1, 3]]), lit([[1, 4], [1, 5]])],
      },
      {
        name: 'max_hours',
        kind: 'linear',
        applies: 3,
        rows: [fromFacts([[8, 0], [8, 1]], 16), fromFacts([[6, 2], [6, 3]], 8), fromFacts([[8, 4], [8, 5]], 16)],
      },
    ],
    objective: { sense: 'max', terms: [[5, 0], [1, 5]] },
  });
  assert.equal(r.canonical, canonicalJson(r.ground));
  assert.equal(r.hash, sha(r.canonical));
  assert.match(r.hash, /^[0-9a-f]{64}$/);
  assert.ok(Array.isArray(r.notes));
});

test('task order: linear with fact rhs, no_overlap, cumulative, all_different, objective', () => {
  const tasks = facts({
    tasks: { args: ['task', 'duration'], rows: [['a', 3], ['b', 2], ['c', 4]] },
    before: { args: ['first', 'then'], rows: [['a', 'b'], ['a', 'c']] },
  });
  const model = {
    schema: 'qsolve/1',
    families: [{ family: 'start', over: 'tasks', kind: { int: [0, 100] } }],
    constraints: [
      {
        name: 'order',
        for_each: [{ rel: 'before', bind: ['x', 'y'] }, { rel: 'tasks', bind: ['x', 'dx'] }, { rel: 'tasks', bind: ['y', 'dy'] }],
        kind: 'linear',
        terms: [[1, 'start', ['y', 'dy']], [-1, 'start', ['x', 'dx']]],
        op: '>=',
        rhs: { from: 'dx' },
      },
      { name: 'one_at_a_time', kind: 'no_overlap', family: 'start', pattern: ['_', '_'], size: { column: 'duration' } },
      { name: 'crew', kind: 'cumulative', family: 'start', pattern: ['_', '_'], size: { column: 'duration' }, demand: 1, capacity: 2 },
      { name: 'distinct', kind: 'all_different', family: 'start', args: ['_', '_'] },
    ],
    objective: { sense: 'min', terms: [[1, 'start', [c('c'), c(4)]]] },
  };
  const r = validateQsolve(model, tasks);
  assert.equal(r.ok, true, r.message);
  const order = (terms) => ({ t: 'linear', terms, op: '>=', rhs: 3, src: { coef: ['literal', 'literal'], rhs: 'fact' } });
  assert.deepEqual(r.ground, {
    schema: 'qsolve-ground/1',
    vars: [
      { i: 0, family: 'start', args: ['a', 3], lo: 0, hi: 100 },
      { i: 1, family: 'start', args: ['b', 2], lo: 0, hi: 100 },
      { i: 2, family: 'start', args: ['c', 4], lo: 0, hi: 100 },
    ],
    constraints: [
      { name: 'order', kind: 'linear', applies: 2, rows: [order([[-1, 0], [1, 1]]), order([[-1, 0], [1, 2]])] },
      { name: 'one_at_a_time', kind: 'no_overlap', applies: 1, rows: [{ t: 'no_overlap', intervals: [{ start: 0, size: 3 }, { start: 1, size: 2 }, { start: 2, size: 4 }] }] },
      {
        name: 'crew',
        kind: 'cumulative',
        applies: 1,
        rows: [{ t: 'cumulative', intervals: [{ start: 0, size: 3, demand: 1 }, { start: 1, size: 2, demand: 1 }, { start: 2, size: 4, demand: 1 }], capacity: 2 }],
      },
      { name: 'distinct', kind: 'all_different', applies: 1, rows: [{ t: 'all_different', vars: [0, 1, 2] }] },
    ],
    objective: { sense: 'min', terms: [[1, 2]] },
  });
});

test('implies and at_most_one expand over bindings', () => {
  const r = validateQsolve(
    rota([
      {
        name: 'pair',
        kind: 'implies',
        if: ['works', [c('ravi'), c('mon'), c(8)]],
        then: { terms: [[1, 'works', [c('mala'), c('wed'), c(6)]]], op: '==', rhs: 1 },
      },
      { name: 'one_night_each', for_each: [{ rel: 'people', bind: ['p', 'cap'] }], kind: 'at_most_one', family: 'works', args: ['p', '_', '_'] },
    ]),
    ROTA,
  );
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.ground.constraints, [
    { name: 'pair', kind: 'implies', applies: 1, rows: [{ t: 'implies', if: 0, then: lit([[1, 3]], 1, '==') }] },
    {
      name: 'one_night_each',
      kind: 'at_most_one',
      applies: 3,
      rows: [{ t: 'at_most_one', vars: [0, 1] }, { t: 'at_most_one', vars: [2, 3] }, { t: 'at_most_one', vars: [4, 5] }],
    },
  ]);
  assert.equal(r.ground.objective, null);
});

test('terms on the same variable are merged; coefficient 0 is dropped with a note; a merged literal stays marked literal', () => {
  const ravi = [c('ravi'), c('mon'), c(8)];
  const r = validateQsolve(
    rota([
      { name: 'cancel', kind: 'linear', terms: [[1, 'works', ravi], [-1, 'works', ravi], [2, 'works', [c('joe'), c('tue'), c(8)]]], op: '>=', rhs: 0 },
      {
        name: 'mixed',
        for_each: [{ rel: 'assignable', bind: ['p', 'd', 'h'] }, { rel: 'people', bind: ['p', 'cap'] }, { rel: 'nights', bind: ['d'] }],
        kind: 'linear',
        terms: [[{ from: 'h' }, 'works', ['p', 'd', 'h']], [1, 'works', ['p', 'd', 'h']]],
        op: '<=',
        rhs: 100,
      },
    ]),
    ROTA,
  );
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.ground.constraints[0].rows, [lit([[2, 4]], 0, '>=')]);
  assert.ok(r.notes.some((n) => /cancel/.test(n) && /coefficient 0/.test(n)));
  const mixed = r.ground.constraints[1];
  assert.equal(mixed.applies, 6);
  assert.deepEqual(mixed.rows[0], { t: 'linear', terms: [[9, 0]], op: '<=', rhs: 100, src: { coef: ['literal'], rhs: 'literal' } });
});

test('a constraint without for_each has exactly one binding', () => {
  const r = validateQsolve(rota([{ name: 'someone_mon', kind: 'exactly_one', family: 'works', args: ['_', c('mon'), '_'] }]), ROTA);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.ground.constraints, [{ name: 'someone_mon', kind: 'exactly_one', applies: 1, rows: [{ t: 'exactly_one', vars: [0, 2] }] }]);
});

// ---------- abstain ----------

test('abstain: a reason of 1..300 characters, and nothing else', () => {
  assert.deepEqual(validateQsolve({ abstain: 'The facts file has no skills relation.' }, ROTA), { ok: true, abstain: 'The facts file has no skills relation.' });
  refusedWith(validateQsolve({ abstain: '' }, ROTA), 'ABSTAIN_INVALID');
  refusedWith(validateQsolve({ abstain: 'x'.repeat(301) }, ROTA), 'ABSTAIN_INVALID');
  refusedWith(validateQsolve({ abstain: 3 }, ROTA), 'ABSTAIN_INVALID');
  refusedWith(validateQsolve({ abstain: 'why', schema: 'qsolve/1' }, ROTA), 'MODEL_UNKNOWN_KEY');
});

// ---------- canonical JSON ----------

function reverseKeys(v) {
  if (Array.isArray(v)) return v.map(reverseKeys);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).reverse()) out[k] = reverseKeys(v[k]);
    return out;
  }
  return v;
}

test('canonical JSON: keys sorted, no whitespace, key order irrelevant, hash stable', () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 'x' }, null, true] }), '{"a":[{"c":"x","d":2},null,true],"b":1}');
  assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
  assert.throws(() => canonicalJson({ a: NaN }), TypeError);
  assert.throws(() => canonicalJson(1n), TypeError);
  const one = validateQsolve(clone(ROTA_MODEL), ROTA);
  const two = validateQsolve(reverseKeys(clone(ROTA_MODEL)), ROTA);
  assert.equal(one.ok && two.ok, true);
  assert.equal(one.canonical, two.canonical);
  assert.equal(one.hash, two.hash);
  assert.doesNotMatch(one.canonical, /\s/);
  const changed = clone(ROTA_MODEL);
  changed.constraints[1].rhs = 2;
  assert.notEqual(validateQsolve(changed, ROTA).hash, one.hash);
});

// ---------- guards ----------

test('S8 a family over a relation missing from the facts file is refused, never treated as empty', () => {
  const r = validateQsolve(rota([], { families: [{ family: 'works', over: 'shifts', kind: 'bool' }] }), ROTA);
  refusedWith(r, 'FAMILY_RELATION_MISSING', /shifts/);
  // An inherited property name is missing too.
  refusedWith(validateQsolve(rota([], { families: [{ family: 'works', over: 'constructor', kind: 'bool' }] }), ROTA), 'FAMILY_RELATION_MISSING');
  // A relation that exists with zero rows is different: it is present, and makes zero variables.
  const withEmpty = facts({ ...ROTA_RELS, shifts: { args: ['shift'], rows: [] } });
  const ok = validateQsolve(rota([], { families: [{ family: 'works', over: 'shifts', kind: 'bool' }] }), withEmpty);
  assert.equal(ok.ok, true, ok.message);
  assert.deepEqual(ok.ground.vars, []);
});

test('S19 an empty for_each join is refused EMPTY_JOIN unless may_be_empty', () => {
  // consecutive(d, d): no night follows itself, so the join is empty.
  const empty = { name: 'self_rest', for_each: [{ rel: 'consecutive', bind: ['d', 'd'] }], kind: 'at_most_one', family: 'works', args: ['_', 'd', '_'] };
  refusedWith(validateQsolve(rota([clone(empty)]), ROTA), 'EMPTY_JOIN', /self_rest/);
  refusedWith(validateQsolve(rota([{ ...clone(empty), may_be_empty: false }]), ROTA), 'EMPTY_JOIN');
  // A join of two relations with no shared value.
  const noMatch = {
    name: 'mon_people',
    for_each: [{ rel: 'nights', bind: ['d'] }, { rel: 'people', bind: ['d', 'cap'] }],
    kind: 'at_most_one',
    family: 'works',
    args: ['_', 'd', '_'],
  };
  refusedWith(validateQsolve(rota([noMatch]), ROTA), 'EMPTY_JOIN');

  const allowed = validateQsolve(rota([{ ...clone(empty), may_be_empty: true }]), ROTA);
  assert.equal(allowed.ok, true, allowed.message);
  assert.deepEqual(allowed.ground.constraints, [{ name: 'self_rest', kind: 'at_most_one', applies: 0, rows: [] }]);
  assert.ok(allowed.notes.some((n) => /self_rest/.test(n) && /0 rows/.test(n)));

  // An allowed-empty rule is still checked for shape.
  refusedWith(validateQsolve(rota([{ ...clone(empty), may_be_empty: true, family: 'nope' }]), ROTA), 'UNKNOWN_FAMILY');
  refusedWith(validateQsolve(rota([{ ...clone(empty), may_be_empty: true, args: ['_', 'q', '_'] }]), ROTA), 'UNBOUND_NAME');
  refusedWith(validateQsolve(rota([{ ...clone(empty), may_be_empty: 'yes' }]), ROTA), 'MODEL_SHAPE');
});

test('S19 a term that is not a row of its family relation is refused TERM_NOT_A_ROW, never dropped', () => {
  const r = validateQsolve(
    rota([
      {
        name: 'everyone_eight',
        for_each: [{ rel: 'nights', bind: ['d'] }, { rel: 'people', bind: ['p', 'cap'] }],
        kind: 'linear',
        terms: [[1, 'works', ['p', 'd', c(8)]]],
        op: '<=',
        rhs: 1,
      },
    ]),
    ROTA,
  );
  refusedWith(r, 'TERM_NOT_A_ROW', /everyone_eight/);
  assert.match(r.message, /works\(mala, mon, 8\)/);
  assert.match(r.message, /assignable/);
  refusedWith(validateQsolve(rota([{ name: 'x', kind: 'implies', if: ['works', [c('joe'), c('mon'), c(8)]], then: { terms: [[1, 'works', [c('ravi'), c('mon'), c(8)]]], op: '==', rhs: 1 } }]), ROTA), 'TERM_NOT_A_ROW');
  refusedWith(validateQsolve({ ...rota([]), objective: { sense: 'min', terms: [[1, 'works', [c('joe'), c('mon'), c(8)]]] } }, ROTA), 'TERM_NOT_A_ROW');
});

test('S20 a coefficient named from a fact column takes the file value exactly', () => {
  const rels = clone(ROTA_RELS);
  rels.assignable.rows[0][2] = 7; // ravi mon: 7 hours
  rels.assignable.rows[1][2] = 5; // ravi tue: 5 hours
  rels.people.rows[0][1] = 11; // ravi's cap
  const r = validateQsolve(rota([clone(MAX_HOURS)]), facts(rels));
  assert.equal(r.ok, true, r.message);
  const [ravi, mala, joe] = r.ground.constraints[0].rows;
  assert.deepEqual(ravi, fromFacts([[7, 0], [5, 1]], 11));
  assert.deepEqual(mala, fromFacts([[6, 2], [6, 3]], 8));
  assert.deepEqual(joe, fromFacts([[8, 4], [8, 5]], 16));
  // The same column used as a capacity.
  const t = facts({ tasks: { args: ['task', 'duration'], rows: [['a', 3], ['b', 2]] }, crews: { args: ['crew', 'size'], rows: [['day', 13]] } });
  const cum = validateQsolve(
    {
      schema: 'qsolve/1',
      families: [{ family: 'start', over: 'tasks', kind: { int: [0, 10] } }],
      constraints: [{ name: 'crew', for_each: [{ rel: 'crews', bind: ['k', 'n'] }], kind: 'cumulative', family: 'start', pattern: ['_', '_'], size: 1, demand: { column: 'duration' }, capacity: { from: 'n' } }],
    },
    t,
  );
  assert.equal(cum.ok, true, cum.message);
  assert.deepEqual(cum.ground.constraints[0].rows, [{ t: 'cumulative', intervals: [{ start: 0, size: 1, demand: 3 }, { start: 1, size: 1, demand: 2 }], capacity: 13 }]);
});

test('S20 a named coefficient whose fact value is not a whole number is COEF_NOT_INTEGER', () => {
  const m = clone(MAX_HOURS);
  m.terms[0][0] = { from: 'd' }; // the night name, text
  refusedWith(validateQsolve(rota([m]), ROTA), 'COEF_NOT_INTEGER', /"d"/);
  const n = clone(MAX_HOURS);
  n.rhs = { from: 'p' };
  refusedWith(validateQsolve(rota([n]), ROTA), 'COEF_NOT_INTEGER');
  const lit15 = clone(MAX_HOURS);
  lit15.rhs = 1.5;
  refusedWith(validateQsolve(rota([lit15]), ROTA), 'COEF_NOT_INTEGER');
  const unbound = clone(MAX_HOURS);
  unbound.rhs = { from: 'zz' };
  refusedWith(validateQsolve(rota([unbound]), ROTA), 'UNBOUND_NAME');
});

// ---------- refusals ----------

test('MODEL_UNKNOWN_KEY anywhere', () => {
  const cases = [
    { ...clone(ROTA_MODEL), notes: 'x' },
    { ...clone(ROTA_MODEL), families: [{ ...WORKS, label: 'x' }] },
    { ...clone(ROTA_MODEL), families: [{ ...WORKS, kind: { int: [0, 1], step: 1 } }] },
    { ...clone(ROTA_MODEL), constraints: [{ ...clone(COVER), terms: [] }] },
    { ...clone(ROTA_MODEL), constraints: [{ ...clone(COVER), for_each: [{ rel: 'nights', bind: ['d'], where: 1 }] }] },
    { ...clone(ROTA_MODEL), constraints: [{ ...clone(COVER), args: ['_', { const: 'mon', x: 1 }, '_'] }] },
    { ...clone(ROTA_MODEL), objective: { sense: 'max', terms: [[1, 'works', [c('ravi'), c('mon'), c(8)]]], weight: 2 } },
    { ...clone(ROTA_MODEL), constraints: [{ ...clone(MAX_HOURS), rhs: { from: 'cap', plus: 1 } }] },
    { ...clone(ROTA_MODEL), constraints: [{ ...clone(REST), terms: [[1, 'works', ['p', 'd1', 'h1'], { sum_over: { rel: 'assignable', bind: ['p', 'd1', 'h1'] }, also: 1 }]] }] },
    JSON.parse('{"schema":"qsolve/1","families":[],"constraints":[],"__proto__":{}}'),
  ];
  for (const m of cases) refusedWith(validateQsolve(m, ROTA), 'MODEL_UNKNOWN_KEY');
});

test('schema, shape, names and duplicates', () => {
  refusedWith(validateQsolve({ ...clone(ROTA_MODEL), schema: 'qsolve/2' }, ROTA), 'SCHEMA_INVALID');
  refusedWith(validateQsolve([], ROTA), 'MODEL_SHAPE');
  refusedWith(validateQsolve({ schema: 'qsolve/1', families: [WORKS] }, ROTA), 'MODEL_SHAPE');
  refusedWith(validateQsolve(rota([], { families: [] }), ROTA), 'MODEL_SHAPE');
  refusedWith(validateQsolve(rota([], { families: [{ ...WORKS, family: 'Works' }] }), ROTA), 'BAD_NAME');
  refusedWith(validateQsolve(rota([], { families: [WORKS, WORKS] }), ROTA), 'DUPLICATE_NAME');
  refusedWith(validateQsolve(rota([clone(COVER), clone(COVER)]), ROTA), 'DUPLICATE_NAME');
  refusedWith(validateQsolve(rota([{ ...clone(COVER), name: 'x'.repeat(49) }]), ROTA), 'BAD_NAME');
  refusedWith(validateQsolve(rota([{ ...clone(COVER), kind: 'sum' }]), ROTA), 'BAD_CONSTRAINT_KIND');
  refusedWith(validateQsolve(rota([clone(COVER)]), null), 'FACTS_MISSING');
});

test('family kinds and domains', () => {
  refusedWith(validateQsolve(rota([], { families: [{ ...WORKS, kind: 'real' }] }), ROTA), 'BAD_KIND');
  refusedWith(validateQsolve(rota([], { families: [{ ...WORKS, kind: { int: [5, 1] } }] }), ROTA), 'BAD_DOMAIN');
  refusedWith(validateQsolve(rota([], { families: [{ ...WORKS, kind: { int: [0, 1e9 + 1] } }] }), ROTA), 'BAD_DOMAIN');
  refusedWith(validateQsolve(rota([], { families: [{ ...WORKS, kind: { int: [0.5, 2] } }] }), ROTA), 'BAD_DOMAIN');
  const r = validateQsolve(rota([], { families: [{ ...WORKS, kind: { int: [-1e9, 1e9] } }] }), ROTA);
  assert.equal(r.ok, true);
  assert.equal(r.ground.vars[0].lo, -1e9);
  refusedWith(validateQsolve(rota([{ name: 'd', kind: 'all_different', family: 'works', args: ['_', '_', '_'] }]), ROTA), 'FAMILY_KIND_MISMATCH');
  const ints = rota([{ name: 'one', kind: 'exactly_one', family: 'hrs', args: ['_', '_', '_'] }], { families: [{ family: 'hrs', over: 'assignable', kind: { int: [0, 8] } }] });
  refusedWith(validateQsolve(ints, ROTA), 'FAMILY_KIND_MISMATCH');
});

test('caps: families, variables, joins, coefficients, nonzeros, text size', () => {
  assert.equal(QSOLVE_LIMITS.maxFamilies, 20);
  assert.equal(QSOLVE_LIMITS.maxVariables, 5000);
  const fams = Array.from({ length: 21 }, (_, i) => ({ family: `f${i}`, over: 'nights', kind: 'bool' }));
  refusedWith(validateQsolve(rota([], { families: fams }), ROTA), 'TOO_MANY_FAMILIES');
  assert.equal(validateQsolve(rota([], { families: fams.slice(0, 20) }), ROTA).ok, true);

  const big = facts({ items: { args: ['n'], rows: Array.from({ length: 5001 }, (_, i) => [i]) } });
  refusedWith(validateQsolve({ schema: 'qsolve/1', families: [{ family: 'x', over: 'items', kind: 'bool' }], constraints: [] }, big), 'TOO_MANY_VARIABLES');
  const half = facts({ items: { args: ['n'], rows: Array.from({ length: 2500 }, (_, i) => [i]) } });
  const two = (n) => ({ schema: 'qsolve/1', families: Array.from({ length: n }, (_, i) => ({ family: `x${i}`, over: 'items', kind: 'bool' })), constraints: [] });
  assert.equal(validateQsolve(two(2), half).ok, true);
  refusedWith(validateQsolve(two(3), half), 'TOO_MANY_VARIABLES');

  // 150 x 150 = 22,500 rows: stops above 20,000.
  const grid = facts({
    a: { args: ['x'], rows: Array.from({ length: 150 }, (_, i) => [i]) },
    b: { args: ['y'], rows: Array.from({ length: 150 }, (_, i) => [i]) },
  });
  const gridModel = (extra) => ({
    schema: 'qsolve/1',
    families: [{ family: 'pick', over: 'a', kind: 'bool' }],
    constraints: [{ name: 'g', for_each: [{ rel: 'a', bind: ['x'] }, { rel: 'b', bind: ['y'] }], kind: 'linear', terms: [[1, 'pick', ['x']]], op: '<=', rhs: 1, ...extra }],
  });
  refusedWith(validateQsolve(gridModel({}), grid), 'JOIN_TOO_BIG', /20000/);
  // The overall cap counts every constraint's rows.
  const covers = rota([clone(COVER), { ...clone(COVER), name: 'cover_again' }]);
  assert.equal(validateQsolve(covers, ROTA, { maxJoinTotal: 6 }).ok, true);
  refusedWith(validateQsolve(covers, ROTA, { maxJoinTotal: 5 }), 'JOIN_TOO_BIG');
  refusedWith(validateQsolve(rota([clone(COVER)]), ROTA, { maxJoinPerConstraint: 2 }), 'JOIN_TOO_BIG');

  const tooBig = clone(MAX_HOURS);
  tooBig.terms[0][0] = 1e9 + 1;
  refusedWith(validateQsolve(rota([tooBig]), ROTA), 'COEF_TOO_BIG');
  const rhsBig = clone(REST);
  rhsBig.rhs = -1e9 - 1;
  refusedWith(validateQsolve(rota([rhsBig]), ROTA), 'COEF_TOO_BIG');
  const ravi = [c('ravi'), c('mon'), c(8)];
  refusedWith(validateQsolve(rota([{ name: 'm', kind: 'linear', terms: [[6e8, 'works', ravi], [6e8, 'works', ravi]], op: '<=', rhs: 1 }]), ROTA), 'COEF_TOO_BIG');
  const objBig = { ...rota([]), objective: { sense: 'min', terms: [[2e9, 'works', ravi]] } };
  refusedWith(validateQsolve(objBig, ROTA), 'COEF_TOO_BIG');

  assert.equal(validateQsolve(rota([clone(COVER)]), ROTA, { maxNonzeros: 6 }).ok, true);
  refusedWith(validateQsolve(rota([clone(COVER)]), ROTA, { maxNonzeros: 5 }), 'TOO_MANY_NONZEROS');

  refusedWith(validateQsolveText(`{"schema":"qsolve/1","pad":"${'a'.repeat(2 * 1024 * 1024)}"}`, ROTA), 'MODEL_TOO_LARGE');
  refusedWith(validateQsolveText('{"schema":', ROTA), 'MODEL_NOT_JSON');
  refusedWith(validateQsolveText(null, ROTA), 'MODEL_NOT_JSON');
  const ok = validateQsolveText(JSON.stringify(ROTA_MODEL), ROTA);
  assert.equal(ok.ok, true);
  assert.equal(ok.hash, validateQsolve(clone(ROTA_MODEL), ROTA).hash);
});

test('names, arguments and relations in constraints', () => {
  const unbound = clone(COVER);
  unbound.args = ['_', 'q', '_'];
  refusedWith(validateQsolve(rota([unbound]), ROTA), 'UNBOUND_NAME', /"q"/);
  const wildInTerm = clone(REST);
  wildInTerm.terms = [[1, 'works', ['_', 'd1', '_']]];
  refusedWith(validateQsolve(rota([wildInTerm]), ROTA), 'BAD_ARG');
  const badConst = clone(COVER);
  badConst.args = ['_', c(''), '_'];
  refusedWith(validateQsolve(rota([badConst]), ROTA), 'BAD_ARG');
  refusedWith(validateQsolve(rota([{ ...clone(COVER), args: ['_', 3, '_'] }]), ROTA), 'BAD_ARG');
  refusedWith(validateQsolve(rota([{ ...clone(COVER), family: 'sleeps' }]), ROTA), 'UNKNOWN_FAMILY');
  refusedWith(validateQsolve(rota([{ ...clone(COVER), args: ['_', 'd'] }]), ROTA), 'TERM_ARITY');
  refusedWith(validateQsolve(rota([{ ...clone(COVER), for_each: [{ rel: 'shifts', bind: ['d'] }] }]), ROTA), 'RELATION_MISSING');
  refusedWith(validateQsolve(rota([{ ...clone(COVER), for_each: [{ rel: 'nights', bind: ['d', 'e'] }] }]), ROTA), 'BIND_ARITY');
  refusedWith(validateQsolve(rota([{ ...clone(COVER), for_each: [{ rel: 'nights', bind: ['_'] }] }]), ROTA), 'BAD_NAME');
  refusedWith(validateQsolve(rota([{ ...clone(COVER), for_each: [] }]), ROTA), 'MODEL_SHAPE');
  refusedWith(validateQsolve(rota([{ ...clone(REST), op: '<' }]), ROTA), 'BAD_OP');
  refusedWith(validateQsolve(rota([{ ...clone(REST), terms: [] }]), ROTA), 'MODEL_SHAPE');
  refusedWith(validateQsolve(rota([{ ...clone(REST), terms: [[1, 'works']] }]), ROTA), 'MODEL_SHAPE');
});

test('EMPTY_PATTERN when no row matches a pattern', () => {
  refusedWith(validateQsolve(rota([{ name: 'nobody', kind: 'exactly_one', family: 'works', args: [c('nobody'), '_', '_'] }]), ROTA), 'EMPTY_PATTERN', /nobody/);
  const tasks = facts({ tasks: { args: ['task', 'duration'], rows: [['a', 3]] } });
  const m = (ct) => ({ schema: 'qsolve/1', families: [{ family: 'start', over: 'tasks', kind: { int: [0, 9] } }], constraints: [ct] });
  refusedWith(validateQsolve(m({ name: 'n', kind: 'no_overlap', family: 'start', pattern: [c('z'), '_'], size: 1 }), tasks), 'EMPTY_PATTERN');
  refusedWith(validateQsolve(m({ name: 'n', kind: 'all_different', family: 'start', args: [c('z'), '_'] }), tasks), 'EMPTY_PATTERN');
});

test('interval sizes, demands and capacities', () => {
  const tasks = facts({ tasks: { args: ['task', 'duration'], rows: [['a', 3], ['b', -1]] }, named: { args: ['task', 'label'], rows: [['a', 'x']] } });
  const m = (ct) => ({ schema: 'qsolve/1', families: [{ family: 'start', over: 'tasks', kind: { int: [0, 9] } }], constraints: [ct] });
  refusedWith(validateQsolve(m({ name: 'n', kind: 'no_overlap', family: 'start', pattern: ['_', '_'], size: { column: 'length' } }), tasks), 'COLUMN_MISSING');
  refusedWith(validateQsolve(m({ name: 'n', kind: 'no_overlap', family: 'start', pattern: ['_', '_'], size: { column: 'duration' } }), tasks), 'SIZE_INVALID');
  refusedWith(validateQsolve(m({ name: 'n', kind: 'no_overlap', family: 'start', pattern: ['_', '_'], size: -2 }), tasks), 'SIZE_INVALID');
  refusedWith(validateQsolve(m({ name: 'n', kind: 'no_overlap', family: 'start', pattern: ['_', '_'], size: { from: 'x' } }), tasks), 'MODEL_UNKNOWN_KEY');
  refusedWith(validateQsolve(m({ name: 'n', kind: 'no_overlap', family: 'start', pattern: ['_', '_'], size: { column: 'task' } }), tasks), 'COEF_NOT_INTEGER');
  refusedWith(validateQsolve(m({ name: 'n', kind: 'cumulative', family: 'start', pattern: [c('a'), '_'], size: 1, demand: 1, capacity: -1 }), tasks), 'SIZE_INVALID');
  refusedWith(validateQsolve(m({ name: 'n', kind: 'cumulative', family: 'start', pattern: [c('a'), '_'], size: 1, demand: 1 }), tasks), 'MODEL_SHAPE');
});

test('objective: constants only and literal coefficients only', () => {
  const base = rota([]);
  refusedWith(validateQsolve({ ...base, objective: { sense: 'min', terms: [[1, 'works', ['p', c('mon'), c(8)]]] } }, ROTA), 'OBJECTIVE_NOT_CONSTANT');
  refusedWith(validateQsolve({ ...base, objective: { sense: 'min', terms: [[1, 'works', ['_', c('mon'), c(8)]]] } }, ROTA), 'OBJECTIVE_NOT_CONSTANT');
  refusedWith(validateQsolve({ ...base, objective: { sense: 'min', terms: [[{ from: 'h' }, 'works', [c('ravi'), c('mon'), c(8)]]] } }, ROTA), 'OBJECTIVE_COEF_NOT_LITERAL');
  refusedWith(validateQsolve({ ...base, objective: { sense: 'best', terms: [[1, 'works', [c('ravi'), c('mon'), c(8)]]] } }, ROTA), 'BAD_OBJECTIVE');
  refusedWith(
    validateQsolve({ ...base, objective: { sense: 'min', terms: [[1, 'works', [c('ravi'), c('mon'), c(8)], { sum_over: { rel: 'nights', bind: ['d'] } }]] } }, ROTA),
    'MODEL_SHAPE',
  );
});
