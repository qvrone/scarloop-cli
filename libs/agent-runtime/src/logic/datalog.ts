/**
 * A runtime Datalog engine for programs the MODEL writes. The model writes facts and rules in plain Datalog text;
 * this engine parses them, refuses a program that is not well formed, and derives every consequence exactly. Nothing
 * here guesses or calls a model.
 *
 * Why an interpreter beside crates/scarloop-logic: that crate compiles ONE fixed program (reachability) into Rust. A
 * model writes a new program for every task, so the program must be read at run time.
 *
 * The language (classic Datalog with stratified negation): fact. needs_review("src/a.ts"). head:- literal, literal.
 *   done:- ran(C, 0), contains(C, "npm test"). literal = atom | not atom | Term op Term (op: = != < <= > >=) term =
 *   Variable (Capital or _) | "string" | number | lowercase_word (a string constant) comments: % or //
 *
 * Guarantees, each checked before anything runs:
 *   - every predicate used is defined, observed (host relations) or built in; arities agree;
 *   - the model may not define an observed or built-in predicate, so it can never state its own evidence
 *     (`ran("npm test", 0).` is refused);
 *   - every rule is safe (each variable is bound by a positive relation literal), so results are finite;
 *   - negation is stratified (no predicate depends negatively on itself), so the answer is unique;
 *   - hard limits on program size, derived facts and work: a limit is reported as "unknown", never as proven.
 */

export type Term = { kind: 'var'; name: string } | { kind: 'const'; value: string | number };
export interface Atom { pred: string; args: Term[] }
export type Literal =
  | { kind: 'atom'; atom: Atom; negated: boolean }
  | { kind: 'cmp'; op: '=' | '!=' | '<' | '<=' | '>' | '>='; left: Term; right: Term };
export interface Clause { head: Atom; body: Literal[]; line: number }
export interface Program { clauses: Clause[] }

export type Value = string | number;
export type Tuple = Value[];

/**
 * Relations the host observes (never written by the model). Name → arity. In the CLI, `ran` holds only commands run
 *  after the last file change, so a test that passed before a later edit is not evidence.
 */
export type ObservedSchema = Readonly<Record<string, number>>;

/** Built-ins: computed, never stored; every argument must be bound when they run. */
export interface BuiltinHost {
  /** Optional filesystem checks; a missing callback makes the builtin unavailable (refused at check time). */
  exists?: (path: string) => boolean;
  fileContains?: (path: string, text: string) => boolean;
}

const STRING_BUILTINS: Record<string, (a: Value[]) => boolean> = {
  prefix: ([s, p]) => String(s).startsWith(String(p)),
  suffix: ([s, p]) => String(s).endsWith(String(p)),
  contains: ([s, p]) => String(s).includes(String(p)),
};
const BUILTIN_ARITY: Record<string, number> = { prefix: 2, suffix: 2, contains: 2, exists: 1, file_contains: 2 };
/** Names a program can use without defining (computed by the engine). */
export const BUILTIN_NAMES: readonly string[] = Object.freeze(Object.keys(BUILTIN_ARITY));

// millis: the wall-clock bound of one evaluation. The step limit bounds the WORK but not the time: a cross-join over
// thousands of observed facts took 3-4 s on the event loop, on every tool call of the run.
export const DATALOG_LIMITS = Object.freeze({ programChars: 8_000, clauses: 80, derivedFacts: 50_000, steps: 2_000_000, millis: 100 });

type Budget = { steps: number; deadline: number; millis: number };
const newBudget = (ctx?: Pick<EvalContext, 'measureMillis'>): Budget => {
  const asked = ctx?.measureMillis;
  // A bad value must not switch the clock off (NaN, Infinity) or stop at once (0, negative): refuse it.
  if (asked !== undefined && !(typeof asked === 'number' && Number.isFinite(asked) && asked > 0 && asked <= 60_000)) {
    throw new DatalogError('measureMillis must be a finite number of milliseconds between 1 and 60000');
  }
  const millis = ctx?.measureMillis ?? DATALOG_LIMITS.millis;
  return { steps: DATALOG_LIMITS.steps, deadline: Date.now() + millis, millis };
};
/** One unit of work; the clock is read every 1,024 steps (cheap), and either limit stops the evaluation as "unknown". */
function spend(budget: Budget): void {
  if ((budget.steps -= 1) < 0) throw new LimitError('too much work');
  if ((budget.steps & 1023) === 0 && Date.now() > budget.deadline) throw new LimitError(`over ${budget.millis} ms`);
}

export class DatalogError extends Error {
  constructor(message: string, readonly line?: number) {
    super(line ? `line ${line}: ${message}` : message);
    this.name = 'DatalogError';
  }
}
class LimitError extends Error {}

// ─── parsing ─────────────────────────────────────────────────────────────────

type Tok = { t: 'id' | 'var' | 'str' | 'num' | 'sym'; v: string; line: number };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\n') { line += 1; i += 1; continue; }
    if (/\s/.test(c)) { i += 1; continue; }
    if (c === '%' || (c === '/' && src[i + 1] === '/')) { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    // Strings in double quotes, or single quotes (a model writing a program inside a JSON string often avoids
    // escaping "). The same string either way; a string opened with one quote is closed by the same quote.
    if (c === '"' || c === "'") {
      const q = c;
      let s = '';
      i += 1;
      while (i < src.length && src[i] !== q) {
        if (src[i] === '\n') throw new DatalogError('a string is not closed', line);
        if (src[i] === '\\') { const n = src[i + 1]; s += n === 'n' ? '\n' : n === 't' ? '\t' : n ?? ''; i += 2; } else { s += src[i]; i += 1; }
      }
      if (src[i] !== q) throw new DatalogError('a string is not closed', line);
      i += 1;
      out.push({ t: 'str', v: s, line });
      continue;
    }
    const num = /^-?\d+(\.\d+)?/.exec(src.slice(i));
    if (num && (c !== '-' || /\d/.test(src[i + 1] ?? ''))) { out.push({ t: 'num', v: num[0], line }); i += num[0].length; continue; }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (word) { out.push({ t: /^[A-Z_]/.test(word[0]) ? 'var' : 'id', v: word[0], line }); i += word[0].length; continue; }
    const sym = /^(:-|!=|<=|>=|[().,=<>])/.exec(src.slice(i));
    if (sym) { out.push({ t: 'sym', v: sym[0], line }); i += sym[0].length; continue; }
    throw new DatalogError(`unexpected character "${c}"${/[\/.\-:@]/.test(c) ? ': text with this character (a path, a command, an address) must be a quoted string, for example "src/a.js"' : ''}`, line);
  }
  return out;
}

export function parseProgram(src: string): Program {
  if (src.length > DATALOG_LIMITS.programChars) throw new DatalogError(`program is longer than ${DATALOG_LIMITS.programChars} characters`);
  const toks = tokenize(src);
  let p = 0;
  let anon = 0;
  const peek = () => toks[p];
  const lineNow = () => toks[Math.min(p, toks.length - 1)]?.line ?? 1;
  const expect = (v: string) => {
    const t = toks[p];
    if (!t || t.v !== v) throw new DatalogError(`expected "${v}"${t ? ` but found "${t.v}"` : ' at the end'}`, t?.line ?? lineNow());
    p += 1;
  };
  const term = (): Term => {
    const t = toks[p];
    if (!t) throw new DatalogError('a term is missing at the end');
    p += 1;
    if (t.t === 'var') return { kind: 'var', name: t.v === '_' ? `_${(anon += 1)}` : t.v };
    if (t.t === 'str') return { kind: 'const', value: t.v };
    if (t.t === 'num') return { kind: 'const', value: Number(t.v) };
    if (t.t === 'id') return { kind: 'const', value: t.v };
    throw new DatalogError(`expected a term but found "${t.v}"`, t.line);
  };
  const atom = (): Atom => {
    const t = toks[p];
    if (!t || t.t !== 'id') throw new DatalogError(`expected a predicate name${t ? ` but found "${t.v}"` : ''}`, t?.line ?? lineNow());
    p += 1;
    const args: Term[] = [];
    if (peek()?.v === '(') {
      p += 1;
      if (peek()?.v !== ')') { args.push(term()); while (peek()?.v === ',') { p += 1; args.push(term()); } }
      expect(')');
    }
    return { pred: t.v, args };
  };
  const literal = (): Literal => {
    const t = peek();
    if (t?.t === 'id' && t.v === 'not') { p += 1; return { kind: 'atom', atom: atom(), negated: true }; }
    const next = toks[p + 1];
    if (t?.t === 'id' && (next?.v === '(' || next?.v === ',' || next?.v === '.')) return { kind: 'atom', atom: atom(), negated: false };
    const left = term();
    const op = toks[p];
    if (!op || !['=', '!=', '<', '<=', '>', '>='].includes(op.v)) throw new DatalogError(`expected a comparison after a term${op ? ` but found "${op.v}"` : ''}`, op?.line ?? lineNow());
    p += 1;
    return { kind: 'cmp', op: op.v as '=', left, right: term() };
  };
  const clauses: Clause[] = [];
  while (p < toks.length) {
    const line = toks[p]!.line;
    const head = atom();
    const body: Literal[] = [];
    if (peek()?.v === ':-') {
      p += 1;
      body.push(literal());
      while (peek()?.v === ',') { p += 1; body.push(literal()); }
    }
    expect('.');
    clauses.push({ head, body, line });
    if (clauses.length > DATALOG_LIMITS.clauses) throw new DatalogError(`more than ${DATALOG_LIMITS.clauses} clauses`);
  }
  return { clauses };
}

// ─── checking ────────────────────────────────────────────────────────────────

const varsOf = (terms: Term[]) => terms.filter((t): t is { kind: 'var'; name: string } => t.kind === 'var').map((t) => t.name);

export interface CheckedProgram {
  program: Program;
  /** Predicates the program defines, in evaluation order (strata). */
  strata: string[][];
  defined: Map<string, number>;
}

/**
 * Refuse anything that is not a well-formed, safe, stratified program over the given observations and built-ins.
 * `required` names predicates the program must define (e.g. `done`, arity 0).
 */
