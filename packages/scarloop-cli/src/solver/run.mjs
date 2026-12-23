// solver tools, slice: the host side of one solve. Implements design D2 (normalised statuses; error/unknown never
// shown as infeasible/unsat/optimal), D9 (the sandbox request, versions, budget per job, one solve at a time, the
// intent+outcome audit step after the solve) and binding rows B1 (gate and budget BEFORE the solve, one audit step
// AFTER it, no answer when the audit step fails) and B5 (version guard over both engines). Guards:
//
// This is the ONLY solver module that imports node:fs: it writes request.json and copies the shipped script into a
// fresh per-call working folder. Everything that runs a process is injected (`runner`, `mkWorkdir`, `rmWorkdir`), so
// tests need no sandbox and no venv. The single exception is readBasePrefix's one-off spawnSync (see there).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from './qsolve.mjs';

export const PINS = Object.freeze({ ortools: '9.15.6755', 'z3-solver': '5.4.1.0', pythonMin: Object.freeze([3, 10]) });

/** Where solvers live under a Scarloop home folder. */
export function solversHomeFor(scarloopHome) {
  return join(scarloopHome, 'solvers');
}
/** `<scarloopHome>/solvers` for the default home `~/.scarloop` (computed once at load; no function below reads the home). */
export const SOLVER_HOME_DEFAULT = solversHomeFor(join(homedir(), '.scarloop'));

/** The shipped script (checksummed into every result's digests). */
export const SOLVER_SCRIPT_PATH = fileURLToPath(new URL('./scarloop_solver.py', import.meta.url));
export const SCRIPT_NAME = 'scarloop_solver.py';

export const MEMORY_NOTE = 'macOS does not enforce the memory cap; sizes and Z3 max_memory are the guard';
export const STDOUT_CAP = 1048576;
const MAX_WORKERS = 2;
const SIGXCPU = 24; // macOS and Linux: the RLIMIT_CPU soft limit's signal

export const ERROR_CODES = Object.freeze([
  'TIMED_OUT', 'CPU_KILLED', 'EXIT_NONZERO', 'SIGNAL', 'STDOUT_TRUNCATED', 'BAD_OUTPUT', 'SCRIPT_ERROR', 'RUNNER_ERROR',
]);
export const SOLVE_STATUSES = Object.freeze(['optimal', 'feasible', 'infeasible', 'unknown', 'error']);
export const SMT_STATUSES = Object.freeze(['sat', 'unsat', 'unknown', 'error']);
// clash answers with the solve statuses; smt_shrink has no status of its own (it returns core + minimal; the host
// marks a usable answer 'ok').
const LEGAL = { solve: new Set(SOLVE_STATUSES), clash: new Set(SOLVE_STATUSES), smt: new Set(SMT_STATUSES) };
/** The tools solveOnce runs (versions is checkVenv's alone). */
export const SOLVER_TOOLS = Object.freeze(['solve', 'smt', 'clash', 'smt_shrink']);
const CORE_LABEL = /^c[0-9]+$/;

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}
function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function messageOf(err) {
  return String(err && typeof err === 'object' && 'message' in err ? err.message : err).slice(0, 300);
}

// ---------------------------------------------------------------- paths

/** The pieces of a solvers home. */
export function solverPaths(solversHome) {
  const venvDir = join(solversHome, 'venv');
  return { venvDir, pythonBin: join(venvDir, 'bin', 'python'), requirementsLock: join(solversHome, 'requirements.lock') };
}

/**
 * The Python install's `sys.base_prefix` (the venv's python is a link into it, so the sandbox must be allowed to read
 * it). records it at install time in `<solversHome>/base_prefix.txt`; when that file is missing it is computed with
 * ONE `spawnSync(pythonBin, ['-c', 'import sys;print(sys.base_prefix)'])`. That is the only process the solver code
 * starts outside the sandbox runner, and it happens at availability-check time, never per solve. Returns `{ ok: true,
 * basePrefix, source: 'recorded'|'computed' }` or `{ ok: false, why }`.
 */
