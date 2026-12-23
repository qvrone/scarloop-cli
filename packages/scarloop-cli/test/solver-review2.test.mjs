import './temp-root.mjs';
// The fixes for M3 (declared ranges shown and re-checked), M9a (prelude functions in the sat re-check), m1 (fact text
// stays text), m2 (a truncated answer is not Datalog-checked), m3 (a proven check shows its reasons) and m5 (the
// clash-set wording). Fake runner only: no sandbox, no venv, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PINS, createSolverBudget, createSolveLock } from '../src/solver/run.mjs';
import { smtAndCheck, preludeDefinitions } from '../src/solver/answer.mjs';
import { validateConditions } from '../src/solver/smt.mjs';
import { renderConditions, DECLARED_RANGES_LINE } from '../src/solver/render.mjs';
import { answerFacts } from '../src/solver/facts-out.mjs';
import { runSolverTool, TRUNCATED_REASON } from '../src/solver/tool.mjs';

const GOOD = { python: '3.13.2', ortools: PINS.ortools, 'z3-solver': PINS['z3-solver'] };
const sha = (s) => createHash('sha256').update(s).digest('hex');

function runnerResult(stdout) {
  return {
    ok: true, exit_code: 0, signal: null, timed_out: false, duration_ms: 5, stdout, stderr: '',
    stdout_bytes: Buffer.byteLength(stdout), stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,
    files_changed: {}, sandbox: { platform: 'macos-sandbox-exec', landlock_abi: null, network_granted: false, memory_limit_enforced: false },
    error: null,
  };
}

/** Answers call N with outs[N] (an object or a function of the parsed request.json), wrapped like the script's stdout. */
function scriptedRunner(outs) {
  const requests = [];
  const runner = async (request) => {
    const reqText = readFileSync(join(request.cwd, 'request.json'), 'utf8');
    const req = JSON.parse(reqText);
    const n = requests.length;
    requests.push(req);
    if (n >= outs.length) throw new Error(`fake runner: unexpected call ${n + 1} (tool ${req.tool})`);
    const out = typeof outs[n] === 'function' ? outs[n](req) : outs[n];
    return runnerResult(JSON.stringify({ ok: true, tool: req.tool, request_sha256: sha(reqText), versions: GOOD, wall_s: 0.01, ...out }));
  };
  return { runner, requests };
}

function solveDeps(runner) {
  return {
    runner,
    mkWorkdir: () => mkdtemp(join(tmpdir(), 'solv-review2-')),
    rmWorkdir: (d) => rm(d, { recursive: true, force: true }),
    readScript: async () => Buffer.from('# fake solver script\n'),
    pythonBin: '/venv/bin/python',
    venvDir: '/venv',
    basePrefix: '/py',
  };
}

function memReader(files) {
  const readRange = async (path, from, to) => {
    if (!Object.hasOwn(files, path)) throw new Error(`${path} does not exist`);
    const lines = files[path].split('\n');
    return { text: lines.slice(from - 1, to).join('\n'), lines: lines.length, truncated: false };
  };
  return readRange;
}

function toolDeps(files, outs, more = {}) {
  const { runner, requests } = scriptedRunner(outs);
  const steps = [];
  const deps = {
    readRange: memReader(files),
    wroteInJob: new Set(),
    budget: createSolverBudget(),
    lock: createSolveLock(),
    solveDeps: solveDeps(runner),
    writeStep: async (s) => { steps.push(s); },
    ...more,
  };
  return { deps, requests, steps };
}

// ------------------------------------------------------------------ M3 (a): the declarations are said