export function checkProgram(program: Program, observed: ObservedSchema, host: BuiltinHost, required: Record<string, number> = {}): CheckedProgram {
  const defined = new Map<string, number>();
  const available = (name: string) => name in STRING_BUILTINS || (name === 'exists' ? Boolean(host.exists) : name === 'file_contains' ? Boolean(host.fileContains) : false);
  for (const c of program.clauses) {
    const name = c.head.pred;
    if (name in observed) throw new DatalogError(`"${name}" is observed by the harness; a program cannot state it`, c.line);
    if (name in BUILTIN_ARITY) throw new DatalogError(`"${name}" is built in; a program cannot define it`, c.line);
    if (name === 'not') throw new DatalogError('"not" is a keyword', c.line);
    const known = defined.get(name);
    if (known !== undefined && known !== c.head.args.length) throw new DatalogError(`"${name}" is used with ${known} and ${c.head.args.length} arguments`, c.line);
    defined.set(name, c.head.args.length);
  }
  for (const [name, arity] of Object.entries(required)) {
    if (defined.get(name) !== arity) throw new DatalogError(`the program must define "${name}"${arity ? ` with ${arity} arguments` : ' (no arguments)'}`);
  }
  const arityOf = (pred: string) => observed[pred] ?? BUILTIN_ARITY[pred] ?? defined.get(pred);
  for (const c of program.clauses) {
    const bound = new Set<string>();
    for (const l of c.body) {
      if (l.kind !== 'atom') continue;
      const a = arityOf(l.atom.pred);
      if (a === undefined) throw new DatalogError(`"${l.atom.pred}" is not defined, observed or built in`, c.line);
      if (a !== l.atom.args.length) throw new DatalogError(`"${l.atom.pred}" takes ${a} argument(s), given ${l.atom.args.length}`, c.line);
      if (l.atom.pred in BUILTIN_ARITY && !available(l.atom.pred)) throw new DatalogError(`"${l.atom.pred}" is not available here`, c.line);
      if (!l.negated && !(l.atom.pred in BUILTIN_ARITY)) for (const v of varsOf(l.atom.args)) bound.add(v);
    }
    // `X = const` and `X = Y` (Y bound) also bind X.
    let grew = true;
    while (grew) {
      grew = false;
      for (const l of c.body) {
        if (l.kind !== 'cmp' || l.op !== '=') continue;
        const [a, b] = [l.left, l.right];
        const bnd = (t: Term) => t.kind === 'const' || bound.has(t.name);
        if (a.kind === 'var' && !bound.has(a.name) && bnd(b)) { bound.add(a.name); grew = true; }
        if (b.kind === 'var' && !bound.has(b.name) && bnd(a)) { bound.add(b.name); grew = true; }
      }
    }
    const need = [
      ...varsOf(c.head.args),
      ...c.body.flatMap((l) => (l.kind === 'cmp' ? varsOf([l.left, l.right]) : l.negated || l.atom.pred in BUILTIN_ARITY ? varsOf(l.atom.args) : [])),
    ];
    for (const v of need) if (!bound.has(v) && !v.startsWith('_')) throw new DatalogError(`variable ${v} is not bound by a positive literal (the rule is unsafe)`, c.line);
    const outsideNegation = [...varsOf(c.head.args), ...c.body.flatMap((l) => (l.kind === 'cmp' ? varsOf([l.left, l.right]) : l.atom.pred in BUILTIN_ARITY ? varsOf(l.atom.args) : []))];
    for (const v of outsideNegation) if (v.startsWith('_') && !bound.has(v)) throw new DatalogError('"_" cannot stand in the head, a comparison or a built-in', c.line);
  }
  // Stratification: SCCs of the dependency graph; a negative edge inside one SCC is refused.
  const deps = new Map<string, Array<{ to: string; neg: boolean }>>();
  for (const name of defined.keys()) deps.set(name, []);
  for (const c of program.clauses) for (const l of c.body) {
    if (l.kind === 'atom' && defined.has(l.atom.pred)) deps.get(c.head.pred)!.push({ to: l.atom.pred, neg: l.negated });
  }
  const sccs = tarjan([...defined.keys()], (n) => deps.get(n)!.map((d) => d.to));
  const sccOf = new Map<string, number>();
  sccs.forEach((s, i) => s.forEach((n) => sccOf.set(n, i)));
  for (const [from, list] of deps) for (const d of list) {
    if (d.neg && sccOf.get(from) === sccOf.get(d.to)) throw new DatalogError(`"${from}" depends on "not ${d.to}" in a cycle (negation must not be recursive)`);
  }
  return { program, strata: sccs, defined };
}

/** Tarjan's SCCs, returned dependencies-first (an SCC comes after everything it depends on). */
function tarjan(nodes: string[], edges: (n: string) => string[]): string[][] {
  let index = 0;
  const idx = new Map<string, number>(); const low = new Map<string, number>(); const on = new Set<string>();
  const stack: string[] = []; const out: string[][] = [];
  const visit = (v: string) => {
    idx.set(v, index); low.set(v, index); index += 1; stack.push(v); on.add(v);
    for (const w of edges(v)) {
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const scc: string[] = [];
      let w: string;
      do { w = stack.pop()!; on.delete(w); scc.push(w); } while (w !== v);
      out.push(scc);
    }
  };
  for (const n of nodes) if (!idx.has(n)) visit(n);
  return out;
}

// ─── evaluation ──────────────────────────────────────────────────────────────

type Env = Map<string, Value>;
const key = (t: Tuple) => JSON.stringify(t);

/** What one literal of a rule body relied on when the rule first derived a fact (see ProofNode). */
type Support =
  | { kind: 'rel'; pred: string; tuple: Tuple; observed: boolean }
  | { kind: 'builtin'; pred: string; vals: Value[]; negated: boolean }
  | { kind: 'cmp'; op: string; left: Value; right: Value }
  | { kind: 'absent'; pred: string; pattern: Array<Value | null> };
interface Prov { rule: number; support: Support[] }

class Db {
  private rel = new Map<string, Map<string, Tuple>>();
  /** First derivation of each derived fact (pred + key): which clause and which facts it used. Never read by evaluation. */
  readonly prov = new Map<string, Prov>();
  size = 0;
  add(pred: string, t: Tuple): boolean {
    let m = this.rel.get(pred);
    if (!m) { m = new Map(); this.rel.set(pred, m); }
    const k = key(t);
    if (m.has(k)) return false;
    m.set(k, t);
    this.size += 1;
    if (this.size > DATALOG_LIMITS.derivedFacts) throw new LimitError(`more than ${DATALOG_LIMITS.derivedFacts} facts`);
    return true;
  }
  has(pred: string, t: Tuple) { return this.rel.get(pred)?.has(key(t)) ?? false; }
  all(pred: string): Tuple[] { return [...(this.rel.get(pred)?.values() ?? [])]; }
}

export interface EvalContext {
  observed: Readonly<Record<string, readonly Tuple[]>>;
  host: BuiltinHost;
  /**
   * Tests only: a longer wall-clock deadline so a measurement of `steps` is not cut short by machine load. Production
   *  callers never set it (the spec row "measure-millis test-only:" fails when a non-test file names it); the admission
   *  limit is DATALOG_LIMITS.millis. A value that is not finite, or not in (0, 60000], is refused by `evaluate`.
   */
  measureMillis?: number;
}

function valueOf(t: Term, env: Env): Value | undefined {
  return t.kind === 'const' ? t.value : env.get(t.name);
}

/** All extensions of `env` that satisfy `body`, in a safe order (relations bind, then checks run when bound). */
function* solve(body: readonly Literal[], env: Env, db: Db, ctx: EvalContext, budget: Budget): Generator<Env> {
  if (body.length === 0) { yield env; return; }
  spend(budget);
  const ready = (l: Literal) => {
    if (l.kind === 'atom' && !l.negated && !(l.atom.pred in BUILTIN_ARITY)) return true;
    const terms = l.kind === 'cmp' ? [l.left, l.right] : l.atom.args;
    if (l.kind === 'cmp' && l.op === '=') return terms.some((t) => valueOf(t, env) !== undefined);
    // In a negation `_` is a wildcard ("for any value"), so it need not be bound.
    return terms.every((t) => valueOf(t, env) !== undefined || (l.kind === 'atom' && l.negated && t.kind === 'var' && t.name.startsWith('_')));
  };
  // Checks whose values are bound run first (they prune); otherwise the first relation, in written order.
  const isRel = (l: Literal) => l.kind === 'atom' && !l.negated && !(l.atom.pred in BUILTIN_ARITY);
  let pick = body.findIndex((l) => !isRel(l) && ready(l));
  if (pick < 0) pick = body.findIndex(isRel);
  if (pick < 0) return; // unreachable for a checked program
  const lit = body[pick]!;
  const rest = body.filter((_, j) => j !== pick);
  if (lit.kind === 'cmp') {
    const a = valueOf(lit.left, env); const b = valueOf(lit.right, env);
    if (lit.op === '=' && (a === undefined || b === undefined)) {
      const next = new Map(env);
      if (a === undefined) next.set((lit.left as { name: string }).name, b!); else next.set((lit.right as { name: string }).name, a);
      yield* solve(rest, next, db, ctx, budget);
      return;
    }
    if (compare(lit.op, a!, b!)) yield* solve(rest, env, db, ctx, budget);
    return;
  }
  const { pred, args } = lit.atom;
  if (pred in BUILTIN_ARITY) {
    const vals = args.map((t) => valueOf(t, env)!);
    if (builtin(pred, vals, ctx.host) !== lit.negated) yield* solve(rest, env, db, ctx, budget);
    return;
  }
  const tuples = pred in ctx.observed ? ctx.observed[pred]! : db.all(pred);
  if (lit.negated) {
    const want = args.map((t) => valueOf(t, env));
    const present = tuples.some((t) => want.every((v, k) => v === undefined || v === t[k]));
    if (!present) yield* solve(rest, env, db, ctx, budget);
    return;
  }
  for (const tuple of tuples) {
    spend(budget);
    const next = new Map(env);
    let ok = true;
    args.forEach((t, k) => {
      if (!ok) return;
      if (t.kind === 'const') { if (t.value !== tuple[k]) ok = false; return; }
      const have = next.get(t.name);
      if (have === undefined) next.set(t.name, tuple[k]!); else if (have !== tuple[k]) ok = false;
    });
    if (ok) yield* solve(rest, next, db, ctx, budget);
  }
}

