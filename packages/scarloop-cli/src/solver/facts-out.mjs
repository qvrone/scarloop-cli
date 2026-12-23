// solver tools: a checked answer as observed facts, and the model's optional Datalog check over them. Implements
// design D8 (answers as observed facts: solver_run, sol_<family>, solver_objective, solver_clash; bool families emit
// only TRUE rows; at most 5,000 facts per answer) and D7.4 (the model's Datalog checks run over the per-call facts,
// OFF the event loop, with a stated time limit). Guards:
//   S6  a program cannot state (define) any sol_*, fact_* or solver_* relation: they are in the per-call observed
//       schema, so checkProgram refuses them ("observed by the harness").
//   S15 the answer is `unconfirmed` by default; one built on a facts file the job itself wrote is never confirmed and
//       is refused as a write input (look-only, D1).
//   S18 a Datalog limit, a stopped worker or a missing engine is `unknown`, never `proven` or `failed`.
// In v1 these facts exist for one call's check only (D8): goals elsewhere still read the frozen WORLD_OBSERVED.
import { Worker } from 'node:worker_threads';

/** At most this many facts per answer, all relations together (D8); the rest are only counted. */
export const ANSWER_FACTS_LIMIT = 5000;

/** The relations every answer has, whatever its families (so a program can never define them, S6). */
export const ANSWER_FIXED_ARITY = Object.freeze({ solver_run: 4, solver_objective: 2, solver_clash: 2 });

/**
 * A copy of the CLI's observed world (`AR/project-reasoner/admit.ts:75`, frozen there and not changed here): the
 *  per-call schema extends a COPY (D4), so the model cannot define `ran`, `wrote` and the rest here either.
 */
const WORLD_OBSERVED_COPY = Object.freeze({ ran: 2, changed: 1, read: 1, called: 2, confirmed: 1, wrote: 3, repo_test_cmd: 1 });

/** The built bundle that carries the Datalog engine (see runtime/front-chain.ts, `export { datalog }`). */
export const DATALOG_BUNDLE_URL = new URL('../../dist/front-chain.mjs', import.meta.url);

const HEX64 = /^[0-9a-f]{64}$/i;
const GOAL = /^[a-z][a-z0-9_]{0,47}$/;
const LOAD_MS = 15000; // the engine bundle must load within this; the check's own wall clock starts after it loads

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * A flat Datalog value for a fact cell or row argument: text stays text (a cell "007" is the text "007", never the
 * number 7), and only a real whole number (a JSON integer, or a bigint) is a number (its text when not a safe integer).
 */
function flat(x) {
  if (typeof x === 'bigint') return x >= BigInt(Number.MIN_SAFE_INTEGER) && x <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(x) : x.toString();
  if (typeof x === 'number') {
    if (Number.isSafeInteger(x)) return x;
    throw new TypeError(`answerFacts: ${x} is not a whole number`);
  }
  if (typeof x === 'string') return x;
  throw new TypeError(`answerFacts: a value must be a whole number or text, not ${typeof x}`);
}

/** A solver number (a value or the objective): a whole number, also when it arrives as its text ("12" -> 12). */
function flatNumber(x) {
  if (typeof x === 'string') {
    if (!/^-?\d+$/.test(x)) throw new TypeError('answerFacts: a solver value must be a whole number');
    const n = Number(x);
    return Number.isSafeInteger(n) ? n : x;
  }
  return flat(x);
}

function needText(v, what) {
  if (typeof v !== 'string' || v.length < 1 || v.length > 128) throw new TypeError(`answerFacts: ${what} must be text of 1 to 128 characters`);
  return v;
}

/**
 * A solver answer as observed relations (D8). `ground` is the expanded model (`qsolve-ground/1`: `vars` = [{i, family,
 * args, lo, hi}]), `values` maps a variable's index (as text) to its value; both come from an answer checkAssignment
 * called `checked` (only such answers become facts, D7.1). Returns `{ relations: { <name>: { arity, rows } }, total,
 * truncated, confirmed, refusedAsWriteInput, factsOrigin }`.
 *
 * Bool families: a family whose every variable has the domain [0, 1] emits only its rows with value 1. (A bool
 * family is declared as [0, 1]; an int family declared [0, 1] means the same thing and is treated alike.)
 */
