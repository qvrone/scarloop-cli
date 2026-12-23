// Proven rules are kept. The model writes helper rules inside its goals (goal-tool.ts); when a goal is PROVEN, its
// helper rules become candidates, and code decides which are kept for the project. Later goals may use a kept rule by
// name, and its read-back says "[kept rule]".
//
// A rule is kept only if all of these hold, checked by code (never by the model):
//   1. proven twice: the same rule (same canonical text) was part of proven goals in RULE_PROVEN_RUNS different runs;
//   2. well formed on its own: it parses and checks as a program, defines no observed fact, is safe and stratified;
//   3. it checks something: it depends on what the harness observes (ran, changed, read) or on a file check;
//   4. it is not true for free: on an empty run (nothing ran, nothing changed, no files) it holds
//      for nothing, and it was not already true in the project before the agent acted (the
//      project's STARTING state, not an empty world: A kept rule can only ADD a condition to a goal; it never touches
// the gate, the sandbox or the tables.
import {
  checkProgram, evaluate, formatClause, literalWords, parseProgram, BUILTIN_NAMES,
  type CheckedProgram, type Clause, type Program, type Term,
} from '../../../libs/agent-runtime/src/logic/datalog.js';
import { GOAL_OBSERVED, projectHost, type GoalFacts } from './goal-tool.js';
import type { BuiltinHost } from '../../../libs/agent-runtime/src/logic/datalog.js';
import { admitImprovementNow, type HeldOutCase, type ImprovementVerdict } from './improve.js';

export const RULE_PROVEN_RUNS = 2;
export const MAX_KEPT_RULES = 40;
export const MAX_CANDIDATES = 80;

export interface RuleEntry {
  name: string;
  arity: number;
  /** Canonical Datalog text of the rule and every helper it depends on. */
  source: string;
  readBack: string;
  provenRuns: string[];
  /** One improve loop: each proven run after the first is a held-out case: did the rule itself hold at that run's end? */
  heldOut?: HeldOutCase[];
  /** Already true in the project before the agent acted, in the run it was first seen in? */
  startTrue?: boolean;
  firstSeen: number;
  keptAt?: number;
}
export interface ProjectRules { kept: RuleEntry[]; candidates: RuleEntry[] }
export type RuleBook = Record<string, ProjectRules>;

const observedOrBuiltin = (p: string) => p in GOAL_OBSERVED || BUILTIN_NAMES.includes(p);

/** Predicates that depend, directly or through others, on what the harness observes or a file check. */
export function groundedPredicates(clauses: readonly Clause[]): Set<string> {
  const grounded = new Set<string>();
  const evidence = (p: string) => p in GOAL_OBSERVED || p === 'exists' || p === 'file_contains' || grounded.has(p);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of clauses) {
      if (!grounded.has(c.head.pred) && c.body.some((l) => l.kind === 'atom' && evidence(l.atom.pred))) { grounded.add(c.head.pred); grew = true; }
    }
  }
  return grounded;
}

/** Each helper predicate of a program (not `done`) with the clauses of everything it depends on, as canonical text. */
export function extractRules(program: Program): Array<{ name: string; arity: number; source: string }> {
  const defined = new Map<string, Clause[]>();
  for (const c of program.clauses) { const l = defined.get(c.head.pred) ?? []; l.push(c); defined.set(c.head.pred, l); }
  const out: Array<{ name: string; arity: number; source: string }> = [];
  for (const [name, clauses] of defined) {
    if (name === 'done') continue;
    const need = [name];
    const seen = new Set<string>();
    while (need.length) {
      const p = need.pop()!;
      if (seen.has(p)) continue;
      seen.add(p);
      for (const c of defined.get(p) ?? []) for (const l of c.body) if (l.kind === 'atom' && defined.has(l.atom.pred) && l.atom.pred !== 'done') need.push(l.atom.pred);
    }
    if (seen.has('done')) continue;
    const text = program.clauses.filter((c) => seen.has(c.head.pred)).map(formatClause);
    out.push({ name, arity: clauses[0]!.head.args.length, source: [...new Set(text)].join('\n') });
  }
  return out;
}