function compare(op: string, a: Value, b: Value): boolean {
  switch (op) {
    case '=': return a === b;
    case '!=': return a !== b;
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    default: return a >= b;
  }
}

function builtin(pred: string, vals: Value[], host: BuiltinHost): boolean {
  if (pred in STRING_BUILTINS) return STRING_BUILTINS[pred]!(vals);
  if (pred === 'exists') return host.exists ? host.exists(String(vals[0])) : false;
  return host.fileContains ? host.fileContains(String(vals[0]), String(vals[1])) : false;
}

export interface Evaluation {
  db: Db;
  /** Did the work stay inside the limits? If not, nothing derived counts as proven. */
  complete: boolean;
  limit?: string;
  /** Work units spent (DATALOG_LIMITS.steps minus the budget left at the end, also when a limit stopped it). */
  steps: number;
}

/** Derive every fact, stratum by stratum (naive fixpoint per stratum; always terminates). */
export function evaluate(checked: CheckedProgram, ctx: EvalContext): Evaluation {
  const db = new Db();
  const budget = newBudget(ctx);
  try {
    for (const stratum of checked.strata) {
      const rules = checked.program.clauses.filter((c) => stratum.includes(c.head.pred));
      let changed = true;
      while (changed) {
        changed = false;
        for (const r of rules) {
          for (const env of solve(r.body, new Map(), db, ctx, budget)) {
            const t = r.head.args.map((a) => valueOf(a, env)!);
            if (db.add(r.head.pred, t)) {
              changed = true;
              db.prov.set(`${r.head.pred}\u0000${key(t)}`, { rule: checked.program.clauses.indexOf(r), support: supportOf(r.body, env, ctx) });
            }
          }
        }
      }
    }
    return { db, complete: true, steps: DATALOG_LIMITS.steps - Math.max(0, budget.steps) };
  } catch (e) {
    if (e instanceof LimitError) return { db, complete: false, limit: e.message, steps: DATALOG_LIMITS.steps - Math.max(0, budget.steps) };
    throw e;
  }
}

// ─── proof trees ─────────────────────────────────────────────────────────────

/** What each body literal relied on, from the final bindings of one solution (cheap: one pass over the body). */
function supportOf(body: readonly Literal[], env: Env, ctx: EvalContext): Support[] {
  return body.map((l): Support => {
    if (l.kind === 'cmp') return { kind: 'cmp', op: l.op, left: valueOf(l.left, env)!, right: valueOf(l.right, env)! };
    const { pred, args } = l.atom;
    if (pred in BUILTIN_ARITY) return { kind: 'builtin', pred, vals: args.map((t) => valueOf(t, env)!), negated: l.negated };
    if (l.negated) return { kind: 'absent', pred, pattern: args.map((t) => valueOf(t, env) ?? null) };
    return { kind: 'rel', pred, tuple: args.map((t) => valueOf(t, env)!), observed: pred in ctx.observed };
  });
}

/**
 * A proof of one fact, down to what the harness observed. `children` line up one-to-one with the rule's body, in
 * written order. `rule` is the clause index in `program.clauses`.
 */
export type ProofNode =
  | { kind: 'fact'; pred: string; args: Tuple }
  | { kind: 'derived'; pred: string; args: Tuple; rule: number; children: ProofNode[] }
  | { kind: 'builtin'; pred: string; args: Tuple; negated: boolean }
  | { kind: 'cmp'; op: string; left: Value; right: Value }
  | { kind: 'absent'; pred: string; pattern: Array<Value | null> };

export const PROOF_LIMITS = Object.freeze({ nodes: 20_000 });

/**
 * The full proof tree of a derived (or observed) fact, from the first derivation recorded during evaluation, or null
 * when the fact does not hold or the tree is larger than PROOF_LIMITS. Shared subproofs are shared objects.
 */
export function proofTree(ev: Evaluation, ctx: EvalContext, pred: string, args: Tuple, maxNodes: number = PROOF_LIMITS.nodes): ProofNode | null {
  if (!ev.complete) return null;
  const memo = new Map<string, ProofNode>();
  let count = 0;
  const build = (p: string, t: Tuple): ProofNode | null => {
    if (p in ctx.observed) return ctx.observed[p]!.some((o) => key(o) === key(t)) ? { kind: 'fact', pred: p, args: t } : null;
    const k = `${p}\u0000${key(t)}`;
    const hit = memo.get(k);
    if (hit) return hit;
    const pv = ev.db.prov.get(k);
    if (!pv) return null;
    if ((count += 1) > maxNodes) return null;
    const children: ProofNode[] = [];
    for (const sp of pv.support) {
      let c: ProofNode | null;
      if (sp.kind === 'rel') c = build(sp.pred, sp.tuple);
      else if (sp.kind === 'builtin') c = { kind: 'builtin', pred: sp.pred, args: sp.vals, negated: sp.negated };
      else if (sp.kind === 'cmp') c = { kind: 'cmp', op: sp.op, left: sp.left, right: sp.right };
      else c = { kind: 'absent', pred: sp.pred, pattern: sp.pattern };
      if (!c) return null;
      children.push(c);
    }
    const node: ProofNode = { kind: 'derived', pred: p, args: t, rule: pv.rule, children };
    memo.set(k, node);
    return node;
  };
  return build(pred, args);
}

export interface ProofCheck { ok: boolean; reason?: string }

/**
 * Re-check a proof tree without trusting how it was made: every derived node must be an instance of the clause it
 * names (head and each body literal bound consistently), every leaf must be a really observed fact, every built-in and
 * comparison must hold when recomputed, and every "not" must really be absent. A corrupted tree is refused.
 */
export function checkProof(checked: CheckedProgram, ctx: EvalContext, node: ProofNode): ProofCheck {
  let ev: Evaluation | null = null;
  const fail = (reason: string): ProofCheck => ({ ok: false, reason });
  const unify = (terms: Term[], vals: ReadonlyArray<Value | null>, env: Env): boolean => {
    if (terms.length !== vals.length) return false;
    for (let i = 0; i < terms.length; i += 1) {
      const t = terms[i]!; const v = vals[i];
      if (v === null || v === undefined) return false;
      if (t.kind === 'const') { if (t.value !== v) return false; continue; }
      const have = env.get(t.name);
      if (have === undefined) env.set(t.name, v); else if (have !== v) return false;
    }
    return true;
  };
  const isTuple = (a: unknown): a is Tuple => Array.isArray(a) && a.every((x) => typeof x === 'string' || typeof x === 'number');
  const walk = (n: ProofNode, depth: number): ProofCheck => {
    if (depth > 500) return fail('proof is too deep');
    if (!n || typeof n !== 'object') return fail('not a proof node');
    if (n.kind === 'fact') {
      if (!(n.pred in ctx.observed)) return fail(`"${n.pred}" is not an observed relation`);
      if (!isTuple(n.args)) return fail('malformed fact');
      return ctx.observed[n.pred]!.some((o) => key(o) === key(n.args)) ? { ok: true } : fail(`${n.pred}(${n.args.join(', ')}) was not observed`);
    }
    if (n.kind !== 'derived') return fail(`a ${n.kind} node cannot stand alone as a fact`);
    if (n.pred in ctx.observed || n.pred in BUILTIN_ARITY) return fail(`"${n.pred}" cannot be derived by a rule`);
    const clause = checked.program.clauses[n.rule];
    if (!clause || !Number.isInteger(n.rule)) return fail('the proof names a rule that does not exist');
    if (clause.head.pred !== n.pred) return fail(`rule ${n.rule} defines "${clause.head.pred}", not "${n.pred}"`);
    if (!isTuple(n.args) || !Array.isArray(n.children)) return fail('malformed derived node');
    if (n.children.length !== clause.body.length) return fail(`rule ${n.rule} has ${clause.body.length} conditions but the proof gives ${n.children.length}`);
    const env: Env = new Map();
    if (!unify(clause.head.args, n.args, env)) return fail(`${n.pred}(${n.args.join(', ')}) does not match the head of rule ${n.rule}`);
    // Pass 1: positive relation literals bind variables (and are checked recursively).
    for (let i = 0; i < clause.body.length; i += 1) {
      const l = clause.body[i]!; const c = n.children[i]!;
      if (l.kind !== 'atom' || l.negated || l.atom.pred in BUILTIN_ARITY) continue;
      if (!c || (c.kind !== 'fact' && c.kind !== 'derived') || c.pred !== l.atom.pred) return fail(`condition ${i + 1} of rule ${n.rule} is not backed by a "${l.atom.pred}" fact`);
      if (!isTuple(c.args) || !unify(l.atom.args, c.args, env)) return fail(`the facts under rule ${n.rule} do not agree on their values (condition ${i + 1})`);
      const sub = walk(c, depth + 1);
      if (!sub.ok) return sub;
    }
    // Pass 2: comparisons, built-ins and negations, with the bindings from pass 1.
    for (let i = 0; i < clause.body.length; i += 1) {
      const l = clause.body[i]!; const c = n.children[i]!;
      if (l.kind === 'atom' && !l.negated && !(l.atom.pred in BUILTIN_ARITY)) continue;
      if (!c) return fail(`condition ${i + 1} of rule ${n.rule} has no proof`);
      if (l.kind === 'cmp') {
        if (c.kind !== 'cmp' || c.op !== l.op) return fail(`condition ${i + 1} of rule ${n.rule} is not a ${l.op} comparison`);
        if (!unify([l.left, l.right], [c.left, c.right], env)) return fail(`a comparison under rule ${n.rule} uses values that do not match the rule`);
        if (!compare(c.op, c.left, c.right)) return fail(`${c.left} ${c.op} ${c.right} is false`);
      } else if (l.atom.pred in BUILTIN_ARITY) {
        if (c.kind !== 'builtin' || c.pred !== l.atom.pred || c.negated !== l.negated) return fail(`condition ${i + 1} of rule ${n.rule} is not the built-in ${l.atom.pred}`);
        if (!isTuple(c.args) || !unify(l.atom.args, c.args, env)) return fail(`a built-in under rule ${n.rule} uses values that do not match the rule`);
        if (builtin(c.pred, c.args, ctx.host) === c.negated) return fail(`${c.negated ? 'not ' : ''}${c.pred}(${c.args.join(', ')}) does not hold`);
      } else {
        if (c.kind !== 'absent' || c.pred !== l.atom.pred) return fail(`condition ${i + 1} of rule ${n.rule} is not an absence proof`);
        if (!Array.isArray(c.pattern) || c.pattern.length !== l.atom.args.length) return fail('malformed absence proof');
        for (let k = 0; k < c.pattern.length; k += 1) {
          const t = l.atom.args[k]!; const v = c.pattern[k]!;
          if (v === null) { if (t.kind !== 'var' || env.has(t.name)) return fail(`a "not" under rule ${n.rule} leaves a bound value open`); continue; }
          if ((t.kind === 'const' ? t.value : env.get(t.name)) !== v) return fail(`a "not" under rule ${n.rule} names values that do not match the rule`);
        }
        ev ??= evaluate(checked, ctx);
        if (!ev.complete) return fail('the program hit a limit; absence cannot be confirmed');
        const tuples = l.atom.pred in ctx.observed ? ctx.observed[l.atom.pred]! : ev.db.all(l.atom.pred);
        if (tuples.some((t) => c.pattern.every((v, k) => v === null || v === t[k]))) return fail(`not ${l.atom.pred}(...) is false: such a fact exists`);
      }
    }
    return { ok: true };
  };
  try { return walk(node, 0); } catch (e) { return fail(`the proof could not be read: ${(e as Error).message}`); }
}

