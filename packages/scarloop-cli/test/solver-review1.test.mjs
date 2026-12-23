// Fixes M2 (one meaning for a size-0 interval in no_overlap), M10 (the objective uses the constraint machinery:
// for_each, sum_over, {"from"} coefficients) and m4 (an empty sum_over is noted and said, never silent). The live part
// (real sandbox runner + real solver venv) is SKIPPED with the reason when either is missing; the setup is copied from
// test/solver-live.test.mjs.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInSandbox } from '../src/sandbox.mjs';
import { PINS, solverPaths, readBasePrefix, solveOnce, versionProblem } from '../src/solver/run.mjs';
import { parseFacts } from '../src/solver/facts.mjs';
import { validateQsolve } from '../src/solver/qsolve.mjs';
import { checkAssignment } from '../src/solver/check.mjs';
import { renderQsolve } from '../src/solver/render.mjs';

const clone = (v) => JSON.parse(JSON.stringify(v));
const c = (v) => ({ const: v });

function facts(relations) {
  const r = parseFacts(JSON.stringify({ relations }));
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.facts;
}

function refusedWith(r, code, re) {
  assert.equal(r.ok, false, `expected refusal ${code}, got ${JSON.stringify(r).slice(0, 300)}`);
  assert.equal(r.code, code, r.message);
  assert.equal(r.ground, undefined);
  if (re) assert.match(r.message, re);
}

// ------------------------------------------------------------------ M2: a size-0 interval conflicts with nothing

// A long task fixed at start 3 (length 5, so [3, 8)) and a zero-length task fixed at 5, strictly inside it.
const ZERO_GROUND = {
  schema: 'qsolve-ground/1',
  vars: [
    { i: 0, family: 'start', args: ['long', 5], lo: 3, hi: 3 },
    { i: 1, family: 'start', args: ['blip', 0], lo: 5, hi: 5 },
  ],
  constraints: [
    { name: 'one_at_a_time', kind: 'no_overlap', applies: 1, rows: [{ t: 'no_overlap', intervals: [{ start: 0, size: 5 }, { start: 1, size: 0 }] }] },
  ],
  objective: null,
};

test('M2 check.mjs: a size-0 interval inside another one is no overlap (semantic unchanged)', () => {
  assert.equal(checkAssignment(ZERO_GROUND, { 0: 3, 1: 5 }, null).verdict, 'checked');
  // At the edges and between two zero-size intervals at the same time, too.
  // (The blip's domain is moved with it, so only the no_overlap meaning is tested, not the domain check.)
  for (const at of [3, 8]) {
    const edge = clone(ZERO_GROUND);
    edge.vars[1].lo = at;
    edge.vars[1].hi = at;
    assert.equal(checkAssignment(edge, { 0: 3, 1: at }, null).verdict, 'checked', `blip at ${at}`);
  }
  const twoZero = clone(ZERO_GROUND);
  twoZero.vars[0].lo = 5;
  twoZero.vars[0].hi = 5;
  twoZero.constraints[0].rows[0].intervals[0].size = 0;
  assert.equal(checkAssignment(twoZero, { 0: 5, 1: 5 }, null).verdict, 'checked');
  // Size 1 at the same place does overlap: the check still catches real overlaps.
  const one = clone(ZERO_GROUND);
  one.constraints[0].rows[0].intervals[1].size = 1;
  const v = checkAssignment(one, { 0: 3, 1: 5 }, null);
  assert.equal(v.verdict, 'violated');
  assert.match(v.violations[0].detail, /overlap/);
  // cumulative: a size-0 interval adds no load (kept as before).
  const cum = clone(ZERO_GROUND);
  cum.constraints = [{
    name: 'crew',
    kind: 'cumulative',
    applies: 1,
    rows: [{ t: 'cumulative', intervals: [{ start: 0, size: 5, demand: 1 }, { start: 1, size: 0, demand: 5 }], capacity: 1 }],
  }];
  assert.equal(checkAssignment(cum, { 0: 3, 1: 5 }, null).verdict, 'checked');
});