export function readBasePrefix({ solversHome, pythonBin, exists = existsSync, readText = (p) => readFileSync(p, 'utf8'), spawn = spawnSync }) {
  const recorded = join(solversHome, 'base_prefix.txt');
  let value;
  let source;
  if (exists(recorded)) {
    try {
      value = readText(recorded).trim();
    } catch (err) {
      return { ok: false, why: `could not read ${recorded}: ${messageOf(err)}` };
    }
    source = 'recorded';
  } else {
    const r = spawn(pythonBin, ['-I', '-c', 'import sys;print(sys.base_prefix)'], { encoding: 'utf8', timeout: 10_000, env: {} });
    if (!r || r.error || r.status !== 0) {
      return { ok: false, why: `could not ask ${pythonBin} for its install folder${r && r.error ? ` (${messageOf(r.error)})` : ''}` };
    }
    value = String(r.stdout).trim();
    source = 'computed';
  }
  if (!value || !isAbsolute(value) || value === '/' || value.includes('\n')) {
    return { ok: false, why: `the Python install folder "${String(value).slice(0, 200)}" is not a usable absolute path` };
  }
  return { ok: true, basePrefix: value, source };
}

// ---------------------------------------------------------------- the sandbox request (S5)

/**
 * The EXACT runner request for one solver run. Nothing else is granted.
 * Every limit is a whole number: the Rust runner reads them as u64 and refuses a float. `limitS` can be fractional
 * (answer.mjs passes the time left, e.g. 19.144), so each limit is rounded UP, never down below limit + 2 s.
 */
export function buildSandboxRequest({ pythonBin, venvDir, basePrefix, workdir, limitS, workers }) {
  const wallS = limitS + 2;
  return {
    command: [pythonBin, '-I', SCRIPT_NAME],
    cwd: workdir,
    allow_read: [workdir, venvDir, basePrefix],
    allow_write: [],
    network: false,
    env: { PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: '2' },
    limits: { wall_ms: Math.ceil(wallS * 1000), cpu_s: Math.ceil(wallS * workers), stdout_bytes: STDOUT_CAP /* a fixed whole number */ },
  };
}

// ---------------------------------------------------------------- versions (S10, B5)

function parseVersion(v) {
  if (typeof v !== 'string' || !/^\d+(\.\d+)*$/.test(v)) return null;
  return v.split('.').map(Number);
}

/** null when `versions` match the pins, else a plain sentence naming the piece. */
export function versionProblem(versions, pins = PINS) {
  if (!isObj(versions)) return 'the solver reported no versions';
  const py = parseVersion(versions.python);
  if (!py) return `Python version is missing or unreadable ("${String(versions.python).slice(0, 40)}")`;
  const [maj, min] = pins.pythonMin;
  if (py[0] < maj || (py[0] === maj && (py[1] ?? 0) < min)) return `Python ${versions.python} found, ${maj}.${min} or newer needed`;
  for (const name of ['ortools', 'z3-solver']) {
    const got = versions[name];
    if (typeof got !== 'string' || got.length === 0) return `${name} is not installed in the solver venv (${pins[name]} pinned)`;
    if (got !== pins[name]) return `${name} ${got.slice(0, 40)} found, ${pins[name]} pinned`;
  }
  return null;
}

// ---------------------------------------------------------------- statuses (S2, S22, S11)

const SOLVE_TEXT = {
  optimal: 'The solver found a plan that keeps every rule and proved no plan scores better.',
  infeasible: 'The solver proved that no plan keeps every rule.',
  unknown: 'The time limit was reached before any plan was found; this does not mean there is none.',
  error: 'The solver did not finish properly, so there is no answer; nothing here says whether a plan exists.',
};
const FEASIBLE_TEXT = 'A plan was found that keeps every rule, but the time limit stopped the search, so a plan that scores higher may exist.';
const SMT_TEXT = {
  sat: 'The conditions can all be true at once; here is one example.',
  unsat: 'The conditions can never all be true at once; the listed conditions clash.',
  unknown: 'The solver could not decide within its limits whether the conditions can all be true; this is not a "no".',
  error: 'The solver did not finish properly, so there is no answer either way.',
};
/** The per-status sentences, for later slices (the feasible sentence never says "best" or "optimal"). */
export const STATUS_TEXT = Object.freeze({ solve: Object.freeze({ ...SOLVE_TEXT, feasible: FEASIBLE_TEXT }), smt: Object.freeze({ ...SMT_TEXT }) });