const constTerm = (v: Value): Term => ({ kind: 'const', value: v });

/** A proof tree as indented plain words (templates only): the fact, then what it relied on, down to observed facts. */
export function proofWords(node: ProofNode, maxLines = 200, opts?: WordsOptions): string[] {
  const lines: string[] = [];
  const atomWords = (pred: string, args: Tuple, negated = false) => literalWords({ kind: 'atom', atom: { pred, args: args.map(constTerm) }, negated }, undefined, opts);
  const go = (n: ProofNode, indent: string): void => {
    if (lines.length >= maxLines) return;
    if (n.kind === 'fact') lines.push(`${indent}- ${atomWords(n.pred, n.args)} (observed)`);
    else if (n.kind === 'builtin') lines.push(`${indent}- ${atomWords(n.pred, n.args, n.negated)} (checked)`);
    else if (n.kind === 'cmp') lines.push(`${indent}- ${literalWords({ kind: 'cmp', op: n.op as '=', left: constTerm(n.left), right: constTerm(n.right) }, undefined, opts)}`);
    else if (n.kind === 'absent') lines.push(`${indent}- no ${n.pred.replace(/_/g, ' ')}${n.pattern.length ? `(${n.pattern.map((v) => (v === null ? 'anything' : JSON.stringify(v))).join(', ')})` : ''} exists`);
    else {
      lines.push(`${indent}- ${atomWords(n.pred, n.args)}${n.children.length ? ', because' : ' (stated)'}`);
      for (const c of n.children) go(c, `${indent}    `);
    }
  };
  go(node, '');
  if (lines.length >= maxLines) lines.push('  ... (proof shortened)');
  return lines;
}

// ───: where each fact came from, and trust = the weakest leaf of a CHECKED proof ──────────────────────────────

export type SourceClass = 'seen' | 'said' | 'quoted' | 'model';
export const SOURCE_RANK: Readonly<Record<SourceClass, number>> = Object.freeze({ seen: 3, said: 2, quoted: 2, model: 1 });
/** Per observed relation: one class, or a floor and a ceiling (a per-tuple override may move a tuple only inside them). */
export type ObservedClasses = Readonly<Record<string, SourceClass | { floor: SourceClass; ceiling: SourceClass }>>;
/** Per relation, per tuple (key = `tupleKey(tuple)`): the class of that tuple. */
export type TupleOverrides = Readonly<Record<string, Readonly<Record<string, SourceClass>>>>;
export const tupleKey = (t: Tuple): string => key(t);
export class TrustError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrustError';
  }
}
export interface TrustLeaf { pred: string; args: Array<Value | null>; cls: SourceClass }
export interface Trust {
  /** Lowest SOURCE_RANK over the ranked leaves; null when no leaf is ranked (a proof of definitions only). */
  rank: number | null;
  /** The ranked leaves at that lowest rank (at most 8). */
  weakest: TrustLeaf[];
  /** At least one positive `seen` leaf (a fact the code saw, or a file builtin that held). Never from a `not`. */
  positiveSeen: boolean;
  /** Proof nodes visited (shared subproofs counted once). */
  nodes: number;
}
export interface TrustOptions {
  overrides?: TupleOverrides;
  /** Observed relation names; every one must be declared in `classes` or trustOf throws (no implicit default). */
  observed?: readonly string[];
  /** Set ONLY for a proof tree supplied from outside: it is re-verified with checkProof first and refused if it fails. */
  external?: { checked: CheckedProgram; ctx: EvalContext };
}

const TRUST_WEAKEST_MAX = 8;
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isSourceClass = (c: unknown): c is SourceClass => typeof c === 'string' && hasOwn(SOURCE_RANK, c);

/**
 * How far a proven fact can be trusted: the lowest source rank over the leaves of its proof (a chain is as strong as
 * its weakest link). Reads the tree only; never evaluates the program and never changes the tree.
 */
export function trustOf(tree: ProofNode, classes: ObservedClasses, options: TrustOptions = {}): Trust {
  if (options.external) {
    const checkedProof = checkProof(options.external.checked, options.external.ctx, tree);
    if (!checkedProof.ok) throw new TrustError('the proof does not check: ' + checkedProof.reason);
  }
  const undeclared = (name: string) => new TrustError(`no source class declared for relation "${name}"`);
  for (const name of options.observed ?? []) if (!hasOwn(classes, name)) throw undeclared(name);
  const bounds = (pred: string): { floor: SourceClass; ceiling: SourceClass } => {
    const c = hasOwn(classes, pred) ? classes[pred] : undefined;
    if (c === undefined) throw undeclared(pred);
    const b = typeof c === 'string' ? { floor: c, ceiling: c } : c;
    if (!isSourceClass(b.floor) || !isSourceClass(b.ceiling)) throw new TrustError(`relation "${pred}" has an unknown source class`);
    return b;
  };
  const classOf = (pred: string, args: Tuple): SourceClass => {
    const b = bounds(pred);
    const byPred = options.overrides && hasOwn(options.overrides, pred) ? options.overrides[pred] : undefined;
    const k = key(args);
    const o = byPred && hasOwn(byPred, k) ? byPred[k] : undefined;
    if (o === undefined) return b.floor;
    if (!isSourceClass(o) || SOURCE_RANK[o] < SOURCE_RANK[b.floor] || SOURCE_RANK[o] > SOURCE_RANK[b.ceiling]) {
      throw new TrustError(`override outside the declared floor/ceiling for ${pred}${k}`);
    }
    return o;
  };
  type Part = { rank: number | null; weakest: TrustLeaf[]; positive: boolean };
  const NEUTRAL: Part = { rank: null, weakest: [], positive: false };
  const leaf = (pred: string, args: Array<Value | null>, cls: SourceClass, positive: boolean): Part =>
    ({ rank: SOURCE_RANK[cls], weakest: [{ pred, args: [...args], cls }], positive });
  const memo = new Map<ProofNode, Part>();
  let nodes = 0;
  const walk = (n: ProofNode): Part => {
    const hit = memo.get(n);
    if (hit) return hit;
    nodes += 1;
    let part: Part;
    if (n.kind === 'fact') {
      const cls = classOf(n.pred, n.args);
      part = leaf(n.pred, n.args, cls, cls === 'seen');
    } else if (n.kind === 'builtin') {
      part = n.pred === 'exists' || n.pred === 'file_contains' ? leaf(n.pred, n.args, 'seen', n.negated === false) : NEUTRAL;
    } else if (n.kind === 'cmp') {
      part = NEUTRAL;
    } else if (n.kind === 'absent') {
      part = hasOwn(classes, n.pred) ? leaf(n.pred, n.pattern, bounds(n.pred).floor, false) : NEUTRAL;
    } else {
      const kids = n.children.map(walk);
      const ranks = kids.map((k) => k.rank).filter((r): r is number => r !== null);
      const rank = ranks.length ? Math.min(...ranks) : null;
      const weakest: TrustLeaf[] = [];
      const seen = new Set<string>();
      if (rank !== null) {
        for (const k of kids) {
          if (k.rank !== rank) continue;
          for (const l of k.weakest) {
            if (weakest.length >= TRUST_WEAKEST_MAX) break;
            const id = `${l.pred}\u0000${JSON.stringify(l.args)}\u0000${l.cls}`;
            if (seen.has(id)) continue;
            seen.add(id);
            weakest.push(l);
          }
        }
      }
      part = { rank, weakest, positive: kids.some((k) => k.positive) };
    }
    memo.set(n, part);
    return part;
  };
  const root = walk(tree);
  return { rank: root.rank, weakest: root.weakest.map((l) => ({ ...l, args: [...l.args] })), positiveSeen: root.positive, nodes };
}

// ─── explanation and plain words ─────────────────────────────────────────────

/** Phrases keyed by `name/arity`, e.g. 'days_since_edit/2'. */
export type PhraseTable = Readonly<Record<string, (args: string[]) => string>>;
/** How a caller outside the CLI words literals. Callers that pass nothing get today's text, unchanged. */
export interface WordsOptions {
  /** Looked up FIRST by `name/arity`, before PHRASES_BY_ARITY and PHRASES. */
  phrases?: PhraseTable;
  /** How a known value is shown. Default: numbers as digits, strings JSON-quoted (today's behaviour). */
  showValue?: (v: Value) => string;
  /** readBack's first line. Default: 'Done when ALL of these are true:' / 'Done when ANY of these is true:'. */
  heading?: { all: string; any: string };
}