const TASK_FACTS = facts({ task: { args: ['t', 'dur'], rows: [['long', 5], ['blip', 0]] } });
const ZERO_MODEL = {
  schema: 'qsolve/1',
  families: [{ family: 'start', over: 'task', kind: { int: [0, 10] } }],
  constraints: [
    { name: 'one_at_a_time', kind: 'no_overlap', family: 'start', pattern: ['_', '_'], size: { column: 'dur' } },
    { name: 'long_at_3', kind: 'linear', terms: [[1, 'start', [c('long'), c(5)]]], op: '==', rhs: 3 },
    { name: 'blip_at_5', kind: 'linear', terms: [[1, 'start', [c('blip'), c(0)]]], op: '==', rhs: 5 },
  ],
};

test('M2 qsolve.mjs: size 0 (literal or from a column) is accepted', () => {
  const r = validateQsolve(clone(ZERO_MODEL), TASK_FACTS);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.ground.constraints[0].rows, [{ t: 'no_overlap', intervals: [{ start: 0, size: 5 }, { start: 1, size: 0 }] }]);
  const lit0 = clone(ZERO_MODEL);
  lit0.constraints[0].size = 0;
  const r0 = validateQsolve(lit0, TASK_FACTS);
  assert.equal(r0.ok, true, r0.message);
  assert.deepEqual(r0.ground.constraints[0].rows[0].intervals.map((iv) => iv.size), [0, 0]);
});

test('M2 render.mjs: the no_overlap sentence says a length-0 interval conflicts with nothing', () => {
  const r = validateQsolve(clone(ZERO_MODEL), TASK_FACTS);
  assert.equal(r.ok, true, r.message);
  const s = renderQsolve(ZERO_MODEL, r.ground).sentences[1];
  assert.equal(
    s,
    'Rule one_at_a_time: applied once (no for_each), the intervals of start matching start((any), (any)) never overlap; '
      + 'each starts at its start value and lasts the dur column of its row (from the facts file) '
      + '(an interval of length 0 conflicts with nothing) — applies to 1 row.',
  );
});

// ------------------------------------------------------------------ M10: the objective takes numbers from the file

const COSTS = [['ana', 'mon', 4], ['ana', 'tue', 1], ['bo', 'mon', 2], ['bo', 'tue', 7]];
const RELS = {
  person: { args: ['p'], rows: [['ana'], ['bo']] },
  night: { args: ['n'], rows: [['mon'], ['tue']] },
  slot: { args: ['p', 'n'], rows: COSTS.map(([p, n]) => [p, n]) },
  cost: { args: ['p', 'n', 'c'], rows: COSTS },
  ana_only: { args: ['p', 'n'], rows: [['ana', 'mon']] },
  none: { args: ['p', 'n'], rows: [] },
};
const F = facts(RELS);
const WORKS = { family: 'works', over: 'slot', kind: 'bool' };
const COVER = { name: 'cover', for_each: [{ rel: 'night', bind: ['n'] }], kind: 'exactly_one', family: 'works', args: ['_', 'n'] };
const withObjective = (objective, constraints = [COVER]) => ({ schema: 'qsolve/1', families: [WORKS], constraints: clone(constraints), objective: clone(objective) });

// Three ways to say "the total cost of the plan", none of which retypes a cost.
const OBJ_FOR_EACH = { sense: 'min', for_each: [{ rel: 'cost', bind: ['p', 'n', 'c'] }], terms: [[{ from: 'c' }, 'works', ['p', 'n']]] };
const OBJ_SUM_OVER = { sense: 'min', terms: [[{ from: 'c' }, 'works', ['p', 'n'], { sum_over: { rel: 'cost', bind: ['p', 'n', 'c'] } }]] };
const OBJ_BOTH = {
  sense: 'min',
  for_each: [{ rel: 'person', bind: ['p'] }],
  terms: [[{ from: 'c' }, 'works', ['p', 'n'], { sum_over: { rel: 'cost', bind: ['p', 'n', 'c'] } }]],
};
const COST_TERMS = [[4, 0], [1, 1], [2, 2], [7, 3]];

function numbersIn(v, out = []) {
  if (typeof v === 'number') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => numbersIn(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => numbersIn(x, out));
  return out;
}

test('M10 an objective with for_each and {"from"} gives one ground term per join row, coefficient from the file', () => {
  const r = validateQsolve(withObjective(OBJ_FOR_EACH), F);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.ground.objective, { sense: 'min', terms: COST_TERMS });
});

