// solver tools: plain words, written by code (design .a42-design.md D6; guard S7). renderQsolve turns a `qsolve/1`
// model into one sentence per family declaration (marked "introduced by the AI"), one per constraint and one for the
// objective, each from a fixed template per kind, over the model's own names. renderConditions does the same for
// validated SMT conditions, from their AST only (never the model's raw text). No model writes any of these words.
// Every field of every constraint kind appears in its sentence (S7), so a person reading the sentences sees exactly
// what was solved. Numbers are marked by where they came from (binding row B4): a literal number is "(number typed by
// the AI)"; a {"from": name} or {"column": name} value is "(from the facts file)". The model's forms are used for this
// marking (the ground model's `src` marks say the same for coefficients and right-hand sides, but merging terms can
// join a literal and a fact value into one). The renderer never calls a plan "best": an objective is said as "as small
// / as large as possible". It tolerates malformed input (a test renders models mutated past validation) and never
// throws on it.

const AI = '(number typed by the AI)';
const FACT = '(from the facts file)';
const OP_WORDS = { '<=': 'is at most', '>=': 'is at least', '==': 'equals' };

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function j(v) {
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch {
    return String(v);
  }
}

function nameWords(v) {
  return typeof v === 'string' ? v : `${j(v)} (not a valid name)`;
}

/** A term or pattern argument: a bound name as the name, a constant as its value, "_" as "(any)". */
function argWords(a) {
  if (a === '_') return '(any)';
  if (typeof a === 'string') return a;
  if (isPlainObject(a) && Object.hasOwn(a, 'const')) return j(a.const);
  return `${j(a)} (not a valid argument)`;
}

function callWords(family, args) {
  const inner = Array.isArray(args) ? args.map(argWords).join(', ') : `${j(args)} (not a valid argument list)`;
  return `${nameWords(family)}(${inner})`;
}

/** A coefficient, right-hand side or capacity: a literal number or {"from": "<bound name>"}. */
function numWords(x) {
  if (typeof x === 'number') return `${x} ${AI}`;
  if (isPlainObject(x) && typeof x.from === 'string') return `${x.from} ${FACT}`;
  return `${j(x)} (not a valid number)`;
}

/** A size or demand: a literal number or {"column": "<column of the family's relation>"}. */
function columnWords(x) {
  if (typeof x === 'number') return `${x} ${AI}`;
  if (isPlainObject(x) && typeof x.column === 'string') return `the ${x.column} column of its row ${FACT}`;
  return `${j(x)} (not a valid number)`;
}

function entryWords(e) {
  if (!isPlainObject(e)) return `${j(e)} (not a valid relation entry)`;
  const bind = Array.isArray(e.bind) ? e.bind.map(nameWords).join(', ') : `${j(e.bind)} (not a valid bind list)`;
  return `${nameWords(e.rel)} (${bind})`;
}

/** `emptySum`: the ground model says this term's sum_over matched 0 rows in all. */
function termWords(t, emptySum) {
  if (!Array.isArray(t)) return `${j(t)} (not a valid term)`;
  const [coef, family, args, extra] = t;
  const core = `${numWords(coef)} × ${callWords(family, args)}`;
  let words = core;
  if (t.length >= 4) {
    if (isPlainObject(extra) && Object.hasOwn(extra, 'sum_over')) {
      words = `[sum over every matching row of ${entryWords(extra.sum_over)} of ${core}]`;
      if (emptySum) words += ' (sums over 0 rows)';
    } else {
      words = `${core} with ${j(extra)} (not valid)`;
    }
  }
  if (t.length > 4) words += ` and ${j(t.slice(4))} (not valid)`;
  return words;
}

/** `empty`: a Set of term positions whose sum_over matched 0 rows (from the ground's `empty_sum_over`). */
function termsWords(terms, empty = new Set()) {
  if (!Array.isArray(terms)) return `${j(terms)} (not a valid list of terms)`;
  if (terms.length === 0) return 'nothing (no terms)';
  return terms.map((t, k) => termWords(t, empty.has(k))).join(' + ');
}