const show = (t: Term, env?: Env, opts?: WordsOptions) => {
  const v = t.kind === 'const' ? t.value : env?.get(t.name);
  if (v === undefined) return (t as { name: string }).name.startsWith('_') ? 'something' : (t as { name: string }).name;
  return opts?.showValue ? opts.showValue(v) : typeof v === 'number' ? String(v) : JSON.stringify(v);
};

const PHRASES: Record<string, (a: string[]) => string> = {
  ran: ([c, e]) => `command ${c} ran after the last change and exited ${e}`,
  changed: ([p]) => `file ${p} was changed in this run`,
  read: ([p]) => `file ${p} was read in this run`,
  exists: ([p]) => `file ${p} exists`,
  file_contains: ([p, t]) => `file ${p} contains ${t}`,
  prefix: ([s, p]) => `${s} starts with ${p}`,
  suffix: ([s, p]) => `${s} ends with ${p}`,
  contains: ([s, p]) => `${s} contains ${p}`,
};
/**
 * Phrases by `name/arity`, looked up before PHRASES: the backend agent's observed relations (nesy-goals/) share a name
 *  with the CLI's (`read`) but not its arity.
 */
const PHRASES_BY_ARITY: Record<string, (a: string[]) => string> = {
  'called/2': ([t, o]) => `tool ${t} was called and its result was ${o}`,
  'confirmed/1': ([t]) => `a write by tool ${t} was confirmed by its read-back`,
  'wrote/3': ([t, f, v]) => `tool ${t} wrote ${f} = ${v} and its read-back confirmed it`,
  'read/3': ([t, f, v]) => `tool ${t} returned ${f} = ${v}`,
};
const OPS: Record<string, string> = { '=': 'is', '!=': 'is not', '<': 'is less than', '<=': 'is at most', '>': 'is more than', '>=': 'is at least' };

/** One literal in plain words, from templates only (no model), with known values filled in. */
export function literalWords(l: Literal, env?: Env, opts?: WordsOptions): string {
  if (l.kind === 'cmp') return `${show(l.left, env, opts)} ${OPS[l.op]} ${show(l.right, env, opts)}`;
  const args = l.atom.args.map((t) => show(t, env, opts));
  const byArity = `${l.atom.pred}/${args.length}`;
  const phrase = (opts?.phrases?.[byArity] ?? PHRASES_BY_ARITY[byArity] ?? PHRASES[l.atom.pred])?.(args) ??`${l.atom.pred.replace(/_/g, ' ')}${args.length ? `(${args.join(', ')})` : ''} holds`;
  return l.negated ? `NOT (${phrase})` : phrase;
}

// ───: the same words as segments, so each piece keeps where it came from ─────────────────────────────

/**
 * One piece of the engine's words. `text` is the engine's own wording (origin `rule`). What a model or a person wrote
 * keeps a segment of its own: a predicate name in the fallback form (`name`), an unbound variable's own name (`var`),
 * a program constant, or a value bound by `=`, a derived predicate, a comparison or a built-in (`const`): all
 * `proposed`. A value is a `bound` `fact` only when a positive literal of an observed relation in the same clause
 * bound it (`from`: that relation, `of`: the variable), or when it is an argument of a proof's fact leaf (`from`,
 * `at`: the leaf's relation and position). Classes, roles and masking are the caller's. `show` and `slot` only steer
 * joining and masking: `raw` prints the value as written, `json` always quotes it (proofWords' absent line).
 */
export type Seg =
  | { t: 'text'; v: string; origin: 'rule' }
  | { t: 'name'; v: string; origin: 'proposed' }
  | { t: 'var'; v: string; origin: 'proposed' }
  | { t: 'const'; v: Value; origin: 'proposed'; of?: string; show?: 'raw' | 'json'; slot?: 'stated' | 'tool' | 'field'; kind?: string }
  | { t: 'bound'; v: Value; origin: 'fact'; from: string; of?: string; at?: number };

export interface PartsContext {
  /**
   * The program's own predicates (`checked.defined`): they never take a template, so a model that defines its own
   *  `ran` or `confirmed` never borrows an engine sentence.
   */
  defined: { has(pred: string): boolean };
  /** The caller's phrases, as WordsOptions.phrases; like the engine's templates, only for predicates not defined. */
  phrases?: PhraseTable;
  /** Variable -> the observed relation that bound it in this clause (factBinders). Absent: every bound value is proposed. */
  facts?: Readonly<Record<string, string>> | ReadonlyMap<string, string>;
}
/** Bindings as the engine keeps them (a Map) or as a report stores them (a plain record, own keys only). */
export type EnvLike = ReadonlyMap<string, Value> | Readonly<Record<string, Value>>;

const hasOwnKey = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const envGet = (env: EnvLike | undefined, name: string): Value | undefined =>
  (!env ? undefined : env instanceof Map ? env.get(name) : hasOwnKey(env, name) ? (env as Readonly<Record<string, Value>>)[name] : undefined);
const factOf = (facts: PartsContext['facts'], name: string): string | undefined =>
  (!facts ? undefined : facts instanceof Map ? facts.get(name) : hasOwnKey(facts, name) ? (facts as Readonly<Record<string, string>>)[name] : undefined);
const ownPhrase = (table: Readonly<Record<string, (a: string[]) => string>> | undefined, k: string) => (table && hasOwnKey(table, k) ? table[k] : undefined);
const textSeg = (v: string): Seg => ({ t: 'text', v, origin: 'rule' });
const constSeg = (v: Value): Seg => ({ t: 'const', v, origin: 'proposed' });

/** Bindings as a plain record with no prototype (a variable may be named `__proto__`). */
function envRecord(env: EnvLike | undefined): Record<string, Value> {
  const out = Object.create(null) as Record<string, Value>;
  if (env instanceof Map) for (const [k, v] of env) out[k] = v;
  else if (env) for (const k of Object.keys(env)) out[k] = (env as Readonly<Record<string, Value>>)[k]!;
  return out;
}

/** Adjacent text segments as one (joining is unchanged). */
function mergeText(parts: readonly Seg[]): Seg[] {
  const out: Seg[] = [];
  for (const p of parts) {
    const last = out[out.length - 1];
    if (p.t === 'text' && p.v === '') continue;
    if (p.t === 'text' && last?.t === 'text') out[out.length - 1] = textSeg(last.v + p.v);
    else out.push(p);
  }
  return out;
}

/**
 * Which variables a positive literal of an observed relation binds among `lits` (variable -> relation). Such a
 * variable's value is a fact; a value bound only by `=`, a derived predicate, a comparison or a built-in is not.
 */
export function factBinders(lits: readonly Literal[], observed: ReadonlySet<string> | Readonly<Record<string, unknown>>): Record<string, string> {
  const isObserved = (p: string) => (observed instanceof Set ? observed.has(p) : hasOwnKey(observed, p));
  const out = Object.create(null) as Record<string, string>;
  for (const l of lits) {
    if (l.kind !== 'atom' || l.negated || !isObserved(l.atom.pred)) continue;
    for (const t of l.atom.args) if (t.kind === 'var' && !hasOwnKey(out, t.name)) out[t.name] = l.atom.pred;
  }
  return out;
}

/** The segment of one term, as `show` would word it (an unbound `_x` is the engine's word "something"). */
function termPart(t: Term, env: EnvLike | undefined, facts: PartsContext['facts']): Seg {
  if (t.kind === 'const') return constSeg(t.value);
  const v = envGet(env, t.name);
  if (v === undefined) return t.name.startsWith('_') ? textSeg('something') : { t: 'var', v: t.name, origin: 'proposed' };
  const from = factOf(facts, t.name);
  return from !== undefined ? { t: 'bound', v, origin: 'fact', from, of: t.name } : { t: 'const', v, origin: 'proposed', of: t.name };
}

const SLOT_MARK = '\u0000';
/** A template called with indexed placeholders and split, so each argument stays its own segment. null: not splittable. */
function phraseParts(phrase: (a: string[]) => string, args: readonly Seg[]): Seg[] | null {
  let text: string;
  try { text = phrase(args.map((_, i) => `${SLOT_MARK}${i}${SLOT_MARK}`)); } catch { return null; }
  const out: Seg[] = [];
  const re = /\u0000(\d+)\u0000/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const i = Number(m[1]);
    if (!(i < args.length)) return null;
    if (m.index > last) out.push(textSeg(text.slice(last, m.index)));
    out.push(args[i]!);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(textSeg(text.slice(last)));
  return out.some((s) => s.t === 'text' && s.v.includes(SLOT_MARK)) ? null : out;
}

/** `name(args) holds`, with the name as the model's own segment. */
function fallbackParts(pred: string, args: readonly Seg[]): Seg[] {
  const out: Seg[] = [{ t: 'name', v: pred, origin: 'proposed' }];
  if (args.length) {
    out.push(textSeg('('));
    args.forEach((a, i) => { if (i) out.push(textSeg(', ')); out.push(a); });
    out.push(textSeg(')'));
  }
  out.push(textSeg(' holds'));
  return out;
}

/** literalWords' atom branch on segments: a template only for a predicate the program does not define (M1). */
function atomParts(pred: string, args: readonly Seg[], negated: boolean, isDefined: boolean, phrases?: PhraseTable): Seg[] {
  const byArity = `${pred}/${args.length}`;
  const template = isDefined ? undefined : ownPhrase(phrases, byArity) ?? ownPhrase(PHRASES_BY_ARITY, byArity) ?? ownPhrase(PHRASES, pred);
  const phrase = (template ? phraseParts(template, args) : null) ?? fallbackParts(pred, args);
  return negated ? [textSeg('NOT ('), ...phrase, textSeg(')')] : phrase;
}