test('M3 renderConditions says every scalar and family the AI declared, then the ranges line, before the conditions', () => {
  const env = { symbols: { x: { kind: 'int', lo: 0, hi: 10 }, b: { kind: 'bool' }, on__mon: { kind: 'int', lo: 0, hi: 3 } } };
  const v = validateConditions(['(>= x 3)', '(or b (> on__mon 1))'], env);
  assert.equal(v.ok, true, JSON.stringify(v));
  const decls = {
    scalars: [{ name: 'x', kind: 'int', lo: 0, hi: 10 }, { name: 'b', kind: 'bool' }],
    families: [{ family: 'on', over: 'shift', kind: { int: [0, 3] }, rows: 1 }],
  };
  const w = renderConditions(v.items, decls);
  assert.deepEqual(w.sentences, [
    'x: a whole number from 0 to 10 (introduced by the AI)',
    'b: a yes/no value (introduced by the AI)',
    'Family on: one whole number from 0 to 3 for every row of shift (1 row) (introduced by the AI)',
    DECLARED_RANGES_LINE,
    'c1: x is at least 3',
    'c2: at least one of (b; on__mon is more than 1)',
  ]);
  assert.equal(DECLARED_RANGES_LINE, 'A clash holds given these declared ranges.');
  assert.deepEqual(w.conditionSentences, ['c1: x is at least 3', 'c2: at least one of (b; on__mon is more than 1)']);
  assert.equal(w.text, w.sentences.join('\n'));
  // Without declarations nothing extra is said (the old one-argument call is unchanged).
  assert.deepEqual(renderConditions(v.items).sentences, w.conditionSentences);
  // Changing a bound changes the words.
  const w2 = renderConditions(v.items, { scalars: [{ name: 'x', kind: 'int', lo: 0, hi: 11 }] });
  assert.equal(w2.sentences[0], 'x: a whole number from 0 to 11 (introduced by the AI)');
  assert.equal(renderConditions(v.items, { scalars: [{ name: 'x', kind: 'int' }] }).sentences[0], 'x: any whole number (introduced by the AI)');
});

const RANGED = JSON.stringify({ schema: 'qsmt/1', scalars: [{ name: 'x', kind: 'int', lo: 0, hi: 10 }], conditions: ['(< x 0)', '(> x 3)'] });

test('M3 + m5 scarloop_smt: the declared range is shown before the conditions; a minimal clash says no condition can be dropped', async () => {
  const { deps, requests } = toolDeps({ 'plan/c.json': RANGED }, [
    { status: 'unsat', core: ['c1', 'c2'] },
    { status: 'unsat', core: ['c1', 'c2'] },
    { core: ['c1'], minimal: true, resolves: 2 },
    { status: 'unsat', core: ['c1'] },
  ]);
  const res = await runSolverTool({ tool: 'scarloop_smt', args: { conditions: 'plan/c.json', limit_s: 5 }, deps });
  assert.equal(res.ok, true, res.text);
  assert.equal(res.status, 'unsat');
  assert.equal(requests.length, 4);
  const text = res.text;
  const decl = text.indexOf('- x: a whole number from 0 to 10 (introduced by the AI)');
  const ranges = text.indexOf(`- ${DECLARED_RANGES_LINE}`);
  const cond = text.indexOf('- c1: x is less than 0');
  assert.ok(decl >= 0 && ranges > decl && cond > ranges, text);
  assert.ok(text.includes('These conditions clash (checked: on their own they still can never all be true). No condition can be dropped from this set:\n- c1: x is less than 0'), text);
  assert.doesNotMatch(text, /smallest set: yes/i);
  assert.doesNotMatch(text, /Smallest set/);
});

test('m5 scarloop_smt: a clash set that was not shrunk says it may not be the smallest', async () => {
  const { deps } = toolDeps({ 'plan/c.json': RANGED }, [
    { status: 'unsat', core: ['c1', 'c2'] },
    { status: 'unsat', core: ['c1', 'c2'] },
    { core: [], minimal: true },
  ]);
  const res = await runSolverTool({ tool: 'scarloop_smt', args: { conditions: 'plan/c.json', limit_s: 5 }, deps });
  assert.equal(res.status, 'unsat', res.text);
  assert.ok(res.text.includes('This set may not be the smallest:\n- c1: x is less than 0\n- c2: x is more than 3'), res.text);
  assert.doesNotMatch(res.text, /not proven/);
});

// ------------------------------------------------------------------ M3 (b): a sat example outside its range

