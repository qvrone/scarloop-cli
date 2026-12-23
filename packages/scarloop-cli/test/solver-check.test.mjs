import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAssignment } from '../src/solver/check.mjs';

function v(i, lo = 0, hi = 10) {
  return { i, family: 'x', args: [i], lo, hi };
}

function ground(vars, constraints, objective = null) {
  return { schema: 'qsolve-ground/1', vars, constraints, objective };
}

function one(name, kind, row) {
  return { name, kind, applies: [], rows: [row] };
}

function lin(terms, op, rhs) {
  return { t: 'linear', terms, op, rhs };
}

function assertChecked(r) {
  assert.equal(r.verdict, 'checked', JSON.stringify(r.violations));
  assert.deepEqual(r.violations, []);
}

function assertViolated(r, name) {
  assert.equal(r.verdict, 'violated');
  assert.ok(
    r.violations.some((x) => x.constraint === name),
    `expected a violation of ${name}, got ${JSON.stringify(r.violations)}`,
  );
}

// ---- One valid and one violating assignment per row kind ----

const cases = [
  {
    kind: 'linear ==',
    g: ground([v(0), v(1)], [one('sum_eq', 'linear', lin([[1, 0], [2, 1]], '==', 7))]),
    ok: { 0: 3, 1: 2 },
    bad: { 0: 3, 1: 3 },
    name: 'sum_eq',
  },
  {
    kind: 'linear <=',
    g: ground([v(0), v(1)], [one('sum_le', 'linear', lin([[1, 0], [1, 1]], '<=', 5))]),
    ok: { 0: 2, 1: 3 },
    bad: { 0: 3, 1: 3 },
    name: 'sum_le',
  },
  {
    kind: 'linear >=',
    g: ground([v(0), v(1)], [one('sum_ge', 'linear', lin([[1, 0], [-1, 1]], '>=', 1))]),
    ok: { 0: 4, 1: 3 },
    bad: { 0: 3, 1: 3 },
    name: 'sum_ge',
  },
  {
    kind: 'implies',
    g: ground(
      [v(0, 0, 1), v(1)],
      [one('if_then', 'implies', { t: 'implies', if: 0, then: lin([[1, 1]], '>=', 5) })],
    ),
    ok: { 0: 1, 1: 6 },
    bad: { 0: 1, 1: 4 },
    name: 'if_then',
  },
  {
    kind: 'exactly_one',
    g: ground(
      [v(0, 0, 1), v(1, 0, 1), v(2, 0, 1)],
      [one('pick_one', 'exactly_one', { t: 'exactly_one', vars: [0, 1, 2] })],
    ),
    ok: { 0: 0, 1: 1, 2: 0 },
    bad: { 0: 0, 1: 0, 2: 0 },
    name: 'pick_one',
  },
  {
    kind: 'at_most_one',
    g: ground(
      [v(0, 0, 1), v(1, 0, 1), v(2, 0, 1)],
      [one('pick_le_one', 'at_most_one', { t: 'at_most_one', vars: [0, 1, 2] })],
    ),
    ok: { 0: 0, 1: 0, 2: 0 },
    bad: { 0: 1, 1: 0, 2: 1 },
    name: 'pick_le_one',
  },
  {
    kind: 'all_different',
    g: ground(
      [v(0), v(1), v(2)],
      [one('distinct', 'all_different', { t: 'all_different', vars: [0, 1, 2] })],
    ),
    ok: { 0: 1, 1: 2, 2: 3 },
    bad: { 0: 1, 1: 2, 2: 1 },
    name: 'distinct',
  },
  {
    kind: 'no_overlap',
    g: ground(
      [v(0), v(1)],
      [
        one('one_room', 'no_overlap', {
          t: 'no_overlap',
          intervals: [
            { start: 0, size: 3 },
            { start: 1, size: 2 },
          ],
        }),
      ],
    ),
    ok: { 0: 0, 1: 3 },
    bad: { 0: 0, 1: 2 },
    name: 'one_room',
  },
  {
    kind: 'cumulative',
    g: ground(
      [v(0), v(1), v(2)],
      [
        one('crew', 'cumulative', {
          t: 'cumulative',
          capacity: 3,
          intervals: [
            { start: 0, size: 2, demand: 2 },
            { start: 1, size: 2, demand: 1 },
            { start: 2, size: 2, demand: 2 },
          ],
        }),
      ],
    ),
    // [0,2)d2 + [0,2)d1 = 3 ok; [2,4)d2 alone.
    ok: { 0: 0, 1: 0, 2: 2 },
    // all three at time 0 -> load 5 > 3.
    bad: { 0: 0, 1: 0, 2: 0 },
    name: 'crew',
  },
];

for (const c of cases) {
  test(`${c.kind}: valid assignment is checked`, () => {
    assertChecked(checkAssignment(c.g, c.ok, null));
  });
  test(`${c.kind}: violating assignment is violated and names ${c.name}`, () => {
    assertViolated(checkAssignment(c.g, c.bad, null), c.name);
  });
}