/**
 * `literalWords` as segments, mirroring its branches (a comparison, a template, the fallback, NOT (...)), never
 * through `showValue`. `joinParts(literalParts(l, env, ctx), opts.showValue)` equals `literalWords(l, env, opts)` for
 * any predicate the program does not define; a defined one always takes the fallback form.
 */
export function literalParts(l: Literal, env: EnvLike | undefined, ctx: PartsContext): Seg[] {
  if (l.kind === 'cmp') return mergeText([termPart(l.left, env, ctx.facts), textSeg(` ${OPS[l.op]} `), termPart(l.right, env, ctx.facts)]);
  const args = l.atom.args.map((t) => termPart(t, env, ctx.facts));
  return mergeText(atomParts(l.atom.pred, args, l.negated, ctx.defined.has(l.atom.pred), ctx.phrases));
}

/** Segments as the words they stand for; `showValue` as WordsOptions.showValue. */
export function joinParts(parts: readonly Seg[], showValue?: (v: Value) => string): string {
  let out = '';
  for (const p of parts) {
    if (p.t === 'text' || p.t === 'var') out += p.v;
    else if (p.t === 'name') out += p.v.replace(/_/g, ' ');
    else if (p.t === 'const' && p.show === 'raw') out += String(p.v);
    else if (p.t === 'const' && p.show === 'json') out += JSON.stringify(p.v);
    else out += showValue ? showValue(p.v) : typeof p.v === 'number' ? String(p.v) : JSON.stringify(p.v);
  }
  return out;
}

/**
 * `proofWords` as segment lines, from the tree itself. Only a fact leaf's arguments are facts; the arguments of
 * derived, built-in, comparison and absence nodes are bare values, `proposed`. A derived node is always the program's
 * own predicate, so it takes the fallback form. The absence line is built from its pattern.
 */
export function proofParts(node: ProofNode, maxLines = 200, ctx: Pick<PartsContext, 'phrases'> = {}): Seg[][] {
  const lines: Seg[][] = [];
  const go = (n: ProofNode, indent: string): void => {
    if (lines.length >= maxLines) return;
    const lead = textSeg(`${indent}- `);
    if (n.kind === 'fact') {
      const args = n.args.map((v, at): Seg => ({ t: 'bound', v, origin: 'fact', from: n.pred, at }));
      lines.push(mergeText([lead, ...atomParts(n.pred, args, false, false, ctx.phrases), textSeg(' (observed)')]));
    } else if (n.kind === 'builtin') {
      lines.push(mergeText([lead, ...atomParts(n.pred, n.args.map(constSeg), n.negated, false, ctx.phrases), textSeg(' (checked)')]));
    } else if (n.kind === 'cmp') {
      lines.push(mergeText([lead, constSeg(n.left), textSeg(` ${OPS[n.op]} `), constSeg(n.right)]));
    } else if (n.kind === 'absent') {
      const vals: Seg[] = [];
      n.pattern.forEach((v, i) => { if (i) vals.push(textSeg(', ')); vals.push(v === null ? textSeg('anything') : { t: 'const', v, origin: 'proposed', show: 'json' }); });
      lines.push(mergeText([textSeg(`${indent}- no `), { t: 'name', v: n.pred, origin: 'proposed' }, ...(n.pattern.length ? [textSeg('('), ...vals, textSeg(')')] : []), textSeg(' exists')]));
    } else {
      lines.push(mergeText([lead, ...atomParts(n.pred, n.args.map(constSeg), false, true, ctx.phrases), textSeg(n.children.length ? ', because' : ' (stated)')]));
      for (const c of n.children) go(c, `${indent}    `);
    }
  };
  go(node, '');
  if (lines.length >= maxLines) lines.push([textSeg('  ... (proof shortened)')]);
  return lines;
}

/** A clause as canonical Datalog text (anonymous variables print as `_`), so equal rules compare equal as text. */
export function formatClause(c: Clause): string {
  const term = (t: Term) => (t.kind === 'var' ? (/^_\d+$/.test(t.name) ? '_' : t.name) : typeof t.value === 'number' ? String(t.value) : JSON.stringify(t.value));
  const atom = (a: Atom) => a.pred + (a.args.length ? `(${a.args.map(term).join(', ')})` : '');
  const lit = (l: Literal) => (l.kind === 'cmp' ? `${term(l.left)} ${l.op} ${term(l.right)}` : `${l.negated ? 'not ' : ''}${atom(l.atom)}`);
  return c.body.length ? `${atom(c.head)} :- ${c.body.map(lit).join(', ')}.` : `${atom(c.head)}.`;
}

/**
 * The program read back in plain words: what `goal` means, then what each of the model's own predicates means.
 * `tags` marks predicates by name (e.g. a rule kept from earlier proven goals) so the person sees where it came from.
 */
export function readBack(checked: CheckedProgram, goal: string, tags: Readonly<Record<string, string>> = {}, proof?: ProofNode | null, opts?: WordsOptions): string {
  const rulesOf = (p: string) => checked.program.clauses.filter((c) => c.head.pred === p);
  const lines: string[] = [];
  const goalRules = rulesOf(goal);
  lines.push(goalRules.length > 1 ? opts?.heading?.any ?? `Done when ANY of these is true:` : opts?.heading?.all ?? `Done when ALL of these are true:`);
  goalRules.forEach((r, i) => {
    if (goalRules.length > 1) lines.push(`  ${i + 1}.`);
    for (const l of r.body) lines.push(`${goalRules.length > 1 ? '     ' : '  '}- ${literalWords(l, undefined, opts)}`);
  });
  const own = [...checked.defined.keys()].filter((p) => p !== goal);
  if (own.length) lines.push('Where:');
  for (const p of own) {
    for (const r of rulesOf(p)) {
      const head = literalWords({ kind: 'atom', atom: r.head, negated: false }, undefined, opts) + (tags[p] ? ` [${tags[p]}]` : '');
      lines.push(r.body.length ? `  - ${head} when ${r.body.map((l) => literalWords(l, undefined, opts)).join(' and ')}` : `  - ${head} (stated)`);
    }
  }
  if (proof) { lines.push('Why it holds (each step is re-checked against the observed facts):'); lines.push(...proofWords(proof, 200, opts)); }
  return lines.join('\n');
}

export interface GoalVerdict {
  status: 'proven' | 'not_proven' | 'unknown';
  /** proven: the conditions as they held, with values. not_proven: per goal rule, the first condition that failed. */
  because: string[];
  /** Only when asked for (`proveGoal(..., { proof: true })`) and status is proven: the full tree and its plain words. */
  proof?: ProofNode;
  proofWords?: string[];
  /** Set when a proof was asked for and the goal is proven but the tree was too big to build: "no proof shown" here means "too big", not "unproven". */
  proofOmitted?: string;
  /** Only when asked for (`{ whyNot: true }`) and status is not_proven: the trace down to the missing observed fact. */
  whyNot?: WhyNot;
  whyNotWords?: string[];
  /** Only when asked for (`{ trust: ... }`) and status is proven: the trust of the proof, or 'unchecked' when the tree was too big to build. */
  trust?: Trust | 'unchecked';
  /** Only when asked for (`{ lits: true }`): `because` as structure, one entry per line, in the same order. */
  becauseLits?: BecauseLit[];
}

/** One line of `because` as structure: the literal and the bindings it was worded with. */
export interface BecauseLit {
  /** true: a condition of the proven option, as it held. false: the first condition of this option that did not. */
  held: boolean;
  /** The goal rule (1-based) and how many there are (`option N:` is printed only when there are several). */
  option: number;
  options: number;
  /** null: "not true" with no condition named. */
  lit: Literal | null;
  env: Readonly<Record<string, Value>>;
  /** Variable -> the observed relation that bound it (its value is a fact). */
  facts: Readonly<Record<string, string>>;
}

/** Is the 0-arity `goal` derivable? With the proof, or the first failing condition of each goal rule. */
export function proveGoal(
  checked: CheckedProgram,
  ctx: EvalContext,
  goal = 'done',
  options: { proof?: boolean; whyNot?: boolean; proofMaxNodes?: number; trust?: { classes: ObservedClasses; overrides?: TupleOverrides }; lits?: boolean } = {},
): GoalVerdict {
  const ev = evaluate(checked, ctx);
  const noLits = options.lits ? { becauseLits: [] as BecauseLit[] } : {};
  if (!ev.complete) return { status: 'unknown', because: [`the check stopped at a limit (${ev.limit}); nothing is counted as proven`], ...noLits };
  const rules = checked.program.clauses.filter((c) => c.head.pred === goal);
  const budget = newBudget();
  try {
    for (const [ri, r] of rules.entries()) {
      const first = solve(r.body, new Map(), ev.db, ctx, budget).next();
      if (!first.done) {
        const verdict: GoalVerdict = { status: 'proven', because: r.body.map((l) => literalWords(l, first.value)) };
        if (options.lits) {
          const env = envRecord(first.value); const facts = factBinders(r.body, ctx.observed);
          verdict.becauseLits = r.body.map((lit) => ({ held: true, option: ri + 1, options: rules.length, lit, env, facts }));
        }
        const tree = options.proof || options.trust ? proofTree(ev, ctx, goal, [], options.proofMaxNodes) : null;
        if (options.proof) {
          if (tree) { verdict.proof = tree; verdict.proofWords = proofWords(tree); }
          else verdict.proofOmitted = `the goal is proven, but its proof has more than ${options.proofMaxNodes ?? PROOF_LIMITS.nodes} steps, so the tree is not shown`;
        }
        if (options.trust) {
          // A TrustError (an undeclared relation, an override outside its bounds) propagates: no silent default.
          verdict.trust = tree
            ? trustOf(tree, options.trust.classes, { overrides: options.trust.overrides, observed: Object.keys(ctx.observed) })
            : 'unchecked';
        }
        return verdict;
      }
    }
    const lits: BecauseLit[] = [];
    const because = rules.map((r, i) => {
      // The longest prefix (in written order) that can still be satisfied; the next literal is the blocker.
      for (let k = 1; k <= r.body.length; k += 1) {
        const head = solve(r.body.slice(0, k), new Map(), ev.db, ctx, budget).next();
        if (head.done) {
          const env = k > 1 ? solve(r.body.slice(0, k - 1), new Map(), ev.db, ctx, budget).next().value as Env | undefined : undefined;
          if (options.lits) lits.push({ held: false, option: i + 1, options: rules.length, lit: r.body[k - 1]!, env: envRecord(env), facts: factBinders(r.body.slice(0, k - 1), ctx.observed) });
          return `${rules.length > 1 ? `option ${i + 1}: ` : ''}not true: ${literalWords(r.body[k - 1]!, env)}`;
        }
      }
      if (options.lits) lits.push({ held: false, option: i + 1, options: rules.length, lit: null, env: envRecord(undefined), facts: factBinders([], ctx.observed) });
      return `${rules.length > 1 ? `option ${i + 1}: ` : ''}not true`;
    });
    const out: GoalVerdict = { status: 'not_proven', because };
    if (options.lits) out.becauseLits = lits;
    if (options.whyNot) { const w = whyNot(checked, ctx, goal, [], ev); out.whyNot = w; out.whyNotWords = whyNotWords(w); }
    return out;
  } catch (e) {
    if (e instanceof LimitError) return { status: 'unknown', because: [`the check stopped at a limit (${e.message}); nothing is counted as proven`], ...noLits };
    throw e;
  }
}

