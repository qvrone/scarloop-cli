import './temp-root.mjs';
// LIVE tests for src/solver/answer.mjs (solveAndCheck, smtAndCheck) with the REAL Rust sandbox runner and the REAL
// solver venv. Covers design D7.1 (a plan is shown only after checkAssignment re-checks it: verdict 'checked'), D7.2 /
// guard S17 (a clash set is shown only when it is infeasible ALONE) and D7.3 / guard S9 (an unsat core is shown only
// when the core ALONE is unsat; a shrunk core replaces it only after its own alone re-solve). Setup copied from
// solver-live.test.mjs. Every test is SKIPPED (with the reason) when ~/.scarloop/bin/scarloop-sandbox or
// ~/.scarloop/solvers/venv/bin/python is missing. No network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInSandbox } from '../src/sandbox.mjs';
import { solverPaths, readBasePrefix } from '../src/solver/run.mjs';
import { solveAndCheck, smtAndCheck } from '../src/solver/answer.mjs';
import { evalCondition } from '../src/solver/check.mjs';
import { validateQsolve } from '../src/solver/qsolve.mjs';
import { parseFacts } from '../src/solver/facts.mjs';
import { validateConditions } from '../src/solver/smt.mjs';

const HOME = homedir();
const RUNNER_BIN = join(HOME, '.scarloop/bin/scarloop-sandbox');
const SOLVERS_HOME = join(HOME, '.scarloop/solvers');
const PATHS = solverPaths(SOLVERS_HOME);
const LIMIT_S = 5;
// answer.mjs charges each run's whole wall time (sandbox start plus the cold Python / ortools / z3 import, 1-4 s per
// run) against the call's limitS. A call that goes through the clash step (solve, clash, alone) or the Z3 core steps
// (smt, core shrink, core_alone) makes several runs, so with 5 s the later step sometimes finds no time left and
// honestly answers "no clash set found in time" (about 1 run in 6). That is the designed outcome, not a bug; these
// tests check the clash / core path itself, so they get 20 s.
const LIMIT_CLASH_S = 20;

const SKIP = !existsSync(RUNNER_BIN)
  ? `the sandbox runner is not installed at ${RUNNER_BIN}; build crates/scarloop-sandbox and copy it there to run the live solver tests`
  : !existsSync(PATHS.pythonBin)
    ? `the solver venv is not installed (no ${PATHS.pythonBin}); create it (design A0) to run the live solver tests`
    : false;
const OPTS = { skip: SKIP, timeout: 60_000 };
// The clash / core tests may now spend up to LIMIT_CLASH_S per call plus the runs' start-up, so they get a longer timeout.
const OPTS_CLASH = { skip: SKIP, timeout: 90_000 };

const runner = (request) => runInSandbox(request, { binary: RUNNER_BIN });

