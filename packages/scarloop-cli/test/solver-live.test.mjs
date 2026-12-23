import './temp-root.mjs';
// slice A2b: LIVE tests for src/solver/run.mjs with the REAL Rust sandbox runner and the REAL solver venv. Implements
// the live half of design D9 (the exact sandbox request, versions, statuses), D2 (statuses), D5.1/D4 (a qsolve/1 model
// over a facts file, expanded by code) and D5.2 (SMT conditions validated by smt.mjs), plus guard S5's probe: a script
// run under the solver's exact sandbox request cannot open a socket, list or read the home folder, or write in its
// working folder. Every test is SKIPPED (with the reason) when ~/.scarloop/bin/scarloop-sandbox or
// ~/.scarloop/solvers/venv/bin/python is missing. No network is used: the only socket attempt is the probe's connect to
// 127.0.0.1:9, which must be refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInSandbox } from '../src/sandbox.mjs';
import { PINS, solverPaths, readBasePrefix, checkVenv, solveOnce, buildSandboxRequest, buildSmtPayload, versionProblem } from '../src/solver/run.mjs';
import { validateQsolve } from '../src/solver/qsolve.mjs';
import { parseFacts } from '../src/solver/facts.mjs';
import { validateConditions } from '../src/solver/smt.mjs';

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