/**
 * Conditions that recur inside `done` itself (library learning by compression, as in LILO/Stitch): within one `done`
 * rule, literals linked by shared variables form one condition, e.g. `ran(C, 0), contains(C, "node --test")`. Each
 * group of two or more literals becomes a candidate rule with no arguments, named by code from what it checks.
 * Variables are renamed in order of appearance, so the same condition written with other variable names is equal.
 */
export function minedConditions(program: Program): Array<{ name: string; arity: number; source: string }> {
  const out: Array<{ name: string; arity: number; source: string }> = [];
  for (const c of program.clauses.filter((x) => x.head.pred === 'done')) {
    const vars = (l: Clause['body'][number]) => (l.kind === 'cmp' ? [l.left, l.right] : l.atom.args).filter((t) => t.kind === 'var' && !/^_\d+$/.test((t as { name: string }).name)).map((t) => (t as { name: string }).name);
    const groups: number[][] = [];
    const seen = new Set<number>();
    c.body.forEach((_, i) => {
      if (seen.has(i)) return;
      const group = [i];
      seen.add(i);
      for (let k = 0; k < group.length; k += 1) {
        const vs = new Set(vars(c.body[group[k]!]!));
        c.body.forEach((l, j) => { if (!seen.has(j) && vars(l).some((v) => vs.has(v))) { seen.add(j); group.push(j); } });
      }
      groups.push(group.sort((x, y) => x - y));
    });
    for (const g of groups) {
      if (g.length < 2) continue;
      const lits = g.map((i) => c.body[i]!);
      const rename = new Map<string, string>();
      const term = (t: Term): Term => {
        if (t.kind !== 'var' || /^_\d+$/.test(t.name)) return t;
        if (!rename.has(t.name)) rename.set(t.name, `V${rename.size + 1}`);
        return { kind: 'var', name: rename.get(t.name)! };
      };
      const body = lits.map((l) => (l.kind === 'cmp' ? { ...l, left: term(l.left), right: term(l.right) } : { ...l, atom: { pred: l.atom.pred, args: l.atom.args.map(term) } }));
      const words = lits.flatMap((l) => [l.kind === 'cmp' ? 'is' : (l.negated ? 'not_' : '') + l.atom.pred,
        ...(l.kind === 'cmp' ? [l.left, l.right] : l.atom.args).filter((t) => t.kind === 'const').map((t) => String((t as { value: unknown }).value))]);
      const name = ('cond_' + words.join('_')).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/_$/, '').slice(0, 60);
      out.push({ name, arity: 0, source: formatClause({ head: { pred: name, args: [] }, body, line: 0 }) });
    }
  }
  return out;
}

const START_TRUE_WHY = 'it was already true in the project before the agent acted, '
  + 'so it checks nothing the agent did';
const NO_FILES: BuiltinHost = { exists: () => false, fileContains: () => false };
const NOTHING_DONE = { ran: [], changed: [], read: [] };

/** Does the rule hold with nothing done, over the project files in `host`? null when unknown. */
export function holdsBeforeAnyAction(
  name: string, source: string, root: string, host: BuiltinHost,
): boolean | null {
  try {
    const checked = checkProgram(parseProgram(source), GOAL_OBSERVED, projectHost(root));
    const r = evaluate(checked, { observed: NOTHING_DONE, host });
    return r.complete ? r.db.all(name).length > 0 : null;
  } catch { return null; }
}

/** Code's admission check for one rule. null = admissible; otherwise why not, in plain words. */
export function admitRule(name: string, source: string, root: string): string | null {
  let checked: CheckedProgram;
  try {
    checked = checkProgram(parseProgram(source), GOAL_OBSERVED, projectHost(root));
  } catch (e) {
    return `not well formed on its own: ${(e as Error).message}`;
  }
  if (checked.defined.has('done')) return 'a kept rule may not define done';
  if (!groundedPredicates(checked.program.clauses).has(name)) return 'it checks nothing the harness observes';
  const empty = evaluate(checked, { observed: NOTHING_DONE, host: NO_FILES });
  if (!empty.complete) return 'it does not finish within the limits';
  if (empty.db.all(name).length > 0) return 'it is true even when nothing has been done, so it checks nothing';
  return null;
}

