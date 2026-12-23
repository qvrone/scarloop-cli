import './temp-root.mjs';
// slice: the tool logic behind scarloop_solve and scarloop_smt (src/solver/tool.mjs), end to end with a FAKE runner
// (scripted results, as in test/solver-run.test.mjs) and an in-memory gated reader. No sandbox, no venv, no network.
// Guards: S15 (origin + look-only), S16 (tools offered only when available), S24 (all three inputs read only through
// the gated reader), B1 (budget before, audit after, no answer on audit failure).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SOLVER_TOOL_DEFS, LOOK_ONLY_LINE, OWN_FACTS_LINE,
  solverAvailability, checkSolverAvailable, solverToolsFor, runSolverTool,
} from '../src/solver/tool.mjs';
import { PINS, createSolverBudget, createSolveLock, describeStatus } from '../src/solver/run.mjs';
import { parseFacts } from '../src/solver/facts.mjs';
import { validateQsolveText } from '../src/solver/qsolve.mjs';
import { renderQsolve } from '../src/solver/render.mjs';

const GOOD = { python: '3.13.2', ortools: PINS.ortools, 'z3-solver': PINS['z3-solver'] };
const sha = (s) => createHash('sha256').update(s).digest('hex');

// ------------------------------------------------------------------ fixtures: a two-person, two-shift rota

const FACTS = {
  relations: {
    person: { args: ['name'], rows: [['ann'], ['bo']] },
    shift: { args: ['day'], rows: [['mon'], ['tue']] },
    assignable: { args: ['name', 'day'], rows: [['ann', 'mon'], ['ann', 'tue'], ['bo', 'mon'], ['bo', 'tue']] },
  },
};
const FACTS_TEXT = JSON.stringify(FACTS);

const MODEL = {
  schema: 'qsolve/1',
  families: [{ family: 'works', over: 'assignable', kind: 'bool' }],
  constraints: [
    { name: 'one_per_shift', for_each: [{ rel: 'shift', bind: ['d'] }], kind: 'exactly_one', family: 'works', args: ['_', 'd'] },
    {
      name: 'one_shift_each', for_each: [{ rel: 'person', bind: ['p'] }], kind: 'linear',
      terms: [[1, 'works', ['p', { const: 'mon' }]], [1, 'works', ['p', { const: 'tue' }]]], op: '<=', rhs: 1,
    },
  ],
  objective: { sense: 'min', terms: [[1, 'works', [{ const: 'ann' }, { const: 'mon' }]]] },
};
const MODEL_TEXT = JSON.stringify(MODEL);
const DATALOG_TEXT = 'done :- sol_works(R, P, D, 1), fact_assignable(P, D).';

/** The plan the fake solver returns: ann on tue, bo on mon; objective works(ann, mon) = 0. */
function rotaOut(req) {
  if (req.tool !== 'solve') return { ok: true, tool: req.tool, status: 'unknown' };
  const pick = (a) => (a[0] === 'ann' && a[1] === 'tue') || (a[0] === 'bo' && a[1] === 'mon');
  const values = Object.fromEntries(req.ground.vars.map((v) => [String(v.i), pick(v.args) ? 1 : 0]));
  return { ok: true, tool: 'solve', status: 'optimal', values, objective: 0 };
}

// ------------------------------------------------------------------ fakes

function runnerResult(stdout) {
  return {
    ok: true, exit_code: 0, signal: null, timed_out: false, duration_ms: 5, stdout, stderr: '',
    stdout_bytes: Buffer.byteLength(stdout), stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,
    files_changed: {}, sandbox: { platform: 'macos-sandbox-exec', landlock_abi: null, network_granted: false, memory_limit_enforced: false },
    error: null,
  };
}

/** A fake runner: reads what the host wrote into the workdir and answers like the script would. */
function fakeRunner(makeOut) {
  const seen = [];
  const runner = async (request) => {
    const reqText = readFileSync(join(request.cwd, 'request.json'), 'utf8');
    const req = JSON.parse(reqText);
    seen.push({ request, req });
    const out = makeOut(req);
    return runnerResult(JSON.stringify({ request_sha256: sha(reqText), versions: GOOD, wall_s: 0.01, ...out }));
  };
  return { runner, seen };
}

