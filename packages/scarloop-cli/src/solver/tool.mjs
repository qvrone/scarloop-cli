// solver tools, slice: the whole logic behind the two MCP tools `scarloop_solve` and `scarloop_smt`. Implements design D4
// (the facts file is read by the host, hashed, its origin recorded), D5 (the model writes only data: a qsolve/1 model
// or a qsmt/1 conditions file), D6 (plain words by code, look-only in v1), D9 (budget, one solve at a time, the audit
// step after the solve; tools not offered without a working venv) and binding rows B1-B5:
//   B1  gate and budget BEFORE the solve, one audit step AFTER it, no answer when the audit step fails (auditedSolve);
//   B2  ALL inputs (facts, model / conditions, Datalog check) are read only through deps.readRange (readProjectInput);
//   B3  factsOrigin is 'agent_this_job' or 'not_seen_written_in_this_job', never 'person';
//   B4  literal numbers are shown as "(number typed by the AI)" (render.mjs);
//   B5 the version guard covers both engines (checkVenv / solveOnce). Guards: S15 (answers unconfirmed), S16 (no venv
// or wrong pins: no tools offered), S24 (no direct file reads: this module imports no file-system module and reads no
// environment variable; every dependency is injected).
import { createHash } from 'node:crypto';
import { readProjectInput } from './read-input.mjs';
import { parseFacts, recheckFacts, factsOrigin, relationOf } from './facts.mjs';
import { validateQsolveText, canonicalJson } from './qsolve.mjs';
import { validateSmtRequest } from './smt.mjs';
import { auditedSolve, checkVenv, describeStatus, readBasePrefix, solverPaths } from './run.mjs';
import { solveAndCheck, smtAndCheck } from './answer.mjs';
import { renderQsolve, renderConditions } from './render.mjs';
import { answerFacts, runDatalogCheck } from './facts-out.mjs';

export const LOOK_ONLY_LINE = 'Look-only: this answer is unconfirmed; nothing was changed anywhere because of it.';
export const OWN_FACTS_LINE = "The facts file was written by this job's own agent, so the answer is marked unconfirmed and cannot feed a write.";

const LIMIT_MIN = 1;
const LIMIT_MAX = 60;
const MAX_PLAN_LINES = 200;
const MAX_SMT_SYMBOLS = 5000;
const MAX_SCALARS = 500;
const MAX_DATALOG_BYTES = 256 * 1024;
const MAX_BECAUSE_LINES = 50;
export const TRUNCATED_REASON = 'the answer was too large to check whole';
const SMT_PART = /^[a-z0-9_]{1,32}$/;
const SMT_NAME = /^[a-z][a-z0-9_]{0,47}$/;
const CHECKED = new Set(['optimal', 'feasible', 'sat']);
const NO_DIGESTS = Object.freeze({ request: null, result: null, script: null });

