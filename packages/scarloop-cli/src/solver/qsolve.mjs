// solver tools: `qsolve/1` — the only thing the model writes for `scarloop_solve` — validated and expanded by code over
// the facts file into a ground model (`qsolve-ground/1`) with canonical JSON and its SHA-256. Implements design D4
// (variable families declared over fact relations: one variable per row, bound to that row), D5.1 (constraint kinds,
// for_each joins, sum_over, fact-column coefficients, caps, abstain), guards S8 (a family over a missing relation is
// refused, never treated as empty), S19 (an empty for_each join is refused unless may_be_empty; a term outside its
// family's rows is refused), S20 / binding row B4 (a coefficient named from a fact column takes the file's value;
// every coefficient and right-hand side records whether it is 'literal' (typed by the AI) or 'fact'). Refusals are
// plain objects { ok: false, code, message }; nothing is thrown for bad input.
//
// The objective uses the same machinery as constraints, so the AI never retypes a number the facts file has:
//   {"sense": "min"|"max", "terms": [[coef, family, args, {"sum_over": ...}?], ...], "for_each"?: [...], "may_be_empty"?}
// coef is a whole number or {"from": "<bound name>"} (a fact column of a name bound by for_each or the term's
// sum_over); args are bound names or {"const": ...} ("_" and unbound names are refused OBJECTIVE_NOT_CONSTANT, an
// unbound "from" OBJECTIVE_COEF_NOT_LITERAL). With for_each the objective is the SUM of its terms over every join row;
// an empty join is refused EMPTY_JOIN unless may_be_empty (then the objective is 0 for every plan, with a note). A
// term's sum_over must bind at least one new name the term uses (else it would only repeat one term; MODEL_SHAPE).
// The ground objective is {sense, terms: [[coef, i], ...]} merged by variable, like a linear row's terms; the
// renderer marks each number by the model's own form (literal: typed by the AI; {"from"}: from the facts file).
//
// Empty sums: a term's sum_over that matches 0 rows over the WHOLE constraint (or objective) adds a note
// "sum_over of <name> matched 0 rows (term k)" and the ground constraint / objective gets `empty_sum_over: [k-1, ...]`
// (0-based term positions; present only when non-empty), so the renderer can say "(sums over 0 rows)".
//
// Interval sizes may be 0: an interval of length 0 takes no time and conflicts with nothing (no_overlap and
// cumulative alike; the solver script and the checker give it that one meaning).
import { createHash } from 'node:crypto';
import { relationOf } from './facts.mjs';

export const QSOLVE_LIMITS = Object.freeze({
  maxFamilies: 20,
  maxVariables: 5000,
  maxJoinPerConstraint: 20000,
  maxJoinTotal: 50000,
  maxAbs: 1e9,
  maxNonzeros: 200000,
  maxTextBytes: 2 * 1024 * 1024,
});

const NAME = /^[a-z][a-z0-9_]{0,47}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_CELL_INT = 2147483647;
const COMMON_KEYS = ['name', 'for_each', 'may_be_empty', 'kind'];
const KIND_KEYS = {
  linear: ['terms', 'op', 'rhs'],
  implies: ['if', 'then'],
  exactly_one: ['family', 'args'],
  at_most_one: ['family', 'args'],
  all_different: ['family', 'args'],
  no_overlap: ['family', 'pattern', 'size'],
  cumulative: ['family', 'pattern', 'size', 'demand', 'capacity'],
};
const OPS = new Set(['<=', '>=', '==']);
const WILD = Symbol('wildcard');
// Stands for "some value bound by for_each" when a may_be_empty constraint has no rows: its shape is still checked.
const DRY = Symbol('dry');