function workdirs() {
  return {
    mkWorkdir: () => mkdtemp(join(tmpdir(), 'solt-')),
    rmWorkdir: (d) => rm(d, { recursive: true, force: true }),
  };
}

/**
 * An in-memory gated reader. A path that is absolute or climbs out with ".." throws (as the harness's file.read does
 * for a path outside the project). A file value may be a list of texts: each new reading (from line 1) takes the next.
 */
function memReader(files) {
  const reads = [];
  const count = new Map();
  const readRange = async (path, from, to) => {
    reads.push(path);
    if (path.startsWith('/') || path.split('/').includes('..')) throw new Error(`${path} is outside the project`);
    if (!Object.hasOwn(files, path)) throw new Error(`${path} does not exist`);
    let text = files[path];
    if (Array.isArray(text)) {
      if (from === 1) count.set(path, (count.get(path) ?? 0) + 1);
      text = text[Math.min((count.get(path) ?? 1) - 1, text.length - 1)];
    }
    const lines = text.split('\n');
    return { text: lines.slice(from - 1, to).join('\n'), lines: lines.length, truncated: false };
  };
  return { readRange, reads };
}

function setup({ files = {}, makeOut = rotaOut, wroteInJob = new Set(), budget = createSolverBudget(), writeStep, more = {} } = {}) {
  const { runner, seen } = fakeRunner(makeOut);
  const { readRange, reads } = memReader({ 'plan/facts.json': FACTS_TEXT, 'plan/model.json': MODEL_TEXT, ...files });
  const steps = [];
  const deps = {
    readRange,
    wroteInJob,
    budget,
    lock: createSolveLock(),
    solveDeps: { runner, ...workdirs(), pythonBin: '/venv/bin/python', venvDir: '/venv', basePrefix: '/py' },
    writeStep: writeStep ?? (async (s) => { steps.push(s); }),
    ...more,
  };
  return { deps, seen, steps, reads };
}

const SOLVE_ARGS = { facts: 'plan/facts.json', model: 'plan/model.json', limit_s: 5 };

// ------------------------------------------------------------------ end to end

test('scarloop_solve end to end: optimal rota with the rule sentences, the status sentence, the plan and the look-only line', async () => {
  const { deps, seen, steps } = setup();
  const res = await runSolverTool({ tool: 'scarloop_solve', args: SOLVE_ARGS, deps });
  assert.equal(res.ok, true, res.text);
  assert.equal(res.status, 'optimal');
  assert.equal(res.look_only, true);
  assert.equal(seen.length, 1, 'one solve, no clash runs');
  assert.equal(steps.length, 1, 'one audit step after the solve');
  assert.equal(steps[0].outcome.status, 'optimal');

  const v = validateQsolveText(MODEL_TEXT, parseFacts(FACTS_TEXT).facts);
  assert.equal(res.modelHash, v.hash);
  const { sentences } = renderQsolve(MODEL, v.ground);
  assert.deepEqual(res.rendered.sentences, sentences);
  assert.match(res.text, /What was solved/);
  for (const s of sentences) assert.ok(res.text.includes(s), `the text holds: ${s}`);
  assert.match(res.text, /Rule one_per_shift: for every row of shift \(d\), exactly one of the works values/);
  assert.match(res.text, /applies to 2 rows/);
  assert.match(res.text, /1 \(number typed by the AI\)/);
  assert.ok(res.text.includes(describeStatus('optimal', 'solve')));
  assert.ok(res.text.includes('works(ann, tue) is yes'));
  assert.ok(res.text.includes('works(bo, mon) is yes'));
  assert.equal(res.text.includes('works(ann, mon) is yes'), false);
  assert.ok(res.text.includes(LOOK_ONLY_LINE));
  assert.equal(res.text.includes(OWN_FACTS_LINE), false);
  assert.ok(res.text.includes(`plan/facts.json (sha256 ${sha(FACTS_TEXT)}`));
  assert.deepEqual(res.facts, { path: 'plan/facts.json', sha256: sha(FACTS_TEXT), origin: 'not_seen_written_in_this_job', rows: 8 });
  assert.deepEqual(res.plan.objective, 0);

  assert.equal(res.answer.confirmed, 'unconfirmed');
  assert.equal(res.answer.refusedAsWriteInput, true);
  const rows = res.answer.relations.sol_works.rows.map((r) => r.slice(1));
  assert.deepEqual(rows, [['ann', 'tue', 1], ['bo', 'mon', 1]], 'bool families emit only yes rows');
  assert.equal(res.answer.relations.solver_run.rows[0][3], 'unconfirmed');
  assert.equal('datalog' in res, false, 'no Datalog file, no check');
});

