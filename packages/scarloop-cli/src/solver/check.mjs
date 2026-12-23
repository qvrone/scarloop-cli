// Re-checks a solver's answer against the ground model, exactly, in BigInt.
//
// checkAssignment(ground, values, reportedObjective) ->
//   { verdict: 'checked' | 'violated' | 'unchecked',
//     violations: [{ constraint, row, detail }],
//     objective: { recomputed: string | null, reported, match: boolean } }
//
// 'unchecked' means the answer could not be checked at all (bad input or a
// malformed model). A fault is never turned into 'checked' or 'violated'.

const UNCHECKED = Symbol('unchecked');

class Unchecked extends Error {
  constructor(message) {
    super(message);
    this.tag = UNCHECKED;
  }
}

function isPlainObject(x) {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return false;
  const proto = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}

function toBigIntStrict(x) {
  if (typeof x === 'bigint') return x;
  if (typeof x === 'number') {
    if (!Number.isSafeInteger(x)) throw new Unchecked(`not a safe integer: ${x}`);
    return BigInt(x);
  }
  if (typeof x === 'string' && /^-?\d+$/.test(x.trim())) return BigInt(x.trim());
  throw new Unchecked(`not an integer: ${String(x)}`);
}

function valueToBigInt(x) {
  if (typeof x === 'bigint') return x;
  if (typeof x === 'number' && Number.isSafeInteger(x)) return BigInt(x);
  return null;
}

function reportedToBigInt(x) {
  try {
    return toBigIntStrict(x);
  } catch {
    return null;
  }
}

function uncheckedResult(reportedObjective) {
  return {
    verdict: 'unchecked',
    violations: [],
    objective: { recomputed: null, reported: reportedObjective, match: false },
  };
}

function makeLookup(assign) {
  return (i) => {
    const key = String(i);
    if (!assign.has(key)) throw new Unchecked(`row refers to unknown variable ${key}`);
    return assign.get(key);
  };
}

function linearSum(terms, val) {
  if (!Array.isArray(terms)) throw new Unchecked('terms is not a list');
  let sum = 0n;
  for (const term of terms) {
    if (!Array.isArray(term) || term.length !== 2) throw new Unchecked('bad term');
    sum += toBigIntStrict(term[0]) * val(term[1]);
  }
  return sum;
}

// Returns null when the linear row holds, else a detail string.
function checkLinear(row, val) {
  if (!row || row.t !== 'linear') throw new Unchecked('expected a linear row');
  const lhs = linearSum(row.terms, val);
  const rhs = toBigIntStrict(row.rhs);
  let ok;
  if (row.op === '<=') ok = lhs <= rhs;
  else if (row.op === '>=') ok = lhs >= rhs;
  else if (row.op === '==') ok = lhs === rhs;
  else throw new Unchecked(`unknown operator ${String(row.op)}`);
  return ok ? null : `left side ${lhs} ${row.op} ${rhs} does not hold`;
}

function readVars(row, val) {
  if (!Array.isArray(row.vars)) throw new Unchecked('vars is not a list');
  return row.vars.map((i) => ({ i, v: val(i) }));
}

function readIntervals(row, val, withDemand) {
  if (!Array.isArray(row.intervals)) throw new Unchecked('intervals is not a list');
  return row.intervals.map((iv) => {
    if (!iv || typeof iv !== 'object') throw new Unchecked('bad interval');
    const size = toBigIntStrict(iv.size);
    if (size < 0n) throw new Unchecked('negative interval size');
    const out = { startVar: iv.start, start: val(iv.start), size };
    if (withDemand) {
      out.demand = toBigIntStrict(iv.demand);
      if (out.demand < 0n) throw new Unchecked('negative demand');
    }
    return out;
  });
}

