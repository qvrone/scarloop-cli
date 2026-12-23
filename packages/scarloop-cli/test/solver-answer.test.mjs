import './temp-root.mjs';
// fake-runner tests for src/solver/answer.mjs. Guards: S9 (an unsat core is shown only when it is unsat alone), S17 (a
// clash set is shown only when it is infeasible alone), S11 (feasible never says "best"). No real sandbox, no venv:
// the runner is a fake that answers each call from a fixed script, in order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PINS, STATUS_TEXT } from '../src/solver/run.mjs';
import { reduceGround, solveAndCheck, smtAndCheck } from '../src/solver/answer.mjs';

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

/**
 * A fake runner that answers call N with outs[N] (an object, or a function of the parsed request.json).
 * Each answer is wrapped like the script's stdout: ok, the request's tool, its sha256 and the pinned versions.
 */
function scriptedRunner(outs) {
  const requests = [];
  const runner = async (request) => {
    const reqText = readFileSync(join(request.cwd, 'request.json'), 'utf8');
    const req = JSON.parse(reqText);
    const n = requests.length;
    requests.push(req);
    if (n >= outs.length) throw new Error(`fake runner: unexpected call ${n + 1} (tool ${req.tool})`);
    const out = typeof outs[n] === 'function' ? outs[n](req) : outs[n];
    const stdout = JSON.stringify({ ok: true, tool: req.tool, request_sha256: sha(reqText), versions: GOOD, wall_s: 0.01, ...out });
    return runnerResult(stdout);
  };
  return { runner, requests };
}

function deps(runner) {
  return {
    runner,
    mkWorkdir: () => mkdtemp(join(tmpdir(), 'solv-answer-')),
    rmWorkdir: (d) => rm(d, { recursive: true, force: true }),
    readScript: async () => Buffer.from('# fake solver script\n'),
    pythonBin: '/venv/bin/python',
    venvDir: '/venv',
    basePrefix: '/py',
  };
}

// x = var 0, y = var 1, both 0..5. cap: x + y <= 3. Maximise x.
const SOLVABLE = Object.freeze({
  schema: 'qsolve-ground/1',
  vars: [{ i: 0, family: 'x', args: [], lo: 0, hi: 5 }, { i: 1, family: 'y', args: [], lo: 0, hi: 5 }],
  constraints: [{ name: 'cap', rows: [{ t: 'linear', terms: [[1, 0], [1, 1]], op: '<=', rhs: 3 }] }],
  objective: { sense: 'max', terms: [[1, 0]] },
});

// cap: x + y <= 3, need: x + y >= 5 (they clash), distinct: all_different (always on).
const CLASHING = Object.freeze({
  schema: 'qsolve-ground/1',
  vars: SOLVABLE.vars,
  constraints: [
    { name: 'cap', rows: [{ t: 'linear', terms: [[1, 0], [1, 1]], op: '<=', rhs: 3 }] },
    { name: 'need', rows: [{ t: 'linear', terms: [[1, 0], [1, 1]], op: '>=', rhs: 5 }] },
    { name: 'distinct', rows: [{ t: 'all_different', vars: [0, 1] }] },
  ],
  objective: { sense: 'max', terms: [[1, 0]] },
});

// ------------------------------------------------------------------ reduceGround

test('reduceGround keeps only the named constraints plus every always-on one, keeps variables and drops the objective', () => {
  const before = JSON.stringify(CLASHING);
  const r = reduceGround(CLASHING, ['need']);
  assert.deepEqual(r.constraints.map((c) => c.name), ['need', 'distinct']);
  assert.deepEqual(r.vars, CLASHING.vars);
  assert.equal(r.objective, null);
  assert.equal(r.schema, 'qsolve-ground/1');
  assert.equal(JSON.stringify(CLASHING), before, 'the input ground is not changed');
});

test('reduceGround with no usable names keeps only always-on constraints', () => {
  assert.deepEqual(reduceGround(CLASHING, []).constraints.map((c) => c.name), ['distinct']);
  assert.deepEqual(reduceGround(CLASHING, null).constraints.map((c) => c.name), ['distinct']);
  assert.deepEqual(reduceGround(CLASHING, [42, { name: 'cap' }]).constraints.map((c) => c.name), ['distinct'], 'non-string names are ignored');
  assert.deepEqual(reduceGround(CLASHING, ['nope']).constraints.map((c) => c.name), ['distinct']);
});