class Refusal {
  constructor(code, message) {
    this.code = code;
    this.message = message;
  }
}
function fail(code, message) {
  throw new Refusal(code, message);
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function show(v) {
  if (v === WILD) return '_';
  const s = typeof v === 'string' ? v : String(v);
  return s.length > 64 ? `${s.slice(0, 64)}...` : s;
}

function needObject(v, where) {
  if (!isPlainObject(v)) fail('MODEL_SHAPE', `${where} must be an object.`);
}

function checkKeys(v, allowed, required, where) {
  needObject(v, where);
  for (const k of Object.keys(v)) {
    if (!allowed.includes(k)) fail('MODEL_UNKNOWN_KEY', `Unknown key "${show(k)}" in ${where}; allowed: ${allowed.join(', ')}.`);
  }
  for (const k of required) {
    if (!Object.hasOwn(v, k)) fail('MODEL_SHAPE', `${where} is missing "${k}".`);
  }
}

/** Canonical JSON: object keys sorted, no whitespace. Throws TypeError for values JSON cannot carry. */
export function canonicalJson(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJson: a number must be finite');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
      }
      const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalJson: cannot encode a ${typeof value}`);
  }
}

function rowKey(values) {
  return JSON.stringify(values);
}

/** Parse the model text (capped at 2 MB) and validate it. */
export function validateQsolveText(text, facts, limits = {}) {
  const lim = { ...QSOLVE_LIMITS, ...limits };
  if (typeof text !== 'string') return { ok: false, code: 'MODEL_NOT_JSON', message: 'The model must be JSON text.' };
  if (Buffer.byteLength(text, 'utf8') > lim.maxTextBytes) {
    return { ok: false, code: 'MODEL_TOO_LARGE', message: `The model is larger than ${lim.maxTextBytes} bytes.` };
  }
  let model;
  try {
    model = JSON.parse(text);
  } catch (err) {
    return { ok: false, code: 'MODEL_NOT_JSON', message: `The model is not valid JSON (${String(err.message).slice(0, 120)}).` };
  }
  return validateQsolve(model, facts, limits);
}

/**
 * Validate a parsed `qsolve/1` model against parsed facts (`{ relations }`) and expand it.
 * Returns `{ ok: true, abstain }`, `{ ok: true, ground, canonical, hash, notes }`, or a refusal.
 */
export function validateQsolve(model, facts, limits = {}) {
  const lim = { ...QSOLVE_LIMITS, ...limits };
  try {
    return run(model, facts, lim);
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, code: err.code, message: err.message };
    throw err;
  }
}

function run(model, factsIn, lim) {
  const facts = factsIn && isPlainObject(factsIn.relations) ? factsIn : factsIn && factsIn.facts;
  if (!facts || !isPlainObject(facts.relations)) fail('FACTS_MISSING', 'No parsed facts were given to check the model against.');
  needObject(model, 'the model');

  if (Object.hasOwn(model, 'abstain')) {
    checkKeys(model, ['abstain'], ['abstain'], 'an abstain answer');
    const reason = model.abstain;
    if (typeof reason !== 'string' || reason.length < 1 || reason.length > 300) {
      fail('ABSTAIN_INVALID', 'An abstain reason must be text of 1 to 300 characters.');
    }
    return { ok: true, abstain: reason };
  }

  checkKeys(model, ['schema', 'families', 'constraints', 'objective'], ['schema', 'families', 'constraints'], 'the model');
  if (model.schema !== 'qsolve/1') fail('SCHEMA_INVALID', 'The model must say "schema": "qsolve/1".');

  const ctx = { facts, lim, families: new Map(), vars: [], nonzeros: 0, joinTotal: 0, notes: [], dry: false, where: '', sums: null };

  // Families: one variable per row of the relation each ranges over.
  if (!Array.isArray(model.families) || model.families.length === 0) fail('MODEL_SHAPE', '"families" must be a non-empty list.');
  if (model.families.length > lim.maxFamilies) fail('TOO_MANY_FAMILIES', `At most ${lim.maxFamilies} families are allowed.`);
  for (const f of model.families) declareFamily(ctx, f);

  // Constraints.
  if (!Array.isArray(model.constraints)) fail('MODEL_SHAPE', '"constraints" must be a list.');
  const names = new Set();
  const constraints = [];
  for (const c of model.constraints) {
    needObject(c, 'a constraint'); // its keys are checked per kind in groundConstraint
    if (typeof c.name !== 'string' || !NAME.test(c.name)) fail('BAD_NAME', `Constraint name "${show(c.name)}" must match [a-z][a-z0-9_]{0,47}.`);
    if (names.has(c.name)) fail('DUPLICATE_NAME', `Constraint name "${c.name}" is used twice.`);
    names.add(c.name);
    constraints.push(groundConstraint(ctx, c));
  }

  const objective = model.objective === undefined ? null : groundObjective(ctx, model.objective);

  const ground = { schema: 'qsolve-ground/1', vars: ctx.vars, constraints, objective };
  const canonical = canonicalJson(ground);
  const hash = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { ok: true, ground, canonical, hash, notes: ctx.notes };
}

function declareFamily(ctx, f) {
  checkKeys(f, ['family', 'over', 'kind'], ['family', 'over', 'kind'], 'a family');
  if (typeof f.family !== 'string' || !NAME.test(f.family)) fail('BAD_NAME', `Family name "${show(f.family)}" must match [a-z][a-z0-9_]{0,47}.`);
  if (ctx.families.has(f.family)) fail('DUPLICATE_NAME', `Family name "${f.family}" is used twice.`);
  if (typeof f.over !== 'string') fail('MODEL_SHAPE', `Family ${f.family}: "over" must name a relation of the facts file.`);
  const rel = relationOf(ctx.facts, f.over);
  if (!rel) fail('FAMILY_RELATION_MISSING', `Family ${f.family} ranges over "${show(f.over)}", which the facts file does not have.`);

  let kind;
  let lo;
  let hi;
  if (f.kind === 'bool') {
    kind = 'bool';
    lo = 0;
    hi = 1;
  } else if (isPlainObject(f.kind)) {
    checkKeys(f.kind, ['int'], ['int'], `family ${f.family}'s kind`);
    const d = f.kind.int;
    if (!Array.isArray(d) || d.length !== 2 || !d.every(Number.isInteger)) fail('BAD_DOMAIN', `Family ${f.family}: "int" must be [lo, hi], two whole numbers.`);
    [lo, hi] = d;
    if (Math.abs(lo) > ctx.lim.maxAbs || Math.abs(hi) > ctx.lim.maxAbs) fail('BAD_DOMAIN', `Family ${f.family}: bounds must be within ${ctx.lim.maxAbs} in size.`);
    if (lo > hi) fail('BAD_DOMAIN', `Family ${f.family}: lo ${lo} is above hi ${hi}.`);
    kind = 'int';
  } else {
    fail('BAD_KIND', `Family ${f.family}: "kind" must be "bool" or {"int": [lo, hi]}.`);
  }

  if (ctx.vars.length + rel.rows.length > ctx.lim.maxVariables) {
    fail('TOO_MANY_VARIABLES', `The families would make ${ctx.vars.length + rel.rows.length} variables; at most ${ctx.lim.maxVariables} are allowed.`);
  }
  const first = ctx.vars.length;
  const index = new Map();
  for (const row of rel.rows) {
    const i = ctx.vars.length;
    ctx.vars.push({ i, family: f.family, args: row.slice(), lo, hi });
    index.set(rowKey(row), i);
  }
  ctx.families.set(f.family, { name: f.family, relName: f.over, rel, kind, first, index, patternCache: new Map() });
}