test('scarloop_solve: an abstain model returns its reason without any solve', async () => {
  const reason = 'the facts file has no hours per person, so the 8-hour cap cannot be stated';
  const { deps, seen, steps } = setup({ files: { 'plan/model.json': JSON.stringify({ abstain: reason }) } });
  const res = await runSolverTool({ tool: 'scarloop_solve', args: SOLVE_ARGS, deps });
  assert.equal(res.ok, true);
  assert.equal(res.abstain, reason);
  assert.ok(res.text.includes(reason));
  assert.match(res.text, /Nothing was solved/);
  assert.equal(seen.length, 0);
  assert.equal(steps.length, 0);
  assert.equal(deps.budget.remaining().calls, 20, 'no budget spent');
});


test('S12 a facts file changed between reading and solving is refused and the runner is never called', async () => {
  const changed = JSON.stringify({ relations: { ...FACTS.relations, person: { args: ['name'], rows: [['ann'], ['bo'], ['cy']] } } });
  const { deps, seen } = setup({ files: { 'plan/facts.json': [FACTS_TEXT, changed] } });
  const res = await runSolverTool({ tool: 'scarloop_solve', args: SOLVE_ARGS, deps });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'FACTS_CHANGED');
  assert.match(res.text, /changed after it was checked/);
  assert.equal(seen.length, 0, 'runner never called');
  assert.equal('plan' in res, false);
});


test('S24 every input is read only through the gated reader: a path outside the project is READ_REFUSED and nothing runs', async () => {
  const cases = [
    ['facts', { ...SOLVE_ARGS, facts: '../outside/facts.json' }],
    ['model', { ...SOLVE_ARGS, model: '/etc/model.json' }],
    ['datalog', { ...SOLVE_ARGS, datalog: '../secret/check.dl' }],
  ];
  for (const [which, args] of cases) {
    const { deps, seen, steps, reads } = setup();
    const res = await runSolverTool({ tool: 'scarloop_solve', args, deps });
    assert.equal(res.ok, false, which);
    assert.equal(res.code, 'READ_REFUSED', which);
    assert.match(res.message, /outside the project/, which);
    assert.equal(seen.length, 0, `${which}: runner never called`);
    assert.equal(steps.length, 0, `${which}: nothing audited`);
    assert.ok(reads.includes(args[which]), `${which}: the refused path went to the gated reader`);
  }
});

test('S24 scarloop_smt reads its conditions file through the gated reader too', async () => {
  const { deps, seen } = setup();
  const res = await runSolverTool({ tool: 'scarloop_smt', args: { conditions: '../x/conditions.json' }, deps });
  assert.deepEqual([res.ok, res.code, seen.length], [false, 'READ_REFUSED', 0]);
});


test('S15 a facts file this job wrote is marked agent_this_job, unconfirmed and refused as a write input', async () => {
  const { deps } = setup({ wroteInJob: new Set(['./plan/facts.json']) });
  const res = await runSolverTool({ tool: 'scarloop_solve', args: SOLVE_ARGS, deps });
  assert.equal(res.ok, true, res.text);
  assert.equal(res.facts.origin, 'agent_this_job');
  assert.ok(res.text.includes(OWN_FACTS_LINE));
  assert.ok(res.text.includes(LOOK_ONLY_LINE));
  assert.match(res.text, /origin: agent_this_job/);
  assert.equal(res.answer.confirmed, 'unconfirmed');
  assert.equal(res.answer.refusedAsWriteInput, true);
  assert.equal(res.answer.factsOrigin, 'agent_this_job');
});

// ------------------------------------------------------------------ budget, audit, arguments

test('S13 a refused budget returns the refusal naming what is left, and nothing runs', async () => {
  const { deps, seen, steps } = setup({ budget: createSolverBudget({ maxCalls: 0 }) });
  const res = await runSolverTool({ tool: 'scarloop_solve', args: SOLVE_ARGS, deps });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'BUDGET_CALLS');
  assert.match(res.text, /0 solver call\(s\) and \d+ solver-second\(s\) are left/);
  assert.equal(seen.length, 0);
  assert.equal(steps.length, 0);
});