test('reduceGround keeps no_overlap and cumulative constraints as always on, and survives a ground with no constraints', () => {
  const g = {
    vars: SOLVABLE.vars,
    constraints: [
      { name: 'a', rows: [{ t: 'linear', terms: [[1, 0]], op: '<=', rhs: 1 }] },
      { name: 'ov', rows: [{ t: 'no_overlap', intervals: [{ start: 0, size: 1 }, { start: 1, size: 1 }] }] },
      { name: 'cu', rows: [{ t: 'cumulative', capacity: 1, intervals: [{ start: 0, size: 1, demand: 1 }] }] },
    ],
    objective: null,
  };
  assert.deepEqual(reduceGround(g, []).constraints.map((c) => c.name), ['ov', 'cu']);
  assert.deepEqual(reduceGround({ vars: [] }, ['a']).constraints, []);
});


test('S3 a solver answer that breaks a rule is error ANSWER_NOT_CHECKED with no plan and no values anywhere in the object (JSON.stringify has no "values")', async () => {
  // x + y = 6 breaks cap (x + y <= 3); the objective (x = 3) is reported correctly.
  const { runner, requests } = scriptedRunner([{ status: 'optimal', values: { 0: 3, 1: 3 }, objective: 3 }]);
  const r = await solveAndCheck({ ground: SOLVABLE, limitS: 10 }, deps(runner));
  assert.equal(requests.length, 1);
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'ANSWER_NOT_CHECKED');
  assert.equal('plan' in r, false);
  assert.equal('values' in r, false);
  assert.equal(r.check.verdict, 'violated');
  assert.deepEqual(r.violations, [{ constraint: 'cap', row: 0 }], 'only names and rows, never the details that quote values');
  assert.equal(JSON.stringify(r).includes('"values"'), false);
  assert.equal(r.text, STATUS_TEXT.solve.error);
});

test('S3 a solver answer that cannot be checked (a variable missing) is also ANSWER_NOT_CHECKED with no plan', async () => {
  const { runner } = scriptedRunner([{ status: 'feasible', values: { 0: 1 }, objective: 1 }]);
  const r = await solveAndCheck({ ground: SOLVABLE, limitS: 10 }, deps(runner));
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'ANSWER_NOT_CHECKED');
  assert.equal(r.check.verdict, 'unchecked');
  assert.deepEqual(r.violations, []);
  assert.equal('plan' in r, false);
  assert.equal(JSON.stringify(r).includes('"values"'), false);
});

test('S3 a reported objective that does not match the recomputed one withholds the plan', async () => {
  const { runner } = scriptedRunner([{ status: 'optimal', values: { 0: 3, 1: 0 }, objective: 99 }]);
  const r = await solveAndCheck({ ground: SOLVABLE, limitS: 10 }, deps(runner));
  assert.equal(r.code, 'ANSWER_NOT_CHECKED');
  assert.deepEqual(r.violations, [{ constraint: 'objective', row: null }]);
  assert.equal('plan' in r, false);
});

test('a checked optimal answer is shown with its plan and the recomputed objective', async () => {
  const { runner, requests } = scriptedRunner([{ status: 'optimal', values: { 0: 3, 1: 0 }, objective: 3 }]);
  const r = await solveAndCheck({ ground: SOLVABLE, limitS: 10 }, deps(runner));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tool, 'solve');
  assert.deepEqual(requests[0].ground, SOLVABLE);
  assert.equal(r.status, 'optimal');
  assert.deepEqual(r.plan, { values: { 0: 3, 1: 0 }, objective: 3 });
  assert.equal(r.check.verdict, 'checked');
  assert.equal(r.check.objective.recomputed, '3');
  assert.equal(r.check.objective.match, true);
  assert.equal(r.text, STATUS_TEXT.solve.optimal);
  assert.deepEqual(r.versions, GOOD);
  assert.ok(r.digests.solve && typeof r.digests.solve.request === 'string');
  assert.equal('code' in r, false);
});

test('S11 a checked feasible answer is shown, and its text never says "best" or "optimal"', async () => {
  const { runner } = scriptedRunner([{ status: 'feasible', values: { 0: 2, 1: 1 }, objective: 2 }]);
  const r = await solveAndCheck({ ground: SOLVABLE, limitS: 10 }, deps(runner));
  assert.equal(r.status, 'feasible');
  assert.deepEqual(r.plan, { values: { 0: 2, 1: 1 }, objective: 2 });
  assert.equal(r.text, STATUS_TEXT.solve.feasible);
  assert.equal(/best/i.test(r.text), false);
  assert.equal(/optimal/i.test(r.text), false);
  assert.equal(/best/i.test(JSON.stringify(r)), false);
});

test('unknown and error answers pass through with no plan and no clash search', async () => {
  const unk = scriptedRunner([{ status: 'unknown', objective: null }]);
  const u = await solveAndCheck({ ground: SOLVABLE, limitS: 10 }, deps(unk.runner));
  assert.equal(u.status, 'unknown');
  assert.equal(unk.requests.length, 1);
  assert.equal('plan' in u, false);
  assert.equal('clash' in u, false);

  const err = scriptedRunner([{ status: 'error', code: 'MODEL_INVALID', message: 'bad row' }]);
  const e = await solveAndCheck({ ground: SOLVABLE, limitS: 10 }, deps(err.runner));
  assert.equal(e.status, 'error');
  assert.equal(e.code, 'MODEL_INVALID');
  assert.equal(err.requests.length, 1);
  assert.equal('plan' in e, false);
  assert.equal('clash' in e, false);
});