test('M10 sum_over in an objective term, and for_each joined with sum_over, give the same ground objective', () => {
  const a = validateQsolve(withObjective(OBJ_FOR_EACH), F);
  const b = validateQsolve(withObjective(OBJ_SUM_OVER), F);
  const both = validateQsolve(withObjective(OBJ_BOTH), F);
  for (const r of [b, both]) {
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(r.ground.objective, { sense: 'min', terms: COST_TERMS });
    assert.equal(r.canonical, a.canonical);
    assert.equal(r.hash, a.hash);
  }
});

test('M10 with for_each the objective is the SUM over the join rows; terms on one variable are merged', () => {
  // The literal term is inside the for_each, so it is added once per cost row (4 rows): 4 + 4 * 10 = 44.
  const o = clone(OBJ_FOR_EACH);
  o.terms.push([10, 'works', [c('ana'), c('mon')]]);
  const r = validateQsolve(withObjective(o), F);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.ground.objective, { sense: 'min', terms: [[44, 0], [1, 1], [2, 2], [7, 3]] });
  // A plain literal objective (no for_each) is unchanged: one row, merged as before.
  const plain = validateQsolve(withObjective({ sense: 'max', terms: [[2, 'works', [c('bo'), c('tue')]], [3, 'works', [c('bo'), c('tue')]]] }), F);
  assert.equal(plain.ok, true, plain.message);
  assert.deepEqual(plain.ground.objective, { sense: 'max', terms: [[5, 3]] });
});

test('M10 a model that retypes nothing: no number in the objective, every coefficient marked from the facts file', () => {
  for (const o of [OBJ_FOR_EACH, OBJ_SUM_OVER, OBJ_BOTH]) assert.deepEqual(numbersIn(o), [], JSON.stringify(o));
  const m = withObjective(OBJ_FOR_EACH);
  const r = validateQsolve(m, F);
  assert.equal(r.ok, true, r.message);
  const s = renderQsolve(m, r.ground).sentences.at(-1);
  assert.equal(s, 'Objective: make this as small as possible: the total, for every row of cost (p, n, c), of c (from the facts file) × works(p, n).');
  assert.ok(!s.includes('(number typed by the AI)'), s);

  const m2 = withObjective(OBJ_SUM_OVER);
  const s2 = renderQsolve(m2, validateQsolve(m2, F).ground).sentences.at(-1);
  assert.equal(s2, 'Objective: make this as small as possible: [sum over every matching row of cost (p, n, c) of c (from the facts file) × works(p, n)].');

  const m3 = withObjective(OBJ_BOTH);
  const s3 = renderQsolve(m3, validateQsolve(m3, F).ground).sentences.at(-1);
  assert.equal(
    s3,
    'Objective: make this as small as possible: the total, for every row of person (p), of '
      + '[sum over every matching row of cost (p, n, c) of c (from the facts file) × works(p, n)].',
  );

  // A literal coefficient next to them is still shown as typed by the AI; may_be_empty is said.
  const o4 = { ...clone(OBJ_FOR_EACH), may_be_empty: true };
  o4.terms.push([3, 'works', [c('ana'), c('mon')]]);
  const m4 = withObjective(o4);
  const s4 = renderQsolve(m4, validateQsolve(m4, F).ground).sentences.at(-1);
  assert.ok(s4.includes('c (from the facts file) × works(p, n) + 3 (number typed by the AI) × works("ana", "mon")'), s4);
  assert.ok(s4.endsWith('(may_be_empty: allowed to apply to none).'), s4);
});

test('M10 S20-style: the objective coefficient is the value in the facts file, and follows it when the file changes', () => {
  const m = withObjective(OBJ_FOR_EACH);
  const before = clone(m);
  const rels = clone(RELS);
  rels.cost.rows[1][2] = 9; // ana tue now costs 9
  const r = validateQsolve(m, facts(rels));
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.ground.objective.terms, [[4, 0], [9, 1], [2, 2], [7, 3]]);
  assert.deepEqual(m, before, 'the model was not touched');
  assert.notEqual(r.hash, validateQsolve(m, F).hash);
  // A named column whose value is text is refused, never read as a number.
  const textCoef = clone(OBJ_FOR_EACH);
  textCoef.terms[0][0] = { from: 'n' };
  refusedWith(validateQsolve(withObjective(textCoef), F), 'COEF_NOT_INTEGER', /"n"/);
});

