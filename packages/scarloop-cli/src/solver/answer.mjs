// solver tools: the answer the person sees, built only from answers code has re-checked. Implements design (a plan is
// shown only when checkAssignment re-checks it exactly: verdict 'checked'), D7.2 (an infeasible solve names a clash
// set only when that set, solved ALONE with the always-on constraints, is itself infeasible: guard S17) and D7.3 (an
// unsat core is shown only when the core ALONE is unsat: guard S9; a shrunk core replaces it only after its own alone
// re-solve is unsat).
//
// Every run goes through run.mjs's solveOnce, so this module starts no process and touches no file. `deps` is the
// same object solveOnce takes: { runner, mkWorkdir, rmWorkdir, pythonBin, venvDir, basePrefix, now?, readScript? }.
// Faults never become verdicts: anything that cannot be re-checked comes back as status 'error' with no plan, no
// values and no model in it.
import { buildSmtPayload, describeStatus, solveOnce } from './run.mjs';
import * as check from './check.mjs';
import { validateConditions } from './smt.mjs';

/** Row kinds the clash tool can never switch off; a constraint holding one is always on (as in scarloop_solver.py). */
const ALWAYS_ON_KINDS = new Set(['all_different', 'no_overlap', 'cumulative']);
const MAX_SHRINK_RESOLVES = 20;
const NO_CLASH = Object.freeze({ none: 'no clash set found' });

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function messageOf(err) {
  return String(err && typeof err === 'object' && 'message' in err ? err.message : err).slice(0, 300);
}
function isAlwaysOn(c) {
  return isObj(c) && Array.isArray(c.rows) && c.rows.some((row) => isObj(row) && ALWAYS_ON_KINDS.has(row.t));
}
/** Seconds a run took; a run that reports nothing usable counts as having used all it was given. */
function usedOf(result, given) {
  return result && Number.isFinite(result.usedSeconds) ? Math.max(0, result.usedSeconds) : given;
}
/** The error fields of a run that did not answer (status, code, message), with nothing else from it. */
function passFault(result) {
  return { status: 'error', code: result.code ?? 'SCRIPT_ERROR', message: result.message ?? describeStatus('error') };
}

/**
 * The ground model keeping only the constraints named in `names` plus every always-on constraint (one holding an
 * all_different / no_overlap / cumulative row). Variables are unchanged; the objective is dropped. Pure.
 */
export function reduceGround(ground, names) {
  const keep = new Set(Array.isArray(names) ? names.filter((n) => typeof n === 'string') : []);
  const constraints = Array.isArray(ground && ground.constraints) ? ground.constraints : [];
  return {
    ...ground,
    constraints: constraints.filter((c) => (isObj(c) && keep.has(c.name)) || isAlwaysOn(c)),
    objective: null,
  };
}

// ---------------------------------------------------------------- scarloop_solve (D7.1, D7.2)

/**
 * Solve, then re-check. Returns
 * { tool:'solve', status, plan?:{values, objective}, check?, violations?, clash?, versions, digests, limitS, text }.
 * `digests` holds one entry per run: solve, and on infeasible also clash and alone.
 */
export async function solveAndCheck({ ground, limitS, workers = 1 }, deps) {
  const digests = {};
  const first = await solveOnce({ tool: 'solve', payload: { ground }, limitS, workers }, deps);
  digests.solve = first.digests ?? null;
  const base = { tool: 'solve', versions: first.versions ?? null, digests, limitS };

  if (first.status === 'optimal' || first.status === 'feasible') {
    const verdict = check.checkAssignment(ground, first.values, first.objective);
    if (verdict.verdict === 'checked') {
      return {
        ...base,
        status: first.status,
        plan: { values: first.values, objective: first.objective },
        check: { verdict: 'checked', objective: verdict.objective },
        text: describeStatus(first.status, 'solve'),
      };
    }
    // Violated or unchecked: the answer is withheld. Violation details quote values, so only names and rows are kept.
    const violations = verdict.verdict === 'violated' ? verdict.violations.map((v) => ({ constraint: v.constraint, row: v.row })) : [];
    return {
      ...base,
      status: 'error',
      code: 'ANSWER_NOT_CHECKED',
      message: verdict.verdict === 'violated'
        ? 'The solver gave a plan, but checking it found broken rules, so no plan is shown.'
        : 'The solver gave a plan that could not be checked, so no plan is shown.',
      check: { verdict: verdict.verdict },
      violations,
      text: describeStatus('error', 'solve'),
    };
  }

  if (first.status !== 'infeasible') {
    // unknown and error pass through (an error carries its code and message, never a verdict).
    const out = first.status === 'unknown' ? { status: 'unknown' } : passFault(first);
    return { ...base, ...out, text: describeStatus(out.status, 'solve') };
  }

  const result = { ...base, status: 'infeasible', clash: NO_CLASH, text: describeStatus('infeasible', 'solve') };
  let left = limitS - usedOf(first, limitS);
  if (!(left > 0)) return result;

  const clashRun = await solveOnce({ tool: 'clash', payload: { ground }, limitS: left, workers: 1 }, deps);
  digests.clash = clashRun.digests ?? null;
  left -= usedOf(clashRun, left);
  if (clashRun.status !== 'infeasible' || !Array.isArray(clashRun.names) || !(left > 0)) return result;

  const names = clashRun.names.slice();
  const alone = await solveOnce({ tool: 'solve', payload: { ground: reduceGround(ground, names) }, limitS: left, workers }, deps);
  digests.alone = alone.digests ?? null;
  if (alone.status === 'infeasible') result.clash = { names, always_on: (clashRun.always_on ?? []).slice(), minimal: false, resolvedAlone: true };
  return result;
}

