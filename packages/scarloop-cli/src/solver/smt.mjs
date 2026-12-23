// solver tools: SMT condition validation for `scarloop_smt`. Implements design .a42-design.md D5.2 (conditions as an
// allowlisted AST over host-declared symbols, host labels c1..cN), D3 ("fixed from the trial: the scanner"), guards S1
// (parse, never scan) and S14 (the printed form is what Z3 sees).
//
// How it works, in order, for each condition string:
//   1. length cap (CONDITION_TOO_LONG);
//   2. tokenizer: only "(", ")", whitespace and atom characters [A-Za-z0-9_+-*<>=] exist; anything else is FORBIDDEN_CHAR
//      (this covers | "; ! #: backslash, control characters and all non-ASCII). Whitespace = space, tab, newline,
//      carriage
//      return; every other control character is refused. Whitespace is allowed because the raw text is never passed on,
//      only the printed AST. An atom that is an SMT command or binder (let, forall, assert, declare-*, set-*, check*...)
//      is FORBIDDEN_KEYWORD;
//   3. parser: exactly ONE expression; unbalanced brackets or anything after it is PARSE_ERROR; depth > 64 is TOO_DEEP,
//      > 2000 nodes is TOO_MANY_NODES;
//   4. typing over Int and Bool with the operator allowlist and ONLY env.symbols (UNKNOWN_SYMBOL, BAD_ARITY,
//      SORT_MISMATCH, NONLINEAR, LITERAL_TOO_LARGE, NOT_BOOLEAN);
//   5. printAst: canonical text, the only text later handed to Z3.
// Shapes chosen so the printed form is exactly what Z3 re-prints after parsing it (S14):
//   - comparisons < <= > >= and => take exactly two arguments (SMT-LIB chains them; Z3 would rewrite a chain);
//   - and, or, + take two or more (no one-argument forms);
//   - n-ary (= a b c) becomes (and (= a b) (= b c)) and n-ary (- a b c) becomes (- (- a b) c), as Z3's own parser does;
//   - a negative literal prints as (- 5); unary minus applied to a literal is folded into the literal; -0 prints as 0.
// Refusals are plain objects {ok:false, code, message, index}; nothing here throws on bad input.

export const SMT_LIMITS = Object.freeze({ maxConditions: 500, maxNodes: 2000, maxDepth: 64, maxConditionChars: 8000 });

const OPS = new Set(['and', 'or', 'not', '=>', '=', 'distinct', '<', '<=', '>', '>=', '+', '-', '*', 'ite']);
const FORBIDDEN_KEYWORDS = new Set([
  'let', 'forall', 'exists', 'declare-const', 'declare-fun', 'define-fun', 'push', 'pop', 'set-option', 'set-info',
  'set-logic', 'check-sat', 'get-model', 'assert', 'lambda', 'match', 'par', 'as', 'exit', 'reset', 'echo',
]);
const FORBIDDEN_PREFIXES = ['set-', 'check', 'declare-', 'define-', 'get-'];
const WHITESPACE = new Set([' ', '\t', '\n', '\r']);
const ATOM_CHAR = /^[A-Za-z0-9_+\-*<>=]$/;
const INT_RE = /^-?[0-9]+$/;
const NAME_RE = /^[a-z][a-z0-9_]*$/;
const MAX_NAME_CHARS = 256;
const MAX_LITERAL_DIGITS = 15;
const MAX_FUN_PARAMS = 16;
const SORTS = new Set(['int', 'bool']);
const SORT_WORDS = { int: 'a whole number', bool: 'a yes/no value' };
const SYMBOL_SPEC_KEYS = new Set(['kind', 'lo', 'hi', 'params', 'sort']);
const REQUEST_KEYS = new Set(['schema', 'conditions']);