test('M10 the checker recomputes a for_each objective from the ground terms', () => {
  const r = validateQsolve(withObjective(OBJ_FOR_EACH), F);
  assert.equal(r.ok, true, r.message);
  const values = { 0: 0, 1: 1, 2: 1, 3: 0 }; // ana tue (1), bo mon (2)
  assert.equal(checkAssignment(r.ground, values, 3).verdict, 'checked');
  assert.equal(checkAssignment(r.ground, values, 4).verdict, 'violated');
});

test('M10 refusals: empty join, unbound names, "_", a sum_over the term does not use, bad shapes', () => {
  const emptyJoin = { sense: 'min', for_each: [{ rel: 'none', bind: ['p', 'n'] }], terms: [[1, 'works', ['p', 'n']]] };
  refusedWith(validateQsolve(withObjective(emptyJoin), F), 'EMPTY_JOIN', /objective/i);
  const allowed = validateQsolve(withObjective({ ...emptyJoin, may_be_empty: true }), F);
  assert.equal(allowed.ok, true, allowed.message);
  assert.deepEqual(allowed.ground.objective, { sense: 'min', terms: [] });
  assert.ok(allowed.notes.some((n) => /objective/i.test(n) && /0 rows/.test(n)), JSON.stringify(allowed.notes));
  // An allowed-empty objective is still checked for shape.
  refusedWith(validateQsolve(withObjective({ ...emptyJoin, may_be_empty: true, terms: [[1, 'nope', ['p', 'n']]] }), F), 'UNKNOWN_FAMILY');
  refusedWith(validateQsolve(withObjective({ ...emptyJoin, may_be_empty: 'yes' }), F), 'MODEL_SHAPE');

  refusedWith(validateQsolve(withObjective({ ...clone(OBJ_FOR_EACH), terms: [[1, 'works', ['p', 'q']]] }), F), 'OBJECTIVE_NOT_CONSTANT', /"q"/);
  refusedWith(validateQsolve(withObjective({ ...clone(OBJ_FOR_EACH), terms: [[1, 'works', ['p', '_']]] }), F), 'OBJECTIVE_NOT_CONSTANT');
  refusedWith(validateQsolve(withObjective({ ...clone(OBJ_FOR_EACH), terms: [[{ from: 'z' }, 'works', ['p', 'n']]] }), F), 'OBJECTIVE_COEF_NOT_LITERAL', /"z"/);
  // sum_over binds k, which the term never uses: it would only repeat one term per row.
  refusedWith(validateQsolve(withObjective({ sense: 'min', terms: [[1, 'works', [c('ana'), c('mon')], { sum_over: { rel: 'person', bind: ['k'] } }]] }), F), 'MODEL_SHAPE', /k/);
  refusedWith(validateQsolve(withObjective({ ...clone(OBJ_FOR_EACH), for_each: [] }), F), 'MODEL_SHAPE');
  refusedWith(validateQsolve(withObjective({ ...clone(OBJ_FOR_EACH), for_each: [{ rel: 'costs', bind: ['p', 'n', 'c'] }] }), F), 'RELATION_MISSING');
  refusedWith(validateQsolve(withObjective({ ...clone(OBJ_FOR_EACH), where: 1 }), F), 'MODEL_UNKNOWN_KEY');
  refusedWith(validateQsolve(withObjective({ ...clone(OBJ_FOR_EACH), terms: [[{ from: 'c' }, 'works', ['p', 'n'], {}, {}]] }), F), 'MODEL_SHAPE');
  // for_each that names a value outside the family's rows is refused, never dropped.
  const off = { sense: 'min', for_each: [{ rel: 'person', bind: ['p'] }], terms: [[1, 'works', ['p', c('wed')]]] };
  refusedWith(validateQsolve(withObjective(off), F), 'TERM_NOT_A_ROW');
  // The objective's rows count toward the whole-model join cap.
  refusedWith(validateQsolve(withObjective(OBJ_FOR_EACH), F, { maxJoinTotal: 5 }), 'JOIN_TOO_BIG');
  assert.equal(validateQsolve(withObjective(OBJ_FOR_EACH), F, { maxJoinTotal: 6 }).ok, true);
});

// ------------------------------------------------------------------ m4: an empty sum_over is never silent