// ---------------------------------------------------------------- scarloop_smt (D7.3)

const PRELUDE_SORTS = new Set(['int', 'bool']);

/**
 * The host prelude list ({name, params:[{name, sort}], sort, body: <printed s-expression>}, as buildSmtPayload sends
 * it) as the map evalCondition needs: name -> { params: [param names], body: <validated AST> }. Each body is parsed
 * and typed by smt.mjs (validateConditions) over its own parameters and the prelude's functions, wrapped as
 * (= <result> <body>) so a whole-number body is accepted too; the body AST is that equation's right side, and its
 * sort must be the declared one. Throws on anything malformed (the caller turns that into "not checked").
 */
export function preludeDefinitions(prelude) {
  const list = Array.isArray(prelude) ? prelude : [];
  const sortOf = (s) => {
    const k = typeof s === 'string' ? s.toLowerCase() : null;
    if (!PRELUDE_SORTS.has(k)) throw new Error(`prelude: sort ${String(s)} is not Int or Bool`);
    return k;
  };
  const funs = {};
  for (const p of list) {
    if (!isObj(p) || typeof p.name !== 'string' || !Array.isArray(p.params) || typeof p.body !== 'string') {
      throw new Error('prelude: every entry needs a name, params and a body');
    }
    if (Object.hasOwn(funs, p.name)) throw new Error(`prelude: ${p.name} is defined twice`);
    funs[p.name] = { kind: 'fun', params: p.params.map((x) => sortOf(isObj(x) ? x.sort : null)), sort: sortOf(p.sort) };
  }
  const defs = {};
  for (const p of list) {
    const symbols = { ...funs };
    const names = [];
    for (const x of p.params) {
      if (typeof x.name !== 'string' || Object.hasOwn(symbols, x.name)) throw new Error(`prelude: ${p.name} has a bad or clashing parameter name`);
      symbols[x.name] = { kind: sortOf(x.sort) };
      names.push(x.name);
    }
    let result = 'qv_prelude_result';
    while (Object.hasOwn(symbols, result)) result += '_';
    const sort = sortOf(p.sort);
    symbols[result] = { kind: sort };
    const v = validateConditions([`(= ${result} ${p.body})`], { symbols });
    if (!v.ok) throw new Error(`prelude: the body of ${p.name} is not valid (${v.code})`);
    const eq = v.items[0].ast;
    if (eq.type !== 'app' || eq.op !== '=' || !Array.isArray(eq.args) || eq.args.length !== 2) throw new Error(`prelude: the body of ${p.name} did not parse as one expression`);
    const body = eq.args[1];
    if (body.sort !== sort) throw new Error(`prelude: the body of ${p.name} is not of its declared sort`);
    defs[p.name] = { params: names, body };
  }
  return defs;
}

/** true when every model value of a declared symbol has the symbol's kind and lies within its declared lo/hi. */
function modelInBounds(model, env) {
  if (!isObj(model)) return false;
  const symbols = isObj(env) && isObj(env.symbols) ? env.symbols : {};
  for (const [name, value] of Object.entries(model)) {
    if (!Object.hasOwn(symbols, name)) continue;
    const spec = symbols[name];
    if (!isObj(spec)) return false;
    if (spec.kind === 'bool') {
      if (typeof value !== 'boolean') return false;
    } else if (spec.kind === 'int') {
      let n;
      if (typeof value === 'bigint') n = value;
      else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
      else return false;
      if (spec.lo !== undefined && n < BigInt(spec.lo)) return false;
      if (spec.hi !== undefined && n > BigInt(spec.hi)) return false;
    }
  }
  return true;
}