const C_POS = validateConditions(['(> x 0)'], { symbols: { x: { kind: 'int', lo: 0, hi: 10 } } });

test('M3 a sat example outside a declared lo/hi is ANSWER_NOT_CHECKED; inside it is shown', async () => {
  assert.equal(C_POS.ok, true);
  const env = { symbols: { x: { kind: 'int', lo: 0, hi: 10 } } };
  for (const x of [11, -1]) {
    const s = scriptedRunner([{ status: 'sat', model: { x } }]);
    const r = await smtAndCheck({ items: C_POS.items, env, limitS: 10 }, solveDeps(s.runner));
    assert.equal(r.status, 'error', `x = ${x}`);
    assert.equal(r.code, 'ANSWER_NOT_CHECKED', `x = ${x}`);
    assert.equal('model' in r, false);
  }
  const ok = scriptedRunner([{ status: 'sat', model: { x: 10 } }]);
  const r = await smtAndCheck({ items: C_POS.items, env, limitS: 10 }, solveDeps(ok.runner));
  assert.equal(r.status, 'sat');
  assert.deepEqual(r.model, { x: 10 });
});

test('M3 a sat example giving a yes/no symbol a number is ANSWER_NOT_CHECKED', async () => {
  const env = { symbols: { x: { kind: 'int', lo: 0, hi: 10 }, b: { kind: 'bool' } } };
  const s = scriptedRunner([{ status: 'sat', model: { x: 4, b: 1 } }]);
  const r = await smtAndCheck({ items: C_POS.items, env, limitS: 10 }, solveDeps(s.runner));
  assert.equal(r.code, 'ANSWER_NOT_CHECKED');
});

test('M3 scarloop_smt end to end: a family value outside its {"int": [lo, hi]} is not shown', async () => {
  const facts = JSON.stringify({ relations: { shift: { args: ['day'], rows: [['mon']] } } });
  const doc = JSON.stringify({ schema: 'qsmt/1', families: [{ family: 'on', over: 'shift', kind: { int: [0, 3] } }], conditions: ['(> on__mon 1)'] });
  const { deps } = toolDeps({ 'plan/f.json': facts, 'plan/c.json': doc }, [{ status: 'sat', model: { on__mon: 7 } }]);
  const res = await runSolverTool({ tool: 'scarloop_smt', args: { facts: 'plan/f.json', conditions: 'plan/c.json', limit_s: 5 }, deps });
  assert.equal(res.ok, true, res.text);
  assert.equal(res.status, 'error');
  assert.equal('example' in res, false);
  assert.ok(res.text.includes('- Family on: one whole number from 0 to 3 for every row of shift (1 row) (introduced by the AI)'), res.text);
  assert.ok(res.text.includes('ANSWER_NOT_CHECKED'), res.text);
});

// ------------------------------------------------------------------ M3 (c): the lower bound on its own
// In the tests above every out-of-range value also makes its condition false, so only the upper bound was reached.
// Here the condition holds at the value, so only the declared lo can refuse it.

const LO_ENV = { symbols: { x: { kind: 'int', lo: 2, hi: 10 } } };
const C_LO = validateConditions(['(> x 0)'], LO_ENV);

test('M3 lower bound: a sat example for a scalar below its declared lo is ANSWER_NOT_CHECKED even though its condition holds', async () => {
  assert.equal(C_LO.ok, true, JSON.stringify(C_LO));
  const s = scriptedRunner([{ status: 'sat', model: { x: 1 } }]);
  const r = await smtAndCheck({ items: C_LO.items, env: LO_ENV, limitS: 10 }, solveDeps(s.runner));
  assert.equal(r.status, 'error', JSON.stringify(r));
  assert.equal(r.code, 'ANSWER_NOT_CHECKED');
  assert.equal('model' in r, false);
});