test('S3 a found violation makes the verdict violated, never checked', () => {
  const g = ground([v(0), v(1)], [one('cap', 'linear', lin([[1, 0], [1, 1]], '<=', 4))]);
  const r = checkAssignment(g, { 0: 3, 1: 3 }, null);
  assert.equal(r.violations.length, 1);
  assert.equal(r.violations[0].constraint, 'cap');
  assert.equal(r.violations[0].row, 0);
  assert.equal(r.verdict, 'violated');
  assert.notEqual(r.verdict, 'checked');
});

test('S4 a wrong reported objective on an otherwise valid assignment is violated', () => {
  const g = ground(
    [v(0), v(1)],
    [one('cap', 'linear', lin([[1, 0], [1, 1]], '<=', 10))],
    { sense: 'max', terms: [[3, 0], [2, 1]] },
  );
  const values = { 0: 2, 1: 4 }; // objective = 6 + 8 = 14
  const good = checkAssignment(g, values, 14);
  assertChecked(good);
  assert.equal(good.objective.recomputed, '14');
  assert.equal(good.objective.match, true);

  const bad = checkAssignment(g, values, 15);
  assert.equal(bad.verdict, 'violated');
  assert.equal(bad.objective.match, false);
  assert.equal(bad.objective.recomputed, '14');
  assertViolated(bad, 'objective');
  assert.equal(bad.violations.length, 1);
});

test('objective: missing reported value with an objective is violated', () => {
  const g = ground([v(0)], [], { sense: 'min', terms: [[1, 0]] });
  assertViolated(checkAssignment(g, { 0: 2 }, null), 'objective');
});

test('objective: reported value when the model has none is violated', () => {
  const g = ground([v(0)], []);
  assertViolated(checkAssignment(g, { 0: 2 }, 5), 'objective');
});

// ---- Unchecked: the answer cannot be checked ----

const simple = ground([v(0), v(1)], [one('cap', 'linear', lin([[1, 0], [1, 1]], '<=', 10))]);

test('partial values are unchecked', () => {
  const r = checkAssignment(simple, { 0: 1 }, null);
  assert.equal(r.verdict, 'unchecked');
  assert.deepEqual(r.violations, []);
});

test('an extra key is unchecked', () => {
  assert.equal(checkAssignment(simple, { 0: 1, 1: 2, 2: 3 }, null).verdict, 'unchecked');
});

test('a non-integer value is unchecked', () => {
  assert.equal(checkAssignment(simple, { 0: 1.5, 1: 2 }, null).verdict, 'unchecked');
  assert.equal(checkAssignment(simple, { 0: '1', 1: 2 }, null).verdict, 'unchecked');
  assert.equal(checkAssignment(simple, { 0: Number.NaN, 1: 2 }, null).verdict, 'unchecked');
  assert.equal(checkAssignment(simple, { 0: 2 ** 60, 1: 2 }, null).verdict, 'unchecked');
});

test('a fault is unchecked even when a violation would also exist', () => {
  // 0 + 11 > 10 would violate cap, but the extra key makes it uncheckable.
  assert.equal(checkAssignment(simple, { 0: 0, 1: 11, 9: 0 }, null).verdict, 'unchecked');
});

// ---- Domain ----

test('out-of-domain value is violated with constraint domain', () => {
  const g = ground([v(0, 0, 5), v(1, 0, 5)], []);
  const hi = checkAssignment(g, { 0: 6, 1: 0 }, null);
  assertViolated(hi, 'domain');
  assert.equal(hi.violations[0].row, 0);
  const lo = checkAssignment(g, { 0: 0, 1: -1 }, null);
  assertViolated(lo, 'domain');
  assert.equal(lo.violations[0].row, 1);
  assertChecked(checkAssignment(g, { 0: 5, 1: 0 }, null));
});

// ---- Exactness with huge numbers ----

test('huge coefficients (1e9 over 5000 variables) are summed exactly', () => {
  const n = 5000;
  const vars = [];
  const terms = [];
  const values = {};
  for (let i = 0; i < n; i++) {
    vars.push(v(i, 0, 1_000_000_000));
    terms.push([1_000_000_000, i]);
    values[i] = 1_000_000_000;
  }
  // 5000 * 1e9 * 1e9 = 5e21, well past Number's exact range.
  const exact = (5000n * 10n ** 18n).toString();
  assert.equal(exact, '5000000000000000000000');
  const offByOne = (5000n * 10n ** 18n - 1n).toString();

  const eq = ground(vars, [one('big_eq', 'linear', lin(terms, '==', exact))], {
    sense: 'max',
    terms,
  });
  const r = checkAssignment(eq, values, exact);
  assertChecked(r);
  assert.equal(r.objective.recomputed, exact);

  // One less than the exact total must fail '==' and the objective compare.
  const eqOff = ground(vars, [one('big_eq', 'linear', lin(terms, '==', offByOne))], {
    sense: 'max',
    terms,
  });
  const r2 = checkAssignment(eqOff, values, offByOne);
  assertViolated(r2, 'big_eq');
  assertViolated(r2, 'objective');

  // Lowering one variable by 1 lowers the total by exactly 1e9.
  const lowered = { ...values, 0: 999_999_999 };
  const le = ground(vars, [one('big_le', 'linear', lin(terms, '<=', (5000n * 10n ** 18n - 10n ** 9n).toString()))]);
  assertChecked(checkAssignment(le, lowered, null));
  assertViolated(checkAssignment(le, values, null), 'big_le');
});