test('S17 a clash set is shown only if it is infeasible alone', async () => {
  const clashOut = { status: 'infeasible', names: ['need'], always_on: ['distinct'] };

  // The alone re-solve finds a plan: the named set does not clash by itself, so no clash is shown.
  const notAlone = scriptedRunner([{ status: 'infeasible', objective: null }, clashOut, { status: 'optimal', values: { 0: 5, 1: 0 }, objective: null }]);
  const a = await solveAndCheck({ ground: CLASHING, limitS: 10 }, deps(notAlone.runner));
  assert.equal(notAlone.requests.length, 3);
  assert.deepEqual(notAlone.requests.map((q) => q.tool), ['solve', 'clash', 'solve']);
  assert.deepEqual(notAlone.requests[1].ground, CLASHING);
  assert.deepEqual(notAlone.requests[2].ground.constraints.map((c) => c.name), ['need', 'distinct'], 'alone = the named set plus always-on');
  assert.equal(notAlone.requests[2].ground.objective, null);
  assert.equal(a.status, 'infeasible');
  assert.deepEqual(a.clash, { none: 'no clash set found' });
  assert.equal(typeof a.clash.none, 'string');
  assert.equal('names' in a.clash, false);
  assert.ok(a.digests.solve && a.digests.clash && a.digests.alone);

  // The alone re-solve is infeasible too: the clash set is shown.
  const alone = scriptedRunner([{ status: 'infeasible', objective: null }, clashOut, { status: 'infeasible', objective: null }]);
  const b = await solveAndCheck({ ground: CLASHING, limitS: 10 }, deps(alone.runner));
  assert.equal(alone.requests.length, 3);
  assert.equal(b.status, 'infeasible');
  assert.deepEqual(b.clash, { names: ['need'], always_on: ['distinct'], minimal: false, resolvedAlone: true });
  assert.equal(b.text, STATUS_TEXT.solve.infeasible);
});

test('S17 an alone re-solve that faults or is unknown shows no clash set', async () => {
  for (const third of [{ status: 'unknown', objective: null }, { status: 'error', message: 'boom' }]) {
    const s = scriptedRunner([{ status: 'infeasible', objective: null }, { status: 'infeasible', names: ['need'], always_on: [] }, third]);
    const r = await solveAndCheck({ ground: CLASHING, limitS: 10 }, deps(s.runner));
    assert.equal(r.status, 'infeasible');
    assert.deepEqual(r.clash, { none: 'no clash set found' }, `third call ${third.status}`);
  }
});

test('S17 a clash search that does not say infeasible shows no clash set and runs no alone re-solve', async () => {
  const s = scriptedRunner([{ status: 'infeasible', objective: null }, { status: 'unknown', names: [], always_on: [] }]);
  const r = await solveAndCheck({ ground: CLASHING, limitS: 10 }, deps(s.runner));
  assert.equal(s.requests.length, 2);
  assert.equal(r.status, 'infeasible');
  assert.deepEqual(r.clash, { none: 'no clash set found' });
});


const sym = (name) => ({ type: 'sym', name });
const int = (value) => ({ type: 'int', value: String(value) });
const app = (op, ...args) => ({ type: 'app', op, args });
// c1: x < x (never true), c2: x > 0.
const C1 = { label: 'c1', printed: '(< x x)', ast: app('<', sym('x'), sym('x')) };
const C2 = { label: 'c2', printed: '(> x 0)', ast: app('>', sym('x'), int(0)) };
const ENV = { symbols: { x: { kind: 'int' } } };
const labelsOf = (req) => req.conditions.map((c) => c.label);

test('S9 an unsat core whose re-solve is not unsat is error CORE_NOT_UNSAT and shows no core', async () => {
  const s = scriptedRunner([{ status: 'unsat', core: ['c1', 'c2'] }, { status: 'sat', model: { x: 1 } }]);
  const r = await smtAndCheck({ items: [C1, C2], env: ENV, limitS: 10 }, deps(s.runner));
  assert.equal(s.requests.length, 2);
  assert.deepEqual(s.requests.map((q) => q.tool), ['smt', 'smt']);
  assert.deepEqual(labelsOf(s.requests[1]), ['c1', 'c2'], 'the core is re-solved alone');
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'CORE_NOT_UNSAT');
  assert.equal('core' in r, false);
  assert.equal('model' in r, false);
  assert.equal(r.text, STATUS_TEXT.smt.error);
});