/** The ground's `empty_sum_over` positions (m4) as a Set; empty when absent or malformed. */
function emptySums(g) {
  return new Set(g && Array.isArray(g.empty_sum_over) ? g.empty_sum_over.filter(Number.isInteger) : []);
}

function opWords(op) {
  return typeof op === 'string' && Object.hasOwn(OP_WORDS, op) ? OP_WORDS[op] : `${j(op)} (not a valid comparison)`;
}

/** The linear-kind renderer: terms, comparison, right-hand side. Also used for the "then" part of implies. */
function linearWords(spec, empty) {
  if (!isPlainObject(spec)) return `${j(spec)} (not a valid linear rule)`;
  const parts = [termsWords(spec.terms, empty), opWords(spec.op)];
  parts.push(numWords(spec.rhs));
  return parts.join(' ');
}

function scopeWords(c) {
  if (!Object.hasOwn(c, 'for_each')) return 'applied once (no for_each)';
  if (!Array.isArray(c.for_each)) return `for each of ${j(c.for_each)} (not valid)`;
  if (c.for_each.length === 0) return 'for every row of nothing (an empty for_each)';
  return `for every row of ${c.for_each.map(entryWords).join(' joined with ')}`;
}

function bodyWords(c, empty) {
  switch (c.kind) {
    case 'linear':
      return linearWords(c, empty);
    case 'implies': {
      const cond = Array.isArray(c.if) ? callWords(c.if[0], c.if[1]) + (c.if.length > 2 ? ` and ${j(c.if.slice(2))} (not valid)` : '') : `${j(c.if)} (not a valid condition)`;
      return `if ${cond} is yes, then ${linearWords(c.then, empty)}`;
    }
    case 'exactly_one':
      return `exactly one of the ${nameWords(c.family)} values matching ${callWords(c.family, c.args)} is yes`;
    case 'at_most_one':
      return `at most one of the ${nameWords(c.family)} values matching ${callWords(c.family, c.args)} is yes`;
    case 'all_different':
      return `the ${nameWords(c.family)} values matching ${callWords(c.family, c.args)} are all different`;
    case 'no_overlap':
      return `the intervals of ${nameWords(c.family)} matching ${callWords(c.family, c.pattern)} never overlap; each starts at its ${nameWords(c.family)} value and lasts ${columnWords(c.size)} (an interval of length 0 conflicts with nothing)`;
    case 'cumulative':
      return `for the intervals of ${nameWords(c.family)} matching ${callWords(c.family, c.pattern)}, each starting at its ${nameWords(c.family)} value, lasting ${columnWords(c.size)} and using ${columnWords(c.demand)}, the total use at any moment is at most ${numWords(c.capacity)}`;
    default:
      return `kind ${j(c.kind)} is not a known kind; the rule as written: ${j(c)}`;
  }
}

function appliesWords(c, groundByName) {
  const g = typeof c.name === 'string' ? groundByName.get(c.name) : undefined;
  if (!g || !Number.isInteger(g.applies)) return 'applies to an unknown number of rows (not in the expanded model)';
  return `applies to ${g.applies} ${g.applies === 1 ? 'row' : 'rows'}`;
}

function emptyWords(c) {
  if (!Object.hasOwn(c, 'may_be_empty') || c.may_be_empty === false) return '';
  if (c.may_be_empty === true) return ' (may_be_empty: allowed to apply to none)';
  return ` (may_be_empty: ${j(c.may_be_empty)}, not valid)`;
}

function constraintWords(c, groundByName) {
  if (!isPlainObject(c)) return `Rule ${j(c)} (not a valid rule).`;
  const g = typeof c.name === 'string' ? groundByName.get(c.name) : undefined;
  return `Rule ${nameWords(c.name)}: ${scopeWords(c)}, ${bodyWords(c, emptySums(g))} — ${appliesWords(c, groundByName)}${emptyWords(c)}.`;
}

function familyWords(f) {
  if (!isPlainObject(f)) return `Family ${j(f)} (not a valid family) (introduced by the AI).`;
  let what;
  if (f.kind === 'bool') what = 'one yes/no value';
  else if (isPlainObject(f.kind) && Array.isArray(f.kind.int) && f.kind.int.length === 2) {
    what = `one whole number from ${j(f.kind.int[0])} to ${j(f.kind.int[1])}`;
  } else what = `one value of kind ${j(f.kind)} (not a valid kind)`;
  return `Family ${nameWords(f.family)}: ${what} for every row of ${nameWords(f.over)} (introduced by the AI).`;
}

