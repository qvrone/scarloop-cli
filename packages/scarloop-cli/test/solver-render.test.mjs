// Plain words by code — renderQsolve and renderConditions (guard S7, binding row B4).
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFacts } from '../src/solver/facts.mjs';
import { validateQsolve } from '../src/solver/qsolve.mjs';
import { validateConditions } from '../src/solver/smt.mjs';
import { renderConditions, renderQsolve } from '../src/solver/render.mjs';

const clone = (v) => JSON.parse(JSON.stringify(v));
const c = (v) => ({ const: v });

function facts(relations) {
  const r = parseFacts(JSON.stringify({ relations }));
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.facts;
}

// A small rota (people, nights) and a small task list (tasks on owners' machines).
const FACTS = facts({
  people: { args: ['person', 'max_hours'], rows: [['ravi', 16], ['mala', 8], ['joe', 16]] },
  nights: { args: ['night'], rows: [['mon'], ['tue'], ['wed']] },
  consecutive: { args: ['first', 'second'], rows: [['mon', 'tue'], ['tue', 'wed']] },
  assignable: {
    args: ['person', 'night', 'hours'],
    rows: [['ravi', 'mon', 8], ['ravi', 'tue', 8], ['mala', 'mon', 6], ['mala', 'wed', 6], ['joe', 'tue', 8], ['joe', 'wed', 8]],
  },
  tasks: { args: ['task', 'owner', 'dur', 'load'], rows: [['t1', 'ravi', 2, 1], ['t2', 'ravi', 3, 2], ['t3', 'mala', 1, 1]] },
  machines: { args: ['owner', 'cap'], rows: [['ravi', 3], ['mala', 2]] },
  none: { args: ['x'], rows: [] },
});

const WORKS = { family: 'works', over: 'assignable', kind: 'bool' };
const START = { family: 'start', over: 'tasks', kind: { int: [0, 10] } };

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
const LIN = {
  name: 'max_hours',
  for_each: [{ rel: 'people', bind: ['p', 'cap'] }],
  kind: 'linear',
  terms: [
    [{ from: 'h' }, 'works', ['p', 'd', 'h'], { sum_over: { rel: 'assignable', bind: ['p', 'd', 'h'] } }],
    [2, 'works', [c('ravi'), c('mon'), c(8)]],
  ],
  op: '<=',
  rhs: { from: 'cap' },
};
const IMP = {
  name: 'joe_rests',
  for_each: [{ rel: 'consecutive', bind: ['d1', 'd2'] }],
  kind: 'implies',
  if: ['works', [c('ravi'), 'd1', c(8)]],
  then: { terms: [[1, 'works', [c('joe'), 'd2', c(8)]]], op: '<=', rhs: 0 },
};
const COVER = { name: 'cover', for_each: [{ rel: 'nights', bind: ['d'] }], kind: 'exactly_one', family: 'works', args: ['_', 'd', '_'] };
const AMO = { name: 'one_night_each', for_each: [{ rel: 'people', bind: ['p', 'cap'] }], kind: 'at_most_one', family: 'works', args: ['p', '_', '_'] };
const ALLDIFF = { name: 'distinct_starts', for_each: [{ rel: 'machines', bind: ['o', 'cap'] }], kind: 'all_different', family: 'start', args: ['_', 'o', '_', '_'] };
const NOOV = {
  name: 'one_at_a_time',
  for_each: [{ rel: 'machines', bind: ['o', 'cap'] }],
  kind: 'no_overlap',
  family: 'start',
  pattern: ['_', 'o', '_', '_'],
  size: { column: 'dur' },
};
const CUM = {
  name: 'load_cap',
  for_each: [{ rel: 'machines', bind: ['o', 'cap'] }],
  kind: 'cumulative',
  family: 'start',
  pattern: ['_', 'o', '_', '_'],
  size: { column: 'dur' },
  demand: { column: 'load' },
  capacity: { from: 'cap' },
};
const EMPTY = {
  name: 'nothing_here',
  for_each: [{ rel: 'none', bind: ['x'] }],
  may_be_empty: true,
  kind: 'linear',
  terms: [[1, 'works', [c('ravi'), c('mon'), c(8)]]],
  op: '<=',
  rhs: 1,
};
const ONCE = { name: 't1_late', kind: 'linear', terms: [[1, 'start', [c('t1'), c('ravi'), c(2), c(1)]]], op: '>=', rhs: 1 };