function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function messageOf(err) {
  return String(err && typeof err === 'object' && 'message' in err ? err.message : err).slice(0, 300);
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------- the two tool definitions

const LIMIT_SCHEMA = {
  type: 'number',
  minimum: LIMIT_MIN,
  maximum: LIMIT_MAX,
  description: `Time limit for this call in seconds (${LIMIT_MIN} to ${LIMIT_MAX}; default 20). Each job has 20 solver calls and 120 solver-seconds in all.`,
};

const FACTS_WORDS = 'Project path of the facts file: {"relations": {"<name>": {"args": [...], "rows": [[...], ...]}}}. '
  + 'The people, tasks, hours and other facts come only from this file; Scarloop reads it, hashes it and records who wrote it.';

/** The two MCP tool definitions (frozen). Offered only when the solver venv and its pinned versions are present (S16). */
export const SOLVER_TOOL_DEFS = deepFreeze([
  {
    name: 'scarloop_solve',
    description: 'Find the best plan for an exact puzzle: rotas, timetables, task order, who does what, packing, number puzzles. '
      + 'You write only the rules, as data in a qsolve/1 JSON file in the project (variable families over relations of the facts '
      + 'file, constraints, an optional objective), never a program; if the facts file lacks something the request needs, write '
      + '{"abstain": "<reason>"} instead. Scarloop reads the files itself, shows the rules back in plain words (check that they say '
      + 'what was asked), solves them with an exact solver (OR-Tools CP-SAT) in its sandbox, and checks every answer itself before '
      + 'showing it. Statuses: optimal (proven best), feasible (keeps every rule, not proven best), infeasible (proven no plan, with '
      + 'clashing rules when found), unknown, error. In this version answers are look-only (unconfirmed): nothing is changed anywhere '
      + 'because of them.',
    inputSchema: {
      type: 'object',
      properties: {
        facts: { type: 'string', description: FACTS_WORDS },
        model: { type: 'string', description: 'Project path of the qsolve/1 JSON file holding the rules (or an abstain answer).' },
        limit_s: LIMIT_SCHEMA,
        datalog: { type: 'string', description: 'Optional project path of a Datalog check (goal `done`) run over the facts (fact_<rel>) and the checked answer (sol_<family>, solver_run, solver_objective).' },
      },
      required: ['facts', 'model'],
      additionalProperties: false,
    },
  },
  {
    name: 'scarloop_smt',
    description: 'Ask "can these conditions ever all be true at once? if not, which ones clash?" for an exact puzzle. You write only '
      + 'the conditions, as data in a qsmt/1 JSON file in the project: {"schema": "qsmt/1", "scalars": [{"name", "kind": "int"|"bool", '
      + '"lo", "hi"}], "families": [{"family", "over": "<facts relation>", "kind": "int"|"bool"}], "conditions": ["(<= (+ x y) 10)", ...]}. '
      + 'A family gives one symbol per row of its relation, named family__arg1__arg2 (fact values must be [a-z0-9_]{1,32}). Conditions '
      + 'use and or not => = distinct < <= > >= + - * ite over whole numbers and yes/no values only, never commands. Scarloop shows the '
      + 'conditions back in plain words, decides them with Z3 in its sandbox and checks every answer itself (an example must make every '
      + 'condition true; a clash must clash on its own). In this version answers are look-only (unconfirmed).',
    inputSchema: {
      type: 'object',
      properties: {
        facts: { type: 'string', description: `Optional. ${FACTS_WORDS} Needed when the conditions file declares families.` },
        conditions: { type: 'string', description: 'Project path of the qsmt/1 JSON file holding the conditions.' },
        limit_s: LIMIT_SCHEMA,
      },
      required: ['conditions'],
      additionalProperties: false,
    },
  },
]);

const ARG_KEYS = {
  scarloop_solve: { allowed: ['facts', 'model', 'limit_s', 'datalog'], required: ['facts', 'model'], paths: ['facts', 'model', 'datalog'] },
  scarloop_smt: { allowed: ['facts', 'conditions', 'limit_s'], required: ['conditions'], paths: ['facts', 'conditions'] },
};

// ---------------------------------------------------------------- availability (S16)

/** `venvOk` is checkVenv's result ({ ok, why?, versions? }) or a boolean. */
export function solverAvailability({ venvOk } = {}) {
  if (venvOk === true || (isPlainObject(venvOk) && venvOk.ok === true)) return { available: true };
  const why = isPlainObject(venvOk) && typeof venvOk.why === 'string' && venvOk.why ? venvOk.why : 'the solver venv was not checked';
  return { available: false, why };
}

/**
 * Check the solver venv (pinned ortools and z3-solver, Python 3.10+) by running the script's `versions` request in the
 * sandbox. deps = { runner, mkWorkdir, rmWorkdir?, venvDir? | solversHome?, pythonBin?, basePrefix?, readScript?,
 * exists?, readText?, spawn? }. Never throws.
 */
export async function checkSolverAvailable(deps = {}) {
  try {
    if (typeof deps.runner !== 'function') return { available: false, why: 'the sandbox runner is not available' };
    const paths = typeof deps.solversHome === 'string' ? solverPaths(deps.solversHome) : null;
    const venvDir = deps.venvDir ?? paths?.venvDir;
    if (typeof venvDir !== 'string' || !venvDir) return { available: false, why: 'no solver venv folder is known (expected ~/.scarloop/solvers/venv)' };
    const pythonBin = deps.pythonBin ?? (paths ? paths.pythonBin : undefined);
    if (typeof deps.exists === 'function' && pythonBin && !deps.exists(pythonBin)) {
      return { available: false, why: `there is no solver venv: ${pythonBin} is missing` };
    }
    let basePrefix = deps.basePrefix;
    if (typeof basePrefix !== 'string' || !basePrefix) {
      if (typeof deps.solversHome !== 'string') return { available: false, why: "the Python install folder (sys.base_prefix) is not known" };
      const bp = readBasePrefix({ solversHome: deps.solversHome, pythonBin: pythonBin ?? solverPaths(deps.solversHome).pythonBin, exists: deps.exists, readText: deps.readText, spawn: deps.spawn });
      if (!bp.ok) return { available: false, why: bp.why };
      basePrefix = bp.basePrefix;
    }
    const venvOk = await checkVenv({ venvDir, basePrefix, runner: deps.runner, mkWorkdir: deps.mkWorkdir, rmWorkdir: deps.rmWorkdir, pythonBin, readScript: deps.readScript });
    return solverAvailability({ venvOk });
  } catch (err) {
    return { available: false, why: `the solver check failed: ${messageOf(err)}` };
  }
}

/** The tool definitions to offer: none unless the solver is available. */
export function solverToolsFor(avail) {
  if (!avail || avail.available !== true) return [];
  return SOLVER_TOOL_DEFS;
}

// ---------------------------------------------------------------- refusals

function refusal(code, message) {
  return { ok: false, code, message, text: `Scarloop refused this call (${code}): ${message}` };
}
function fromRefusal(r) {
  return refusal(r.code ?? 'REFUSED', r.message ?? 'no reason given');
}

function checkArgs(tool, args) {
  const spec = ARG_KEYS[tool];
  if (!spec) return refusal('BAD_ARGS', `There is no solver tool named ${JSON.stringify(String(tool)).slice(0, 60)}; the tools are scarloop_solve and scarloop_smt.`);
  if (!isPlainObject(args)) return refusal('BAD_ARGS', `${tool} takes an object of arguments.`);
  for (const k of Object.keys(args)) {
    if (!spec.allowed.includes(k)) return refusal('BAD_ARGS', `Unknown argument "${k.slice(0, 64)}" for ${tool}; allowed: ${spec.allowed.join(', ')}.`);
  }
  for (const k of spec.required) {
    if (!Object.hasOwn(args, k)) return refusal('BAD_ARGS', `${tool} needs "${k}".`);
  }
  for (const k of spec.paths) {
    if (Object.hasOwn(args, k) && (typeof args[k] !== 'string' || args[k].length === 0)) {
      return refusal('BAD_ARGS', `"${k}" must be a project path (text).`);
    }
  }
  if (Object.hasOwn(args, 'limit_s')) {
    const l = args.limit_s;
    if (typeof l !== 'number' || !Number.isFinite(l) || l < LIMIT_MIN || l > LIMIT_MAX) {
      return refusal('BAD_ARGS', `"limit_s" must be a number of seconds from ${LIMIT_MIN} to ${LIMIT_MAX}.`);
    }
  }
  return null;
}

// ---------------------------------------------------------------- qsmt/1: the host builds the symbols

function smtKind(kind) {
  if (kind === 'bool') return { kind: 'bool' };
  if (kind === 'int') return { kind: 'int' };
  if (isPlainObject(kind) && Object.keys(kind).length === 1 && Array.isArray(kind.int) && kind.int.length === 2
    && kind.int.every(Number.isSafeInteger) && kind.int[0] <= kind.int[1]) {
    return { kind: 'int', lo: kind.int[0], hi: kind.int[1] };
  }
  return null;
}

/** Fun symbols for host/case prelude entries {name, params:[{name, sort}], sort}; null when one does not fit. */
function preludeSymbols(prelude) {
  const out = {};
  for (const p of prelude) {
    if (!isPlainObject(p) || typeof p.name !== 'string' || !Array.isArray(p.params) || typeof p.sort !== 'string') return null;
    const params = p.params.map((x) => (isPlainObject(x) && typeof x.sort === 'string' ? x.sort.toLowerCase() : null));
    if (params.includes(null)) return null;
    out[p.name] = { kind: 'fun', params, sort: p.sort.toLowerCase() };
  }
  return out;
}

/**
 * Parse a qsmt/1 file and build env.symbols from its scalars, its families (one symbol per row of the family's facts
 * relation) and the host prelude. Returns { ok, env, bindings: Map(symbol -> words), items, doc } or a refusal.
 */
function buildSmt(text, facts, prelude) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return { ok: false, code: 'MODEL_NOT_JSON', message: `The conditions file is not valid JSON (${messageOf(err).slice(0, 120)}).` };
  }
  if (!isPlainObject(doc)) return { ok: false, code: 'MODEL_SHAPE', message: 'The conditions file must be an object {"schema": "qsmt/1", ...}.' };
  for (const k of Object.keys(doc)) {
    if (!['schema', 'scalars', 'families', 'conditions'].includes(k)) {
      return { ok: false, code: 'MODEL_UNKNOWN_KEY', message: `Unknown key "${k.slice(0, 64)}" in the conditions file; allowed: schema, scalars, families, conditions.` };
    }
  }
  if (doc.schema !== 'qsmt/1') return { ok: false, code: 'BAD_SCHEMA', message: 'The conditions file must say "schema": "qsmt/1".' };
  const scalars = doc.scalars ?? [];
  const families = doc.families ?? [];
  if (!Array.isArray(scalars) || scalars.length > MAX_SCALARS) return { ok: false, code: 'MODEL_SHAPE', message: `"scalars" must be a list of at most ${MAX_SCALARS}.` };
  if (!Array.isArray(families) || families.length > 20) return { ok: false, code: 'MODEL_SHAPE', message: '"families" must be a list of at most 20.' };

  const symbols = {};
  const bindings = new Map();
  // What the AI declared (asserted with the conditions, so shown with them): validated scalars and families.
  const decls = { scalars: [], families: [] };
  const add = (name, spec, words) => {
    if (Object.hasOwn(symbols, name)) return { ok: false, code: 'SMT_NAME_COLLISION', message: `The symbol ${name} would be declared twice.` };
    if (Object.keys(symbols).length >= MAX_SMT_SYMBOLS) return { ok: false, code: 'TOO_MANY_VARIABLES', message: `More than ${MAX_SMT_SYMBOLS} symbols would be declared.` };
    symbols[name] = spec;
    bindings.set(name, words);
    return null;
  };

  for (const s of scalars) {
    if (!isPlainObject(s) || Object.keys(s).some((k) => !['name', 'kind', 'lo', 'hi'].includes(k))) {
      return { ok: false, code: 'MODEL_SHAPE', message: 'A scalar must be {name, kind: "int"|"bool", lo?, hi?}.' };
    }
    if (typeof s.name !== 'string' || !SMT_NAME.test(s.name) || s.name.includes('__')) {
      return { ok: false, code: 'BAD_NAME', message: `Scalar name "${String(s.name).slice(0, 64)}" must match [a-z][a-z0-9_]{0,47} without "__".` };
    }
    if (s.kind !== 'int' && s.kind !== 'bool') return { ok: false, code: 'BAD_KIND', message: `Scalar ${s.name}: "kind" must be "int" or "bool".` };
    const spec = { kind: s.kind };
    if (s.lo !== undefined) spec.lo = s.lo;
    if (s.hi !== undefined) spec.hi = s.hi;
    const bad = add(s.name, spec, `${s.name} (introduced by the AI)`);
    if (bad) return bad;
    decls.scalars.push({ name: s.name, ...spec });
  }

  for (const f of families) {
    if (!isPlainObject(f) || Object.keys(f).some((k) => !['family', 'over', 'kind'].includes(k))) {
      return { ok: false, code: 'MODEL_SHAPE', message: 'A family must be {family, over, kind}.' };
    }
    if (typeof f.family !== 'string' || !SMT_NAME.test(f.family) || f.family.includes('__')) {
      return { ok: false, code: 'BAD_NAME', message: `Family name "${String(f.family).slice(0, 64)}" must match [a-z][a-z0-9_]{0,47} without "__".` };
    }
    const spec = smtKind(f.kind);
    if (!spec) return { ok: false, code: 'BAD_KIND', message: `Family ${f.family}: "kind" must be "bool", "int" or {"int": [lo, hi]}.` };
    if (!facts) return { ok: false, code: 'FACTS_REQUIRED', message: `Family ${f.family} ranges over a facts relation, but no facts file was given.` };
    const rel = typeof f.over === 'string' ? relationOf(facts, f.over) : null;
    if (!rel) return { ok: false, code: 'FAMILY_RELATION_MISSING', message: `Family ${f.family} ranges over "${String(f.over).slice(0, 64)}", which the facts file does not have.` };
    for (const row of rel.rows) {
      const parts = row.map(String);
      const badPart = parts.find((p) => !SMT_PART.test(p));
      if (badPart !== undefined) {
        return { ok: false, code: 'SMT_NAME_INVALID', message: `Family ${f.family}: the fact value "${badPart.slice(0, 64)}" cannot be part of a symbol name (it must match [a-z0-9_]{1,32}).` };
      }
      const bad = add(`${f.family}__${parts.join('__')}`, { ...spec }, `${f.family}(${parts.join(', ')})`);
      if (bad) return bad;
    }
    decls.families.push({ family: f.family, over: f.over, kind: f.kind, rows: rel.rows.length });
  }

  const funs = preludeSymbols(prelude);
  if (!funs) return { ok: false, code: 'BAD_PRELUDE', message: 'The host prelude is not a list of {name, params: [{name, sort}], sort, body}.' };
  for (const [name, spec] of Object.entries(funs)) {
    const bad = add(name, spec, `${name} (defined by the host)`);
    if (bad) return bad;
  }

  const env = { symbols };
  const v = validateSmtRequest({ schema: doc.schema, conditions: doc.conditions }, env);
  if (!v.ok) return v;
  return { ok: true, env, bindings, items: v.items, doc, decls };
}

