import './temp-root.mjs';
// slice (design D2, D9; binding rows B1, B5): pure and fake-runner tests for src/solver/run.mjs. Guards: S5 (pure
// part), S10, S11, S13, S21, S22, S23. No real sandbox, no venv, no network; no real hang is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PINS, SOLVER_SCRIPT_PATH, MEMORY_NOTE, STATUS_TEXT, ERROR_CODES,
  buildSandboxRequest, classifyRunnerResult, describeStatus, versionProblem, checkVenv, solveOnce,
  createSolverBudget, createSolveLock, auditedSolve, solverPaths, readBasePrefix, buildScriptRequest, buildSmtPayload,
} from '../src/solver/run.mjs';
import { canonicalJson } from '../src/solver/qsolve.mjs';

const GOOD = { python: '3.13.2', ortools: PINS.ortools, 'z3-solver': PINS['z3-solver'] };
const VERDICTS = ['infeasible', 'unsat', 'optimal', 'feasible', 'sat', 'unknown'];
const sha = (s) => createHash('sha256').update(s).digest('hex');

function runnerResult(stdout, extra = {}) {
  return {
    ok: true, exit_code: 0, signal: null, timed_out: false, duration_ms: 5, stdout, stderr: '',
    stdout_bytes: Buffer.byteLength(stdout), stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,
    files_changed: {}, sandbox: { platform: 'macos-sandbox-exec', landlock_abi: null, network_granted: false, memory_limit_enforced: false },
    error: null, ...extra,
  };
}

/** A fake runner: reads what the host wrote into the workdir and answers like the script would. */
function fakeRunner(makeOut, extra = {}) {
  const seen = [];
  const runner = async (request) => {
    const reqText = readFileSync(join(request.cwd, 'request.json'), 'utf8');
    const script = readFileSync(join(request.cwd, 'scarloop_solver.py'));
    seen.push({ request, reqText, script, cwd: request.cwd });
    const out = makeOut(JSON.parse(reqText));
    const stdout = typeof out === 'string' ? out : JSON.stringify({ request_sha256: sha(reqText), versions: GOOD, wall_s: 0.01, ...out });
    return runnerResult(stdout, extra);
  };
  return { runner, seen };
}

function deps(runner, more = {}) {
  const made = [];
  return {
    made,
    runner,
    mkWorkdir: async () => {
      const d = await mkdtemp(join(tmpdir(), 'solv-'));
      made.push(d);
      return d;
    },
    rmWorkdir: (d) => rm(d, { recursive: true, force: true }),
    pythonBin: '/venv/bin/python',
    venvDir: '/venv',
    basePrefix: '/py',
    ...more,
  };
}

const GROUND = { schema: 'qsolve-ground/1', vars: [{ i: 0, family: 'works', args: ['ravi', 'mon'], lo: 0, hi: 1 }], constraints: [], objective: null };

// ------------------------------------------------------------------ S5 (pure)

test('S5 buildSandboxRequest is exactly the pinned request: no network, no write grant, only the named reads', () => {
  const req = buildSandboxRequest({ pythonBin: '/v/bin/python', venvDir: '/v', basePrefix: '/py', workdir: '/w', limitS: 20, workers: 2 });
  assert.deepEqual(req, {
    command: ['/v/bin/python', '-I', 'scarloop_solver.py'],
    cwd: '/w',
    allow_read: ['/w', '/v', '/py'],
    allow_write: [],
    network: false,
    env: { PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: '2' },
    limits: { wall_ms: 22000, cpu_s: 44, stdout_bytes: 1048576 },
  });
  assert.equal(req.network, false);
  const one = buildSandboxRequest({ pythonBin: 'p', venvDir: 'v', basePrefix: 'b', workdir: 'w', limitS: 1.5, workers: 1 });
  assert.deepEqual(one.limits, { wall_ms: 3500, cpu_s: 4, stdout_bytes: 1048576 });
  assert.equal('memory_bytes' in one.limits, false, 'no memory_bytes: macOS does not enforce it');
});