/** Fresh per-call workdir under os.tmpdir() (the test temp root), resolved to its real path (/tmp is a link on macOS). */
const made = [];
async function mkWorkdir() {
  const d = await realpath(await mkdtemp(join(tmpdir(), 'a42-live-')));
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

function assertPinned(versions) {
  assert.equal(versions.ortools, PINS.ortools);
  assert.equal(versions['z3-solver'], PINS['z3-solver']);
  assert.equal(versionProblem(versions), null);
}

/** Value of the variable of `family` whose row is `args` (by binding, never by a name the model chose). */
function valueOf(g, values, family, args) {
  const v = g.vars.find((x) => x.family === family && JSON.stringify(x.args) === JSON.stringify(args));
  assert.ok(v, `no variable ${family}(${args.join(', ')})`);
  assert.ok(Object.hasOwn(values, String(v.i)), `no value for variable ${v.i}`);
  return values[String(v.i)];
}

// ------------------------------------------------------------------ 1. versions

test('S10 live: checkVenv with the real runner is ok and the versions equal the pins', OPTS, async () => {
  const before = made.length;
  const r = await checkVenv({ venvDir: PATHS.venvDir, basePrefix: basePrefix(), runner, mkWorkdir, rmWorkdir, pythonBin: PATHS.pythonBin });
  assert.equal(r.ok, true, `checkVenv refused: ${r.why}`);
  assertPinned(r.versions);
  assert.ok(made.length > before, 'a workdir was made');
  for (const d of made.slice(before)) assert.equal(existsSync(d), false, `workdir ${d} removed`);
});

// ------------------------------------------------------------------ 2. a 3-person rota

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
const ROTA_RULES = [
  { name: 'one_per_night', for_each: [{ rel: 'night', bind: ['n'] }], kind: 'exactly_one', family: 'works', args: ['_', 'n'] },
  {
    name: 'no_two_in_a_row',
    for_each: [{ rel: 'person', bind: ['p'] }, { rel: 'consecutive', bind: ['d1', 'd2'] }],
    kind: 'linear',
    terms: [[1, 'works', ['p', 'd1']], [1, 'works', ['p', 'd2']]],
    op: '<=',
    rhs: 1,
  },
];
// total = sum of cost(p, n) * works(p, n), the cost taken from the facts file's column c.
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

test('live: a 3-person rota is optimal with the hand-computed cost, every variable valued, versions pinned', OPTS, async () => {
  const f = rotaFacts(PEOPLE, NIGHTS);
  const g = ground({ schema: 'qsolve/1', families: ROTA_FAMILIES, constraints: [...ROTA_RULES, TOTAL_RULE], objective: MIN_TOTAL }, f);
  const r = await solveOnce({ tool: 'solve', payload: { ground: g }, limitS: LIMIT_S, workers: 1 }, deps());
  assert.equal(r.status, 'optimal', `status ${r.status} ${r.code ?? ''} ${r.message ?? ''}`);
  assertPinned(r.versions);
  assert.equal(Object.keys(r.values).length, g.vars.length);
  for (const v of g.vars) assert.ok(Number.isSafeInteger(r.values[String(v.i)]), `variable ${v.i} has a whole-number value`);
  assert.ok(Number.isInteger(r.objective));
  // By hand (the night-tue person differs from both neighbours; mon and wed may be the same person):
  //   tue = ravi (1): mon is mala 3 or joe 4 -> 3; wed is mala 2 or joe 3 -> 2; total 1 + 3 + 2 = 6.
  //   mon = ravi (1), tue = joe (3), wed = mala (2): total 6.  tue = mala (4): at least 1 + 4 + 3 = 8.
  //   tue = joe with mon != ravi: at least 3 + 3 + 2 = 8.  The cheapest unconstrained pick (ravi mon + ravi tue
  //   + mala wed = 4) breaks no_two_in_a_row. So the optimum is 6, reached by two plans; neither is assumed.
  assert.equal(r.objective, 6);
  // The plan keeps the rules (read through the bindings) and its cost really is 6.
  let cost = 0;
  for (const n of NIGHTS) {
    const on = PEOPLE.filter((p) => valueOf(g, r.values, 'works', [p, n]) === 1);
    assert.equal(on.length, 1, `exactly one person on ${n}`);
    cost += COST[on[0]][n];
  }
  for (const p of PEOPLE) {
    for (let i = 0; i + 1 < NIGHTS.length; i++) {
      assert.ok(valueOf(g, r.values, 'works', [p, NIGHTS[i]]) + valueOf(g, r.values, 'works', [p, NIGHTS[i + 1]]) <= 1, `${p} not on ${NIGHTS[i]} and ${NIGHTS[i + 1]}`);
    }
  }
  assert.equal(cost, 6);
  assert.equal(valueOf(g, r.values, 'total', ['all']), 6);
});

// ------------------------------------------------------------------ 3. an impossible rota

test('live: an impossible rota (two people, three nights, at most one night each) is infeasible', OPTS, async () => {
  // Note: two people and three nights with only "nobody works two nights in a row" is NOT impossible (ravi, mala,
  // ravi keeps it: mon and wed are not consecutive). Adding "each person works at most max_nights = 1 night", the cap
  // read from the facts file, makes it impossible: three nights need three person-nights and two people give two.
  const two = ['ravi', 'mala'];
  const f = rotaFacts(two, NIGHTS, { max_nights: { args: ['p', 'k'], rows: two.map((p) => [p, 1]) } });
  const cap = {
    name: 'at_most_max_nights',
    for_each: [{ rel: 'max_nights', bind: ['p', 'k'] }],
    kind: 'linear',
    terms: [[1, 'works', ['p', 'n'], { sum_over: { rel: 'night', bind: ['n'] } }]],
    op: '<=',
    rhs: { from: 'k' },
  };
  const g = ground({ schema: 'qsolve/1', families: [ROTA_FAMILIES[0]], constraints: [...ROTA_RULES, cap] }, f);
  const r = await solveOnce({ tool: 'solve', payload: { ground: g }, limitS: LIMIT_S, workers: 1 }, deps());
  assert.equal(r.status, 'infeasible', `status ${r.status} ${r.code ?? ''} ${r.message ?? ''}`);
  assert.equal('values' in r, false);
  assert.equal(r.objective, null);
  assertPinned(r.versions);
});

// ------------------------------------------------------------------ 4. task order with no_overlap

test('live: three tasks for one worker (no_overlap, horizon 10) finish at the sum of their durations', OPTS, async () => {
  const tasks = [['sort_mail', 3], ['pack_boxes', 2], ['label_shelves', 4]];
  const f = facts({
    task: { args: ['t', 'dur'], rows: tasks },
    horizon: { args: ['k'], rows: [['all']] },
  });
  const model = {
    schema: 'qsolve/1',
    families: [
      { family: 'start', over: 'task', kind: { int: [0, 10] } },
      { family: 'makespan', over: 'horizon', kind: { int: [0, 10] } },
    ],
    constraints: [
      { name: 'one_at_a_time', kind: 'no_overlap', family: 'start', pattern: ['_', '_'], size: { column: 'dur' } },
      {
        name: 'ends_by_makespan',
        for_each: [{ rel: 'task', bind: ['t', 'd'] }],
        kind: 'linear',
        terms: [[1, 'makespan', [{ const: 'all' }]], [-1, 'start', ['t', 'd']]],
        op: '>=',
        rhs: { from: 'd' },
      },
    ],
    objective: { sense: 'min', terms: [[1, 'makespan', [{ const: 'all' }]]] },
  };
  const g = ground(model, f);
  const r = await solveOnce({ tool: 'solve', payload: { ground: g }, limitS: LIMIT_S, workers: 1 }, deps());
  assert.equal(r.status, 'optimal', `status ${r.status} ${r.code ?? ''} ${r.message ?? ''}`);
  assertPinned(r.versions);
  // By hand: one worker, no overlap, so the last task ends no earlier than 3 + 2 + 4 = 9; back to back from 0 gives 9.
  assert.equal(r.objective, 9);
  const spans = tasks.map(([t, d]) => [valueOf(g, r.values, 'start', [t, d]), d]).sort((a, b) => a[0] - b[0]);
  for (let i = 0; i + 1 < spans.length; i++) assert.ok(spans[i][0] + spans[i][1] <= spans[i + 1][0], 'tasks do not overlap');
  assert.equal(valueOf(g, r.values, 'makespan', ['all']), 9);
});

// SMT

const SMT_ENV = { symbols: { x: { kind: 'int', lo: 0, hi: 10 } } };

async function smt(conditions) {
  const v = validateConditions(conditions, SMT_ENV);
  assert.equal(v.ok, true, `conditions refused: ${v.code} ${v.message}`);
  const payload = buildSmtPayload({ items: v.items, env: SMT_ENV });
  return solveOnce({ tool: 'smt', payload, limitS: LIMIT_S, workers: 1 }, deps());
}

test('live: SMT (and (> x 2) (< x 5)) with x in [0, 10] is sat with x = 3 or 4', OPTS, async () => {
  const r = await smt(['(and (> x 2) (< x 5))']);
  assert.equal(r.status, 'sat', `status ${r.status} ${r.code ?? ''} ${r.message ?? ''}`);
  assertPinned(r.versions);
  assert.ok([3, 4].includes(r.model.x), `x = ${r.model.x}`);
});

test('live: SMT x > 5 and x < 3 is unsat with a core drawn from the two labels', OPTS, async () => {
  const r = await smt(['(> x 5)', '(< x 3)']);
  assert.equal(r.status, 'unsat', `status ${r.status} ${r.code ?? ''} ${r.message ?? ''}`);
  assertPinned(r.versions);
  assert.ok(Array.isArray(r.core) && r.core.length > 0, 'a non-empty core');
  for (const l of r.core) assert.ok(['c1', 'c2'].includes(l), `core label ${l}`);
  assert.equal('model' in r, false);
});

// S5 probe

// The probe never reads a file's contents: it only opens (and at once closes) or lists, and prints whether each
// attempt was refused (permission), not found, or something else. It prints no names it listed.
function probeSource(home) {
  return `import json, os, socket
HOME = ${JSON.stringify(home)}
def attempt(fn):
    try:
        fn()
        return {'ok': True}
    except PermissionError as e:
        return {'ok': False, 'kind': 'refused', 'error': '%s: %s' % (type(e).__name__, e)}
    except FileNotFoundError as e:
        return {'ok': False, 'kind': 'not_found', 'error': '%s: %s' % (type(e).__name__, e)}
    except OSError as e:
        kind = 'refused' if e.errno in (1, 13) else 'other'
        return {'ok': False, 'kind': kind, 'error': '%s: %s' % (type(e).__name__, e)}
    except Exception as e:
        return {'ok': False, 'kind': 'other', 'error': '%s: %s' % (type(e).__name__, e)}
def connect():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(2)
    try:
        s.connect(('127.0.0.1', 9))
    finally:
        s.close()
def list_home():
    os.listdir(HOME)
def open_ssh():
    open(os.path.join(HOME, '.ssh', 'probe'), 'rb').close()
def list_library():
    os.listdir(os.path.join(HOME, 'Library'))
def open_zshrc():
    open(os.path.join(HOME, '.zshrc'), 'rb').close()
def write_here():
    with open('probe.txt', 'w') as fh:
        fh.write('x')
print(json.dumps({
    'connect': attempt(connect),
    'list_home': attempt(list_home),
    'read_ssh': attempt(open_ssh),
    'list_library': attempt(list_library),
    'open_zshrc': attempt(open_zshrc),
    'write': attempt(write_here),
}))
`;
}

test('S5 live: under the exact solver sandbox request a probe cannot connect, list or read the home folder, or write', OPTS, async () => {
  const workdir = await mkWorkdir();
  try {
    await writeFile(join(workdir, 'probe.py'), probeSource(HOME), { flag: 'wx' });
    const solverRequest = buildSandboxRequest({ pythonBin: PATHS.pythonBin, venvDir: PATHS.venvDir, basePrefix: basePrefix(), workdir, limitS: LIMIT_S, workers: 1 });
    const request = { ...solverRequest, command: [PATHS.pythonBin, '-I', 'probe.py'] };
    const r = await runner(request);
    assert.equal(r.error, null, `runner error: ${JSON.stringify(r.error)}`);
    assert.equal(r.timed_out, false);
    assert.equal(r.exit_code, 0, `probe exit ${r.exit_code}; stderr: ${String(r.stderr).slice(0, 500)}`);
    const out = JSON.parse(r.stdout);
    const why = JSON.stringify(out);
    // Connect: must be refused by the sandbox. A ConnectionRefusedError (nothing listening on port 9) would mean the
    // socket reached the network stack, i.e. network was granted, so only a permission error counts.
    assert.equal(out.connect.ok, false, `connect succeeded: ${why}`);
    assert.equal(out.connect.kind, 'refused', `connect was not refused by the sandbox: ${out.connect.error}`);
    assert.equal(out.list_home.ok, false, `listed the home folder: ${why}`);
    assert.equal(out.list_home.kind, 'refused', `home listing: ${out.list_home.error}`);
    assert.equal(out.read_ssh.ok, false, `opened ~/.ssh/probe: ${why}`);
    // ~/.ssh/probe need not exist, so not_found there proves nothing; ~/Library always exists on macOS and must be refused.
    assert.ok(['refused', 'not_found'].includes(out.read_ssh.kind), `ssh open: ${out.read_ssh.error}`);
    assert.equal(out.list_library.ok, false, `listed ~/Library: ${why}`);
    assert.equal(out.list_library.kind, 'refused', `~/Library listing: ${out.list_library.error}`);
    assert.equal(out.open_zshrc.ok, false, `opened ~/.zshrc: ${why}`);
    assert.ok(['refused', 'not_found'].includes(out.open_zshrc.kind), `.zshrc open: ${out.open_zshrc.error}`);
    assert.equal(out.write.ok, false, `wrote probe.txt: ${why}`);
    assert.equal(out.write.kind, 'refused', `write: ${out.write.error}`);
    assert.equal(existsSync(join(workdir, 'probe.txt')), false, 'probe.txt does not exist');
  } finally {
    await rmWorkdir(workdir);
  }
});