// ---------------------------------------------------------------- plain-words answer parts

function familyIsBool(ground) {
  const bool = new Map();
  for (const v of ground.vars) {
    const prev = bool.get(v.family) ?? true;
    bool.set(v.family, prev && v.lo === 0 && v.hi === 1);
  }
  return bool;
}

function planLines(ground, plan) {
  const lines = [];
  const bool = familyIsBool(ground);
  let more = 0;
  for (const v of ground.vars) {
    const val = plan.values[String(v.i)];
    const call = `${v.family}(${v.args.join(', ')})`;
    let line;
    if (bool.get(v.family)) {
      if (val !== 1) continue;
      line = `${call} is yes`;
    } else line = `${call} = ${val}`;
    if (lines.length < MAX_PLAN_LINES) lines.push(`- ${line}`);
    else more += 1;
  }
  if ([...bool.values()].some(Boolean)) lines.push('(Every yes/no value not listed is no.)');
  if (more) lines.push(`(and ${more} more value(s), not shown here)`);
  if (plan.objective !== null && plan.objective !== undefined) lines.push(`Objective value (recomputed by Scarloop): ${plan.objective}`);
  return lines;
}

/** The proof's `because` lines (text only, at most MAX_BECAUSE_LINES). */
function becauseLines(proof) {
  const because = proof && Array.isArray(proof.because) ? proof.because.filter((l) => typeof l === 'string' && l.length > 0) : [];
  const shown = because.slice(0, MAX_BECAUSE_LINES).map((l) => `  - ${l.slice(0, 300)}`);
  if (because.length > MAX_BECAUSE_LINES) shown.push(`  (and ${because.length - MAX_BECAUSE_LINES} more line(s), not shown here)`);
  return shown;
}