function refuse(code, message, index = null) {
  return { ok: false, code, message, index };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isForbiddenKeyword(text) {
  const t = text.toLowerCase();
  return FORBIDDEN_KEYWORDS.has(t) || FORBIDDEN_PREFIXES.some((p) => t.startsWith(p));
}

function isReservedName(name) {
  return OPS.has(name) || name === 'true' || name === 'false' || isForbiddenKeyword(name);
}

function describeChar(ch) {
  const code = ch.charCodeAt(0);
  const hex = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  if (code < 0x20 || code === 0x7f) return `a control character (${hex})`;
  if (code > 0x7e) return `the character ${hex}`;
  return `the character ${ch}`;
}

// ---- env (host-supplied symbols) ----

function checkSymbolSpec(name, spec) {
  if (name.length > MAX_NAME_CHARS || !NAME_RE.test(name)) {
    return `symbol name ${JSON.stringify(name)} must be lower-case letters, digits and _ and start with a letter`;
  }
  if (isReservedName(name)) return `symbol name ${JSON.stringify(name)} is reserved`;
  if (!isPlainObject(spec)) return `symbol ${name} needs a description {kind, ...}`;
  for (const key of Object.keys(spec)) if (!SYMBOL_SPEC_KEYS.has(key)) return `symbol ${name} has an unknown field ${key}`;
  if (spec.kind === 'int' || spec.kind === 'bool') {
    if (spec.params !== undefined || spec.sort !== undefined) return `symbol ${name} is a value and cannot have params or sort`;
    if (spec.kind === 'bool' && (spec.lo !== undefined || spec.hi !== undefined)) return `yes/no symbol ${name} cannot have lo/hi`;
    for (const k of ['lo', 'hi']) {
      if (spec[k] !== undefined && !Number.isSafeInteger(spec[k])) return `symbol ${name}: ${k} must be a whole number`;
    }
    if (spec.lo !== undefined && spec.hi !== undefined && spec.lo > spec.hi) return `symbol ${name}: lo is above hi`;
    return null;
  }
  if (spec.kind === 'fun') {
    if (spec.lo !== undefined || spec.hi !== undefined) return `function ${name} cannot have lo/hi`;
    if (!Array.isArray(spec.params) || spec.params.length < 1 || spec.params.length > MAX_FUN_PARAMS) {
      return `function ${name} needs 1 to ${MAX_FUN_PARAMS} params`;
    }
    if (!spec.params.every((p) => SORTS.has(p))) return `function ${name}: every param must be 'int' or 'bool'`;
    if (!SORTS.has(spec.sort)) return `function ${name}: sort must be 'int' or 'bool'`;
    return null;
  }
  return `symbol ${name}: kind must be 'int', 'bool' or 'fun'`;
}

function checkEnv(env) {
  if (!isPlainObject(env) || !isPlainObject(env.symbols)) {
    return refuse('BAD_ENV', 'the host must supply env.symbols, the only names a condition may use');
  }
  for (const [name, spec] of Object.entries(env.symbols)) {
    const problem = checkSymbolSpec(name, spec);
    if (problem) return refuse('BAD_ENV', problem);
  }
  return null;
}

// ---- tokenizer ----

function tokenize(src, label) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (WHITESPACE.has(ch)) { i++; continue; }
    if (ch === '(' || ch === ')') { tokens.push({ t: ch, start: i, end: i + 1 }); i++; continue; }
    if (!ATOM_CHAR.test(ch)) return refuse('FORBIDDEN_CHAR', `${label}: ${describeChar(ch)} is not allowed in a condition`);
    let j = i;
    while (j < src.length && ATOM_CHAR.test(src[j])) j++;
    const text = src.slice(i, j);
    if (isForbiddenKeyword(text)) {
      return refuse('FORBIDDEN_KEYWORD', `${label}: "${text}" is not allowed; a condition is one expression, never a command or binder`);
    }
    tokens.push({ t: 'atom', text, start: i, end: j });
    i = j;
  }
  return { ok: true, tokens };
}

// ---- parser (tokens -> raw tree) ----