test('buildSandboxRequest with a fractional limit gives whole-number limits (wall_ms, cpu_s are integers >= the limit plus 2 s)', () => {
  // Found live: answer.mjs passes the time LEFT (19.144 s); wall_ms came out as 21144.000000000004 and the Rust runner
  // refused it ("invalid type: floating point, expected u64").
  for (const limitS of [19.144, 0.3, 20]) {
    for (const workers of [1, 2]) {
      const req = buildSandboxRequest({ pythonBin: 'p', venvDir: 'v', basePrefix: 'b', workdir: 'w', limitS, workers });
      const { limits } = req;
      const at = `limitS ${limitS}, workers ${workers}: ${JSON.stringify(limits)}`;
      assert.deepEqual(Object.keys(limits), ['wall_ms', 'cpu_s', 'stdout_bytes'], at);
      for (const [k, v] of Object.entries(limits)) assert.ok(Number.isSafeInteger(v) && v > 0, `${k} is a whole number (${at})`);
      assert.ok(limits.wall_ms >= (limitS + 2) * 1000, `wall_ms covers the limit plus 2 s (${at})`);
      assert.ok(limits.wall_ms <= (limitS + 2) * 1000 + 1, `wall_ms rounds up by under 1 ms (${at})`);
      assert.ok(limits.cpu_s >= limitS + 2, `cpu_s covers the limit plus 2 s (${at})`);
      assert.ok(limits.cpu_s >= (limitS + 2) * workers, `cpu_s covers every worker (${at})`);
      assert.doesNotMatch(JSON.stringify(limits), /\d\.\d/, `the JSON the runner reads holds no float (${at})`);
    }
  }
  const frac = buildSandboxRequest({ pythonBin: 'p', venvDir: 'v', basePrefix: 'b', workdir: 'w', limitS: 0.3, workers: 1 });
  assert.deepEqual(frac.limits, { wall_ms: 2300, cpu_s: 3, stdout_bytes: 1048576 });
  const whole = buildSandboxRequest({ pythonBin: 'p', venvDir: 'v', basePrefix: 'b', workdir: 'w', limitS: 20, workers: 2 });
  assert.deepEqual(whole.limits, { wall_ms: 22000, cpu_s: 44, stdout_bytes: 1048576 });
});


test('S2 a timed-out run is error TIMED_OUT even when its stdout says infeasible', () => {
  const stdout = JSON.stringify({ ok: true, tool: 'solve', status: 'infeasible', objective: null, versions: GOOD });
  const r = classifyRunnerResult(runnerResult(stdout, { timed_out: true, exit_code: 0, signal: null }), 'solve');
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'TIMED_OUT');
  assert.equal('values' in r, false);
  const smt = classifyRunnerResult(runnerResult(JSON.stringify({ ok: true, tool: 'smt', status: 'unsat', core: ['c1'] }), { timed_out: true }), 'smt');
  assert.equal(smt.status, 'error');
  assert.equal(smt.code, 'TIMED_OUT');
  assert.equal('core' in smt, false);
});

test('S2 a timed-out run through solveOnce comes back as error, never a verdict', async () => {
  const { runner } = fakeRunner(() => ({ ok: true, tool: 'solve', status: 'infeasible', objective: null }), { timed_out: true, signal: 9, exit_code: null });
  const d = deps(runner);
  const r = await solveOnce({ tool: 'solve', payload: { ground: GROUND }, limitS: 1, workers: 1 }, d);
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'TIMED_OUT');
});