/**
 * The objective: its terms (each marked by its number's form, with sum_over as in rules); with for_each it is said
 * as "the total, for every row of ..., of <terms>"; may_be_empty and empty sum_overs are said as for rules.
 */
function objectiveWords(o, g) {
  if (!isPlainObject(o)) return `Objective: ${j(o)} (not a valid objective).`;
  let aim;
  if (o.sense === 'min') aim = 'make this as small as possible';
  else if (o.sense === 'max') aim = 'make this as large as possible';
  else aim = `${j(o.sense)} (not a valid sense) this`;
  const terms = termsWords(o.terms, emptySums(g));
  const body = Object.hasOwn(o, 'for_each') ? `the total, ${scopeWords(o)}, of ${terms}` : terms;
  return `Objective: ${aim}: ${body}${emptyWords(o)}.`;
}

/**
 * Plain words for a `qsolve/1` model. `ground` is the expanded model from validateQsolve (its constraints'
 * `applies` counts give "applies to N rows", matched by constraint name).
 * @returns {{sentences: string[], text: string}}
 */
export function renderQsolve(model, ground) {
  const sentences = [];
  if (isPlainObject(model) && Object.hasOwn(model, 'abstain')) {
    sentences.push(`The AI wrote no model and gave this reason: ${j(model.abstain)}.`);
    return { sentences, text: sentences.join('\n') };
  }
  const m = isPlainObject(model) ? model : {};
  const groundByName = new Map();
  if (ground && Array.isArray(ground.constraints)) {
    for (const g of ground.constraints) if (g && typeof g.name === 'string') groundByName.set(g.name, g);
  }
  for (const f of Array.isArray(m.families) ? m.families : []) sentences.push(familyWords(f));
  for (const c of Array.isArray(m.constraints) ? m.constraints : []) sentences.push(constraintWords(c, groundByName));
  if (Object.hasOwn(m, 'objective') && m.objective !== undefined) sentences.push(objectiveWords(m.objective, ground && isPlainObject(ground.objective) ? ground.objective : null));
  else sentences.push('No objective: any plan that keeps every rule will do.');
  return { sentences, text: sentences.join('\n') };
}

// ---- SMT conditions ----

const CMP_WORDS = { '<': 'is less than', '<=': 'is at most', '>': 'is more than', '>=': 'is at least' };

function isAtom(n) {
  return isPlainObject(n) && (n.type === 'int' || n.type === 'bool' || n.type === 'sym');
}

function wrap(n) {
  return isAtom(n) ? condWords(n) : `(${condWords(n)})`;
}

function condWords(n) {
  if (!isPlainObject(n)) return '(an unrecognised part)';
  switch (n.type) {
    case 'int':
      return String(n.value);
    case 'bool':
      return n.value ? 'true' : 'false';
    case 'sym':
      return nameWords(n.name);
    case 'fun':
      return `${nameWords(n.op)} of (${(n.args || []).map(condWords).join('; ')})`;
    case 'app':
      break;
    default:
      return '(an unrecognised part)';
  }
  const a = Array.isArray(n.args) ? n.args : [];
  switch (n.op) {
    case 'and':
      return `all of (${a.map(condWords).join('; ')})`;
    case 'or':
      return `at least one of (${a.map(condWords).join('; ')})`;
    case 'not':
      return `not (${a.map(condWords).join('; ')})`;
    case '=>':
      return `if ${wrap(a[0])} then ${wrap(a[1])}`;
    case '=':
      return a.map(wrap).join(' equals ');
    case 'distinct':
      return `all different (${a.map(condWords).join('; ')})`;
    case '<':
    case '<=':
    case '>':
    case '>=':
      return `${wrap(a[0])} ${CMP_WORDS[n.op]} ${wrap(a[1])}`;
    case '+':
      return a.map(wrap).join(' plus ');
    case '-':
      return a.length === 1 ? `minus ${wrap(a[0])}` : a.map(wrap).join(' minus ');
    case '*':
      return a.map(wrap).join(' times ');
    case 'ite':
      return `if ${wrap(a[0])} then ${wrap(a[1])}, otherwise ${wrap(a[2])}`;
    default:
      return `(the operator ${j(n.op)}, not a known one)`;
  }
}