/**
 * true only when every model value lies within its declared kind and lo/hi, and every item's condition evaluates to
 * true under `model`; any fault is false.
 */
function modelHolds(items, model, env, prelude) {
  if (typeof check.evalCondition !== 'function') return false;
  try {
    if (!modelInBounds(model, env)) return false;
    const defs = preludeDefinitions(prelude);
    return items.every((it) => check.evalCondition(it.ast, model, defs) === true);
  } catch {
    return false;
  }
}

/** The core's labels when they are distinct labels of `items`, else null. */
function coreItemsOf(items, labels) {
  if (!Array.isArray(labels) || labels.length === 0 || new Set(labels).size !== labels.length) return null;
  const byLabel = new Map(items.map((it) => [it.label, it]));
  if (!labels.every((l) => byLabel.has(l))) return null;
  return items.filter((it) => labels.includes(it.label));
}

/**
 * Decide the conditions, then re-check. Returns
 * { tool:'smt', status, model?, core?:{labels, minimal, soundness:'core_alone_unsat'}, versions, digests, text }.
 * `digests` holds one entry per run: smt, and on unsat also core_alone, shrink and shrunk_alone.
 */
export async function smtAndCheck({ items, env, prelude = [], limitS }, deps) {
  const digests = {};
  let first;
  try {
    first = await solveOnce({ tool: 'smt', payload: buildSmtPayload({ items, env, prelude }), limitS }, deps);
  } catch (err) {
    return { tool: 'smt', status: 'error', code: 'BAD_REQUEST', message: `The conditions could not be sent to the solver: ${messageOf(err)}`, versions: null, digests, text: describeStatus('error', 'smt') };
  }
  digests.smt = first.digests ?? null;
  const base = { tool: 'smt', versions: first.versions ?? null, digests };

  if (first.status === 'sat') {
    if (!modelHolds(items, first.model, env, prelude)) {
      return {
        ...base,
        status: 'error',
        code: 'ANSWER_NOT_CHECKED',
        message: 'The solver gave an example, but it could not be shown to keep every declared range and make every condition true, so no example is shown.',
        text: describeStatus('error', 'smt'),
      };
    }
    return { ...base, status: 'sat', model: first.model, text: describeStatus('sat', 'smt') };
  }

  if (first.status !== 'unsat') {
    const out = first.status === 'unknown' ? { status: 'unknown', reason: first.reason ?? '' } : passFault(first);
    return { ...base, ...out, text: describeStatus(out.status, 'smt') };
  }

  const notSound = (message) => ({ ...base, status: 'error', code: 'CORE_NOT_UNSAT', message, text: describeStatus('error', 'smt') });
  const coreItems = coreItemsOf(items, first.core);
  if (!coreItems) return notSound('The solver named clashing conditions that are not the ones Scarloop sent, so no clash is shown.');

  let left = limitS - usedOf(first, limitS);
  if (!(left > 0)) return notSound('No time was left to re-check the clashing conditions on their own, so no clash is shown.');
  const corePayload = buildSmtPayload({ items: coreItems, env, prelude });
  const coreAlone = await solveOnce({ tool: 'smt', payload: corePayload, limitS: left }, deps);
  digests.core_alone = coreAlone.digests ?? null;
  left -= usedOf(coreAlone, left);
  if (coreAlone.status !== 'unsat') return notSound('The clashing conditions, checked on their own, did not clash, so no clash is shown.');

  const labels = coreItems.map((it) => it.label);
  const result = { ...base, status: 'unsat', core: { labels, minimal: false, soundness: 'core_alone_unsat' }, text: describeStatus('unsat', 'smt') };
  if (!(left > 0)) return result;

  const shrink = await solveOnce({ tool: 'smt_shrink', payload: { ...corePayload, max_resolves: MAX_SHRINK_RESOLVES }, limitS: left }, deps);
  digests.shrink = shrink.digests ?? null;
  left -= usedOf(shrink, left);
  if (shrink.status !== 'ok' || !(left > 0)) return result;
  const shrunkItems = coreItemsOf(coreItems, shrink.core);
  if (!shrunkItems) return result;

  const shrunkAlone = await solveOnce({ tool: 'smt', payload: buildSmtPayload({ items: shrunkItems, env, prelude }), limitS: left }, deps);
  digests.shrunk_alone = shrunkAlone.digests ?? null;
  if (shrunkAlone.status !== 'unsat') return result;
  result.core = { labels: shrunkItems.map((it) => it.label), minimal: shrink.minimal === true, soundness: 'core_alone_unsat' };
  return result;
}