export interface LearnResult {
  book: RuleBook;
  /** Rules that became kept in this run. */
  kept: Array<{ name: string; readBack: string; provenRuns: number }>;
  /** Kept rules this run proved again, and candidates that counted one more proven run. */
  counted: string[];
  refused: Array<{ name: string; why: string }>;
  /** Every decision of the one admission pipeline (runtime/improve.ts) in this run. */
  verdicts: ImprovementVerdict[];
}

/**
 * A held-out case for a rule: does it hold on what code observed in this run, with the project's files as they are
 * now? Being part of a proven goal is not enough: the goal may have been proven another way (a second `done` rule).
 */
export function ruleHoldsIn(name: string, source: string, root: string, runId: string, facts: GoalFacts | null | undefined): HeldOutCase {
  if (!facts) return { id: runId, passed: false, why: 'nothing observed was recorded for this run' };
  try {
    const checked = checkProgram(parseProgram(source), GOAL_OBSERVED, projectHost(root));
    const r = evaluate(checked, { observed: facts, host: projectHost(root) });
    if (!r.complete) return { id: runId, passed: false, why: 'it does not finish within the limits' };
    return r.db.all(name).length > 0 ? { id: runId, passed: true } : { id: runId, passed: false, why: `${name} did not hold at the end of that run` };
  } catch (e) {
    return { id: runId, passed: false, why: String((e as Error).message).slice(0, 160) };
  }
}

/** After a run whose goal was PROVEN: count its helper rules, and keep those that pass every check. */
export function learnFromProvenRun(
  book: RuleBook, root: string, runId: string, program: string, now: number,
  facts?: GoalFacts | null, start?: BuiltinHost | null,
): LearnResult {
  const next: RuleBook = JSON.parse(JSON.stringify(book ?? {}));
  const pr: ProjectRules = next[root] ?? { kept: [], candidates: [] };
  next[root] = pr;
  const result: LearnResult = { book: next, kept: [], counted: [], refused: [], verdicts: [] };
  let parsed: Program;
  try { parsed = parseProgram(program); } catch { return result; }
  const found = [...extractRules(parsed), ...minedConditions(parsed)];
  for (const r of found.filter((x, i) => found.findIndex((y) => y.name === x.name && y.source === x.source) === i)) {
    const keptSame = pr.kept.find((k) => k.name === r.name && k.source === r.source);
    if (keptSame) {
      if (!keptSame.provenRuns.includes(runId)) keptSame.provenRuns = [...keptSame.provenRuns, runId].slice(-20);
      result.counted.push(r.name);
      continue;
    }
    let cand = pr.candidates.find((c) => c.name === r.name && c.source === r.source);
    if (!cand) {
      cand = { name: r.name, arity: r.arity, source: r.source, readBack: '', provenRuns: [], firstSeen: now };
      // Measured once, in the run the rule is first seen in, on the project as it was before.
      const before = start ? holdsBeforeAnyAction(r.name, r.source, root, start) : null;
      if (before !== null) cand.startTrue = before;
      pr.candidates.push(cand);
    }
    if (!cand.provenRuns.includes(runId)) {
      // The run a rule is first seen in is the one it is learned from; every later proven run is a held-out case.
      if (cand.provenRuns.length > 0) cand.heldOut = [...(cand.heldOut ?? []), ruleHoldsIn(r.name, r.source, root, runId, facts)];
      cand.provenRuns.push(runId);
    }
    result.counted.push(r.name);
    if (cand.provenRuns.length < RULE_PROVEN_RUNS) continue;
    pr.candidates = pr.candidates.filter((c) => c !== cand);
    const c0 = cand;
    // One improve loop: the existing checks, in the pipeline's order, then the one held-out scorer.
    const verdict = admitImprovementNow({
      kind: 'rule', name: r.name,
      shape: () => admitRule(r.name, r.source, root)
        ?? (c0.startTrue ? START_TRUE_WHY : null),
      evidence: () => (c0.provenRuns.length >= RULE_PROVEN_RUNS ? null : `part of proven goals in ${c0.provenRuns.length} run(s); ${RULE_PROVEN_RUNS} needed`),
      heldOut: () => c0.heldOut ?? [],
    });
    result.verdicts.push(verdict);
    if (!verdict.kept) { result.refused.push({ name: r.name, why: verdict.why ?? 'not kept' }); continue; }
    const checked = checkProgram(parseProgram(r.source), GOAL_OBSERVED, projectHost(root));
    const entry: RuleEntry = { ...cand, readBack: ruleReadBack(checked), keptAt: now };
    // A newer proven definition under the same name replaces the old one.
    pr.kept = [...pr.kept.filter((k) => k.name !== r.name), entry].slice(-MAX_KEPT_RULES);
    result.kept.push({ name: r.name, readBack: entry.readBack, provenRuns: entry.provenRuns.length });
  }
  pr.candidates = pr.candidates.slice(-MAX_CANDIDATES);
  return result;
}