/** One plain sentence for a status. `tool` is 'solve' (default) or 'smt'. */
export function describeStatus(status, tool = 'solve') {
  if (tool === 'solve' && status === 'feasible') return FEASIBLE_TEXT;
  const table = tool === 'smt' ? SMT_TEXT : SOLVE_TEXT;
  if (Object.hasOwn(table, status)) return table[status];
  return 'The solver returned a status Scarloop does not know, so there is no answer.';
}

function fault(code, message, extra = {}) {
  return { status: 'error', code, message, ...extra };
}

function isIntMap(v) {
  return isObj(v) && Object.values(v).every(Number.isSafeInteger);
}

/**
 * Map the sandbox runner's result (and the script's stdout inside it) to a normalised status for `tool`
 * ('solve' | 'smt' | 'clash' | 'smt_shrink' | 'versions'). Any fault is status 'error' with a code from ERROR_CODES; never a solver verdict.
 */
export function classifyRunnerResult(r, tool = 'solve') {
  if (!isObj(r)) return fault('RUNNER_ERROR', 'The sandbox runner gave no result.');
  if (r.error) return fault('RUNNER_ERROR', `The sandbox runner failed: ${messageOf(r.error.message ?? r.error.code ?? r.error)}`);
  if (r.timed_out === true) return fault('TIMED_OUT', 'The solver ran past its time limit and was stopped.');
  if (r.signal != null || r.exit_code !== 0) return fault(r.signal === SIGXCPU ? 'CPU_KILLED' : r.signal != null || r.exit_code == null ? 'SIGNAL' : 'EXIT_NONZERO', `The solver process ended abnormally (exit ${r.exit_code ?? 'none'}, signal ${r.signal ?? 'none'}).`);
  if (r.stdout_truncated === true) return fault('STDOUT_TRUNCATED', 'The solver printed more than the output cap, so its answer was cut off.');
  if (typeof r.stdout !== 'string') return fault('BAD_OUTPUT', 'The solver printed nothing readable.');
  let out;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    return fault('BAD_OUTPUT', 'The solver did not print valid JSON.');
  }
  if (!isObj(out)) return fault('BAD_OUTPUT', 'The solver printed JSON that is not an object.');
  const common = { versions: out.versions, wall_s: out.wall_s, request_sha256: out.request_sha256 };
  if (out.ok !== true) return fault('SCRIPT_ERROR', `The solver script failed: ${String(out.error ?? 'no reason given').slice(0, 300)}`, common);
  if (out.tool !== tool) return fault('BAD_OUTPUT', `The solver answered for "${String(out.tool).slice(0, 20)}", not "${tool}".`, common);
  if (tool === 'versions') return { status: 'ok', ...common };
  if (tool === 'smt_shrink') {
    if (!Array.isArray(out.core) || out.core.length === 0 || !out.core.every((l) => typeof l === 'string' && CORE_LABEL.test(l)) || typeof out.minimal !== 'boolean') {
      return fault('BAD_OUTPUT', 'The core shrink gave no usable list of conditions.', common);
    }
    return { status: 'ok', core: out.core.slice(), minimal: out.minimal, resolves: Number.isSafeInteger(out.resolves) ? out.resolves : null, ...common };
  }
  if (!LEGAL[tool] || !LEGAL[tool].has(out.status)) return fault('BAD_OUTPUT', `The solver returned a status "${String(out.status).slice(0, 20)}" that ${tool} does not have.`, common);

  if (out.status === 'error') {
    const code = out.code === 'MODEL_INVALID' ? 'MODEL_INVALID' : 'SCRIPT_ERROR';
    return fault(code, out.message ? String(out.message).slice(0, 300) : describeStatus('error', tool === 'smt' ? 'smt' : 'solve'), { ...common, stats: out.stats });
  }
  if (tool === 'clash') {
    const names = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 200);
    if (!names(out.names) || !names(out.always_on)) return fault('BAD_OUTPUT', 'The clash search gave no readable constraint names.', common);
    return { status: out.status, names: out.names.slice(), always_on: out.always_on.slice(), ...common };
  }
  if (tool === 'solve') {
    const stats = isObj(out.stats) ? out.stats : undefined;
    if (out.status === 'optimal' || out.status === 'feasible') {
      if (!isIntMap(out.values)) return fault('BAD_OUTPUT', 'The solver said it found a plan but gave no whole-number values.', common);
      if (!(out.objective === null || Number.isSafeInteger(out.objective))) return fault('BAD_OUTPUT', 'The solver gave an objective that is not a whole number.', common);
      return { status: out.status, values: out.values, objective: out.objective, stats, ...common };
    }
    return { status: out.status, objective: null, stats, ...common };
  }
  // smt
  if (out.status === 'sat') {
    if (!isObj(out.model) || !Object.values(out.model).every((v) => Number.isSafeInteger(v) || typeof v === 'boolean')) {
      return fault('BAD_OUTPUT', 'The solver said sat but gave no usable example.', common);
    }
    return { status: 'sat', model: out.model, ...common };
  }
  if (out.status === 'unsat') {
    if (!Array.isArray(out.core) || out.core.length === 0 || !out.core.every((l) => typeof l === 'string' && CORE_LABEL.test(l))) {
      return fault('BAD_OUTPUT', 'The solver said unsat but named no clashing conditions.', common);
    }
    return { status: 'unsat', core: out.core.slice(), ...common };
  }
  return { status: 'unknown', reason: typeof out.reason === 'string' ? out.reason.slice(0, 300) : '', ...common };
}