test('M3 lower bound: a family value below its {"int": [1, 3]} lo is not shown even though its condition holds', async () => {
  const facts = JSON.stringify({ relations: { shift: { args: ['day'], rows: [['mon']] } } });
  const doc = JSON.stringify({ schema: 'qsmt/1', families: [{ family: 'on', over: 'shift', kind: { int: [1, 3] } }], conditions: ['(< on__mon 3)'] });
  const { deps } = toolDeps({ 'plan/f.json': facts, 'plan/c.json': doc }, [{ status: 'sat', model: { on__mon: 0 } }]);
  const res = await runSolverTool({ tool: 'scarloop_smt', args: { facts: 'plan/f.json', conditions: 'plan/c.json', limit_s: 5 }, deps });
  assert.equal(res.ok, true, res.text);
  assert.equal(res.status, 'error', res.text);
  assert.equal('example' in res, false);
  assert.equal('model' in res, false);
  assert.ok(res.text.includes('ANSWER_NOT_CHECKED'), res.text);
  assert.doesNotMatch(res.text, /on__mon\s*[=:]\s*0\b/);
});

test('M3 lower bound: a sat example exactly at the declared lo is accepted and shown', async () => {
  const s = scriptedRunner([{ status: 'sat', model: { x: 2 } }]);
  const r = await smtAndCheck({ items: C_LO.items, env: LO_ENV, limitS: 10 }, solveDeps(s.runner));
  assert.equal(r.status, 'sat', JSON.stringify(r));
  assert.deepEqual(r.model, { x: 2 });
});

// ------------------------------------------------------------------ M9a: prelude functions in the sat re-check

const PRELUDE = [{ name: 'double', params: [{ name: 'x', sort: 'Int' }], sort: 'Int', body: '(* 2 x)' }];
const P_ENV = { symbols: { y: { kind: 'int' }, double: { kind: 'fun', params: ['int'], sort: 'int' } } };
const P_ITEMS = validateConditions(['(= (double y) 6)'], P_ENV);

test('M9a preludeDefinitions turns the printed prelude into {params, body AST}', () => {
  const defs = preludeDefinitions(PRELUDE);
  assert.deepEqual(defs.double.params, ['x']);
  assert.equal(defs.double.body.type, 'app');
  assert.equal(defs.double.body.op, '*');
  assert.deepEqual(preludeDefinitions([]), {});
  assert.throws(() => preludeDefinitions([{ name: 'bad', params: [{ name: 'x', sort: 'Int' }], sort: 'Int', body: '(assert x)' }]));
  assert.throws(() => preludeDefinitions([{ name: 'bad', params: [{ name: 'x', sort: 'Int' }], sort: 'Bool', body: '(* 2 x)' }]), 'body sort must match');
});

test('M9a a sat example for a condition calling a prelude function is checked: true -> sat, false -> ANSWER_NOT_CHECKED', async () => {
  assert.equal(P_ITEMS.ok, true, JSON.stringify(P_ITEMS));
  const good = scriptedRunner([{ status: 'sat', model: { y: 3 } }]);
  const r = await smtAndCheck({ items: P_ITEMS.items, env: P_ENV, prelude: PRELUDE, limitS: 10 }, solveDeps(good.runner));
  assert.equal(r.status, 'sat', JSON.stringify(r));
  assert.deepEqual(r.model, { y: 3 });
  assert.deepEqual(good.requests[0].prelude, PRELUDE, 'the printed prelude is still what the script gets');

  const bad = scriptedRunner([{ status: 'sat', model: { y: 4 } }]);
  const r2 = await smtAndCheck({ items: P_ITEMS.items, env: P_ENV, prelude: PRELUDE, limitS: 10 }, solveDeps(bad.runner));
  assert.equal(r2.status, 'error');
  assert.equal(r2.code, 'ANSWER_NOT_CHECKED');
  assert.equal('model' in r2, false);
});

// ------------------------------------------------------------------ m1: fact text stays text

test('m1 a fact text cell like "007" stays the text "007"; only real whole numbers are numbers', () => {
  const ground = { vars: [{ i: 0, family: 'code', args: ['007', 7], lo: 0, hi: 9 }] };
  const a = answerFacts({ runId: 'r', tool: 'scarloop_solve', status: 'optimal', ground, values: { 0: 5 }, objective: '12' });
  assert.deepEqual(a.relations.sol_code.rows, [['r', '007', 7, 5]]);
  assert.equal(typeof a.relations.sol_code.rows[0][1], 'string');
  assert.deepEqual(a.relations.solver_objective.rows, [['r', 12]], 'the objective is a solver number, still read as one');
});