test('S9 a core naming a label Scarloop never sent is CORE_NOT_UNSAT with no re-solve', async () => {
  const s = scriptedRunner([{ status: 'unsat', core: ['c1', 'c9'] }]);
  const r = await smtAndCheck({ items: [C1, C2], env: ENV, limitS: 10 }, deps(s.runner));
  assert.equal(s.requests.length, 1);
  assert.equal(r.code, 'CORE_NOT_UNSAT');
  assert.equal('core' in r, false);
});

test('S9 sound path: the core is unsat alone, the shrunk core is unsat alone, so the shrunk core is shown as minimal', async () => {
  const s = scriptedRunner([
    { status: 'unsat', core: ['c1', 'c2'] },
    { status: 'unsat', core: ['c1', 'c2'] },
    { core: ['c1'], minimal: true, resolves: 2 },
    { status: 'unsat', core: ['c1'] },
  ]);
  const r = await smtAndCheck({ items: [C1, C2], env: ENV, limitS: 10 }, deps(s.runner));
  assert.deepEqual(s.requests.map((q) => q.tool), ['smt', 'smt', 'smt_shrink', 'smt']);
  assert.deepEqual(labelsOf(s.requests[2]), ['c1', 'c2']);
  assert.equal(s.requests[2].max_resolves, 20);
  assert.deepEqual(labelsOf(s.requests[3]), ['c1'], 'the shrunk core is re-solved alone');
  assert.equal(r.status, 'unsat');
  assert.deepEqual(r.core, { labels: ['c1'], minimal: true, soundness: 'core_alone_unsat' });
  assert.equal(r.text, STATUS_TEXT.smt.unsat);
  assert.ok(r.digests.smt && r.digests.core_alone && r.digests.shrink && r.digests.shrunk_alone);
});

test('S9 a shrunk core whose re-check is not unsat is dropped: the first core stays, minimal false', async () => {
  const s = scriptedRunner([
    { status: 'unsat', core: ['c1', 'c2'] },
    { status: 'unsat', core: ['c1', 'c2'] },
    { core: ['c1'], minimal: true, resolves: 2 },
    { status: 'sat', model: { x: 1 } },
  ]);
  const r = await smtAndCheck({ items: [C1, C2], env: ENV, limitS: 10 }, deps(s.runner));
  assert.equal(s.requests.length, 4);
  assert.equal(r.status, 'unsat');
  assert.deepEqual(r.core, { labels: ['c1', 'c2'], minimal: false, soundness: 'core_alone_unsat' });
});

test('S9 a shrink that faults keeps the first core, minimal false, and runs no further re-check', async () => {
  const s = scriptedRunner([
    { status: 'unsat', core: ['c1', 'c2'] },
    { status: 'unsat', core: ['c1', 'c2'] },
    { core: [], minimal: true },
  ]);
  const r = await smtAndCheck({ items: [C1, C2], env: ENV, limitS: 10 }, deps(s.runner));
  assert.equal(s.requests.length, 3);
  assert.equal(r.status, 'unsat');
  assert.deepEqual(r.core, { labels: ['c1', 'c2'], minimal: false, soundness: 'core_alone_unsat' });
});

// ------------------------------------------------------------------ sat re-check (D7.3)

test('a sat example that makes a condition false is error ANSWER_NOT_CHECKED and shows no example', async () => {
  // x = 0 makes c2 (x > 0) false.
  const s = scriptedRunner([{ status: 'sat', model: { x: 0 } }]);
  const r = await smtAndCheck({ items: [C2], env: ENV, limitS: 10 }, deps(s.runner));
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'ANSWER_NOT_CHECKED');
  assert.equal('model' in r, false);
  assert.equal(JSON.stringify(r).includes('"model"'), false);
});

test('a sat example missing a symbol cannot be checked and is ANSWER_NOT_CHECKED', async () => {
  const s = scriptedRunner([{ status: 'sat', model: {} }]);
  const r = await smtAndCheck({ items: [C2], env: ENV, limitS: 10 }, deps(s.runner));
  assert.equal(r.code, 'ANSWER_NOT_CHECKED');
  assert.equal('model' in r, false);
});

test('a sat example that makes every condition true is shown', async () => {
  const s = scriptedRunner([{ status: 'sat', model: { x: 4 } }]);
  const r = await smtAndCheck({ items: [C2], env: ENV, limitS: 10 }, deps(s.runner));
  assert.equal(r.status, 'sat');
  assert.deepEqual(r.model, { x: 4 });
  assert.equal(r.text, STATUS_TEXT.smt.sat);
  assert.deepEqual(s.requests[0].decls, [{ name: 'x', sort: 'Int' }]);
  assert.deepEqual(s.requests[0].conditions, [{ label: 'c2', printed: '(> x 0)' }]);
});