function datalogWords(d) {
  if (!d) return null;
  if (d.verdict === 'proven') {
    const lines = becauseLines(d.proof);
    if (lines.length > 0) return ['Datalog check: proven over the facts and this answer, because:', ...lines].join('\n');
    // No reasoning lines: the goal was stated as a bare fact in the program (nothing was derived from the answer).
    if (!(d.proof && d.proof.tree && d.proof.tree.kind === 'derived')) {
      return 'Datalog check: proven (no reasoning needed: the goal is stated as a fact).';
    }
    return 'Datalog check: proven over the facts and this answer (the check gave no reasons to show).';
  }
  if (d.verdict === 'failed') return `Datalog check: failed (${d.reason ?? 'the goal does not hold'}).`;
  return `Datalog check: unknown (${d.reason ?? 'no reason given'}); this is neither a pass nor a fail.`;
}

function factsWords(f) {
  if (!f) return 'Facts file: none was given.';
  return `Facts file: ${f.path} (sha256 ${f.sha256}, ${f.rows} rows), origin: ${f.origin}.`;
}

function runIdFor(deps, digests, modelHash) {
  if (typeof deps.runId === 'function') {
    const id = deps.runId();
    if (typeof id === 'string' && id.length >= 1 && id.length <= 128) return id;
  }
  const basis = (digests && typeof digests.request === 'string' && digests.request) || modelHash || 'none';
  return `run_${basis.slice(0, 16)}`;
}