/**
 * `because` as segment lines (needs `proveGoal(..., { lits: true })`). `because` is worded without caller phrases, so
 * these parts are too. An `unknown` verdict's lines are the engine's own limit sentence.
 */
export function becauseParts(v: GoalVerdict, ctx: Pick<PartsContext, 'defined'>): Seg[][] {
  if (v.status === 'unknown') return v.because.map((b) => [textSeg(b)]);
  if (!v.becauseLits) throw new Error('becauseParts needs a verdict proved with { lits: true }');
  return v.becauseLits.map((b) => {
    const c: PartsContext = { defined: ctx.defined, facts: b.facts };
    if (b.held && b.lit) return literalParts(b.lit, b.env, c);
    const head = textSeg(`${b.options > 1 ? `option ${b.option}: ` : ''}not true${b.lit ? ': ' : ''}`);
    return mergeText(b.lit ? [head, ...literalParts(b.lit, b.env, c)] : [head]);
  });
}

// ─── why-not traces ──────────────────────────────────────────────────────────

/** What stops one rule: the literals that held, then the first that did not, and (for a derived predicate) why that failed. */
export interface WhyNotRule {
  rule: number;
  /** The longest prefix of the body (in check order: relations as written, each check once its variables are bound) that can still be satisfied, in words, with values filled in. */
  satisfied: string[];
  /** The satisfied literals themselves, in the same order as `satisfied`. */
  satisfiedLits?: Literal[];
  /** The bindings `satisfied` and the blocker were worded with. */
  env?: Readonly<Record<string, Value>>;
  /** Variable -> the observed relation that bound it among the satisfied literals (its value is a fact). */
  facts?: Readonly<Record<string, string>>;
  blocker: {
    words: string;
    /** The blocking literal (worded with `env`). */
    lit?: Literal;
    /** missing_fact: no observed tuple matches. derived: a rule-made fact is not derivable (see `sub`). present: a negated fact exists. check: a comparison or built-in is false. */
    kind: 'missing_fact' | 'derived' | 'present' | 'check';
    pred?: string;
    pattern?: Array<Value | null>;
    sub?: WhyNot;
  };
}
export interface WhyNot { pred: string; pattern: Array<Value | null>; holds: boolean; rules: WhyNotRule[]; note?: string }

export const WHY_NOT_LIMITS = Object.freeze({ depth: 8 });

/**
 * A rule body in the order the engine can check it: relations in written order, and each comparison, negation or
 * built-in right after the relation that binds its variables. A prefix taken in WRITTEN order can start with a check
 * whose variables are not bound yet; that prefix has no solution, and its first literal was wrongly named as the
 * blocker (review 2026-11-14: `done:- not frozen(P), approved(P).` claimed a frozen fact existed).
 */
function checkOrder(body: readonly Literal[], bound0: Iterable<string>): Literal[] {
  const isRel = (l: Literal) => l.kind === 'atom' && !l.negated && !(l.atom.pred in BUILTIN_ARITY);
  const vars = (ts: Term[]) => ts.filter((t): t is { kind: 'var'; name: string } => t.kind === 'var').map((t) => t.name);
  const bound = new Set(bound0);
  const ready = (l: Literal) => {
    if (l.kind === 'cmp') {
      const [a, b] = [vars([l.left]), vars([l.right])];
      const isBound = (vs: string[]) => vs.every((v) => bound.has(v));
      return l.op === '=' ? isBound(a) || isBound(b) : isBound(a) && isBound(b);
    }
    return vars(l.atom.args).every((v) => bound.has(v) || (l.negated && v.startsWith('_')));
  };
  const out: Literal[] = [];
  const pending = body.filter((l) => !isRel(l));
  const flush = () => {
    for (let i = 0; i < pending.length; i += 1) {
      if (!ready(pending[i]!)) continue;
      const l = pending.splice(i, 1)[0]!;
      out.push(l);
      if (l.kind === 'cmp' && l.op === '=') for (const v of vars([l.left, l.right])) bound.add(v);
      i = -1;
    }
  };
  flush();
  for (const l of body) {
    if (!isRel(l)) continue;
    out.push(l);
    if (l.kind === 'atom') for (const v of vars(l.atom.args)) bound.add(v);
    flush();
  }
  return [...out, ...pending];
}

/**
 * Why is `pred(args)` (default the 0-arity goal) not derivable? Per rule: the longest satisfiable prefix and the blocking
 * literal; a blocker that is itself a derived predicate is traced the same way, down to the observed fact that is missing.
 */
export function whyNot(checked: CheckedProgram, ctx: EvalContext, pred = 'done', args: ReadonlyArray<Value | null> = [], evaluation?: Evaluation, opts?: WordsOptions): WhyNot {
  const ev = evaluation ?? evaluate(checked, ctx);
  if (!ev.complete) return { pred, pattern: [...args], holds: false, rules: [], note: `the check stopped at a limit (${ev.limit}); nothing is counted as proven` };
  const budget = newBudget();
  const trace = (p: string, pattern: Array<Value | null>, depth: number, seen: Set<string>): WhyNot => {
    const k = `${p}\u0000${JSON.stringify(pattern)}`;
    const out: WhyNot = { pred: p, pattern, holds: false, rules: [] };
    // An observed relation is read from what code observed (review: reading only derived facts said "not held").
    const tuples = p in ctx.observed ? ctx.observed[p]! : ev.db.all(p);
    if (tuples.some((t) => pattern.every((v, i) => v === null || v === t[i]))) { out.holds = true; return out; }
    if (p in ctx.observed) { out.note = 'an observed fact: no such fact was observed'; return out; }
    if (depth >= WHY_NOT_LIMITS.depth || seen.has(k)) { out.note = 'trace stopped here (depth limit or a cycle)'; return out; }
    const nextSeen = new Set(seen).add(k);
    checked.program.clauses.forEach((r, ri) => {
      if (r.head.pred !== p) return;
      const env: Env = new Map();
      for (let i = 0; i < r.head.args.length; i += 1) {
        const t = r.head.args[i]!; const v = pattern[i] ?? null;
        if (v === null) continue;
        if (t.kind === 'const') { if (t.value !== v) return; continue; }
        const have = env.get(t.name);
        if (have !== undefined && have !== v) return;
        env.set(t.name, v);
      }
      const body = checkOrder(r.body, env.keys());
      for (let n = 1; n <= body.length; n += 1) {
        const hit = solve(body.slice(0, n), env, ev.db, ctx, budget).next();
        if (!hit.done) continue;
        const before = n > 1 ? (solve(body.slice(0, n - 1), env, ev.db, ctx, budget).next().value as Env) : env;
        const lit = body[n - 1]!;
        const words = literalWords(lit, before, opts);
        const satisfiedLits = body.slice(0, n - 1);
        const satisfied = satisfiedLits.map((l) => literalWords(l, before, opts));
        let blocker: WhyNotRule['blocker'];
        if (lit.kind === 'cmp') blocker = { words, lit, kind: 'check' };
        else {
          const pat = lit.atom.args.map((t) => valueOf(t, before) ?? null);
          if (lit.atom.pred in BUILTIN_ARITY) blocker = { words, lit, kind: 'check' };
          else if (lit.negated) blocker = { words, lit, kind: 'present', pred: lit.atom.pred, pattern: pat };
          else if (lit.atom.pred in ctx.observed) blocker = { words, lit, kind: 'missing_fact', pred: lit.atom.pred, pattern: pat };
          else blocker = { words, lit, kind: 'derived', pred: lit.atom.pred, pattern: pat, sub: trace(lit.atom.pred, pat, depth + 1, nextSeen) };
        }
        out.rules.push({ rule: ri, satisfied, satisfiedLits, env: envRecord(before), facts: factBinders(satisfiedLits, ctx.observed), blocker });
        return;
      }
    });
    return out;
  };
  try { return trace(pred, [...args], 0, new Set()); }
  catch (e) {
    if (e instanceof LimitError) return { pred, pattern: [...args], holds: false, rules: [], note: `the check stopped at a limit (${e.message}); nothing is counted as proven` };
    throw e;
  }
}

/** A why-not trace in plain words, indented, from templates only. */
export function whyNotWords(w: WhyNot, maxLines = 200): string[] {
  const lines: string[] = [];
  const show = (x: WhyNot, ind: string) => {
    if (x.note) lines.push(`${ind}(${x.note})`);
    x.rules.forEach((r, i) => {
      lines.push(`${ind}${x.rules.length > 1 ? `option ${i + 1}: ` : ''}${r.satisfied.length} condition(s) held${r.satisfied.length ? ` (${r.satisfied.join('; ')})` : ''}, then stopped at: ${r.blocker.words}${r.blocker.kind === 'missing_fact' ? ' (no such observed fact)' : ''}`);
      if (r.blocker.sub) show(r.blocker.sub, `${ind}    `);
    });
  };
  show(w, '');
  return lines.length > maxLines ? [...lines.slice(0, maxLines), `... ${lines.length - maxLines} more lines`] : lines;
}