function parseExpr(tokens, st, depth, label) {
  const tok = tokens[st.pos];
  if (!tok) return refuse('PARSE_ERROR', `${label}: the condition ends early; a "(" is not closed`);
  if (++st.nodes > SMT_LIMITS.maxNodes) {
    return refuse('TOO_MANY_NODES', `${label}: more than ${SMT_LIMITS.maxNodes} parts in one condition`);
  }
  if (tok.t === ')') return refuse('PARSE_ERROR', `${label}: a ")" has no matching "("`);
  if (tok.t === 'atom') {
    st.pos++;
    return { ok: true, node: { k: 'atom', text: tok.text, start: tok.start, end: tok.end } };
  }
  if (depth + 1 > SMT_LIMITS.maxDepth) {
    return refuse('TOO_DEEP', `${label}: brackets nested deeper than ${SMT_LIMITS.maxDepth}`);
  }
  st.pos++;
  const items = [];
  for (;;) {
    const next = tokens[st.pos];
    if (!next) return refuse('PARSE_ERROR', `${label}: a "(" is not closed`);
    if (next.t === ')') {
      st.pos++;
      return { ok: true, node: { k: 'list', items, start: tok.start, end: next.end } };
    }
    const r = parseExpr(tokens, st, depth + 1, label);
    if (!r.ok) return r;
    items.push(r.node);
  }
}

function parseTokens(tokens, label) {
  if (tokens.length === 0) return refuse('PARSE_ERROR', `${label}: the condition is empty`);
  const st = { pos: 0, nodes: 0 };
  const r = parseExpr(tokens, st, 0, label);
  if (!r.ok) return r;
  if (st.pos !== tokens.length) return refuse('PARSE_ERROR', `${label}: there is more text after the one expression a condition may hold`);
  return r;
}

// ---- typing (raw tree -> AST) ----

const ok = (node) => ({ ok: true, node });
const app = (op, args, sort) => ({ type: 'app', op, args, sort });

function isConstant(node) {
  if (node.type === 'int') return true;
  return node.type === 'app' && (node.op === '+' || node.op === '-' || node.op === '*') && node.args.every(isConstant);
}

function buildAtom(raw, env, label) {
  const text = raw.text;
  if (INT_RE.test(text)) {
    const digits = text.length - (text[0] === '-' ? 1 : 0);
    if (digits > MAX_LITERAL_DIGITS) {
      return refuse('LITERAL_TOO_LARGE', `${label}: the number ${text} has more than ${MAX_LITERAL_DIGITS} digits`);
    }
    return ok({ type: 'int', value: BigInt(text).toString(), sort: 'int' });
  }
  if (text === 'true' || text === 'false') return ok({ type: 'bool', value: text === 'true', sort: 'bool' });
  if (OPS.has(text)) return refuse('PARSE_ERROR', `${label}: "${text}" is an operator; write it first inside brackets: (${text} ...)`);
  if (!NAME_RE.test(text)) return refuse('PARSE_ERROR', `${label}: "${text}" is not a number, true/false, or a valid name`);
  if (!Object.hasOwn(env.symbols, text)) return refuse('UNKNOWN_SYMBOL', `${label}: "${text}" is not a name Scarloop declared for this problem`);
  const spec = env.symbols[text];
  if (spec.kind === 'fun') return refuse('BAD_ARITY', `${label}: "${text}" is a function; write it as (${text} ...)`);
  return ok({ type: 'sym', name: text, sort: spec.kind });
}

function applyFun(name, spec, args, label) {
  if (args.length !== spec.params.length) {
    return refuse('BAD_ARITY', `${label}: "${name}" takes ${spec.params.length} argument(s), got ${args.length}`);
  }
  for (let i = 0; i < args.length; i++) {
    if (args[i].sort !== spec.params[i]) {
      return refuse('SORT_MISMATCH', `${label}: argument ${i + 1} of "${name}" must be ${SORT_WORDS[spec.params[i]]}, not ${SORT_WORDS[args[i].sort]}`);
    }
  }
  return ok({ type: 'fun', op: name, args, sort: spec.sort });
}