// ---------------------------------------------------------------- budget per job (S13)

/** Per-job solver budget: calls and solver-seconds. A reservation counts at once; unused seconds come back on settle. */
export function createSolverBudget({ maxCalls = 20, maxSeconds = 120, defaultLimitS = 20, maxLimitS = 60 } = {}) {
  let calls = 0;
  let seconds = 0; // reserved + used
  let nextId = 1;
  const open = new Map();
  const left = () => ({ calls: maxCalls - calls, seconds: Math.max(0, maxSeconds - seconds) });
  const leftText = () => {
    const l = left();
    return `${l.calls} solver call(s) and ${l.seconds} solver-second(s) are left for this job`;
  };
  return {
    reserve(limitS = defaultLimitS) {
      if (typeof limitS !== 'number' || !Number.isFinite(limitS) || limitS <= 0) {
        return { ok: false, code: 'LIMIT_TOO_BIG', message: `A time limit must be a number of seconds above 0 (at most ${maxLimitS}).` };
      }
      if (limitS > maxLimitS) return { ok: false, code: 'LIMIT_TOO_BIG', message: `A time limit of ${limitS} s is above the ${maxLimitS} s allowed per call; ${leftText()}.` };
      if (calls >= maxCalls) return { ok: false, code: 'BUDGET_CALLS', message: `This job has used all ${maxCalls} solver calls; ${leftText()}.` };
      if (seconds + limitS > maxSeconds) {
        return { ok: false, code: 'BUDGET_SECONDS', message: `A ${limitS} s solve does not fit: ${leftText()}.` };
      }
      calls += 1;
      seconds += limitS;
      const reservation = { id: nextId++, limitS };
      open.set(reservation.id, reservation);
      return { ok: true, limitS, reservation };
    },
    settle(reservation, usedSeconds) {
      if (!reservation || !open.has(reservation.id)) return;
      open.delete(reservation.id);
      const used = Number.isFinite(usedSeconds) ? Math.min(reservation.limitS, Math.max(0, usedSeconds)) : reservation.limitS;
      seconds -= reservation.limitS - used;
    },
    remaining: left,
  };
}

// ---------------------------------------------------------------- one solve at a time (S21)