const MODEL = {
  schema: 'qsolve/1',
  families: [WORKS, START],
  constraints: [REST, LIN, IMP, COVER, AMO, ALLDIFF, NOOV, CUM, EMPTY, ONCE],
  objective: {
    sense: 'min',
    terms: [
      [2, 'works', [c('ravi'), c('mon'), c(8)]],
      [1, 'start', [c('t1'), c('ravi'), c(2), c(1)]],
    ],
  },
};
const NF = MODEL.families.length;
const NC = MODEL.constraints.length;
const BASE = validateQsolve(MODEL, FACTS);
const BASE_WORDS = BASE.ok ? renderQsolve(MODEL, BASE.ground) : null;

function setPath(obj, path, value) {
  let o = obj;
  for (let k = 0; k < path.length - 1; k++) o = o[path[k]];
  o[path[path.length - 1]] = value;
}

const at = (ci) => (words) => words.sentences[NF + ci];

test('the base model is valid and renders one sentence per family, constraint and objective', () => {
  assert.equal(BASE.ok, true, JSON.stringify(BASE));
  assert.equal(BASE_WORDS.sentences.length, NF + NC + 1);
  assert.equal(BASE_WORDS.text, BASE_WORDS.sentences.join('\n'));
  for (const s of BASE_WORDS.sentences) assert.equal(typeof s, 'string');
});

test('family sentences are marked introduced by the AI; int families name their range', () => {
  assert.equal(BASE_WORDS.sentences[0], 'Family works: one yes/no value for every row of assignable (introduced by the AI).');
  assert.equal(BASE_WORDS.sentences[1], 'Family start: one whole number from 0 to 10 for every row of tasks (introduced by the AI).');
});

test('a linear rule reads over the model names, with its scope, every term and "applies to N rows"', () => {
  assert.equal(
    at(0)(BASE_WORDS),
    'Rule rest_rule: for every row of consecutive (d1, d2) joined with people (p, cap), '
      + '[sum over every matching row of assignable (p, d1, h1) of 1 (number typed by the AI) × works(p, d1, h1)] + '
      + '[sum over every matching row of assignable (p, d2, h2) of 1 (number typed by the AI) × works(p, d2, h2)] '
      + 'is at most 1 (number typed by the AI) — applies to 6 rows.',
  );
  assert.equal(
    at(9)(BASE_WORDS),
    'Rule t1_late: applied once (no for_each), 1 (number typed by the AI) × start("t1", "ravi", 2, 1) is at least 1 (number typed by the AI) — applies to 1 row.',
  );
  assert.equal(
    BASE_WORDS.sentences[NF + NC],
    'Objective: make this as small as possible: 2 (number typed by the AI) × works("ravi", "mon", 8) + 1 (number typed by the AI) × start("t1", "ravi", 2, 1).',
  );
});

test('"applies to N rows" comes from the ground model, matched by name', () => {
  const counts = { rest_rule: 6, max_hours: 3, joe_rests: 2, cover: 3, one_night_each: 3, distinct_starts: 2, one_at_a_time: 2, load_cap: 2, nothing_here: 0, t1_late: 1 };
  MODEL.constraints.forEach((k, ci) => {
    const n = counts[k.name];
    assert.equal(BASE.ground.constraints[ci].applies, n, k.name);
    assert.match(at(ci)(BASE_WORDS), new RegExp(`— applies to ${n} ${n === 1 ? 'row' : 'rows'}[ .]`), k.name);
  });
  assert.match(at(8)(BASE_WORDS), /applies to 0 rows \(may_be_empty: allowed to apply to none\)\.$/);

  // Doctored counts show through: the number is read from the ground, not recomputed or guessed.
  const g = clone(BASE.ground);
  g.constraints[0].applies = 99;
  assert.match(at(0)(renderQsolve(MODEL, g)), /— applies to 99 rows\.$/);
  // A constraint missing from the ground says so; it never shows a made-up count.
  const g2 = clone(BASE.ground);
  g2.constraints = g2.constraints.filter((k) => k.name !== 'cover');
  assert.match(at(3)(renderQsolve(MODEL, g2)), /applies to an unknown number of rows/);
});