function applyOp(op, args, label) {
  const n = args.length;
  const arity = (good, want) => (good ? null : refuse('BAD_ARITY', `${label}: "${op}" takes ${want}, got ${n}`));
  const allSort = (sort) => {
    const i = args.findIndex((a) => a.sort !== sort);
    return i < 0 ? null : refuse('SORT_MISMATCH', `${label}: argument ${i + 1} of "${op}" must be ${SORT_WORDS[sort]}, not ${SORT_WORDS[args[i].sort]}`);
  };
  const sameSort = () => {
    const i = args.findIndex((a) => a.sort !== args[0].sort);
    return i < 0 ? null : refuse('SORT_MISMATCH', `${label}: every argument of "${op}" must be the same kind; argument ${i + 1} is ${SORT_WORDS[args[i].sort]}, argument 1 is ${SORT_WORDS[args[0].sort]}`);
  };
  let e;
  switch (op) {
    case 'and': case 'or':
      if ((e = arity(n >= 2, 'two or more arguments') || allSort('bool'))) return e;
      return ok(app(op, args, 'bool'));
    case 'not':
      if ((e = arity(n === 1, 'one argument') || allSort('bool'))) return e;
      return ok(app(op, args, 'bool'));
    case '=>':
      if ((e = arity(n === 2, 'two arguments') || allSort('bool'))) return e;
      return ok(app(op, args, 'bool'));
    case '=':
      if ((e = arity(n >= 2, 'two or more arguments') || sameSort())) return e;
      if (n === 2) return ok(app('=', args, 'bool'));
      return ok(app('and', args.slice(1).map((a, i) => app('=', [args[i], a], 'bool')), 'bool'));
    case 'distinct':
      if ((e = arity(n >= 2, 'two or more arguments') || sameSort())) return e;
      return ok(app(op, args, 'bool'));
    case '<': case '<=': case '>': case '>=':
      if ((e = arity(n === 2, 'two arguments') || allSort('int'))) return e;
      return ok(app(op, args, 'bool'));
    case '+':
      if ((e = arity(n >= 2, 'two or more arguments') || allSort('int'))) return e;
      return ok(app(op, args, 'int'));
    case '-': {
      if ((e = arity(n >= 1, 'one or more arguments') || allSort('int'))) return e;
      if (n === 1) {
        const [a] = args;
        if (a.type === 'int') return ok({ type: 'int', value: (-BigInt(a.value)).toString(), sort: 'int' });
        return ok(app('-', [a], 'int'));
      }
      let acc = app('-', [args[0], args[1]], 'int');
      for (let i = 2; i < n; i++) acc = app('-', [acc, args[i]], 'int');
      return ok(acc);
    }
    case '*': {
      if ((e = arity(n >= 2, 'two or more arguments') || allSort('int'))) return e;
      if (args.filter((a) => !isConstant(a)).length > 1) {
        return refuse('NONLINEAR', `${label}: "*" may multiply by a fixed number only; two unknowns multiplied together are not allowed`);
      }
      return ok(app(op, args, 'int'));
    }
    case 'ite': {
      if ((e = arity(n === 3, 'three arguments (ite condition then else)'))) return e;
      if (args[0].sort !== 'bool') return refuse('SORT_MISMATCH', `${label}: the first argument of "ite" must be ${SORT_WORDS.bool}`);
      if (args[1].sort !== args[2].sort) return refuse('SORT_MISMATCH', `${label}: both branches of "ite" must be the same kind`);
      return ok(app(op, args, args[1].sort));
    }
    default:
      return refuse('PARSE_ERROR', `${label}: "${op}" is not an allowed operator`);
  }
}

function buildNode(raw, env, label) {
  if (raw.k === 'atom') return buildAtom(raw, env, label);
  const [head, ...rest] = raw.items;
  if (!head) return refuse('PARSE_ERROR', `${label}: "()" is empty`);
  if (head.k !== 'atom') return refuse('PARSE_ERROR', `${label}: a bracket must start with an operator or a function name`);
  const name = head.text;
  let fun = null;
  if (!OPS.has(name)) {
    if (INT_RE.test(name) || name === 'true' || name === 'false') {
      return refuse('PARSE_ERROR', `${label}: "${name}" is a value, not an operator`);
    }
    if (!NAME_RE.test(name)) return refuse('PARSE_ERROR', `${label}: "${name}" is not an allowed operator or a valid name`);
    if (!Object.hasOwn(env.symbols, name)) return refuse('UNKNOWN_SYMBOL', `${label}: "${name}" is not a name Scarloop declared for this problem`);
    fun = env.symbols[name];
    if (fun.kind !== 'fun') return refuse('BAD_ARITY', `${label}: "${name}" is a value, not a function; write it without brackets`);
  }
  const args = [];
  for (const r of rest) {
    const b = buildNode(r, env, label);
    if (!b.ok) return b;
    args.push(b.node);
  }
  return fun ? applyFun(name, fun, args, label) : applyOp(name, args, label);
}