/**
 * `whyNotWords` as segment lines, rendered from each rule's literals and bindings (never from its strings). Pass the
 * phrases the trace was worded with; a trace built by hand without its literals is refused.
 */
export function whyNotParts(w: WhyNot, ctx: PartsContext & { maxLines?: number }): Seg[][] {
  const maxLines = ctx.maxLines ?? 200;
  const lines: Seg[][] = [];
  const go = (x: WhyNot, ind: string) => {
    if (x.note) lines.push([textSeg(`${ind}(${x.note})`)]);
    x.rules.forEach((r, i) => {
      if (!r.satisfiedLits || !r.blocker.lit) throw new Error('a why-not trace without its literals cannot be put in parts');
      const c: PartsContext = { defined: ctx.defined, ...(ctx.phrases ? { phrases: ctx.phrases } : {}), ...(r.facts ? { facts: r.facts } : {}) };
      const line: Seg[] = [textSeg(`${ind}${x.rules.length > 1 ? `option ${i + 1}: ` : ''}${r.satisfiedLits.length} condition(s) held`)];
      if (r.satisfiedLits.length) {
        line.push(textSeg(' ('));
        r.satisfiedLits.forEach((l, k) => { if (k) line.push(textSeg('; ')); line.push(...literalParts(l, r.env, c)); });
        line.push(textSeg(')'));
      }
      line.push(textSeg(', then stopped at: '), ...literalParts(r.blocker.lit, r.env, c));
      if (r.blocker.kind === 'missing_fact') line.push(textSeg(' (no such observed fact)'));
      lines.push(mergeText(line));
      if (r.blocker.sub) go(r.blocker.sub, `${ind}    `);
    });
  };
  go(w, '');
  return lines.length > maxLines ? [...lines.slice(0, maxLines), [textSeg(`... ${lines.length - maxLines} more lines`)]] : lines;
}

// ─── deriving what is still missing (NeSy step derivation) ──────────────────

/** The literals of a body split into groups that share no variable: each group can be met (or not) on its own. */
export function independentGroups(body: readonly Literal[]): Literal[][] {
  const varsIn = (l: Literal) => (l.kind === 'cmp' ? [l.left, l.right] : l.atom.args)
    .filter((t): t is { kind: 'var'; name: string } => t.kind === 'var' && !/^_\d+$/.test(t.name)).map((t) => t.name);
  const seen = new Set<number>();
  const groups: Literal[][] = [];
  body.forEach((_, i) => {
    if (seen.has(i)) return;
    const idx = [i];
    seen.add(i);
    for (let k = 0; k < idx.length; k += 1) {
      const vs = new Set(varsIn(body[idx[k]!]!));
      body.forEach((l, j) => { if (!seen.has(j) && varsIn(l).some((v) => vs.has(v))) { seen.add(j); idx.push(j); } });
    }
    groups.push(idx.sort((a, b) => a - b).map((j) => body[j]!));
  });
  return groups;
}

export interface Derivation {
  /** proven: nothing is missing. open: `missing` lists what must still become true. stuck: every option is impossible. */
  status: 'proven' | 'open' | 'stuck' | 'unknown';
  /** Which `goal` rule (option) the steps are for, 1-based. */
  option: number;
  /** Groups of conditions that do not hold yet, expanded down to observed and built-in conditions. */
  missing: Literal[][];
  /** Negated conditions that must stay false; a step that makes one true breaks this option. */
  mustStayFalse: Literal[];
  /** Why the goal is stuck (status stuck only). */
  why?: string;
  /** `why` as structure (status stuck only): each dead option and its negated condition already false. */
  deadBy?: Array<{ option: number; lit: Literal; env: Readonly<Record<string, Value>> }>;
  /**
   * Only when asked for (`{ all: true }`): every leaf group of the chosen option, held or not, expanded as `missing`
   * is (the rule `expand` picks, the same depth bound) but without its "missing only" filter. Its groups that do not
   * hold are exactly `missing`. Empty when stuck or unknown; absent when listing them hit a limit.
   */
  all?: Array<{ group: Literal[]; holds: boolean }>;
}

/**
 * What is still missing for `goal`, from the facts observed so far. For each goal rule: split its body into
 * independent groups; a group that has a solution holds; a positive literal on a predicate the program defines is
 * expanded into that predicate's best rule (depth-bounded), so steps name observed conditions. A rule with a negated
 * group that already holds is dead (observed facts only grow). The live option with the fewest missing groups is chosen.
 */
export function deriveMissing(checked: CheckedProgram, ctx: EvalContext, goal = 'done', options: { all?: boolean } = {}): Derivation {
  const ev = evaluate(checked, ctx);
  if (!ev.complete) return { status: 'unknown', option: 0, missing: [], mustStayFalse: [] };
  const budget = newBudget();
  const holds = (lits: Literal[]) => !solve(lits, new Map(), ev.db, ctx, budget).next().done;
  const rulesOf = (p: string) => checked.program.clauses.filter((c) => c.head.pred === p);
  // A single positive literal on the program's own predicate, with no bound arguments, is expanded.
  const expandable = (lits: Literal[], depth: number) => depth < 4 && lits.length === 1 && lits[0]!.kind === 'atom' && !lits[0]!.negated
    && checked.defined.has(lits[0]!.atom.pred) && lits[0]!.atom.args.every((t) => t.kind === 'var');
  // Its best rule: the one with the fewest missing groups (the first on a tie). `all` lists the same rule.
  const choose = (lits: Literal[], depth: number): { body: Literal[]; miss: Literal[][] } | null => {
    let best: { body: Literal[]; miss: Literal[][] } | null = null;
    for (const r of rulesOf((lits[0] as Extract<Literal, { kind: 'atom' }>).atom.pred)) {
      const body = r.body.filter((l) => !(l.kind === 'atom' && l.negated));
      const miss = independentGroups(body).filter((g) => !holds(g)).flatMap((g) => expand(g, depth + 1));
      if (best === null || miss.length < best.miss.length) best = { body, miss };
    }
    return best;
  };
  const expand = (lits: Literal[], depth: number): Literal[][] => (expandable(lits, depth) ? choose(lits, depth)?.miss ?? [lits] : [lits]);
  const expandAll = (lits: Literal[], depth: number): Array<{ group: Literal[]; holds: boolean }> => {
    const best = expandable(lits, depth) ? choose(lits, depth) : null;
    return best ? independentGroups(best.body).flatMap((g) => expandAll(g, depth + 1)) : [{ group: lits, holds: holds(lits) }];
  };
  let chosen: Derivation | null = null;
  let chosenGroups: Literal[][] = [];
  const dead: string[] = [];
  const deadBy: NonNullable<Derivation['deadBy']> = [];
  try {
    rulesOf(goal).forEach((r, i) => {
      const groups = independentGroups(r.body);
      const negated = groups.filter((g) => g.length === 1 && g[0]!.kind === 'atom' && g[0]!.negated);
      const broken = negated.find((g) => !holds(g));
      if (broken) { dead.push(`option ${i + 1}: ${literalWords(broken[0]!)} is already false`); deadBy.push({ option: i + 1, lit: broken[0]!, env: {} }); return; }
      const missing = groups.filter((g) => !negated.includes(g) && !holds(g)).flatMap((g) => expand(g, 0));
      const d: Derivation = { status: missing.length ? 'open' : 'proven', option: i + 1, missing, mustStayFalse: negated.map((g) => g[0]!) };
      if (!chosen || d.missing.length < chosen.missing.length) { chosen = d; chosenGroups = groups.filter((g) => !negated.includes(g)); }
    });
  } catch (e) {
    if (e instanceof LimitError) return { status: 'unknown', option: 0, missing: [], mustStayFalse: [] };
    throw e;
  }
  const picked = chosen as Derivation | null;
  if (!picked) return { status: 'stuck', option: 0, missing: [], mustStayFalse: [], why: dead.join('; ') || 'no option', deadBy, ...(options.all ? { all: [] } : {}) };
  if (options.all) {
    // Listed after the verdict is settled: a limit here drops `all` and never changes the derivation.
    try { picked.all = chosenGroups.flatMap((g) => expandAll(g, 0)); } catch (e) { if (!(e instanceof LimitError)) throw e; }
  }
  return picked;
}

/** A stuck derivation's `why` as segments, from `deadBy`. */
export function derivationWhyParts(d: Derivation, ctx: Pick<PartsContext, 'defined'>): Seg[] {
  if (d.status !== 'stuck' || !d.deadBy) throw new Error('derivationWhyParts needs a stuck derivation');
  if (!d.deadBy.length) return [textSeg('no option')];
  const out: Seg[] = [];
  d.deadBy.forEach((b, i) => {
    if (i) out.push(textSeg('; '));
    out.push(textSeg(`option ${b.option}: `), ...literalParts(b.lit, b.env, { defined: ctx.defined }), textSeg(' is already false'));
  });
  return mergeText(out);
}

/**
 * Would the goal become impossible if `extra` observed facts were added? True when some option is alive now and no
 * option is alive after: a negated condition the program relies on would become true, and observed facts never shrink.
 */
export function wouldBreakGoal(checked: CheckedProgram, ctx: EvalContext, extra: Readonly<Record<string, readonly Tuple[]>>, goal = 'done'): { breaks: boolean; why: string } {
  const before = deriveMissing(checked, ctx, goal);
  if (before.status === 'stuck' || before.status === 'unknown') return { breaks: false, why: '' };
  const observed: Record<string, readonly Tuple[]> = { ...ctx.observed };
  for (const [k, v] of Object.entries(extra)) observed[k] = [...(observed[k] ?? []), ...v];
  const after = deriveMissing(checked, { ...ctx, observed }, goal);
  return after.status === 'stuck' ? { breaks: true, why: after.why ?? '' } : { breaks: false, why: '' };
}