function familyOf(ctx, name) {
  if (typeof name !== 'string' || !ctx.families.has(name)) fail('UNKNOWN_FAMILY', `${ctx.where}: "${show(name)}" is not a declared family.`);
  return ctx.families.get(name);
}

/**
 * Expand the natural join of `entries` ({rel, bind}) starting from `envs` (Maps name -> value), stopping as soon as
 * more than `cap` rows would be produced. In dry mode the names are bound to DRY without reading rows.
 */
function expandJoin(ctx, entries, envs, cap, capWhat) {
  for (const e of entries) {
    checkKeys(e, ['rel', 'bind'], ['rel', 'bind'], `${ctx.where}: a for_each / sum_over entry`);
    const rel = typeof e.rel === 'string' ? relationOf(ctx.facts, e.rel) : null;
    if (!rel) fail('RELATION_MISSING', `${ctx.where}: the facts file has no relation "${show(e.rel)}".`);
    if (!Array.isArray(e.bind) || e.bind.length !== rel.args.length) {
      fail('BIND_ARITY', `${ctx.where}: "bind" for ${e.rel} must give one name to each of its ${rel.args.length} columns (${rel.args.join(', ')}).`);
    }
    for (const n of e.bind) {
      if (typeof n !== 'string' || !NAME.test(n)) fail('BAD_NAME', `${ctx.where}: bound name "${show(n)}" must match [a-z][a-z0-9_]{0,47}.`);
    }
    if (envs.length === 0) continue;

    if (ctx.dry) {
      envs = envs.map((env) => {
        const ne = new Map(env);
        for (const n of e.bind) if (!ne.has(n)) ne.set(n, DRY);
        return ne;
      });
      continue;
    }

    const bind = e.bind;
    const firstAt = new Map();
    bind.forEach((n, j) => {
      if (!firstAt.has(n)) firstAt.set(n, j);
    });
    const boundCols = [];
    bind.forEach((n, j) => {
      if (envs[0].has(n)) boundCols.push(j);
    });
    const index = new Map();
    for (const row of rel.rows) {
      let ok = true;
      for (let j = 0; j < bind.length; j++) {
        if (row[j] !== row[firstAt.get(bind[j])]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const k = rowKey(boundCols.map((j) => row[j]));
      let list = index.get(k);
      if (!list) index.set(k, (list = []));
      list.push(row);
    }
    const next = [];
    for (const env of envs) {
      const rows = index.get(rowKey(boundCols.map((j) => env.get(bind[j])))) || [];
      for (const row of rows) {
        const ne = new Map(env);
        for (let j = 0; j < bind.length; j++) if (!ne.has(bind[j])) ne.set(bind[j], row[j]);
        next.push(ne);
        if (next.length > cap) fail('JOIN_TOO_BIG', `${ctx.where}: ${capWhat}`);
      }
    }
    envs = next;
  }
  return envs;
}

function resolveArg(ctx, a, env, allowWild) {
  if (a === '_') {
    if (allowWild) return WILD;
    fail('BAD_ARG', `${ctx.where}: "_" is allowed only in patterns.`);
  }
  if (typeof a === 'string') {
    if (!env.has(a)) fail('UNBOUND_NAME', `${ctx.where}: "${show(a)}" is not a bound name (bind it in for_each or sum_over, or write {"const": ...}).`);
    return env.get(a);
  }
  if (isPlainObject(a)) {
    checkKeys(a, ['const'], ['const'], `${ctx.where}: a constant`);
    const v = a.const;
    if (typeof v === 'string' && v.length >= 1 && v.length <= 64 && !CONTROL.test(v)) return v;
    if (Number.isInteger(v) && Math.abs(v) <= MAX_CELL_INT) return v;
    fail('BAD_ARG', `${ctx.where}: a constant must be text of 1 to 64 characters or a whole number up to 2^31 - 1.`);
  }
  fail('BAD_ARG', `${ctx.where}: an argument must be a bound name, "_" in a pattern, or {"const": ...}.`);
}

/** A coefficient / right-hand side / capacity: a literal whole number or {"from": "<bound name>"}. */
function resolveNum(ctx, c, env, what) {
  if (typeof c === 'number') {
    if (!Number.isInteger(c)) fail('COEF_NOT_INTEGER', `${ctx.where}: ${what} ${c} is not a whole number.`);
    if (Math.abs(c) > ctx.lim.maxAbs) fail('COEF_TOO_BIG', `${ctx.where}: ${what} ${c} is bigger than ${ctx.lim.maxAbs}.`);
    return { v: c, src: 'literal' };
  }
  if (isPlainObject(c)) {
    checkKeys(c, ['from'], ['from'], `${ctx.where}: ${what}`);
    if (typeof c.from !== 'string' || !env.has(c.from)) fail('UNBOUND_NAME', `${ctx.where}: ${what} names "${show(c.from)}", which is not bound.`);
    const v = env.get(c.from);
    if (v === DRY) return { v: 0, src: 'fact' };
    if (!Number.isInteger(v)) fail('COEF_NOT_INTEGER', `${ctx.where}: ${what} takes "${c.from}" from the facts file, but its value "${show(v)}" is not a whole number.`);
    if (Math.abs(v) > ctx.lim.maxAbs) fail('COEF_TOO_BIG', `${ctx.where}: ${what} from "${c.from}" is ${v}, bigger than ${ctx.lim.maxAbs}.`);
    return { v, src: 'fact' };
  }
  fail('MODEL_SHAPE', `${ctx.where}: ${what} must be a whole number or {"from": "<bound name>"}.`);
}

/** The variable of `fam` whose row is exactly `values`; -1 in dry mode; refusal when no such row. */
function varOf(ctx, fam, values) {
  if (values.includes(DRY)) return -1;
  const i = fam.index.get(rowKey(values));
  if (i === undefined) {
    fail('TERM_NOT_A_ROW', `${ctx.where}: ${fam.name}(${values.map(show).join(', ')}) is not a row of ${fam.relName}, so there is no such variable.`);
  }
  return i;
}

function countNonzeros(ctx, n) {
  if (ctx.dry) return;
  ctx.nonzeros += n;
  if (ctx.nonzeros > ctx.lim.maxNonzeros) fail('TOO_MANY_NONZEROS', `The model has more than ${ctx.lim.maxNonzeros} variable uses in all.`);
}

/** `k` is the term's position in its list; it keys the count of rows each sum_over matched (ctx.sums). */
function expandTerm(ctx, t, env, raw, k) {
  if (!Array.isArray(t) || (t.length !== 3 && t.length !== 4)) fail('MODEL_SHAPE', `${ctx.where}: a term must be [coef, family, args] or [coef, family, args, {"sum_over": ...}].`);
  const [coef, family, args, extra] = t;
  const fam = familyOf(ctx, family);
  if (!Array.isArray(args) || args.length !== fam.rel.args.length) {
    fail('TERM_ARITY', `${ctx.where}: ${fam.name} takes ${fam.rel.args.length} arguments (${fam.rel.args.join(', ')}).`);
  }
  let envs = [env];
  if (t.length === 4) {
    checkKeys(extra, ['sum_over'], ['sum_over'], `${ctx.where}: a term's 4th element`);
    envs = expandJoin(ctx, [extra.sum_over], envs, ctx.lim.maxJoinPerConstraint, `a sum_over gives more than ${ctx.lim.maxJoinPerConstraint} rows.`);
    if (!ctx.dry && ctx.sums && Number.isInteger(k)) ctx.sums.set(k, (ctx.sums.get(k) ?? 0) + envs.length);
  }
  for (const e of envs) {
    const c = resolveNum(ctx, coef, e, 'a coefficient');
    const values = args.map((a) => resolveArg(ctx, a, e, false));
    const i = varOf(ctx, fam, values);
    if (i >= 0) raw.push([c.v, i, c.src]);
  }
}

/** Merge terms on the same variable (sorted by variable), drop zero coefficients. */
function mergeTerms(ctx, raw) {
  const m = new Map();
  for (const [c, i, src] of raw) {
    const prev = m.get(i);
    if (!prev) m.set(i, { c, src });
    else {
      prev.c += c;
      // A merged coefficient that contains any number typed by the AI is shown as typed by the AI.
      if (src === 'literal') prev.src = 'literal';
    }
  }
  const terms = [];
  const srcs = [];
  let dropped = 0;
  for (const i of [...m.keys()].sort((a, b) => a - b)) {
    const { c, src } = m.get(i);
    if (c === 0) {
      dropped++;
      continue;
    }
    if (Math.abs(c) > ctx.lim.maxAbs) fail('COEF_TOO_BIG', `${ctx.where}: the merged coefficient of variable ${i} is ${c}, bigger than ${ctx.lim.maxAbs}.`);
    terms.push([c, i]);
    srcs.push(src);
  }
  if (dropped && !ctx.dry) ctx.notes.push(`${ctx.where}: ${dropped} term(s) with coefficient 0 after merging were dropped.`);
  countNonzeros(ctx, terms.length);
  return { terms, srcs };
}

function linearRow(ctx, spec, env) {
  if (!Array.isArray(spec.terms) || spec.terms.length === 0) fail('MODEL_SHAPE', `${ctx.where}: "terms" must be a non-empty list.`);
  if (!OPS.has(spec.op)) fail('BAD_OP', `${ctx.where}: "op" must be one of <=, >=, ==.`);
  const raw = [];
  spec.terms.forEach((t, k) => expandTerm(ctx, t, env, raw, k));
  const rhs = resolveNum(ctx, spec.rhs, env, 'the right-hand side');
  const { terms, srcs } = mergeTerms(ctx, raw);
  return { t: 'linear', terms, op: spec.op, rhs: rhs.v, src: { coef: srcs, rhs: rhs.src } };
}

/** The variables of `fam` whose rows match `pattern` (names, consts, "_"). */
function patternVars(ctx, fam, pattern, env) {
  if (!Array.isArray(pattern) || pattern.length !== fam.rel.args.length) {
    fail('TERM_ARITY', `${ctx.where}: the pattern for ${fam.name} needs ${fam.rel.args.length} entries (${fam.rel.args.join(', ')}).`);
  }
  const values = pattern.map((a) => resolveArg(ctx, a, env, true));
  if (values.includes(DRY)) return [];
  const mask = [];
  values.forEach((v, j) => {
    if (v !== WILD) mask.push(j);
  });
  const ck = mask.join(',');
  let idx = fam.patternCache.get(ck);
  if (!idx) {
    idx = new Map();
    fam.rel.rows.forEach((row, r) => {
      const k = rowKey(mask.map((j) => row[j]));
      let list = idx.get(k);
      if (!list) idx.set(k, (list = []));
      list.push(fam.first + r);
    });
    fam.patternCache.set(ck, idx);
  }
  const list = idx.get(rowKey(mask.map((j) => values[j])));
  if (!list || list.length === 0) {
    fail('EMPTY_PATTERN', `${ctx.where}: no row of ${fam.relName} matches ${fam.name}(${values.map(show).join(', ')}).`);
  }
  return list.slice();
}

function needKind(ctx, fam, kind, what) {
  if (fam.kind !== kind) fail('FAMILY_KIND_MISMATCH', `${ctx.where}: ${what} needs a ${kind === 'bool' ? 'yes/no (bool)' : 'whole-number (int)'} family; ${fam.name} is ${fam.kind}.`);
}

/**
 * A size or demand: a literal whole number >= 0 or {"column": "<column of the family's relation>"} read from the
 * variable's row. Size 0 is accepted: such an interval takes no time and conflicts with nothing.
 */
function columnNum(ctx, fam, spec, i, what) {
  if (typeof spec === 'number') {
    if (!Number.isInteger(spec)) fail('COEF_NOT_INTEGER', `${ctx.where}: ${what} ${spec} is not a whole number.`);
    if (spec < 0 || spec > ctx.lim.maxAbs) fail('SIZE_INVALID', `${ctx.where}: ${what} must be between 0 and ${ctx.lim.maxAbs}.`);
    return spec;
  }
  checkKeys(spec, ['column'], ['column'], `${ctx.where}: ${what}`);
  const col = typeof spec.column === 'string' ? fam.rel.args.indexOf(spec.column) : -1;
  if (col < 0) fail('COLUMN_MISSING', `${ctx.where}: ${what} names column "${show(spec.column)}", which ${fam.relName} does not have (${fam.rel.args.join(', ')}).`);
  if (i < 0) return 0;
  const v = ctx.vars[i].args[col];
  if (!Number.isInteger(v)) fail('COEF_NOT_INTEGER', `${ctx.where}: ${what} from column ${spec.column} is "${show(v)}", not a whole number.`);
  if (v < 0 || v > ctx.lim.maxAbs) fail('SIZE_INVALID', `${ctx.where}: ${what} from column ${spec.column} is ${v}; it must be between 0 and ${ctx.lim.maxAbs}.`);
  return v;
}

function groundRow(ctx, c, env) {
  switch (c.kind) {
    case 'linear':
      return linearRow(ctx, c, env);
    case 'implies': {
      if (!Array.isArray(c.if) || c.if.length !== 2) fail('MODEL_SHAPE', `${ctx.where}: "if" must be [family, args].`);
      const fam = familyOf(ctx, c.if[0]);
      needKind(ctx, fam, 'bool', '"if"');
      const args = c.if[1];
      if (!Array.isArray(args) || args.length !== fam.rel.args.length) {
        fail('TERM_ARITY', `${ctx.where}: ${fam.name} takes ${fam.rel.args.length} arguments (${fam.rel.args.join(', ')}).`);
      }
      const i = varOf(ctx, fam, args.map((a) => resolveArg(ctx, a, env, false)));
      checkKeys(c.then, ['terms', 'op', 'rhs'], ['terms', 'op', 'rhs'], `${ctx.where}: "then"`);
      const then = linearRow(ctx, c.then, env);
      countNonzeros(ctx, 1);
      return { t: 'implies', if: i, then };
    }
    case 'exactly_one':
    case 'at_most_one':
    case 'all_different': {
      const fam = familyOf(ctx, c.family);
      needKind(ctx, fam, c.kind === 'all_different' ? 'int' : 'bool', c.kind);
      const vars = patternVars(ctx, fam, c.args, env);
      countNonzeros(ctx, vars.length);
      return { t: c.kind, vars };
    }
    case 'no_overlap':
    case 'cumulative': {
      const fam = familyOf(ctx, c.family);
      needKind(ctx, fam, 'int', c.kind);
      const vars = patternVars(ctx, fam, c.pattern, env);
      // Check the size / demand shapes even when there are no rows (dry mode).
      const probe = vars.length ? vars : [-1];
      const intervals = [];
      for (const i of probe) {
        const size = columnNum(ctx, fam, c.size, i, 'the size');
        const iv = { start: i, size };
        if (c.kind === 'cumulative') iv.demand = columnNum(ctx, fam, c.demand, i, 'the demand');
        if (i >= 0) intervals.push(iv);
      }
      countNonzeros(ctx, intervals.length);
      if (c.kind === 'no_overlap') return { t: 'no_overlap', intervals };
      const cap = resolveNum(ctx, c.capacity, env, 'the capacity');
      if (cap.v < 0) fail('SIZE_INVALID', `${ctx.where}: the capacity must not be negative.`);
      return { t: 'cumulative', intervals, capacity: cap.v };
    }
    default:
      fail('BAD_CONSTRAINT_KIND', `${ctx.where}: unknown kind.`);
  }
}

/** The for_each entries of a constraint or the objective (checked: may_be_empty is a boolean, for_each non-empty). */
function scopeEntries(ctx, c) {
  if (Object.hasOwn(c, 'may_be_empty') && typeof c.may_be_empty !== 'boolean') fail('MODEL_SHAPE', `${ctx.where}: "may_be_empty" must be true or false.`);
  if (!Object.hasOwn(c, 'for_each')) return [];
  if (!Array.isArray(c.for_each) || c.for_each.length === 0) fail('MODEL_SHAPE', `${ctx.where}: "for_each" must be a non-empty list.`);
  return c.for_each;
}

/** Expand a for_each join under the per-constraint and whole-model caps; the rows count toward the model total. */
function joinRows(ctx, entries) {
  const cap = Math.min(ctx.lim.maxJoinPerConstraint, ctx.lim.maxJoinTotal - ctx.joinTotal);
  const capWhat = cap < ctx.lim.maxJoinPerConstraint
    ? `the model's for_each rows pass ${ctx.lim.maxJoinTotal} in all.`
    : `for_each gives more than ${ctx.lim.maxJoinPerConstraint} rows.`;
  const envs = expandJoin(ctx, entries, [new Map()], cap, capWhat);
  if (envs.length > cap) fail('JOIN_TOO_BIG', `${ctx.where}: ${capWhat}`);
  ctx.joinTotal += envs.length;
  return envs;
}

/** Placeholder bindings for a may_be_empty rule with no rows, so its shape is still checked. */
function dryEnv(ctx, entries) {
  return expandJoin(ctx, entries, [new Map()], Infinity, '')[0];
}

/** m4: a sum_over that matched 0 rows over the whole constraint / objective is noted and marked, never silent. */
function finishSums(ctx, label, out) {
  const sums = ctx.sums;
  ctx.sums = null;
  if (!sums) return;
  const empty = [...sums].filter(([, n]) => n === 0).map(([k]) => k).sort((a, b) => a - b);
  if (empty.length === 0) return;
  for (const k of empty) ctx.notes.push(`sum_over of ${label} matched 0 rows (term ${k + 1}).`);
  out.empty_sum_over = empty;
}

function groundConstraint(ctx, c) {
  ctx.where = `Constraint ${c.name}`;
  if (typeof c.kind !== 'string' || !Object.hasOwn(KIND_KEYS, c.kind)) {
    fail('BAD_CONSTRAINT_KIND', `${ctx.where}: "kind" must be one of ${Object.keys(KIND_KEYS).join(', ')}.`);
  }
  checkKeys(c, [...COMMON_KEYS, ...KIND_KEYS[c.kind]], ['name', 'kind', ...KIND_KEYS[c.kind]], `constraint ${c.name}`);
  const entries = scopeEntries(ctx, c);
  const envs = joinRows(ctx, entries);

  if (envs.length === 0 && c.may_be_empty !== true) fail('EMPTY_JOIN', `${ctx.where}: its for_each matches no rows of the facts file, so it would apply to nothing; say "may_be_empty": true if that is meant.`);

  const rows = [];
  ctx.sums = new Map();
  if (envs.length === 0) {
    // Check the shape over placeholder bindings so a rule with no rows is still a well-formed rule.
    ctx.dry = true;
    try {
      groundRow(ctx, c, dryEnv(ctx, entries));
    } finally {
      ctx.dry = false;
    }
    ctx.notes.push(`${ctx.where} applies to 0 rows (may_be_empty).`);
  } else {
    for (const env of envs) rows.push(groundRow(ctx, c, env));
  }
  const out = { name: c.name, kind: c.kind, applies: envs.length, rows };
  finishSums(ctx, c.name, out);
  return out;
}

function namesBoundBy(entries) {
  const s = new Set();
  for (const e of entries) {
    if (isPlainObject(e) && Array.isArray(e.bind)) for (const n of e.bind) if (typeof n === 'string') s.add(n);
  }
  return s;
}

/**
 * Names in an objective term, checked before anything is expanded: every name must be bound by the objective's
 * for_each or the term's own sum_over, and a sum_over must bind at least one new name the term uses.
 */
function checkObjectiveTerm(t, k, outer) {
  if (!Array.isArray(t) || (t.length !== 3 && t.length !== 4)) {
    fail('MODEL_SHAPE', 'An objective term must be [coef, family, args] or [coef, family, args, {"sum_over": ...}].');
  }
  const [coef, , args, extra] = t;
  const inner = t.length === 4 && isPlainObject(extra) && isPlainObject(extra.sum_over) ? namesBoundBy([extra.sum_over]) : new Set();
  const bound = (n) => typeof n === 'string' && (outer.has(n) || inner.has(n));
  const used = new Set();
  if (isPlainObject(coef) && Object.hasOwn(coef, 'from')) {
    if (!bound(coef.from)) {
      fail('OBJECTIVE_COEF_NOT_LITERAL', `The objective: term ${k + 1}'s coefficient names "${show(coef.from)}", which is not bound; an objective coefficient must be a whole number or {"from": "<a name bound by the objective's for_each or the term's sum_over>"}.`);
    }
    used.add(coef.from);
  }
  if (Array.isArray(args)) {
    for (const a of args) {
      if (a === '_' || (typeof a === 'string' && !bound(a))) {
        fail('OBJECTIVE_NOT_CONSTANT', `The objective: term ${k + 1} uses "${show(a)}", which is not bound (bind it in the objective's for_each or the term's sum_over, or write {"const": ...}).`);
      }
      if (typeof a === 'string') used.add(a);
    }
  }
  const fresh = [...inner].filter((n) => !outer.has(n));
  if (fresh.length > 0 && !fresh.some((n) => used.has(n))) {
    fail('MODEL_SHAPE', `The objective: term ${k + 1}'s sum_over binds ${fresh.join(', ')}, but the term uses none of them, so it would only repeat the same term once per row; use its names or drop the sum_over.`);
  }
}

function groundObjective(ctx, o) {
  ctx.where = 'The objective';
  checkKeys(o, ['sense', 'terms', 'for_each', 'may_be_empty'], ['sense', 'terms'], 'the objective');
  if (o.sense !== 'min' && o.sense !== 'max') fail('BAD_OBJECTIVE', 'The objective\'s "sense" must be "min" or "max".');
  if (!Array.isArray(o.terms) || o.terms.length === 0) fail('MODEL_SHAPE', 'The objective\'s "terms" must be a non-empty list.');
  const entries = scopeEntries(ctx, o);
  const outer = namesBoundBy(entries);
  o.terms.forEach((t, k) => checkObjectiveTerm(t, k, outer));

  const envs = joinRows(ctx, entries);
  if (envs.length === 0 && o.may_be_empty !== true) fail('EMPTY_JOIN', `${ctx.where}: its for_each matches no rows of the facts file, so it would add up nothing; say "may_be_empty": true if that is meant.`);

  const raw = [];
  ctx.sums = new Map();
  if (envs.length === 0) {
    ctx.dry = true;
    try {
      const env = dryEnv(ctx, entries);
      const scratch = []; // dry terms are only checked; none of them is part of the objective
      o.terms.forEach((t, k) => expandTerm(ctx, t, env, scratch, k));
    } finally {
      ctx.dry = false;
    }
    ctx.notes.push(`${ctx.where} applies to 0 rows (may_be_empty), so it is 0 for every plan.`);
  } else {
    // The objective is the SUM of its terms over every for_each row (one row when there is no for_each).
    for (const env of envs) {
      o.terms.forEach((t, k) => expandTerm(ctx, t, env, raw, k));
      if (raw.length > ctx.lim.maxNonzeros) fail('TOO_MANY_NONZEROS', `${ctx.where} expands to more than ${ctx.lim.maxNonzeros} terms before merging.`);
    }
  }
  const { terms } = mergeTerms(ctx, raw);
  const out = { sense: o.sense, terms };
  finishSums(ctx, 'the objective', out);
  return out;
}