/** Strictly one run at a time, first in first out; a run that throws still lets the next one start. */
export function createSolveLock() {
  let tail = Promise.resolve();
  return {
    run(fn) {
      const p = tail.then(() => fn());
      tail = p.then(() => undefined, () => undefined);
      return p;
    },
  };
}

// ---------------------------------------------------------------- one sandboxed run

/** The request.json object the script reads; tool, limit and workers come from the host, never the payload. */
export function buildScriptRequest({ tool, payload, limitS, workers }) {
  return { ...(isObj(payload) ? payload : {}), tool, limit_s: limitS, workers };
}

/** The smt payload from smt.mjs's validated items and env: decls from int/bool symbols, the host's prelude bodies. */
export function buildSmtPayload({ items, env, prelude = [] }) {
  const decls = [];
  for (const [name, spec] of Object.entries(env.symbols)) {
    if (spec.kind === 'int') decls.push({ name, sort: 'Int', ...(spec.lo !== undefined ? { lo: spec.lo } : {}), ...(spec.hi !== undefined ? { hi: spec.hi } : {}) });
    else if (spec.kind === 'bool') decls.push({ name, sort: 'Bool' });
  }
  return { decls, prelude, conditions: items.map((it) => ({ label: it.label, printed: it.printed })) };
}

async function runScript(scriptReq, tool, deps) {
  const now = deps.now ?? (() => Date.now());
  const digests = { request: null, result: null, script: null };
  const limitS = scriptReq.limit_s ?? 5;
  const workers = scriptReq.workers ?? 1;
  let workdir = null;
  const started = now();
  try {
    workdir = await deps.mkWorkdir();
    const requestText = canonicalJson(scriptReq);
    digests.request = sha256(Buffer.from(requestText, 'utf8'));
    const script = await (deps.readScript ? deps.readScript() : readFile(SOLVER_SCRIPT_PATH));
    digests.script = sha256(script);
    await writeFile(join(workdir, 'request.json'), requestText, { flag: 'wx' });
    await writeFile(join(workdir, SCRIPT_NAME), script, { flag: 'wx' });
    const request = buildSandboxRequest({ pythonBin: deps.pythonBin, venvDir: deps.venvDir, basePrefix: deps.basePrefix, workdir, limitS, workers });
    let raw;
    try {
      // deps.signal (optional) reaches the runner, so a closed job's run is killed; a signal already aborted starts no
      // run at all (a later sub-run of the answer chain then ends at once instead of holding the lock).
      if (deps.signal?.aborted) throw new Error('aborted');
      raw = await (deps.signal ? deps.runner(request, { signal: deps.signal }) : deps.runner(request));
    } catch (err) {
      return { result: fault('RUNNER_ERROR', `The sandbox runner failed: ${messageOf(err)}`), digests, usedSeconds: (now() - started) / 1000 };
    }
    if (isObj(raw) && typeof raw.stdout === 'string') digests.result = sha256(Buffer.from(raw.stdout, 'utf8'));
    let result = classifyRunnerResult(raw, tool);
    if (result.status !== 'error' && result.request_sha256 !== digests.request) {
      result = fault('BAD_OUTPUT', 'The solver answered a request other than the one Scarloop wrote.');
    }
    return { result, digests, usedSeconds: (now() - started) / 1000 };
  } catch (err) {
    return { result: fault('RUNNER_ERROR', `The solver could not be started: ${messageOf(err)}`), digests, usedSeconds: (now() - started) / 1000 };
  } finally {
    if (workdir !== null) {
      try { await deps.rmWorkdir(workdir); } catch { /* a leftover temp folder is not an answer fault */ }
    }
  }
}

/**
 * Run one solver call in the sandbox. Never throws for solver faults: they come back as status 'error'.
 * req = { tool: 'solve'|'smt'|'clash'|'smt_shrink', payload, limitS, workers }. clash answers with the solve statuses
 * plus names/always_on; smt_shrink answers status 'ok' with core/minimal/resolves.
 * deps = { runner(request, {signal}?) -> Promise<runnerResult>, mkWorkdir() -> Promise<dir>, rmWorkdir(dir), pythonBin, venvDir, basePrefix, now?, readScript?, signal? }.
 */