// ---- printing ----

function printNode(n) {
  switch (n.type) {
    case 'int': return n.value.startsWith('-') ? `(- ${n.value.slice(1)})` : n.value;
    case 'bool': return n.value ? 'true' : 'false';
    case 'sym': return n.name;
    case 'app': case 'fun': return `(${n.op} ${n.args.map(printNode).join(' ')})`;
    default: throw new Error(`printAst: unknown node type ${String(n.type)}`);
  }
}

/** Canonical s-expression text of a validated AST: the only text later handed to Z3. */
export function printAst(ast) {
  return printNode(ast);
}

// ---- entry points ----

function validateOne(src, env, label) {
  if (typeof src !== 'string') return refuse('BAD_INPUT', `${label}: every condition must be text`);
  if (src.length > SMT_LIMITS.maxConditionChars) {
    return refuse('CONDITION_TOO_LONG', `${label}: longer than ${SMT_LIMITS.maxConditionChars} characters`);
  }
  const tok = tokenize(src, label);
  if (!tok.ok) return tok;
  const parsed = parseTokens(tok.tokens, label);
  if (!parsed.ok) return parsed;
  const built = buildNode(parsed.node, env, label);
  if (!built.ok) return built;
  if (built.node.sort !== 'bool') {
    return refuse('NOT_BOOLEAN', `${label}: a condition must be true or false, but this is ${SORT_WORDS[built.node.sort]}`);
  }
  // The source text of the expression, kept out of JSON and enumeration: never handed on (printAst prints the AST).
  const ast = { ...built.node };
  Object.defineProperty(ast, 'raw', { value: src.slice(parsed.node.start, parsed.node.end), enumerable: false });
  return { ok: true, ast };
}

/**
 * Validate a list of condition strings against the host's symbols.
 * @returns {{ok:true, items:{label:string, ast:object, printed:string}[], printed:string[]} | {ok:false, code:string, message:string, index:number|null}}
 */
export function validateConditions(conditions, env) {
  const badEnv = checkEnv(env);
  if (badEnv) return badEnv;
  if (!Array.isArray(conditions)) return refuse('BAD_INPUT', 'conditions must be a list of text conditions');
  if (conditions.length === 0) return refuse('BAD_INPUT', 'there are no conditions');
  if (conditions.length > SMT_LIMITS.maxConditions) {
    return refuse('TOO_MANY_CONDITIONS', `more than ${SMT_LIMITS.maxConditions} conditions (${conditions.length})`);
  }
  const items = [];
  for (let i = 0; i < conditions.length; i++) {
    const label = `c${i + 1}`;
    const r = validateOne(conditions[i], env, label);
    if (!r.ok) return { ...r, index: i };
    items.push({ label, ast: r.ast, printed: printAst(r.ast) });
  }
  return { ok: true, items, printed: items.map((it) => it.printed) };
}

/** Validate the model's request wrapper {schema:'qsmt/1', conditions:[...]}; unknown keys are refused. */
export function validateSmtRequest(obj, env) {
  if (!isPlainObject(obj)) return refuse('BAD_INPUT', 'the request must be an object {schema, conditions}');
  for (const key of Object.keys(obj)) {
    if (!REQUEST_KEYS.has(key)) return refuse('MODEL_UNKNOWN_KEY', `the request has an unknown field ${JSON.stringify(key)}`);
  }
  if (obj.schema !== 'qsmt/1') return refuse('BAD_SCHEMA', 'schema must be "qsmt/1"');
  return validateConditions(obj.conditions, env);
}