test('literal numbers are "(number typed by the AI)"; numbers from fact columns are "(from the facts file)"', () => {
  const lin = at(1)(BASE_WORDS);
  assert.ok(lin.includes('[sum over every matching row of assignable (p, d, h) of h (from the facts file) × works(p, d, h)]'), lin);
  assert.ok(lin.includes('2 (number typed by the AI) × works("ravi", "mon", 8)'), lin);
  assert.ok(lin.includes('is at most cap (from the facts file) — applies to 3 rows.'), lin);
  // The ground's own src marks agree with the words.
  const row = BASE.ground.constraints[1].rows[0];
  assert.equal(row.src.rhs, 'fact');
  assert.ok(row.src.coef.includes('fact') && row.src.coef.includes('literal'));
  assert.equal(BASE.ground.constraints[0].rows[0].src.rhs, 'literal');
  assert.ok(at(0)(BASE_WORDS).includes('is at most 1 (number typed by the AI)'));

  // Retyping the hours as a literal 8 is shown as typed by the AI, not as a fact.
  const m = clone(MODEL);
  m.constraints[1].terms[0][0] = 8;
  m.constraints[1].rhs = 16;
  const v = validateQsolve(m, FACTS);
  assert.equal(v.ok, true, JSON.stringify(v));
  const s = at(1)(renderQsolve(m, v.ground));
  assert.ok(s.includes('of 8 (number typed by the AI) × works(p, d, h)]'), s);
  assert.ok(s.includes('is at most 16 (number typed by the AI)'), s);
  assert.ok(!s.includes('(from the facts file)'), s);

  const cum = at(7)(BASE_WORDS);
  assert.ok(cum.includes('lasting the dur column of its row (from the facts file)'), cum);
  assert.ok(cum.includes('using the load column of its row (from the facts file)'), cum);
  assert.ok(cum.includes('at most cap (from the facts file)'), cum);
  const m2 = clone(MODEL);
  m2.constraints[7].size = 3;
  m2.constraints[7].capacity = 4;
  const cum2 = at(7)(renderQsolve(m2, BASE.ground));
  assert.ok(cum2.includes('lasting 3 (number typed by the AI)'), cum2);
  assert.ok(cum2.includes('at most 4 (number typed by the AI)'), cum2);
});

test('the text never calls a plan best; an abstain answer is rendered as such', () => {
  assert.doesNotMatch(BASE_WORDS.text, /\bbest\b/i);
  const noObj = clone(MODEL);
  delete noObj.objective;
  const v = validateQsolve(noObj, FACTS);
  assert.equal(v.ok, true);
  const w = renderQsolve(noObj, v.ground);
  assert.equal(w.sentences.length, NF + NC + 1);
  assert.doesNotMatch(w.text, /\bbest\b/i);
  const max = clone(MODEL);
  max.objective.sense = 'max';
  assert.match(renderQsolve(max, BASE.ground).text, /as large as possible/);
  assert.doesNotMatch(renderQsolve(max, BASE.ground).text, /\bbest\b/i);

  const ab = renderQsolve({ abstain: 'the facts file has no hours column' }, null);
  assert.deepEqual(ab.sentences, ['The AI wrote no model and gave this reason: "the facts file has no hours column".']);
});