/** Fresh per-call workdir under os.tmpdir() (the test temp root), resolved to its real path (/tmp is a link on macOS). */
const made = [];
async function mkWorkdir() {
  const d = await realpath(await mkdtemp(join(tmpdir(), 'a42-answer-live-')));
  made.push(d);
  return d;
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

function facts(relations) {
  const parsed = parseFacts(JSON.stringify({ relations }));
  assert.equal(parsed.ok, true, `facts refused: ${parsed.message}`);
  return parsed;
}

function ground(model, f) {
  const v = validateQsolve(model, f);
  assert.equal(v.ok, true, `model refused: ${v.code} ${v.message}`);
  assert.ok(v.ground, 'a ground model (not an abstain)');
  return v.ground;
}

/** Value of the variable of `family` whose row is `args` (by binding, never by a name the model chose). */
function valueOf(g, values, family, args) {
  const v = g.vars.find((x) => x.family === family && JSON.stringify(x.args) === JSON.stringify(args));
  assert.ok(v, `no variable ${family}(${args.join(', ')})`);
  assert.ok(Object.hasOwn(values, String(v.i)), `no value for variable ${v.i}`);
  return values[String(v.i)];
}

function why(r) {
  return `status ${r.status} ${r.code ?? ''} ${r.message ?? ''}`;
}

// ------------------------------------------------------------------ rota model (as in solver-live.test.mjs)

const PEOPLE = ['ravi', 'mala', 'joe'];
const NIGHTS = ['mon', 'tue', 'wed'];
// cost(p, n, c): how much each person minds working that night.
const COST = {
  ravi: { mon: 1, tue: 1, wed: 5 },
  mala: { mon: 3, tue: 4, wed: 2 },
  joe: { mon: 4, tue: 3, wed: 3 },
};

function rotaFacts(people, nights, extra = {}) {
  const consecutive = [];
  for (let i = 0; i + 1 < nights.length; i++) consecutive.push([nights[i], nights[i + 1]]);
  return facts({
    person: { args: ['p'], rows: people.map((p) => [p]) },
    night: { args: ['n'], rows: nights.map((n) => [n]) },
    consecutive: { args: ['d1', 'd2'], rows: consecutive },
    slot: { args: ['p', 'n'], rows: people.flatMap((p) => nights.map((n) => [p, n])) },
    cost: { args: ['p', 'n', 'c'], rows: people.flatMap((p) => nights.map((n) => [p, n, COST[p][n]])) },
    total_cost: { args: ['k'], rows: [['all']] },
    ...extra,
  });
}

const ROTA_FAMILIES = [
  { family: 'works', over: 'slot', kind: 'bool' },
  { family: 'total', over: 'total_cost', kind: { int: [0, 100] } },
];
function rotaRules(oneName, restName) {
  return [
    { name: oneName, for_each: [{ rel: 'night', bind: ['n'] }], kind: 'exactly_one', family: 'works', args: ['_', 'n'] },
    {
      name: restName,
      for_each: [{ rel: 'person', bind: ['p'] }, { rel: 'consecutive', bind: ['d1', 'd2'] }],
      kind: 'linear',
      terms: [[1, 'works', ['p', 'd1']], [1, 'works', ['p', 'd2']]],
      op: '<=',
      rhs: 1,
    },
  ];
}
const TOTAL_RULE = {
  name: 'total_is_cost_sum',
  kind: 'linear',
  terms: [
    [{ from: 'c' }, 'works', ['p', 'n'], { sum_over: { rel: 'cost', bind: ['p', 'n', 'c'] } }],
    [-1, 'total', [{ const: 'all' }]],
  ],
  op: '==',
  rhs: 0,
};
const MIN_TOTAL = { sense: 'min', terms: [[1, 'total', [{ const: 'all' }]]] };

// ------------------------------------------------------------------ 1. solveAndCheck: a 3-person rota

test('live: solveAndCheck of a 3-person rota is optimal, re-checked, and shows the hand-computed cost 6', OPTS, async () => {
  const f = rotaFacts(PEOPLE, NIGHTS);
  const g = ground({ schema: 'qsolve/1', families: ROTA_FAMILIES, constraints: [...rotaRules('one_per_night', 'no_two_in_a_row'), TOTAL_RULE], objective: MIN_TOTAL }, f);
  const r = await solveAndCheck({ ground: g, limitS: LIMIT_S, workers: 1 }, deps());
  assert.equal(r.tool, 'solve');
  assert.equal(r.status, 'optimal', why(r));
  assert.equal(r.check.verdict, 'checked');
  assert.ok(r.plan, 'a plan is present');
  assert.ok(r.plan.values && typeof r.plan.values === 'object', 'the plan has values');
  // By hand (as in solver-live.test.mjs): tue = ravi (1), mon = mala (3), wed = mala (2) -> 6, or mon = ravi (1),
  // tue = joe (3), wed = mala (2) -> 6; every other plan keeping the rules costs at least 8. The optimum is 6.
  assert.equal(r.plan.objective, 6);
  assert.equal(r.check.objective.recomputed, '6');
  assert.equal(r.check.objective.match, true);
  let cost = 0;
  for (const n of NIGHTS) {
    const on = PEOPLE.filter((p) => valueOf(g, r.plan.values, 'works', [p, n]) === 1);
    assert.equal(on.length, 1, `exactly one person on ${n}`);
    cost += COST[on[0]][n];
  }
  assert.equal(cost, 6);
  assert.equal(valueOf(g, r.plan.values, 'total', ['all']), 6);
  assert.ok(r.digests.solve, 'the solve run left a digest');
});

// ------------------------------------------------------------------ 2. solveAndCheck: an impossible rota

test('live: solveAndCheck of an impossible rota is infeasible with a clash set re-solved alone', OPTS_CLASH, async () => {
  // Two people, three nights, one person per night, nobody on two nights in a row. With a straight week
  // (mon-tue, tue-wed) that is NOT impossible: ravi, mala, ravi keeps it. The rota here REPEATS, so wed is followed by
  // the next mon and (wed, mon) is consecutive too. Then the three nights form a ring of odd length, and two people
  // cannot alternate round an odd ring: mon != tue != wed != mon needs three different people. So it is impossible,
  // and it needs both rules (drop r_one_per_night: nobody works; drop r_rest: ravi works every night).
  const two = ['ravi', 'mala'];
  const ring = [['mon', 'tue'], ['tue', 'wed'], ['wed', 'mon']];
  const f = rotaFacts(two, NIGHTS, { consecutive: { args: ['d1', 'd2'], rows: ring } });
  const NAMES = ['r_one_per_night', 'r_rest'];
  const g = ground({ schema: 'qsolve/1', families: [ROTA_FAMILIES[0]], constraints: rotaRules(...NAMES) }, f);
  assert.deepEqual(g.constraints.map((c) => c.name).sort(), [...NAMES].sort(), 'the ground model keeps the two rule names');
  const r = await solveAndCheck({ ground: g, limitS: LIMIT_CLASH_S, workers: 1 }, deps());
  assert.equal(r.tool, 'solve');
  assert.equal(r.status, 'infeasible', why(r));
  assert.equal('plan' in r, false, 'no plan on infeasible');
  assert.equal(r.clash.resolvedAlone, true, `clash not re-solved alone: ${JSON.stringify(r.clash)}`);
  assert.ok(Array.isArray(r.clash.names) && r.clash.names.length > 0, 'a non-empty clash set');
  for (const n of r.clash.names) assert.ok(NAMES.includes(n), `clash name ${n} is one of the constraint names`);
  assert.equal(new Set(r.clash.names).size, r.clash.names.length, 'no name repeated');
  assert.ok(r.digests.solve && r.digests.clash && r.digests.alone, 'solve, clash and alone runs each left a digest');
});

// ------------------------------------------------------------------ 3-4. smtAndCheck

const SMT_ENV = { symbols: { x: { kind: 'int', lo: 0, hi: 10 }, y: { kind: 'int', lo: 0, hi: 10 } } };

function items(conditions) {
  const v = validateConditions(conditions, SMT_ENV);
  assert.equal(v.ok, true, `conditions refused: ${v.code} ${v.message}`);
  return v.items;
}

test('live: smtAndCheck of x > 5, x < 3, y > 0 is unsat with a minimal core that leaves out c3', OPTS_CLASH, async () => {
  const r = await smtAndCheck({ items: items(['(> x 5)', '(< x 3)', '(> y 0)']), env: SMT_ENV, limitS: LIMIT_CLASH_S }, deps());
  assert.equal(r.tool, 'smt');
  assert.equal(r.status, 'unsat', why(r));
  assert.equal('model' in r, false, 'no model on unsat');
  assert.ok(r.core && Array.isArray(r.core.labels) && r.core.labels.length > 0, 'a non-empty core');
  assert.equal(r.core.labels.includes('c3'), false, `the irrelevant y > 0 is not in the core: ${r.core.labels}`);
  for (const l of r.core.labels) assert.ok(['c1', 'c2'].includes(l), `core label ${l}`);
  // x > 5 alone and x < 3 alone are each satisfiable, so the only minimal core is exactly {c1, c2}.
  assert.deepEqual([...r.core.labels].sort(), ['c1', 'c2']);
  assert.equal(r.core.minimal, true, 'the core was shrunk and re-checked as minimal');
  assert.ok('soundness' in r.core, 'the core says how it was checked');
  assert.equal(r.core.soundness, 'core_alone_unsat');
  assert.ok(r.digests.smt && r.digests.core_alone, 'smt and core_alone runs each left a digest');
});

test('live: smtAndCheck sat example is shown only with a model that makes every condition true', OPTS, async () => {
  const its = items(['(and (> x 2) (< x 5))', '(> y x)']);
  const r = await smtAndCheck({ items: its, env: SMT_ENV, limitS: LIMIT_S }, deps());
  assert.equal(r.tool, 'smt');
  assert.equal(r.status, 'sat', why(r));
  assert.ok(r.model && typeof r.model === 'object', 'a model is present');
  assert.equal('core' in r, false, 'no core on sat');
  // By hand: x is 3 or 4, and y is above x and at most 10.
  const x = Number(r.model.x);
  const y = Number(r.model.y);
  assert.ok([3, 4].includes(x), `x = ${r.model.x}`);
  assert.ok(Number.isInteger(y) && y > x && y <= 10, `y = ${r.model.y}`);
  // And independently through the exact evaluator.
  for (const it of its) assert.equal(evalCondition(it.ast, r.model), true, `${it.label} holds under the model`);
});