test('m4 a sum_over that matches 0 rows over the whole constraint is noted, marked and said', () => {
  const rule = {
    name: 'extra_cap',
    kind: 'linear',
    terms: [[1, 'works', ['p', 'n'], { sum_over: { rel: 'none', bind: ['p', 'n'] } }], [1, 'works', [c('ana'), c('mon')]]],
    op: '<=',
    rhs: 1,
  };
  const m = withObjective(OBJ_FOR_EACH, [COVER, rule]);
  const r = validateQsolve(m, F);
  assert.equal(r.ok, true, r.message);
  const g = r.ground.constraints[1];
  assert.deepEqual(g.rows, [{ t: 'linear', terms: [[1, 0]], op: '<=', rhs: 1, src: { coef: ['literal'], rhs: 'literal' } }]);
  assert.deepEqual(g.empty_sum_over, [0]);
  assert.ok(r.notes.includes('sum_over of extra_cap matched 0 rows (term 1).'), JSON.stringify(r.notes));
  const s = renderQsolve(m, r.ground).sentences[2];
  assert.ok(s.includes('[sum over every matching row of none (p, n) of 1 (number typed by the AI) × works(p, n)] (sums over 0 rows) + 1 (number typed by the AI)'), s);
  // The words come from the ground: without the mark they are not said.
  const g2 = clone(r.ground);
  delete g2.constraints[1].empty_sum_over;
  assert.ok(!renderQsolve(m, g2).text.includes('(sums over 0 rows)'));
  // The cover rule (no sum_over) has no mark and no note.
  assert.equal(r.ground.constraints[0].empty_sum_over, undefined);
});

test('m4 a sum_over empty for SOME for_each rows only is not an empty sum (no note, no mark)', () => {
  const rule = {
    name: 'partial',
    for_each: [{ rel: 'person', bind: ['p'] }],
    kind: 'linear',
    terms: [[1, 'works', ['p', 'n'], { sum_over: { rel: 'ana_only', bind: ['p', 'n'] } }]],
    op: '<=',
    rhs: 1,
  };
  const r = validateQsolve(withObjective(OBJ_FOR_EACH, [COVER, rule]), F);
  assert.equal(r.ok, true, r.message);
  const g = r.ground.constraints[1];
  assert.equal(g.applies, 2);
  assert.deepEqual(g.rows.map((row) => row.terms), [[[1, 0]], []]);
  assert.equal(g.empty_sum_over, undefined);
  assert.ok(!r.notes.some((n) => /sum_over of partial/.test(n)), JSON.stringify(r.notes));
});

test('m4 an empty sum_over in an implies "then" and in the objective is noted and said too', () => {
  const imp = {
    name: 'if_ana_mon',
    kind: 'implies',
    if: ['works', [c('ana'), c('mon')]],
    then: { terms: [[1, 'works', [c('bo'), c('tue')]], [1, 'works', ['p', 'n'], { sum_over: { rel: 'none', bind: ['p', 'n'] } }]], op: '<=', rhs: 1 },
  };
  const obj = { sense: 'max', terms: [[1, 'works', ['p', 'n'], { sum_over: { rel: 'none', bind: ['p', 'n'] } }], [1, 'works', [c('bo'), c('tue')]]] };
  const m = withObjective(obj, [COVER, imp]);
  const r = validateQsolve(m, F);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.ground.constraints[1].empty_sum_over, [1]);
  assert.deepEqual(r.ground.objective, { sense: 'max', terms: [[1, 3]], empty_sum_over: [0] });
  assert.ok(r.notes.includes('sum_over of if_ana_mon matched 0 rows (term 2).'), JSON.stringify(r.notes));
  assert.ok(r.notes.includes('sum_over of the objective matched 0 rows (term 1).'), JSON.stringify(r.notes));
  const w = renderQsolve(m, r.ground);
  assert.ok(w.sentences[2].includes('works(p, n)] (sums over 0 rows) is at most'), w.sentences[2]);
  assert.ok(w.sentences.at(-1).includes('of 1 (number typed by the AI) × works(p, n)] (sums over 0 rows) + 1'), w.sentences.at(-1));
  // The checker reads the marked objective like any other.
  assert.equal(checkAssignment(r.ground, { 0: 0, 1: 1, 2: 1, 3: 0 }, 0).verdict, 'checked');
});

// ------------------------------------------------------------------ LIVE: the solver agrees with the checker