// For EACH kind, mutate every field one at a time; the rendered sentence of that constraint must change.
const MUTATIONS = [
  { ci: 0, kind: 'linear', muts: [
    [['name'], 'rest_rule_2'],
    [['kind'], 'at_most_one'],
    [['for_each', 0, 'rel'], 'machines'],
    [['for_each', 0, 'bind', 0], 'e1'],
    [['for_each', 1, 'rel'], 'machines'],
    [['for_each', 1, 'bind', 1], 'limit'],
    [['for_each'], [{ rel: 'consecutive', bind: ['d1', 'd2'] }]],
    [['may_be_empty'], true],
    [['terms', 0, 0], 2],
    [['terms', 0, 0], { from: 'h1' }],
    [['terms', 0, 1], 'start'],
    [['terms', 0, 2, 1], 'd2'],
    [['terms', 0, 2, 2], { const: 8 }],
    [['terms', 0, 3, 'sum_over', 'rel'], 'people'],
    [['terms', 0, 3, 'sum_over', 'bind', 2], 'h9'],
    [['terms', 1, 2, 1], 'd1'],
    [['terms'], [[1, 'works', ['p', 'd1', 'h1'], { sum_over: { rel: 'assignable', bind: ['p', 'd1', 'h1'] } }]]],
    [['op'], '>='],
    [['op'], '=='],
    [['rhs'], 2],
    [['rhs'], { from: 'cap' }],
  ] },
  { ci: 1, kind: 'linear', muts: [
    [['name'], 'hours_cap'],
    // `kind` is the discriminator: swapping it alone would leave implies without `if`/`then`, so the whole rule
    // is rebuilt as implies with the same terms, op and rhs wrapped in a `then` (third element = the full rule).
    [['kind'], 'implies', {
      name: LIN.name,
      for_each: LIN.for_each,
      kind: 'implies',
      if: ['works', [c('ravi'), c('mon'), c(8)]],
      then: { terms: LIN.terms, op: LIN.op, rhs: LIN.rhs },
    }],
    [['for_each', 0, 'bind', 1], 'top'],
    [['may_be_empty'], true],
    [['terms', 0, 0], { from: 'cap' }],
    [['terms', 0, 0], 8],
    [['terms', 0, 2, 0], { const: 'p' }],
    [['terms', 1, 0], 3],
    [['terms', 1, 1], 'start'],
    [['terms', 1, 2, 0], { const: 'mala' }],
    [['terms', 1, 2, 1], { const: 'tue' }],
    [['terms', 1, 2, 2], { const: 6 }],
    [['op'], '=='],
    [['rhs'], 16],
    [['rhs'], { from: 'p' }],
  ] },
  { ci: 2, kind: 'implies', muts: [
    [['name'], 'joe_rests_2'],
    [['kind'], 'linear'],
    [['for_each', 0, 'rel'], 'machines'],
    [['for_each', 0, 'bind', 1], 'next'],
    [['may_be_empty'], true],
    [['if', 0], 'start'],
    [['if', 1, 0], { const: 'joe' }],
    [['if', 1, 1], 'd2'],
    [['if', 1, 2], { const: 6 }],
    [['then', 'terms', 0, 0], 5],
    [['then', 'terms', 0, 0], { from: 'd1' }],
    [['then', 'terms', 0, 1], 'start'],
    [['then', 'terms', 0, 2, 0], { const: 'ravi' }],
    [['then', 'terms', 0, 2, 1], 'd1'],
    [['then', 'op'], '>='],
    [['then', 'rhs'], 1],
    [['then', 'rhs'], { from: 'd1' }],
  ] },
  { ci: 3, kind: 'exactly_one', muts: [
    [['name'], 'cover_2'],
    [['kind'], 'at_most_one'],
    [['for_each', 0, 'rel'], 'machines'],
    [['for_each', 0, 'bind', 0], 'n'],
    [['may_be_empty'], true],
    [['family'], 'start'],
    [['args', 0], { const: 'ravi' }],
    [['args', 1], 'n'],
    [['args', 1], '_'],
    [['args', 2], 'h'],
  ] },
  { ci: 4, kind: 'at_most_one', muts: [
    [['name'], 'one_night_2'],
    [['kind'], 'exactly_one'],
    [['for_each', 0, 'rel'], 'machines'],
    [['for_each', 0, 'bind', 0], 'q'],
    [['may_be_empty'], true],
    [['family'], 'start'],
    [['args', 0], '_'],
    [['args', 1], { const: 'mon' }],
    [['args', 2], { const: 8 }],
  ] },
  { ci: 5, kind: 'all_different', muts: [
    [['name'], 'distinct_2'],
    [['kind'], 'exactly_one'],
    [['for_each', 0, 'rel'], 'people'],
    [['for_each', 0, 'bind', 1], 'limit'],
    [['may_be_empty'], true],
    [['family'], 'works'],
    [['args', 0], { const: 't1' }],
    [['args', 1], '_'],
    [['args', 3], 'l'],
  ] },
  { ci: 6, kind: 'no_overlap', muts: [
    [['name'], 'one_at_a_time_2'],
    [['kind'], 'cumulative'],
    [['for_each', 0, 'rel'], 'people'],
    [['for_each', 0, 'bind', 0], 'w'],
    [['may_be_empty'], true],
    [['family'], 'works'],
    [['pattern', 0], { const: 't1' }],
    [['pattern', 1], '_'],
    [['pattern', 2], { const: 2 }],
    [['size'], { column: 'load' }],
    [['size'], 2],
  ] },
  { ci: 7, kind: 'cumulative', muts: [
    [['name'], 'load_cap_2'],
    [['kind'], 'no_overlap'],
    [['for_each', 0, 'rel'], 'people'],
    [['for_each', 0, 'bind', 1], 'limit'],
    [['may_be_empty'], true],
    [['family'], 'works'],
    [['pattern', 0], { const: 't2' }],
    [['pattern', 1], { const: 'mala' }],
    [['pattern', 3], 'l'],
    [['size'], { column: 'load' }],
    [['size'], 3],
    [['demand'], { column: 'dur' }],
    [['demand'], 1],
    [['capacity'], 4],
    [['capacity'], { from: 'o' }],
  ] },
  { ci: 8, kind: 'linear (may_be_empty)', muts: [
    [['may_be_empty'], false],
    [['for_each', 0, 'rel'], 'nights'],
    [['for_each', 0, 'bind', 0], 'y'],
    [['terms', 0, 2, 0], { const: 'joe' }],
    [['op'], '>='],
    [['rhs'], 0],
  ] },
  { ci: 9, kind: 'linear (no for_each)', muts: [
    [['for_each'], [{ rel: 'nights', bind: ['d'] }]],
    [['terms', 0, 2, 0], { const: 't2' }],
    [['terms', 0, 2, 2], { const: 3 }],
    [['terms', 0, 0], -1],
    [['op'], '<='],
    [['rhs'], 2],
  ] },
];