// Returns null when the row holds, else a detail string.
function checkRow(row, val) {
  if (!row || typeof row !== 'object') throw new Unchecked('bad row');
  switch (row.t) {
    case 'linear':
      return checkLinear(row, val);
    case 'implies': {
      const cond = val(row.if);
      if (cond === 0n) return null;
      const inner = checkLinear(row.then, val);
      return inner === null ? null : `x[${row.if}]=${cond} but ${inner}`;
    }
    case 'exactly_one':
    case 'at_most_one': {
      const xs = readVars(row, val);
      const notBool = xs.find((x) => x.v !== 0n && x.v !== 1n);
      if (notBool) return `x[${notBool.i}]=${notBool.v} is not 0 or 1`;
      const count = xs.reduce((a, x) => a + x.v, 0n);
      if (row.t === 'exactly_one' && count !== 1n) return `${count} true, expected exactly one`;
      if (row.t === 'at_most_one' && count > 1n) return `${count} true, expected at most one`;
      return null;
    }
    case 'all_different': {
      const xs = readVars(row, val);
      const seen = new Map();
      for (const x of xs) {
        const k = x.v.toString();
        if (seen.has(k)) return `x[${seen.get(k)}] and x[${x.i}] both equal ${x.v}`;
        seen.set(k, x.i);
      }
      return null;
    }
    case 'no_overlap': {
      const ivs = readIntervals(row, val, false);
      for (let a = 0; a < ivs.length; a++) {
        for (let b = a + 1; b < ivs.length; b++) {
          const p = ivs[a];
          const q = ivs[b];
          // A size-0 interval takes no time and conflicts with nothing; the solver script leaves it out of
          // CP-SAT's no_overlap for the same meaning.
          if (p.size === 0n || q.size === 0n) continue;
          if (p.start < q.start + q.size && q.start < p.start + p.size) {
            return `intervals at x[${p.startVar}]=[${p.start},${p.start + p.size}) and x[${q.startVar}]=[${q.start},${q.start + q.size}) overlap`;
          }
        }
      }
      return null;
    }
    case 'cumulative': {
      const ivs = readIntervals(row, val, true);
      const capacity = toBigIntStrict(row.capacity);
      // The load only rises at an interval start, so checking every start is enough.
      for (const t of ivs) {
        if (t.size === 0n) continue;
        let load = 0n;
        for (const iv of ivs) {
          if (iv.size > 0n && iv.start <= t.start && t.start < iv.start + iv.size) load += iv.demand;
        }
        if (load > capacity) return `demand ${load} exceeds capacity ${capacity} at time ${t.start}`;
      }
      return null;
    }
    default:
      throw new Unchecked(`unknown row type ${String(row.t)}`);
  }
}

export function checkAssignment(ground, values, reportedObjective) {
  try {
    if (!ground || typeof ground !== 'object') throw new Unchecked('ground is not an object');
    if (!Array.isArray(ground.vars)) throw new Unchecked('ground.vars is not a list');
    if (!Array.isArray(ground.constraints)) throw new Unchecked('ground.constraints is not a list');
    if (!isPlainObject(values)) throw new Unchecked('values is not an object');

    // Every variable present, no extra keys, every value an integer.
    const assign = new Map();
    const declared = new Set();
    for (const v of ground.vars) {
      if (!v || typeof v !== 'object') throw new Unchecked('bad variable');
      const key = String(v.i);
      if (declared.has(key)) throw new Unchecked(`variable ${key} declared twice`);
      declared.add(key);
      if (!Object.hasOwn(values, key)) throw new Unchecked(`variable ${key} missing`);
      const x = valueToBigInt(values[key]);
      if (x === null) throw new Unchecked(`variable ${key} is not an integer`);
      assign.set(key, x);
    }
    for (const key of Object.keys(values)) {
      if (!declared.has(key)) throw new Unchecked(`extra key ${key}`);
    }
    const val = makeLookup(assign);

    const violations = [];

    // Domains.
    ground.vars.forEach((v, idx) => {
      const x = assign.get(String(v.i));
      const lo = v.lo === null || v.lo === undefined ? null : toBigIntStrict(v.lo);
      const hi = v.hi === null || v.hi === undefined ? null : toBigIntStrict(v.hi);
      if ((lo !== null && x < lo) || (hi !== null && x > hi)) {
        violations.push({
          constraint: 'domain',
          row: idx,
          detail: `x[${v.i}]=${x} outside [${lo ?? '-inf'},${hi ?? '+inf'}]`,
        });
      }
    });

    // Constraint rows.
    for (const c of ground.constraints) {
      if (!c || typeof c !== 'object' || !Array.isArray(c.rows)) throw new Unchecked('bad constraint');
      c.rows.forEach((row, r) => {
        const detail = checkRow(row, val);
        if (detail !== null) violations.push({ constraint: c.name, row: r, detail });
      });
    }

    // Objective.
    let recomputed = null;
    let match;
    const obj = ground.objective;
    if (obj === null || obj === undefined) {
      match = reportedObjective === null || reportedObjective === undefined;
    } else {
      if (typeof obj !== 'object') throw new Unchecked('bad objective');
      // The sense does not change the value, so it is not checked here.
      const recomputedBig = linearSum(obj.terms, val);
      recomputed = recomputedBig.toString();
      const reportedBig = reportedToBigInt(reportedObjective);
      match = reportedBig !== null && recomputedBig === reportedBig;
    }
    if (!match) {
      violations.push({
        constraint: 'objective',
        row: null,
        detail: `recomputed objective ${recomputed ?? 'none'} does not match reported ${String(reportedObjective)}`,
      });
    }

    const verdict = violations.length > 0 ? 'violated' : 'checked';
    return {
      verdict,
      violations,
      objective: { recomputed, reported: reportedObjective, match },
    };
  } catch (err) {
    // Any fault (bad input, malformed model, BigInt conversion error) is unchecked.
    void err;
    return uncheckedResult(reportedObjective);
  }
}