// ---------------------------------------------------------------- the tool

/**
 * Run one solver tool call. deps = { readRange(path, fromLine, toLine) (the gated reader), wroteInJob: Set<string>,
 * budget, lock, solveDeps (runner, mkWorkdir, rmWorkdir, pythonBin, venvDir, basePrefix, ...), writeStep(stepObj),
 * gate?(), now?, prelude?, workers?, runId?(), datalogCheck?(opts), datalogMillis?, signal? }.
 * Never throws for bad input: refusals are { ok: false, code, message, text }.
 */
export async function runSolverTool({ tool, args, deps } = {}) {
  // (1) arguments
  const badArgs = checkArgs(tool, args);
  if (badArgs) return badArgs;
  const d = isPlainObject(deps) ? deps : {};
  const isSolve = tool === 'scarloop_solve';

  // (2) read ALL inputs through the gated reader, before anything is parsed or solved (B2, S24)
  const factsPath = args.facts;
  const modelPath = isSolve ? args.model : args.conditions;
  let factsRead = null;
  if (typeof factsPath === 'string') {
    factsRead = await readProjectInput(d.readRange, factsPath);
    if (!factsRead.ok) return fromRefusal(factsRead);
  }
  const modelRead = await readProjectInput(d.readRange, modelPath);
  if (!modelRead.ok) return fromRefusal(modelRead);
  let datalogRead = null;
  if (isSolve && typeof args.datalog === 'string') {
    datalogRead = await readProjectInput(d.readRange, args.datalog, { maxBytes: MAX_DATALOG_BYTES });
    if (!datalogRead.ok) return fromRefusal(datalogRead);
  }

  // (3) parse facts, validate the model / conditions
  let facts = null;
  let factsInfo = null;
  let loaded = null;
  if (factsRead) {
    const parsed = parseFacts(factsRead.text);
    if (!parsed.ok) return fromRefusal(parsed);
    facts = parsed.facts;
    // (4) who wrote the facts file, as far as this job can tell (B3)
    factsInfo = { path: factsPath, sha256: factsRead.sha256, origin: factsOrigin(factsPath, d.wroteInJob), rows: parsed.rowCount };
    loaded = { path: factsPath, sha256: factsRead.sha256 };
  }
  const ownFacts = factsInfo?.origin === 'agent_this_job';

  let rendered;
  let modelHash;
  let ground = null;
  let smt = null;
  if (isSolve) {
    const v = validateQsolveText(modelRead.text, facts);
    if (!v.ok) return fromRefusal(v);
    let model;
    try { model = JSON.parse(modelRead.text); } catch { model = null; }
    rendered = renderQsolve(model, v.ground);
    if (typeof v.abstain === 'string') {
      const text = [
        `The AI did not write a model and gave this reason: ${v.abstain}`,
        'Nothing was solved.',
        factsWords(factsInfo),
      ].join('\n');
      return { ok: true, tool, abstain: v.abstain, text, rendered, facts: factsInfo, modelHash: null, look_only: true };
    }
    ground = v.ground;
    modelHash = v.hash;
  } else {
    const prelude = Array.isArray(d.prelude) ? d.prelude : [];
    smt = buildSmt(modelRead.text, facts, prelude);
    if (!smt.ok) return fromRefusal(smt);
    rendered = renderConditions(smt.items, smt.decls);
    modelHash = sha256Hex(canonicalJson({ schema: 'qsmt/1', symbols: smt.env.symbols, conditions: smt.items.map((it) => it.printed) }));
  }

  // (5) gate -> budget -> lock(recheck facts, then solve and check) -> one audit step (B1, S12)
  const now = typeof d.now === 'function' ? d.now : () => Date.now();
  let factsChanged = null;
  const solve = async (limitS) => {
    if (loaded) {
      const again = await recheckFacts(d.readRange, loaded);
      if (!again.ok) {
        factsChanged = again;
        return { status: 'error', code: again.code ?? 'FACTS_CHANGED', digests: NO_DIGESTS, usedSeconds: 0 };
      }
    }
    const started = now();
    const answer = isSolve
      ? await solveAndCheck({ ground, limitS, workers: d.workers ?? 1 }, d.solveDeps)
      : await smtAndCheck({ items: smt.items, env: smt.env, prelude: Array.isArray(d.prelude) ? d.prelude : [], limitS }, d.solveDeps);
    const runs = answer.digests ?? {};
    const primary = (isSolve ? runs.solve : runs.smt) ?? NO_DIGESTS;
    return { ...answer, digests: { ...primary, runs }, usedSeconds: (now() - started) / 1000 };
  };
  const r = await auditedSolve({
    budget: d.budget,
    lock: d.lock,
    solve,
    writeStep: d.writeStep,
    limitS: args.limit_s,
    gate: d.gate,
    tool: isSolve ? 'solve' : 'smt',
  });
  if (!r.ok) {
    // AUDIT_FAILED, a refused gate or budget: the message only, never any answer content.
    return refusal(r.code ?? 'REFUSED', r.message ?? 'The solve was not allowed.');
  }
  if (factsChanged) return fromRefusal(factsChanged);

  // (6) checked answers become look-only facts; the optional Datalog check runs over them
  const status = r.status;
  let answer;
  let datalog;
  if (CHECKED.has(status)) {
    try {
      answer = answerFacts({
        runId: runIdFor(d, r.digests, modelHash),
        tool: isSolve ? 'solve' : 'smt',
        status,
        confirmed: false, // v1: look-only (S15)
        factsOrigin: factsInfo?.origin ?? null,
        ground: isSolve ? ground : null,
        values: isSolve ? r.plan.values : null,
        objective: isSolve ? r.plan.objective : null,
      });
    } catch (err) {
      answer = undefined;
      datalog = { verdict: 'unknown', reason: `the answer could not be turned into facts: ${messageOf(err)}` };
    }
    if (answer && datalogRead) {
      if (answer.truncated > 0) {
        // Some answer facts were dropped at the per-answer cap: a check over part of the answer proves nothing.
        datalog = { verdict: 'unknown', reason: TRUNCATED_REASON };
      } else {
        const check = typeof d.datalogCheck === 'function' ? d.datalogCheck : runDatalogCheck;
        try {
          datalog = await check({ program: datalogRead.text, facts, answer, millis: d.datalogMillis ?? 100, signal: d.signal });
        } catch (err) {
          datalog = { verdict: 'unknown', reason: `the Datalog check failed to run: ${messageOf(err)}` };
        }
      }
      datalog = { ...datalog, path: args.datalog, sha256: datalogRead.sha256 };
    }
  }

  // (7) the words the agent sees
  const lines = [];
  lines.push(isSolve ? 'What was solved (written by Scarloop from the model, not by the AI):' : 'What was asked (written by Scarloop from the conditions, not by the AI):');
  for (const s of rendered.sentences) lines.push(`- ${s}`);
  lines.push('');
  lines.push(`Status: ${status}. ${describeStatus(status, isSolve ? 'solve' : 'smt')}`);
  if (status === 'error' && r.message) lines.push(`Why (${r.code ?? 'error'}): ${r.message}`);
  const out = { ok: true, tool, text: '', status, rendered, facts: factsInfo, modelHash, look_only: true };

  if (isSolve) {
    if (CHECKED.has(status) && r.plan) {
      lines.push('Plan (checked by Scarloop against every rule):');
      lines.push(...planLines(ground, r.plan));
      out.plan = { values: r.plan.values, objective: r.plan.objective };
    } else if (status === 'infeasible') {
      if (r.clash && Array.isArray(r.clash.names)) {
        lines.push(`These rules clash (solved on their own, they still have no plan; the set may not be the smallest): ${r.clash.names.join(', ')}.`);
        if (r.clash.always_on?.length) lines.push(`Always on during that check: ${r.clash.always_on.join(', ')}.`);
        out.clash = r.clash;
      } else {
        lines.push('No clash set was found in time.');
      }
    }
  } else if (status === 'sat' && r.model) {
    lines.push('Example (checked by Scarloop: it makes every condition true):');
    for (const [name, value] of Object.entries(r.model)) {
      const words = smt.bindings.get(name) ?? name;
      lines.push(`- ${words} = ${typeof value === 'boolean' ? (value ? 'yes' : 'no') : value}`);
    }
    out.example = r.model;
  } else if (status === 'unsat' && r.core) {
    const smallest = r.core.minimal ? 'No condition can be dropped from this set' : 'This set may not be the smallest';
    lines.push(`These conditions clash (checked: on their own they still can never all be true). ${smallest}:`);
    // Condition sentences only: the declaration sentences come before them in rendered.sentences.
    const condSentences = Array.isArray(rendered.conditionSentences) ? rendered.conditionSentences : rendered.sentences.slice(-smt.items.length);
    const byLabel = new Map(smt.items.map((it, i) => [it.label, condSentences[i]]));
    for (const l of r.core.labels) lines.push(`- ${byLabel.get(l) ?? l}`);
    out.core = r.core;
  }

  const dw = datalogWords(datalog);
  if (dw) lines.push(dw);
  lines.push('');
  lines.push(factsWords(factsInfo));
  lines.push(LOOK_ONLY_LINE);
  if (ownFacts) lines.push(OWN_FACTS_LINE);
  out.text = lines.join('\n');
  if (answer) out.answer = answer;
  if (datalog) out.datalog = datalog;
  return out;
}