// Every key a kind may carry (qsolve.mjs COMMON_KEYS + KIND_KEYS); each must be mutated for its kind.
const COMMON = ['name', 'for_each', 'may_be_empty', 'kind'];
const KIND_FIELDS = {
  linear: ['terms', 'op', 'rhs'],
  implies: ['if', 'then'],
  exactly_one: ['family', 'args'],
  at_most_one: ['family', 'args'],
  all_different: ['family', 'args'],
  no_overlap: ['family', 'pattern', 'size'],
  cumulative: ['family', 'pattern', 'size', 'demand', 'capacity'],
};

test('S7 mutating any field of any constraint kind changes its rendered sentence', () => {
  assert.equal(BASE.ok, true);
  const kindsSeen = new Set();
  for (const { ci, kind, muts } of MUTATIONS) {
    const baseRule = MODEL.constraints[ci];
    kindsSeen.add(baseRule.kind);
    const base = at(ci)(BASE_WORDS);
    if (ci <= 7) {
      const touched = new Set(muts.map(([p]) => p[0]));
      for (const k of [...COMMON, ...KIND_FIELDS[baseRule.kind]]) assert.ok(touched.has(k), `${kind}: field ${k} is never mutated`);
    }
    for (const [path, value, rule] of muts) {
      const m = clone(MODEL);
      // A mutation may carry a whole replacement rule (a kind swap that needs the new kind's fields).
      if (rule) m.constraints[ci] = clone(rule);
      else setPath(m.constraints[ci], path, value);
      const what = `${kind} ${baseRule.name}: ${path.join('.')} -> ${JSON.stringify(value)}`;
      // Against the unmutated ground, so the change can only come from the field itself.
      const s = at(ci)(renderQsolve(m, BASE.ground));
      assert.notEqual(s, base, `${what} did not change the sentence:\n${s}`);
      // When the mutated model is still valid, render it from its own validated ground too.
      const v = validateQsolve(m, FACTS);
      if (v.ok) assert.notEqual(at(ci)(renderQsolve(m, v.ground)), base, `${what} (validated) did not change the sentence`);
    }
  }
  assert.deepEqual([...kindsSeen].sort(), Object.keys(KIND_FIELDS).sort());

  // Families and the objective, too.
  const famMuts = [
    [0, ['family'], 'shift'],
    [0, ['over'], 'tasks'],
    [0, ['kind'], { int: [0, 1] }],
    [1, ['kind'], 'bool'],
    [1, ['kind', 'int', 0], 1],
    [1, ['kind', 'int', 1], 9],
  ];
  for (const [fi, path, value] of famMuts) {
    const m = clone(MODEL);
    setPath(m.families[fi], path, value);
    assert.notEqual(renderQsolve(m, BASE.ground).sentences[fi], BASE_WORDS.sentences[fi], `family ${fi}: ${path.join('.')}`);
  }
  const objMuts = [
    [['sense'], 'max'],
    [['terms', 0, 0], 3],
    [['terms', 0, 1], 'start'],
    [['terms', 0, 2, 0], { const: 'mala' }],
    [['terms', 1, 2, 2], { const: 3 }],
    [['terms'], [[2, 'works', [c('ravi'), c('mon'), c(8)]]]],
  ];
  for (const [path, value] of objMuts) {
    const m = clone(MODEL);
    setPath(m.objective, path, value);
    assert.notEqual(renderQsolve(m, BASE.ground).sentences[NF + NC], BASE_WORDS.sentences[NF + NC], `objective: ${path.join('.')}`);
  }
});