// ------------------------------------------------------------------ m2, m3: the Datalog check in the tool

const KEYS = 5000;
const BIG_FACTS = JSON.stringify({ relations: { k: { args: ['name'], rows: Array.from({ length: KEYS }, (_, i) => [`k${i}`]) } } });
const BIG_MODEL = JSON.stringify({ schema: 'qsolve/1', families: [{ family: 'x', over: 'k', kind: { int: [0, 9] } }], constraints: [] });
const bigOut = (req) => ({ status: 'optimal', values: Object.fromEntries(req.ground.vars.map((v) => [String(v.i), 3])), objective: null });

test('m2 when the answer facts were truncated the Datalog check is not run and is unknown: too large to check whole', async () => {
  const calls = [];
  const datalogCheck = async (o) => { calls.push(o); return { verdict: 'proven', proof: { because: ['x'], words: [], tree: null } }; };
  const { deps } = toolDeps({ 'plan/f.json': BIG_FACTS, 'plan/m.json': BIG_MODEL, 'plan/check.dl': 'done :- sol_x(R, K, 3).' }, [bigOut], { datalogCheck });
  const res = await runSolverTool({ tool: 'scarloop_solve', args: { facts: 'plan/f.json', model: 'plan/m.json', datalog: 'plan/check.dl', limit_s: 5 }, deps });
  assert.equal(res.ok, true, res.text);
  assert.equal(res.status, 'optimal');
  assert.ok(res.answer.truncated > 0);
  assert.equal(calls.length, 0, 'no check over part of an answer');
  assert.equal(res.datalog.verdict, 'unknown');
  assert.equal(res.datalog.reason, TRUNCATED_REASON);
  assert.equal(TRUNCATED_REASON, 'the answer was too large to check whole');
  assert.ok(res.text.includes('Datalog check: unknown (the answer was too large to check whole)'), res.text);
  assert.doesNotMatch(res.text, /Datalog check: (proven|failed)/);
});

const SMALL_FACTS = JSON.stringify({ relations: { k: { args: ['name'], rows: [['a'], ['b']] } } });
const SMALL_MODEL = JSON.stringify({ schema: 'qsolve/1', families: [{ family: 'x', over: 'k', kind: { int: [0, 9] } }], constraints: [] });

async function provenText(proof) {
  const datalogCheck = async () => ({ verdict: 'proven', proof });
  const { deps } = toolDeps({ 'plan/f.json': SMALL_FACTS, 'plan/m.json': SMALL_MODEL, 'plan/check.dl': 'done.' }, [bigOut], { datalogCheck });
  const res = await runSolverTool({ tool: 'scarloop_solve', args: { facts: 'plan/f.json', model: 'plan/m.json', datalog: 'plan/check.dl', limit_s: 5 }, deps });
  assert.equal(res.ok, true, res.text);
  assert.equal(res.datalog.verdict, 'proven');
  return res.text;
}

test('m3 a proven Datalog check shows the proof\'s because lines', async () => {
  const because = ['done holds because sol_x(run, a, 3) (observed)', 'and fact_k(a) (observed)'];
  const text = await provenText({ because, words: [], tree: { kind: 'derived' } });
  assert.ok(text.includes(`Datalog check: proven over the facts and this answer, because:\n  - ${because[0]}\n  - ${because[1]}`), text);
});

test('m3 a bare fact program is shown as proven with no reasoning needed', async () => {
  for (const tree of [null, { kind: 'fact' }]) {
    const text = await provenText({ because: [], words: [], tree });
    assert.ok(text.includes('Datalog check: proven (no reasoning needed: the goal is stated as a fact).'), text);
    assert.doesNotMatch(text, /proven over the facts and this answer/);
  }
});