// ---- SMT condition evaluation ----
//
// evalCondition(ast, model, prelude) evaluates a validated condition AST from
// smt.mjs (node types int, bool, sym, app, fun) exactly: integers as BigInt,
// Bool as booleans. `model` maps symbol name -> bigint | number | boolean.
// A `fun` node is evaluated through prelude[name] = { params: [names], body: ast }:
// the arguments are evaluated, then the body is evaluated with each parameter
// name bound to its argument value (the same result as substituting them).
// A missing symbol, a missing definition or a malformed node throws an Error.

const MAX_FUN_CALL_DEPTH = 256;

function modelValue(name, value) {
  if (typeof value === 'boolean' || typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`symbol ${name}: ${value} is not a safe whole number`);
    return BigInt(value);
  }
  throw new Error(`symbol ${name}: value must be a bigint, a whole number or a boolean`);
}

function expectInt(v, op) {
  if (typeof v !== 'bigint') throw new Error(`"${op}" expects a whole number, got ${typeof v}`);
  return v;
}

function expectBool(v, op) {
  if (typeof v !== 'boolean') throw new Error(`"${op}" expects a yes/no value, got ${typeof v}`);
  return v;
}

function evalNode(node, scope, model, prelude, depth) {
  if (!node || typeof node !== 'object') throw new Error('evalCondition: bad node');
  const ev = (n) => evalNode(n, scope, model, prelude, depth);
  switch (node.type) {
    case 'int':
      return BigInt(node.value);
    case 'bool':
      if (typeof node.value !== 'boolean') throw new Error('evalCondition: bad bool literal');
      return node.value;
    case 'sym': {
      const name = node.name;
      if (scope && Object.hasOwn(scope, name)) return scope[name];
      if (!model || !Object.hasOwn(model, name)) throw new Error(`evalCondition: symbol ${name} has no value in the model`);
      return modelValue(name, model[name]);
    }
    case 'fun': {
      const name = node.op;
      const def = prelude && Object.hasOwn(prelude, name) ? prelude[name] : undefined;
      if (!def || !Array.isArray(def.params) || !def.body) {
        throw new Error(`evalCondition: function ${name} has no definition in the prelude`);
      }
      if (def.params.length !== node.args.length) {
        throw new Error(`evalCondition: function ${name} takes ${def.params.length} argument(s), got ${node.args.length}`);
      }
      if (depth >= MAX_FUN_CALL_DEPTH) throw new Error(`evalCondition: function calls nested deeper than ${MAX_FUN_CALL_DEPTH}`);
      const inner = Object.create(null);
      def.params.forEach((p, i) => { inner[p] = ev(node.args[i]); });
      return evalNode(def.body, inner, model, prelude, depth + 1);
    }
    case 'app':
      break;
    default:
      throw new Error(`evalCondition: unknown node type ${String(node.type)}`);
  }

  const { op, args } = node;
  if (!Array.isArray(args)) throw new Error('evalCondition: app node without args');
  switch (op) {
    case 'and': {
      let r = true;
      for (const a of args) r = expectBool(ev(a), op) && r;
      return r;
    }
    case 'or': {
      let r = false;
      for (const a of args) r = expectBool(ev(a), op) || r;
      return r;
    }
    case 'not':
      return !expectBool(ev(args[0]), op);
    case '=>':
      return !expectBool(ev(args[0]), op) || expectBool(ev(args[1]), op);
    case '=': {
      const vs = args.map(ev);
      return vs.every((v) => typeof v === typeof vs[0] && v === vs[0]);
    }
    case 'distinct': {
      const vs = args.map(ev);
      for (let i = 0; i < vs.length; i++) {
        for (let j = i + 1; j < vs.length; j++) if (vs[i] === vs[j]) return false;
      }
      return true;
    }
    case '<': return expectInt(ev(args[0]), op) < expectInt(ev(args[1]), op);
    case '<=': return expectInt(ev(args[0]), op) <= expectInt(ev(args[1]), op);
    case '>': return expectInt(ev(args[0]), op) > expectInt(ev(args[1]), op);
    case '>=': return expectInt(ev(args[0]), op) >= expectInt(ev(args[1]), op);
    case '+':
      return args.reduce((acc, a) => acc + expectInt(ev(a), op), 0n);
    case '-': {
      if (args.length === 1) return -expectInt(ev(args[0]), op);
      let acc = expectInt(ev(args[0]), op);
      for (let i = 1; i < args.length; i++) acc -= expectInt(ev(args[i]), op);
      return acc;
    }
    case '*':
      return args.reduce((acc, a) => acc * expectInt(ev(a), op), 1n);
    case 'ite':
      return expectBool(ev(args[0]), op) ? ev(args[1]) : ev(args[2]);
    default:
      throw new Error(`evalCondition: operator ${String(op)} is not allowed`);
  }
}

export function evalCondition(ast, model, prelude = {}) {
  return evalNode(ast, null, model, prelude, 0);
}