test('S2 every fault maps to error with a known code and never to a verdict', () => {
  const good = JSON.stringify({ ok: true, tool: 'solve', status: 'optimal', values: { 0: 1 }, objective: 1, versions: GOOD });
  const cases = [
    [null, 'RUNNER_ERROR'],
    [runnerResult(good, { ok: false, error: { code: 'spawn_failed', message: 'lost the child' } }), 'RUNNER_ERROR'],
    [runnerResult(good, { timed_out: true }), 'TIMED_OUT'],
    [runnerResult(good, { stdout_truncated: true }), 'STDOUT_TRUNCATED'],
    [runnerResult('not json'), 'BAD_OUTPUT'],
    [runnerResult('[1,2]'), 'BAD_OUTPUT'],
    [runnerResult(JSON.stringify({ ok: false, error: 'ValueError: boom' })), 'SCRIPT_ERROR'],
    [runnerResult(JSON.stringify({ ok: true, tool: 'smt', status: 'unsat', core: ['c1'] })), 'BAD_OUTPUT'],
    [runnerResult(JSON.stringify({ ok: true, tool: 'solve', status: 'best' })), 'BAD_OUTPUT'],
    [runnerResult(JSON.stringify({ ok: true, tool: 'solve', status: 'optimal', values: { 0: 0.5 }, objective: 1 })), 'BAD_OUTPUT'],
    [runnerResult(JSON.stringify({ ok: true, tool: 'solve', status: 'feasible', objective: 1 })), 'BAD_OUTPUT'],
  ];
  for (const [input, code] of cases) {
    const r = classifyRunnerResult(input, 'solve');
    assert.equal(r.status, 'error', `${code}: ${JSON.stringify(r)}`);
    assert.equal(r.code, code);
    assert.ok(ERROR_CODES.includes(r.code));
    assert.equal(VERDICTS.includes(r.status), false);
    assert.equal('values' in r, false);
  }
  const unsatNoCore = classifyRunnerResult(runnerResult(JSON.stringify({ ok: true, tool: 'smt', status: 'unsat', core: [] })), 'smt');
  assert.equal(unsatNoCore.status, 'error');
  assert.equal(unsatNoCore.code, 'BAD_OUTPUT');
});

test('S2 legal script results pass through with their own status', () => {
  const opt = classifyRunnerResult(runnerResult(JSON.stringify({ ok: true, tool: 'solve', status: 'optimal', values: { 0: 1, 1: 0 }, objective: 1, stats: { conflicts: 0, branches: 2 }, versions: GOOD })), 'solve');
  assert.equal(opt.status, 'optimal');
  assert.deepEqual(opt.values, { 0: 1, 1: 0 });
  assert.equal(opt.objective, 1);
  const inf = classifyRunnerResult(runnerResult(JSON.stringify({ ok: true, tool: 'solve', status: 'infeasible', objective: null })), 'solve');
  assert.equal(inf.status, 'infeasible');
  assert.equal('values' in inf, false);
  const mi = classifyRunnerResult(runnerResult(JSON.stringify({ ok: true, tool: 'solve', status: 'error', code: 'MODEL_INVALID' })), 'solve');
  assert.equal(mi.status, 'error');
  assert.equal(mi.code, 'MODEL_INVALID');
  const sat = classifyRunnerResult(runnerResult(JSON.stringify({ ok: true, tool: 'smt', status: 'sat', model: { x: 3, b: true } })), 'smt');
  assert.deepEqual([sat.status, sat.model], ['sat', { x: 3, b: true }]);
  const unsat = classifyRunnerResult(runnerResult(JSON.stringify({ ok: true, tool: 'smt', status: 'unsat', core: ['c1', 'c3'] })), 'smt');
  assert.deepEqual([unsat.status, unsat.core], ['unsat', ['c1', 'c3']]);
  const unk = classifyRunnerResult(runnerResult(JSON.stringify({ ok: true, tool: 'smt', status: 'unknown', reason: 'timeout' })), 'smt');
  assert.deepEqual([unk.status, unk.reason], ['unknown', 'timeout']);
});


test('S22 an RLIMIT_CPU kill is error CPU_KILLED even when stdout holds a plan', () => {
  const stdout = JSON.stringify({ ok: true, tool: 'solve', status: 'feasible', values: { 0: 1 }, objective: 1, versions: GOOD });
  const r = classifyRunnerResult(runnerResult(stdout, { exit_code: null, signal: 24 }), 'solve');
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'CPU_KILLED');
  assert.equal('values' in r, false);
});

test('S22 every non-zero exit and every other signal is error', () => {
  const stdout = JSON.stringify({ ok: true, tool: 'solve', status: 'optimal', values: { 0: 1 }, objective: 1, versions: GOOD });
  const exit1 = classifyRunnerResult(runnerResult(stdout, { exit_code: 1 }), 'solve');
  assert.deepEqual([exit1.status, exit1.code, 'values' in exit1], ['error', 'EXIT_NONZERO', false]);
  const kill9 = classifyRunnerResult(runnerResult(stdout, { exit_code: null, signal: 9 }), 'solve');
  assert.deepEqual([kill9.status, kill9.code, 'values' in kill9], ['error', 'SIGNAL', false]);
  const smt = classifyRunnerResult(runnerResult(JSON.stringify({ ok: true, tool: 'smt', status: 'sat', model: { x: 1 } }), { exit_code: 137 }), 'smt');
  assert.deepEqual([smt.status, smt.code, 'model' in smt], ['error', 'EXIT_NONZERO', false]);
});