test('B1 an audit step that fails withholds the answer: the text holds no rule, status or plan', async () => {
  const { deps, seen } = setup({ writeStep: async () => { throw new Error('queue closed'); } });
  const res = await runSolverTool({ tool: 'scarloop_solve', args: SOLVE_ARGS, deps });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'AUDIT_FAILED');
  assert.deepEqual(Object.keys(res).sort(), ['code', 'message', 'ok', 'text']);
  assert.match(res.text, /withheld/);
  assert.equal(seen.length, 1, 'the solve ran; its answer is what is withheld');
  for (const bit of ['works(', 'Plan', 'optimal', 'Rule ', LOOK_ONLY_LINE]) assert.equal(res.text.includes(bit), false, `no "${bit}"`);
});

test('arguments: unknown keys, missing paths and limits outside 1..60 are BAD_ARGS before anything is read', async () => {
  const bad = [
    ['scarloop_solve', { ...SOLVE_ARGS, command: 'rm' }],
    ['scarloop_solve', { facts: 'plan/facts.json' }],
    ['scarloop_solve', { ...SOLVE_ARGS, limit_s: 61 }],
    ['scarloop_solve', { ...SOLVE_ARGS, limit_s: 0.5 }],
    ['scarloop_smt', { conditions: 'c.json', datalog: 'x.dl' }],
    ['scarloop_shell', { facts: 'plan/facts.json' }],
    ['scarloop_solve', null],
  ];
  for (const [tool, args] of bad) {
    const { deps, seen, reads } = setup();
    const res = await runSolverTool({ tool, args, deps });
    assert.equal(res.code, 'BAD_ARGS', `${tool} ${JSON.stringify(args)}`);
    assert.equal(seen.length, 0);
    assert.equal(reads.length, 0, 'nothing read');
  }
});

// ------------------------------------------------------------------ Datalog check (D7.4)

test('a given Datalog file is read through the gated reader and run over the facts and the checked answer', async () => {
  const calls = [];
  const datalogCheck = async (opts) => { calls.push(opts); return { verdict: 'proven', proof: { because: [], words: [], tree: null } }; };
  const { deps } = setup({ files: { 'plan/check.dl': DATALOG_TEXT }, more: { datalogCheck } });
  const res = await runSolverTool({ tool: 'scarloop_solve', args: { ...SOLVE_ARGS, datalog: 'plan/check.dl' }, deps });
  assert.equal(res.ok, true, res.text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].program, DATALOG_TEXT);
  assert.deepEqual(calls[0].facts, parseFacts(FACTS_TEXT).facts);
  assert.equal(calls[0].answer, res.answer);
  assert.equal(res.datalog.verdict, 'proven');
  assert.equal(res.datalog.sha256, sha(DATALOG_TEXT));
  assert.match(res.text, /Datalog check: proven/);
});

// ------------------------------------------------------------------ scarloop_smt

test('scarloop_smt: symbols come from scalars and family rows; a sat example is checked and shown in words', async () => {
  const conditions = {
    schema: 'qsmt/1',
    scalars: [{ name: 'x', kind: 'int', lo: 0, hi: 9 }],
    families: [{ family: 'on', over: 'shift', kind: 'bool' }],
    conditions: ['(>= x 3)', '(or on__mon on__tue)'],
  };
  const makeOut = (req) => ({ ok: true, tool: 'smt', status: 'sat', model: { x: 4, on__mon: true, on__tue: false } });
  const { deps, seen, steps } = setup({ files: { 'plan/c.json': JSON.stringify(conditions) }, makeOut });
  const res = await runSolverTool({ tool: 'scarloop_smt', args: { facts: 'plan/facts.json', conditions: 'plan/c.json', limit_s: 3 }, deps });
  assert.equal(res.ok, true, res.text);
  assert.equal(res.status, 'sat');
  assert.equal(seen.length, 1);
  assert.equal(steps.length, 1);
  const decls = seen[0].req.decls.map((dd) => dd.name).sort();
  assert.deepEqual(decls, ['on__mon', 'on__tue', 'x']);
  assert.deepEqual(seen[0].req.conditions.map((c) => c.label), ['c1', 'c2']);
  assert.match(res.text, /What was asked/);
  assert.match(res.text, /c1: x is at least 3/);
  assert.ok(res.text.includes(describeStatus('sat', 'smt')));
  assert.ok(res.text.includes('on(mon) = yes'));
  assert.ok(res.text.includes(LOOK_ONLY_LINE));
  assert.equal(res.answer.confirmed, 'unconfirmed');
});