function ruleReadBack(checked: CheckedProgram): string {
  return checked.program.clauses.map((c) => {
    const head = literalWords({ kind: 'atom', atom: c.head, negated: false });
    return c.body.length ? `${head} when ${c.body.map((l) => literalWords(l)).join(' and ')}` : `${head} (stated)`;
  }).join('\n');
}

/**
 * The kept rules a run may use. Every kept rule is admitted AGAIN here, by the same pipeline that kept it (shape,
 * evidence, held-out), so one kept before a check existed, or that no longer passes, is not offered. The book is not
 * changed: a dropped rule can come back if it passes.
 */
export function keptRulesFor(book: RuleBook | null | undefined, root: string): RuleEntry[] {
  return (book?.[root]?.kept ?? []).filter((k) => admitImprovementNow({
    kind: 'rule', name: k.name,
    shape: () => admitRule(k.name, k.source, root) ?? (k.startTrue ? START_TRUE_WHY : null),
    evidence: () => (k.provenRuns.length >= RULE_PROVEN_RUNS ? null : 'too few proven runs'),
    heldOut: () => k.heldOut ?? [],
  }).kept);
}

/**
 * A goal program with the kept rules it uses added: any predicate the program uses but does not define, and that a
 * kept rule defines, brings that rule's source in. A program's own definition always wins (no kept rule is added
 * whose clauses define a name the program defines itself).
 */
export function withKeptRules(program: string, kept: readonly RuleEntry[]): { program: string; used: string[] } {
  if (!kept.length) return { program, used: [] };
  let parsed: Program;
  try { parsed = parseProgram(program); } catch { return { program, used: [] }; }
  const own = new Set(parsed.clauses.map((c) => c.head.pred));
  const used: string[] = [];
  const added: string[] = [];
  const have = new Set(own);
  let changed = true;
  while (changed) {
    changed = false;
    const all = [...parsed.clauses, ...added.flatMap((src) => parseProgram(src).clauses)];
    const missing = new Set(all.flatMap((c) => c.body).filter((l) => l.kind === 'atom' && !have.has(l.atom.pred) && !observedOrBuiltin(l.atom.pred)).map((l) => (l as { atom: { pred: string } }).atom.pred));
    for (const name of missing) {
      const k = kept.find((r) => r.name === name);
      if (!k) continue;
      const heads = new Set(parseProgram(k.source).clauses.map((c) => c.head.pred));
      if ([...heads].some((h) => own.has(h))) continue;
      added.push(k.source);
      for (const h of heads) have.add(h);
      used.push(name);
      changed = true;
    }
  }
  if (!added.length) return { program, used: [] };
  return { program: `${program}\n% kept rules used by this goal:\n${added.join('\n')}`, used };
}