export async function solveOnce(req, deps) {
  const r = isObj(req) ? req : {};
  const tool = r.tool;
  const limitS = r.limitS;
  const workers = r.workers === undefined ? 1 : r.workers;
  const base = { memoryNote: MEMORY_NOTE, limitS };
  // BAD_REQUEST and VERSION_MISMATCH are host-side codes beside ERROR_CODES (which are the runner/script faults).
  if (!SOLVER_TOOLS.includes(tool)) return { ...fault('BAD_REQUEST', 'The tool must be solve, smt, clash or smt_shrink.'), ...base, digests: { request: null, result: null, script: null } };
  if (!Number.isFinite(limitS) || limitS <= 0 || limitS > 598) return { ...fault('BAD_REQUEST', 'The time limit must be above 0 and at most 598 seconds.'), ...base, digests: { request: null, result: null, script: null } };
  if (workers !== 1 && workers !== MAX_WORKERS) return { ...fault('BAD_REQUEST', `workers must be 1 or ${MAX_WORKERS}.`), ...base, digests: { request: null, result: null, script: null } };
  const scriptReq = buildScriptRequest({ tool, payload: r.payload, limitS, workers });
  const { result, digests, usedSeconds } = await runScript(scriptReq, tool, deps);
  let final = result;
  if (final.status !== 'error') {
    const why = versionProblem(final.versions);
    if (why) final = fault('VERSION_MISMATCH', `The solver's versions differ from the pins: ${why}.`, { versions: final.versions });
  }
  return { ...final, digests, usedSeconds, ...base };
}

/**
 * Availability check: run the script's `versions` request in the sandbox and compare to PINS.
 * Returns `{ ok: true, versions }` or `{ ok: false, why }`.
 */
export async function checkVenv({ venvDir, basePrefix, runner, mkWorkdir, rmWorkdir = async () => {}, pythonBin = join(venvDir, 'bin', 'python'), readScript }) {
  const { result } = await runScript({ tool: 'versions' }, 'versions', { runner, mkWorkdir, rmWorkdir, pythonBin, venvDir, basePrefix, readScript });
  if (result.status !== 'ok') return { ok: false, why: `the solver did not run: ${result.message}` };
  const why = versionProblem(result.versions);
  if (why) return { ok: false, why, versions: result.versions };
  return { ok: true, versions: result.versions };
}

// ---------------------------------------------------------------- gate, budget, solve, then one audit step (S23, B1)

/**
 * The order is fixed: (gate) -> budget.reserve -> lock.run(solve) -> ONE writeStep({intent, outcome}) -> settle.
 * `solve(limitS)` resolves with a solveOnce result. A writeStep that fails withholds the answer entirely.
 * `gate` is optional: an async function returning { ok: true } or a refusal; it runs before the budget.
 */
export async function auditedSolve({ budget, lock, solve, writeStep, limitS, gate, tool = 'solve' }) {
  if (gate) {
    const g = await gate();
    if (!g || g.ok !== true) return g && g.ok === false ? g : { ok: false, code: 'GATE_REFUSED', message: 'The solve was not allowed.' };
  }
  const r = budget.reserve(limitS);
  if (!r.ok) return r;
  let used = r.limitS;
  try {
    let result;
    try {
      result = await lock.run(() => solve(r.limitS));
    } catch (err) {
      result = { ...fault('RUNNER_ERROR', `The solve failed: ${messageOf(err)}`), digests: { request: null, result: null, script: null } };
    }
    if (result && Number.isFinite(result.usedSeconds)) used = result.usedSeconds;
    const digests = (result && result.digests) || { request: null, result: null, script: null };
    try {
      await writeStep({
        intent: { tool, limitS: r.limitS, request: digests.request, script: digests.script },
        outcome: { status: result.status, code: result.code ?? null, digests },
      });
    } catch (err) {
      return { ok: false, code: 'AUDIT_FAILED', message: `The solve's audit step could not be written, so its answer is withheld: ${messageOf(err)}` };
    }
    return { ok: true, ...result };
  } finally {
    budget.settle(r.reservation, used);
  }
}