test('S11 feasible is never described as best or optimal; every status has its sentence', () => {
  const feasible = describeStatus('feasible', 'solve');
  assert.equal(feasible, STATUS_TEXT.solve.feasible);
  assert.doesNotMatch(feasible, /best|optimal/i);
  assert.match(feasible, /keeps every rule/);
  assert.equal(describeStatus('feasible'), feasible, 'solve is the default tool');
  for (const s of ['optimal', 'feasible', 'infeasible', 'unknown', 'error']) {
    assert.equal(describeStatus(s, 'solve'), STATUS_TEXT.solve[s], s);
    assert.ok(describeStatus(s, 'solve').length > 20, s);
  }
  for (const s of ['sat', 'unsat', 'unknown', 'error']) {
    assert.equal(describeStatus(s, 'smt'), STATUS_TEXT.smt[s], s);
    assert.ok(describeStatus(s, 'smt').length > 20, s);
  }
  assert.equal(new Set(Object.values(STATUS_TEXT.solve)).size, 5, 'the five solve sentences differ');
  assert.equal(new Set(Object.values(STATUS_TEXT.smt)).size, 4, 'the four smt sentences differ');
  assert.doesNotMatch(describeStatus('unknown', 'solve'), /no plan exists|infeasible/i);
  assert.doesNotMatch(describeStatus('error', 'solve'), /proved/i);
  assert.match(describeStatus('nonsense', 'solve'), /does not know/);
});


test('S10 checkVenv refuses versions that differ from the pins and names the piece', async () => {
  const run = async (versions) => {
    const { runner } = fakeRunner(() => ({ ok: true, tool: 'versions', versions }));
    const d = deps(runner);
    return checkVenv({ venvDir: '/venv', basePrefix: '/py', runner, mkWorkdir: d.mkWorkdir, rmWorkdir: d.rmWorkdir });
  };
  const ok = await run(GOOD);
  assert.deepEqual(ok, { ok: true, versions: GOOD });

  const badOrtools = await run({ ...GOOD, ortools: '9.15.1' });
  assert.equal(badOrtools.ok, false);
  assert.equal(badOrtools.why, `ortools 9.15.1 found, ${PINS.ortools} pinned`);
  const badZ3 = await run({ ...GOOD, 'z3-solver': '4.16.0' });
  assert.equal(badZ3.ok, false);
  assert.match(badZ3.why, /^z3-solver 4\.16\.0 found/);
  const noZ3 = await run({ python: '3.13.2', ortools: PINS.ortools, 'z3-solver': null });
  assert.equal(noZ3.ok, false);
  assert.match(noZ3.why, /z3-solver is not installed/);
  const oldPy = await run({ ...GOOD, python: '3.9.18' });
  assert.equal(oldPy.ok, false);
  assert.match(oldPy.why, /Python 3\.9\.18 found, 3\.10 or newer needed/);
  assert.equal(versionProblem(GOOD), null);
  assert.equal(versionProblem({ ...GOOD, python: '3.10.0' }), null);
});

test('S10 a solve whose result reports other versions is error VERSION_MISMATCH with no plan', async () => {
  const { runner } = fakeRunner(() => ({ ok: true, tool: 'solve', status: 'optimal', values: { 0: 1 }, objective: 1, versions: { ...GOOD, ortools: '9.14.6206' } }));
  const r = await solveOnce({ tool: 'solve', payload: { ground: GROUND }, limitS: 1, workers: 1 }, deps(runner));
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'VERSION_MISMATCH');
  assert.match(r.message, /ortools 9\.14\.6206 found/);
  assert.equal('values' in r, false);
  assert.equal('objective' in r, false);
});