/** "a whole number from 0 to 10" / "of at least 0" / "of at most 10" / "(any)", from optional bounds. */
function intRangeWords(lo, hi) {
  const has = (v) => v !== undefined && v !== null;
  if (has(lo) && has(hi)) return `a whole number from ${j(lo)} to ${j(hi)}`;
  if (has(lo)) return `a whole number of at least ${j(lo)}`;
  if (has(hi)) return `a whole number of at most ${j(hi)}`;
  return 'any whole number';
}

function scalarDeclWords(s) {
  if (!isPlainObject(s)) return `${j(s)} (not a valid declaration) (introduced by the AI)`;
  let what;
  if (s.kind === 'bool') what = 'a yes/no value';
  else if (s.kind === 'int') what = intRangeWords(s.lo, s.hi);
  else what = `a value of kind ${j(s.kind)} (not a valid kind)`;
  return `${nameWords(s.name)}: ${what} (introduced by the AI)`;
}

/** "one whole number from 0 to 3" / "one whole number of at least 0" / "one whole number (any)". */
function oneIntWords(lo, hi) {
  const w = intRangeWords(lo, hi);
  if (w === 'any whole number') return 'one whole number (any)';
  return `one ${w.replace(/^a /, '')}`;
}

function familyDeclWords(f) {
  if (!isPlainObject(f)) return `Family ${j(f)} (not a valid family) (introduced by the AI)`;
  let what;
  if (f.kind === 'bool') what = 'one yes/no value';
  else if (f.kind === 'int') what = oneIntWords();
  else if (isPlainObject(f.kind) && Array.isArray(f.kind.int) && f.kind.int.length === 2) what = oneIntWords(f.kind.int[0], f.kind.int[1]);
  else what = `one value of kind ${j(f.kind)} (not a valid kind)`;
  const rows = Number.isInteger(f.rows) ? ` (${f.rows} ${f.rows === 1 ? 'row' : 'rows'})` : '';
  return `Family ${nameWords(f.family)}: ${what} for every row of ${nameWords(f.over)}${rows} (introduced by the AI)`;
}

/** Said after the declarations: a clash (and an example) is only about values inside these ranges. */
export const DECLARED_RANGES_LINE = 'A clash holds given these declared ranges.';

/**
 * Plain words for validated SMT conditions (`validateConditions(...).items`: `{label, ast, printed}`), from the AST
 * with a fixed template per operator. `printed` and the raw text are never used.
 * `decls` (optional, `{scalars: [{name, kind, lo?, hi?}], families: [{family, over, kind, rows?}]}`) are the symbols
 * the AI declared: each is said BEFORE the conditions (they are asserted too, so they are rules the person must see),
 * followed by DECLARED_RANGES_LINE. `conditionSentences` holds the condition sentences only, in item order.
 * @returns {{sentences: string[], conditionSentences: string[], text: string}}
 */
export function renderConditions(items, decls) {
  if (!Array.isArray(items)) throw new TypeError('renderConditions: items must be a list');
  const conditionSentences = items.map((it, i) => {
    const label = it && typeof it.label === 'string' ? it.label : `c${i + 1}`;
    return `${label}: ${condWords(it ? it.ast : undefined)}`;
  });
  const declSentences = [];
  if (isPlainObject(decls)) {
    for (const s of Array.isArray(decls.scalars) ? decls.scalars : []) declSentences.push(scalarDeclWords(s));
    for (const f of Array.isArray(decls.families) ? decls.families : []) declSentences.push(familyDeclWords(f));
  }
  if (declSentences.length > 0) declSentences.push(DECLARED_RANGES_LINE);
  const sentences = [...declSentences, ...conditionSentences];
  return { sentences, conditionSentences, text: sentences.join('\n') };
}