const HOME = homedir();
const RUNNER_BIN = join(HOME, '.scarloop/bin/scarloop-sandbox');
const SOLVERS_HOME = join(HOME, '.scarloop/solvers');
const PATHS = solverPaths(SOLVERS_HOME);
const LIMIT_S = 5;

const SKIP = !existsSync(RUNNER_BIN)
  ? `the sandbox runner is not installed at ${RUNNER_BIN}; build crates/scarloop-sandbox and copy it there to run the live solver tests`
  : !existsSync(PATHS.pythonBin)
    ? `the solver venv is not installed (no ${PATHS.pythonBin}); create it (design A0) to run the live solver tests`
    : false;
const OPTS = { skip: SKIP, timeout: 60_000 };

const runner = (request) => runInSandbox(request, { binary: RUNNER_BIN });
async function mkWorkdir() {
  return realpath(await mkdtemp(join(tmpdir(), 'a42-review1-')));
}
async function rmWorkdir(d) {
  await rm(d, { recursive: true, force: true });
}
let cachedBase = null;
function basePrefix() {
  if (cachedBase) return cachedBase;
  const r = readBasePrefix({ solversHome: SOLVERS_HOME, pythonBin: PATHS.pythonBin });
  assert.equal(r.ok, true, `could not find the Python install folder: ${r.why}`);
  cachedBase = r.basePrefix;
  return cachedBase;
}
function deps() {
  return { runner, mkWorkdir, rmWorkdir, pythonBin: PATHS.pythonBin, venvDir: PATHS.venvDir, basePrefix: basePrefix() };
}
function assertPinned(versions) {
  assert.equal(versions.ortools, PINS.ortools);
  assert.equal(versions['z3-solver'], PINS['z3-solver']);
  assert.equal(versionProblem(versions), null);
}

test('M2 live differential: a zero-size task inside a long one is solvable, and the checker agrees', OPTS, async () => {
  // Before the fix CP-SAT's no_overlap called this INFEASIBLE while check.mjs called the plan fine.
  const r = await solveOnce({ tool: 'solve', payload: { ground: ZERO_GROUND }, limitS: LIMIT_S, workers: 1 }, deps());
  assert.ok(['optimal', 'feasible'].includes(r.status), `status ${r.status} ${r.code ?? ''} ${r.message ?? ''}`);
  assertPinned(r.versions);
  assert.deepEqual(r.values, { 0: 3, 1: 5 });
  assert.equal(checkAssignment(ZERO_GROUND, r.values, r.objective).verdict, 'checked');

  // The same through qsolve.mjs (size from the facts file's column).
  const v = validateQsolve(clone(ZERO_MODEL), TASK_FACTS);
  assert.equal(v.ok, true, v.message);
  const r2 = await solveOnce({ tool: 'solve', payload: { ground: v.ground }, limitS: LIMIT_S, workers: 1 }, deps());
  assert.ok(['optimal', 'feasible'].includes(r2.status), `status ${r2.status} ${r2.code ?? ''} ${r2.message ?? ''}`);
  assert.equal(checkAssignment(v.ground, r2.values, r2.objective).verdict, 'checked');

  // A real overlap is still refused by the solver.
  const one = clone(ZERO_GROUND);
  one.constraints[0].rows[0].intervals[1].size = 1;
  const r3 = await solveOnce({ tool: 'solve', payload: { ground: one }, limitS: LIMIT_S, workers: 1 }, deps());
  assert.equal(r3.status, 'infeasible', `status ${r3.status} ${r3.code ?? ''} ${r3.message ?? ''}`);
});

test('M10 live: a for_each objective with costs from the file solves to the hand-computed optimum', OPTS, async () => {
  const v = validateQsolve(withObjective(OBJ_FOR_EACH), F);
  assert.equal(v.ok, true, v.message);
  const r = await solveOnce({ tool: 'solve', payload: { ground: v.ground }, limitS: LIMIT_S, workers: 1 }, deps());
  assert.equal(r.status, 'optimal', `status ${r.status} ${r.code ?? ''} ${r.message ?? ''}`);
  // By hand: mon is ana 4 or bo 2 -> 2; tue is ana 1 or bo 7 -> 1; total 3.
  assert.equal(r.objective, 3);
  assert.equal(checkAssignment(v.ground, r.values, r.objective).verdict, 'checked');
});