test('checkVenv reports a runner that cannot run as not ok', async () => {
  const d = deps(async () => { throw new Error('no runner'); });
  const r = await checkVenv({ venvDir: '/venv', basePrefix: '/py', runner: d.runner, mkWorkdir: d.mkWorkdir, rmWorkdir: d.rmWorkdir });
  assert.equal(r.ok, false);
  assert.match(r.why, /no runner/);
});

// ------------------------------------------------------------------ solveOnce

test('solveOnce writes the canonical request and the shipped script, digests them, and always removes the workdir', async () => {
  const { runner, seen } = fakeRunner(() => ({ ok: true, tool: 'solve', status: 'optimal', values: { 0: 1 }, objective: null, stats: { conflicts: 0, branches: 0 } }));
  const d = deps(runner);
  const r = await solveOnce({ tool: 'solve', payload: { ground: GROUND }, limitS: 3, workers: 2 }, d);
  assert.equal(r.status, 'optimal');
  assert.deepEqual(r.values, { 0: 1 });
  assert.equal(r.memoryNote, MEMORY_NOTE);
  assert.equal(r.limitS, 3);
  const expectedText = canonicalJson({ ground: GROUND, tool: 'solve', limit_s: 3, workers: 2 });
  assert.equal(seen[0].reqText, expectedText);
  assert.equal(r.digests.request, sha(expectedText));
  const shipped = readFileSync(SOLVER_SCRIPT_PATH);
  assert.ok(seen[0].script.equals(shipped));
  assert.equal(r.digests.script, sha(shipped));
  assert.equal(typeof r.digests.result, 'string');
  assert.deepEqual(seen[0].request, buildSandboxRequest({ pythonBin: '/venv/bin/python', venvDir: '/venv', basePrefix: '/py', workdir: seen[0].cwd, limitS: 3, workers: 2 }));
  assert.equal(existsSync(d.made[0]), false, 'workdir removed');
});

test('solveOnce: a runner that rejects is RUNNER_ERROR and the workdir is still removed', async () => {
  const d = deps(async () => { throw new Error('sandbox runner did not answer'); });
  const r = await solveOnce({ tool: 'smt', payload: { decls: [], prelude: [], conditions: [] }, limitS: 1, workers: 1 }, d);
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'RUNNER_ERROR');
  assert.equal(existsSync(d.made[0]), false);
});

test('solveOnce refuses an answer to a different request (digest mismatch) and bad requests', async () => {
  const { runner } = fakeRunner(() => ({ ok: true, tool: 'solve', status: 'infeasible', objective: null, request_sha256: 'f'.repeat(64) }));
  const r = await solveOnce({ tool: 'solve', payload: { ground: GROUND }, limitS: 1, workers: 1 }, deps(runner));
  assert.deepEqual([r.status, r.code], ['error', 'BAD_OUTPUT']);
  const three = await solveOnce({ tool: 'solve', payload: {}, limitS: 1, workers: 3 }, deps(runner));
  assert.deepEqual([three.status, three.code], ['error', 'BAD_REQUEST']);
  const tool = await solveOnce({ tool: 'shell', payload: {}, limitS: 1, workers: 1 }, deps(runner));
  assert.deepEqual([tool.status, tool.code], ['error', 'BAD_REQUEST']);
});

test('buildScriptRequest: tool, limit and workers come from the host, not the payload', () => {
  assert.deepEqual(buildScriptRequest({ tool: 'solve', payload: { ground: 1, tool: 'smt', limit_s: 999, workers: 8 }, limitS: 5, workers: 1 }),
    { ground: 1, tool: 'solve', limit_s: 5, workers: 1 });
});

test('buildSmtPayload maps host symbols to decls and keeps the labels and printed text', () => {
  const env = { symbols: { x: { kind: 'int', lo: 0, hi: 9 }, b: { kind: 'bool' }, f: { kind: 'fun', params: ['int'], sort: 'int' } } };
  const p = buildSmtPayload({ items: [{ label: 'c1', printed: '(<= x 3)', ast: {} }], env, prelude: [{ name: 'f', params: [{ name: 'n', sort: 'Int' }], sort: 'Int', body: '(* 2 n)' }] });
  assert.deepEqual(p.decls, [{ name: 'x', sort: 'Int', lo: 0, hi: 9 }, { name: 'b', sort: 'Bool' }]);
  assert.deepEqual(p.conditions, [{ label: 'c1', printed: '(<= x 3)' }]);
  assert.equal(p.prelude.length, 1);
});