export function answerFacts({ runId, tool, status, confirmed, confirmationHash, factsOrigin, ground, values, objective, clashNames } = {}) {
  needText(runId, 'runId');
  needText(tool, 'tool');
  needText(status, 'status');

  // look-only by default. A `confirmed: true` counts only with a well-formed confirmation hash, and NEVER when the job
  // itself wrote the facts file.
  let label = 'unconfirmed';
  const ownFacts = factsOrigin === 'agent_this_job';
  const hashOk = typeof confirmationHash === 'string' && HEX64.test(confirmationHash);
  if (confirmed === true && hashOk && !ownFacts) label = 'confirmed';
  const refusedAsWriteInput = ownFacts || label !== 'confirmed';

  const relations = {};
  for (const [name, arity] of Object.entries(ANSWER_FIXED_ARITY)) relations[name] = { arity, rows: [] };

  // One relation per family, arity k + 2 (Run, the row's k arguments, Value), present even when it has no rows.
  const vars = ground && Array.isArray(ground.vars) ? ground.vars : [];
  const families = new Map();
  for (const v of vars) {
    if (!v || typeof v.family !== 'string' || !Array.isArray(v.args)) throw new TypeError('answerFacts: a ground variable needs a family and its args');
    const name = `sol_${v.family}`;
    let fam = families.get(v.family);
    if (!fam) {
      fam = { name, arity: v.args.length + 2, bool: true };
      families.set(v.family, fam);
      relations[name] = { arity: fam.arity, rows: [] };
    }
    if (v.args.length + 2 !== fam.arity) throw new TypeError(`answerFacts: family ${v.family} has rows of different lengths`);
    if (!(v.lo === 0 && v.hi === 1)) fam.bool = false;
  }

  let total = 0;
  let truncated = 0;
  const add = (name, row) => {
    if (total >= ANSWER_FACTS_LIMIT) {
      truncated += 1;
      return;
    }
    relations[name].rows.push(row);
    total += 1;
  };

  add('solver_run', [runId, tool, status, label]);
  if (objective !== null && objective !== undefined) add('solver_objective', [runId, flatNumber(objective)]);
  if (Array.isArray(clashNames)) {
    for (const c of new Set(clashNames)) add('solver_clash', [runId, needText(c, 'a clash label')]);
  }
  if (values !== null && values !== undefined) {
    if (!isPlainObject(values)) throw new TypeError('answerFacts: values must map variable indexes to values');
    for (const v of vars) {
      const key = String(v.i);
      if (!Object.hasOwn(values, key)) continue;
      const val = flatNumber(values[key]);
      const fam = families.get(v.family);
      if (fam.bool && val !== 1) continue; // bool families: TRUE rows only (D8, R2-5)
      add(fam.name, [runId, ...v.args.map(flat), val]);
    }
  }

  return { relations, total, truncated, confirmed: label, refusedAsWriteInput, factsOrigin: factsOrigin ?? null };
}

/** The relations of a parsed facts file: accepts `{ relations: {...} }` (from parseFacts) or the relations map itself. */
function relationsOf(facts) {
  if (!facts) return {};
  if (isPlainObject(facts.relations) && !Array.isArray(facts.relations.args)) return facts.relations;
  return facts;
}

/**
 * The per-call observed schema (name -> arity): `fact_<rel>` for every facts-file relation and every answer
 * relation (solver_run, solver_objective, solver_clash always; sol_<family> per family). A Datalog program over it can
 * read these and can never state them (S6).
 */
export function observedSchemaFor(factsRelations, answer) {
  const out = {};
  for (const [rel, r] of Object.entries(relationsOf(factsRelations))) {
    const arity = Array.isArray(r?.args) ? r.args.length : Array.isArray(r?.rows?.[0]) ? r.rows[0].length : null;
    if (!Number.isInteger(arity) || arity < 1) throw new TypeError(`observedSchemaFor: relation ${rel} has no columns`);
    out[`fact_${rel}`] = arity;
  }
  for (const [name, arity] of Object.entries(ANSWER_FIXED_ARITY)) out[name] = arity;
  for (const [name, r] of Object.entries(answer?.relations ?? {})) out[name] = r.arity;
  return Object.freeze(out);
}

function observedTuples(factsRelations, answer, schema) {
  const out = {};
  for (const name of Object.keys(schema)) out[name] = [];
  for (const [rel, r] of Object.entries(relationsOf(factsRelations))) out[`fact_${rel}`] = (r.rows ?? []).map((row) => row.map(flat));
  for (const [name, r] of Object.entries(answer?.relations ?? {})) out[name] = r.rows;
  return out;
}

/** A limit hit, a worker stopped at the wall limit or by the caller — always `unknown`, never a verdict. */
function stopped(reason, stoppedBy) {
  return { verdict: 'unknown', reason, stoppedBy };
}