// ---- SMT conditions ----

const ENV = {
  symbols: {
    x: { kind: 'int', lo: 0, hi: 9 },
    y: { kind: 'int' },
    b: { kind: 'bool' },
    f: { kind: 'fun', params: ['int'], sort: 'int' },
  },
};

test('renderConditions gives one labelled sentence per condition from a fixed template per operator', () => {
  const v = validateConditions([
    '(and (<= x 3) (distinct x y))',
    '(=> b (> (+ x y) 4))',
    '(not (= x (* 2 y)))',
    '(= x y 5)',
    '(ite b (< x 1) (>= y (- 2)))',
    '(<= (- x y) 0)',
    '(> (f x) 0)',
    '(or b (distinct x y 3))',
  ], ENV);
  assert.equal(v.ok, true, JSON.stringify(v));
  const w = renderConditions(v.items);
  assert.deepEqual(w.sentences, [
    'c1: all of (x is at most 3; all different (x; y))',
    'c2: if b then ((x plus y) is more than 4)',
    'c3: not (x equals (2 times y))',
    'c4: all of (x equals y; y equals 5)',
    'c5: if b then (x is less than 1), otherwise (y is at least -2)',
    'c6: (x minus y) is at most 0',
    'c7: (f of (x)) is more than 0',
    'c8: at least one of (b; all different (x; y; 3))',
  ]);
  assert.equal(w.text, w.sentences.join('\n'));
});

test('renderConditions reads the AST only, never the printed or raw text', () => {
  const v = validateConditions(['(<= x 3)'], ENV);
  assert.equal(v.ok, true);
  const base = renderConditions(v.items).sentences[0];
  const faked = renderConditions([{ label: 'c1', ast: v.items[0].ast, printed: 'anything the model wrote' }]).sentences[0];
  assert.equal(faked, base);
  // A different operator or operand in the AST changes the words.
  const ast = clone(v.items[0].ast);
  ast.op = '>=';
  assert.notEqual(renderConditions([{ label: 'c1', ast }]).sentences[0], base);
  const ast2 = clone(v.items[0].ast);
  ast2.args[1].value = '4';
  assert.notEqual(renderConditions([{ label: 'c1', ast: ast2 }]).sentences[0], base);
  assert.doesNotMatch(renderConditions(v.items).text, /\bbest\b/i);
});