test('S13 the 21st solver call is refused and names what is left', () => {
  const b = createSolverBudget({ maxCalls: 20, maxSeconds: 120, defaultLimitS: 20, maxLimitS: 60 });
  for (let i = 0; i < 20; i++) {
    const r = b.reserve(1);
    assert.equal(r.ok, true, `call ${i + 1}`);
    b.settle(r.reservation, 0.5);
  }
  const r21 = b.reserve(1);
  assert.equal(r21.ok, false);
  assert.equal(r21.code, 'BUDGET_CALLS');
  assert.match(r21.message, /0 solver call\(s\)/);
  assert.equal('reservation' in r21, false);
  assert.equal(b.remaining().calls, 0);
});

test('S13 solver-seconds run out; unused seconds come back on settle; limits above 60 are refused; defaults', () => {
  const b = createSolverBudget();
  const d = b.reserve();
  assert.deepEqual([d.ok, d.limitS], [true, 20], 'default limit 20 s');
  b.settle(d, 20);
  const a = b.reserve(60);
  const c = b.reserve(40);
  assert.equal(a.ok && c.ok, true);
  assert.deepEqual(b.remaining(), { calls: 17, seconds: 0 });
  const over = b.reserve(1);
  assert.equal(over.ok, false);
  assert.equal(over.code, 'BUDGET_SECONDS');
  assert.match(over.message, /0 solver-second\(s\)/);
  b.settle(a.reservation, 10);
  assert.equal(b.remaining().seconds, 50);
  b.settle(a.reservation, 0);
  assert.equal(b.remaining().seconds, 50, 'settling twice returns nothing more');
  assert.equal(b.reserve(50).ok, true);
  const big = b.reserve(61);
  assert.equal(big.ok, false);
  assert.equal(big.code, 'LIMIT_TOO_BIG');
  assert.equal(b.reserve(0).ok, false);
});


function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('S21 a second solve started while one runs waits until the first settles', async () => {
  const lock = createSolveLock();
  const log = [];
  const gateA = deferred();
  const a = lock.run(async () => { log.push('a:start'); await gateA.promise; log.push('a:end'); return 'A'; });
  const b = lock.run(async () => { log.push('b:start'); log.push('b:end'); return 'B'; });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(log, ['a:start'], 'b must not start while a runs');
  gateA.resolve();
  assert.deepEqual(await Promise.all([a, b]), ['A', 'B']);
  assert.deepEqual(log, ['a:start', 'a:end', 'b:start', 'b:end']);
});

test('S21 a first run that throws still makes the second wait, then lets it run', async () => {
  const lock = createSolveLock();
  const log = [];
  const gateA = deferred();
  const a = lock.run(async () => { log.push('a:start'); await gateA.promise; log.push('a:throw'); throw new Error('boom'); });
  const b = lock.run(async () => { log.push('b:start'); return 'B'; });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(log, ['a:start']);
  gateA.resolve();
  await assert.rejects(a, /boom/);
  assert.equal(await b, 'B');
  assert.deepEqual(log, ['a:start', 'a:throw', 'b:start']);
});


function spyBudget(log, inner = createSolverBudget()) {
  return {
    reserve: (l) => { log.push('reserve'); return inner.reserve(l); },
    settle: (r, u) => { log.push('settle'); inner.settle(r, u); },
    remaining: () => inner.remaining(),
  };
}

const SOLVED = { status: 'optimal', values: { 0: 1 }, objective: 1, digests: { request: 'r'.repeat(64), result: 's'.repeat(64), script: 't'.repeat(64) }, usedSeconds: 2 };

test('S23 order is reserve, run, then ONE writeStep with intent and outcome together, then settle', async () => {
  const log = [];
  const steps = [];
  const lockInner = createSolveLock();
  const lock = { run: (fn) => { log.push('run'); return lockInner.run(fn); } };
  const r = await auditedSolve({
    budget: spyBudget(log),
    lock,
    solve: async (limitS) => { log.push(`solve:${limitS}`); return SOLVED; },
    writeStep: async (step) => { log.push('writeStep'); steps.push(step); },
    limitS: 5,
  });
  assert.deepEqual(log, ['reserve', 'run', 'solve:5', 'writeStep', 'settle']);
  assert.equal(steps.length, 1);
  assert.deepEqual(steps[0].intent, { tool: 'solve', limitS: 5, request: SOLVED.digests.request, script: SOLVED.digests.script });
  assert.deepEqual(steps[0].outcome, { status: 'optimal', code: null, digests: SOLVED.digests });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'optimal');
});