function mapResult(m) {
  switch (m.status) {
    case 'proven': {
      const proof = { because: m.because ?? [], words: m.words ?? [], tree: m.tree ?? null };
      if (m.omitted) proof.omitted = m.omitted;
      return { verdict: 'proven', proof };
    }
    case 'not_proven':
      return { verdict: 'failed', reason: (m.because ?? []).join('; ') || 'the goal does not hold' };
    case 'limit':
      return stopped(m.reason, 'limit');
    case 'refused':
      return { verdict: 'unknown', refused: true, reason: `the Datalog check was refused: ${m.reason}` };
    default:
      return { verdict: 'unknown', reason: `the Datalog check faulted: ${m.reason ?? 'no reason given'}` };
  }
}

/**
 * Run the model's optional Datalog `program` (its 0-arity `goal`, default `done`) over the per-call facts: the facts
 * file as `fact_<rel>` and the answer relations. The work runs in a worker thread (off the event loop, D8). Inside,
 * the engine keeps its own binding limits (DATALOG_LIMITS: 100 ms, 2,000,000 steps; `measureMillis` is test-only and
 * never set here); the parent also stops the worker after `millis * 20` ms of wall time from when the engine loaded.
 * Returns `{ verdict: 'proven' | 'failed' | 'unknown', proof?, reason?, refused?, stoppedBy? }`.
 * `signal` (an AbortSignal) stops the check early (a job that closes); `onStart` is called once the job is handed to
 * the loaded worker (progress, and tests that stop a check mid-run); `bundleUrl` is for tests only.
 */
export async function runDatalogCheck({ program, facts, answer, goal = 'done', millis = 100, signal, onStart, bundleUrl = DATALOG_BUNDLE_URL } = {}) {
  if (typeof program !== 'string' || program.trim() === '') return { verdict: 'unknown', reason: 'no Datalog check was given' };
  if (typeof goal !== 'string' || !GOAL.test(goal)) return { verdict: 'unknown', refused: true, reason: 'the goal must be a predicate name matching [a-z][a-z0-9_]{0,47}' };
  if (!(typeof millis === 'number' && Number.isFinite(millis) && millis > 0 && millis <= 60000)) {
    return { verdict: 'unknown', refused: true, reason: 'millis must be a number of milliseconds between 1 and 60000' };
  }
  let schema;
  let observed;
  try {
    schema = { ...WORLD_OBSERVED_COPY, ...observedSchemaFor(facts, answer) };
    observed = observedTuples(facts, answer, schema);
  } catch (err) {
    return { verdict: 'unknown', reason: `the facts could not be read for the check: ${err.message}` };
  }
  const bundle = bundleUrl instanceof URL ? bundleUrl : new URL(String(bundleUrl));
  // A bundle that was never built is found by the worker's own import (no file-system read here, S24): it answers
  // {type:'missing'} with 'the Datalog engine is not built (dist/front-chain.mjs is missing; run npm run build), so
  // the check did not run', which becomes verdict `unknown` below.
  if (signal?.aborted) return stopped('the check was stopped before it started', 'terminated');

  const wall = millis * 20;
  return new Promise((resolve) => {
    let settled = false;
    let wallTimer = null;
    const worker = new Worker(new URL('./datalog-worker.mjs', import.meta.url), {
      workerData: { bundle: bundle.href },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const onAbort = () => done(stopped('the check was stopped before it finished; the worker was terminated', 'terminated'));
    const loadTimer = setTimeout(() => done(stopped(`the Datalog engine did not load within ${LOAD_MS} ms; the worker was terminated`, 'load')), LOAD_MS);
    function done(result) {
      if (settled) return;
      settled = true;
      clearTimeout(loadTimer);
      clearTimeout(wallTimer);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate().catch(() => {});
      resolve(result);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', (m) => {
      if (m?.type === 'ready') {
        clearTimeout(loadTimer);
        wallTimer = setTimeout(() => done(stopped(`the check ran past its wall limit of ${wall} ms; the worker was terminated`, 'wall')), wall);
        worker.postMessage({ program, schema, observed, goal });
        try { onStart?.(); } catch { /* a progress hook never changes the verdict */ }
      } else if (m?.type === 'missing') {
        done({ verdict: 'unknown', reason: m.reason });
      } else if (m?.type === 'result') {
        done(mapResult(m));
      }
    });
    worker.on('error', (err) => {
      const oom = err?.code === 'ERR_WORKER_OUT_OF_MEMORY';
      done(oom ? stopped('the check ran out of its memory limit; the worker was stopped', 'memory') : { verdict: 'unknown', reason: `the check worker failed: ${err?.message ?? err}` });
    });
    worker.on('exit', (code) => done(stopped(`the check worker exited (code ${code}) before answering`, 'exit')));
  });
}