test('scarloop_smt: refusals before any solve (unknown key, fact value unfit for a name, family without facts, unknown symbol)', async () => {
  const facts = JSON.stringify({ relations: { shift: { args: ['day'], rows: [['Mon']] } } });
  const cases = [
    [{ schema: 'qsmt/1', conditions: ['true'], prelude: [] }, 'MODEL_UNKNOWN_KEY', true],
    [{ schema: 'qsmt/1', families: [{ family: 'on', over: 'shift', kind: 'bool' }], conditions: ['on__Mon'] }, 'SMT_NAME_INVALID', true],
    [{ schema: 'qsmt/1', families: [{ family: 'on', over: 'shift', kind: 'bool' }], conditions: ['true'] }, 'FACTS_REQUIRED', false],
    [{ schema: 'qsmt/1', scalars: [{ name: 'x', kind: 'int' }], conditions: ['(>= y 1)'] }, 'UNKNOWN_SYMBOL', false],
  ];
  for (const [doc, code, withFacts] of cases) {
    const { deps, seen } = setup({ files: { 'plan/f.json': facts, 'plan/c.json': JSON.stringify(doc) } });
    const args = withFacts ? { facts: 'plan/f.json', conditions: 'plan/c.json' } : { conditions: 'plan/c.json' };
    const res = await runSolverTool({ tool: 'scarloop_smt', args, deps });
    assert.equal(res.ok, false, code);
    assert.equal(res.code, code);
    assert.equal(seen.length, 0);
  }
});


test('S16 tool definitions: two frozen MCP tools with closed argument schemas', () => {
  assert.deepEqual(SOLVER_TOOL_DEFS.map((t) => t.name), ['scarloop_solve', 'scarloop_smt']);
  assert.ok(Object.isFrozen(SOLVER_TOOL_DEFS) && Object.isFrozen(SOLVER_TOOL_DEFS[0].inputSchema));
  for (const t of SOLVER_TOOL_DEFS) {
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.match(t.description, /look-only/);
    assert.deepEqual([t.inputSchema.properties.limit_s.minimum, t.inputSchema.properties.limit_s.maximum], [1, 60]);
  }
  assert.deepEqual(SOLVER_TOOL_DEFS[0].inputSchema.required, ['facts', 'model']);
  assert.deepEqual(SOLVER_TOOL_DEFS[1].inputSchema.required, ['conditions']);
  assert.match(SOLVER_TOOL_DEFS[0].description, /rotas, timetables, task order/);
  assert.match(SOLVER_TOOL_DEFS[1].description, /ever all be true/);
});

test('S16 nothing is offered when the solver is not available', () => {
  assert.deepEqual(solverToolsFor({ available: false, why: 'there is no solver venv' }), []);
  assert.deepEqual(solverToolsFor(undefined), []);
  assert.deepEqual(solverAvailability({ venvOk: { ok: false, why: 'ortools 1.0 found' } }), { available: false, why: 'ortools 1.0 found' });
  assert.deepEqual(solverAvailability({ venvOk: { ok: true, versions: GOOD } }), { available: true });
  assert.equal(solverAvailability({}).available, false);
});

test('S16 checkSolverAvailable: a wrong ortools version is not available (why names ortools); the pinned versions offer both tools', async () => {
  const check = async (versions) => {
    const { runner } = fakeRunner(() => ({ ok: true, tool: 'versions', versions }));
    return checkSolverAvailable({ runner, ...workdirs(), venvDir: '/venv', basePrefix: '/py' });
  };
  const wrong = await check({ ...GOOD, ortools: '9.14.6206' });
  assert.equal(wrong.available, false);
  assert.match(wrong.why, /ortools/);
  assert.deepEqual(solverToolsFor(wrong), []);

  const right = await check(GOOD);
  assert.deepEqual(right, { available: true });
  assert.deepEqual(solverToolsFor(right).map((t) => t.name), ['scarloop_solve', 'scarloop_smt']);

  const noRunner = await checkSolverAvailable({ venvDir: '/venv', basePrefix: '/py' });
  assert.equal(noRunner.available, false);
});