test('S23 a failing writeStep withholds the answer entirely (no status, no values) and still settles the budget', async () => {
  const log = [];
  const inner = createSolverBudget();
  const r = await auditedSolve({
    budget: spyBudget(log, inner),
    lock: createSolveLock(),
    solve: async () => SOLVED,
    writeStep: async () => { throw new Error('queue closed'); },
    limitS: 10,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'AUDIT_FAILED');
  assert.match(r.message, /queue closed/);
  assert.deepEqual(Object.keys(r).sort(), ['code', 'message', 'ok']);
  assert.equal('status' in r, false);
  assert.equal('values' in r, false);
  assert.deepEqual(log, ['reserve', 'settle']);
  assert.deepEqual(inner.remaining(), { calls: 19, seconds: 118 });
});

test('S23 a refused budget runs nothing and writes nothing', async () => {
  let solved = 0;
  let written = 0;
  const budget = createSolverBudget({ maxCalls: 0 });
  const r = await auditedSolve({ budget, lock: createSolveLock(), solve: async () => { solved++; return SOLVED; }, writeStep: async () => { written++; }, limitS: 5 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BUDGET_CALLS');
  assert.equal(solved, 0);
  assert.equal(written, 0);
});

test('B1 a refused gate runs before the budget: nothing reserved, run or written', async () => {
  const log = [];
  const r = await auditedSolve({
    gate: async () => { log.push('gate'); return { ok: false, code: 'DENIED', message: 'no' }; },
    budget: spyBudget(log),
    lock: createSolveLock(),
    solve: async () => { log.push('solve'); return SOLVED; },
    writeStep: async () => { log.push('writeStep'); },
    limitS: 5,
  });
  assert.deepEqual(r, { ok: false, code: 'DENIED', message: 'no' });
  assert.deepEqual(log, ['gate']);
});

test('auditedSolve: a solve that throws is recorded as an error outcome, never an answer', async () => {
  const steps = [];
  const r = await auditedSolve({ budget: createSolverBudget(), lock: createSolveLock(), solve: async () => { throw new Error('crash'); }, writeStep: async (s) => { steps.push(s); }, limitS: 5 });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'error');
  assert.equal(r.code, 'RUNNER_ERROR');
  assert.equal(steps[0].outcome.status, 'error');
});

// ------------------------------------------------------------------ paths

test('solverPaths and readBasePrefix (recorded file first, else one computed answer)', () => {
  assert.deepEqual(solverPaths('/h/solvers'), { venvDir: '/h/solvers/venv', pythonBin: '/h/solvers/venv/bin/python', requirementsLock: '/h/solvers/requirements.lock' });
  let spawned = 0;
  const spawn = () => { spawned++; return { status: 0, stdout: '/Library/Frameworks/Python.framework/Versions/3.13\n' }; };
  const rec = readBasePrefix({ solversHome: '/h/solvers', pythonBin: '/p', exists: () => true, readText: () => '/opt/py\n', spawn });
  assert.deepEqual(rec, { ok: true, basePrefix: '/opt/py', source: 'recorded' });
  assert.equal(spawned, 0);
  const comp = readBasePrefix({ solversHome: '/h/solvers', pythonBin: '/p', exists: () => false, spawn });
  assert.deepEqual(comp, { ok: true, basePrefix: '/Library/Frameworks/Python.framework/Versions/3.13', source: 'computed' });
  assert.equal(spawned, 1);
  assert.equal(readBasePrefix({ solversHome: '/h', pythonBin: '/p', exists: () => true, readText: () => 'relative' }).ok, false);
  assert.equal(readBasePrefix({ solversHome: '/h', pythonBin: '/p', exists: () => false, spawn: () => ({ status: 1, stdout: '' }) }).ok, false);
});
