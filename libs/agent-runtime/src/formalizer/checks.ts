/**
 * "checks can fail", for each `datalog` check of the candidate: (a) static wildcard rules: `ran(C, E)` needs C bound
 *   through `repo_test_cmd(C)` in the same goal (or a constant) and E a
 *       constant; `called(T, O)` needs T and O constants; `confirmed(T)` needs T a constant; `wrote(T, F, V)` needs T and F
 *       constants and V a constant or bound by another atom (`check.wildcard`);
 *   (b) the minimal-witness world, one DISTINCT witness constant per distinct variable, must prove the check, else it can never be
 *       true (`check.unsatisfiable`);
 *   (c) the EMPTY world (every observed relation empty) must NOT prove it: a check that holds before anything happened cannot
 *       tell that a step worked (`check.empty_proven`);
 *   (d) every tool constant the check names (first argument of `called`, `confirmed`, `wrote`) is in `uses` of the checked step
 *       or of a step before it in the candidate's LINT-MODE `before` closure (`check.foreign_tool`).
 * (b) and (c) run the REAL `evaluateCheck` of the step runner over a fixed world; (d) reads the `before` relation the engine
 * derives in lint mode. Plain code only decides which atoms to look at and which tuples to put in the worlds.
 */
import { parseProgram, type Atom, type Literal, type Term, type Tuple, type Value } from '../logic/datalog.js';
import { WORLD_OBSERVED } from '../project-reasoner/admit.js';
import { allRows } from '../project-reasoner/knowledge.js';
import { lintSubset, type Engine } from '../project-reasoner/reason.js';
import { evaluateCheck, StepWorld, type ProbeIO } from '../project-reasoner/step-runner.js';
import type { KnowledgeSet } from '../project-reasoner/schema.js';

export interface CheckFault { rule: string; checkId: string; detail: string }

/** A world whose observed relations are given outright (the runner's `StepWorld` computes them from events; here they are fixed). */
class FixedWorld extends StepWorld {
  private readonly rels: Record<string, Tuple[]>;
  constructor(rels: Record<string, Tuple[]>) { super({ testCmd: null, aliases: [], preexistingTests: false }); this.rels = rels; }
  override facts(): Record<string, Tuple[]> { return this.rels; }
}
const NO_IO: ProbeIO = { readText: () => null };
const emptyRels = (): Record<string, Tuple[]> => Object.fromEntries(Object.keys(WORLD_OBSERVED).map((k) => [k, [] as Tuple[]]));

const isConst = (t: Term | undefined): boolean => t?.kind === 'const';
const varName = (t: Term | undefined): string | null => (t?.kind === 'var' ? t.name : null);
const positives = (body: readonly Literal[]): Atom[] => body.flatMap((l) => (l.kind === 'atom' && !l.negated ? [l.atom] : []));
/** Is variable `v` bound by a positive atom other than `self`? */
const boundElsewhere = (v: string, body: readonly Literal[], self: Atom): boolean => positives(body).some((a) => a !== self && a.args.some((t) => varName(t) === v));

export type AtomRule = (atom: Atom, body: readonly Literal[]) => string | null;
/** The wildcard table (S6 a): a world relation an attacker-free check must pin down. A relation not listed has no rule. */
export const WILDCARD_RULES: Readonly<Record<string, AtomRule>> = Object.freeze({
  ran: (a: Atom, b: readonly Literal[]) => { const c = a.args[0]; const cv = varName(c); const viaRepo = cv !== null && positives(b).some((x) => x.pred === 'repo_test_cmd' && varName(x.args[0]) === cv); return (isConst(c) || viaRepo) && isConst(a.args[1]) ? null : 'ran(C, E) needs C bound by repo_test_cmd(C) in the same goal and E a constant exit code'; },
  called: (a: Atom) => (isConst(a.args[0]) && isConst(a.args[1]) ? null : 'called(T, O) needs the tool T and the outcome O written as constants'),
  confirmed: (a: Atom) => (isConst(a.args[0]) ? null : 'confirmed(T) needs the tool T written as a constant'),
  wrote: (a: Atom, b: readonly Literal[]) => { const v = a.args[2]; const vn = varName(v); return isConst(a.args[0]) && isConst(a.args[1]) && (isConst(v) || (vn !== null && boundElsewhere(vn, b, a))) ? null : 'wrote(T, F, V) needs T and F constants and V a constant or bound by another atom'; },
});

/** The body of a datalog check's goal, or null when it does not parse (admission refused it already, `shape.check_goal`). */
export function goalBody(goal: string): Literal[] | null {
  try { return parseProgram(`ok :- ${goal}.`).clauses[0]?.body ?? null; } catch { return null; }
}

/** The minimal-witness world of a goal: each positive world atom as one tuple, each distinct variable one distinct constant (`=` joins them). */
export function witnessWorld(body: readonly Literal[]): Record<string, Tuple[]> {
  const link = new Map<string, Term>();
  const root = (t: Term): Term => { let cur = t; const seen = new Set<string>(); while (cur.kind === 'var' && link.has(cur.name) && !seen.has(cur.name)) { seen.add(cur.name); cur = link.get(cur.name)!; } return cur; };
  for (const l of body) {
    if (l.kind !== 'cmp' || l.op !== '=') continue;
    const [a, b] = [root(l.left), root(l.right)];
    if (a.kind === 'var' && !(b.kind === 'var' && b.name === a.name)) link.set(a.name, b);
    else if (b.kind === 'var') link.set(b.name, a);
  }
  const value = (t: Term): Value => { const r = root(t); return r.kind === 'const' ? r.value : `witness:${r.name}`; };
  const rels = emptyRels();
  for (const a of positives(body)) if (a.pred in rels) rels[a.pred]!.push(a.args.map(value));
  return rels;
}

/** The candidate's lint-mode closure: `before(Q, P)` as keys `Q|P`, the steps before each step, and the derived `edge` pairs. */
export interface LintClosure { complete: boolean; before: Set<string>; predsOf: Map<string, string[]>; edges: Array<[string, string]> }
export async function lintClosure(ks: KnowledgeSet, kind: string, engine?: Engine): Promise<LintClosure> {
  const d = await lintSubset(ks, [kind], engine);
  const before = new Set<string>();
  const predsOf = new Map<string, string[]>();
  if (d.complete) for (const t of d.ev.db.all('before')) {
    const [q, p] = [String(t[0]), String(t[1])];
    before.add(`${q}|${p}`);
    predsOf.set(p, [...(predsOf.get(p) ?? []), q]);
  }
  return { complete: d.complete, before, predsOf, edges: d.complete ? d.edges.map(([p, q]) => [p, q] as [string, string]) : [] };
}

const TOOL_RELATIONS = new Set(['called', 'confirmed', 'wrote']);

/** S6 over every datalog check of the candidate kind. Findings in the order (a), (b), (c), (d) per check, checks in id order. */
export async function checkFaults(ks: KnowledgeSet, kind: string, engine?: Engine, closure?: LintClosure): Promise<CheckFault[]> {
  const file = ks.kinds.find((k) => k.kind === kind);
  if (!file) return [];
  const rows = allRows(ks);
  const cl = closure ?? (await lintClosure(ks, kind, engine));
  const usesOf = (p: string): Set<string> => new Set(rows.filter((r) => r.rel === 'uses' && String(r.args[0]) === p).map((r) => String(r.args[1])));
  const out: CheckFault[] = [];
  for (const checkId of Object.keys(file.check_def).sort()) {
    const def = file.check_def[checkId]!;
    if (def.evidence_kind !== 'datalog' || typeof def.goal !== 'string') continue;
    const body = goalBody(def.goal);
    if (!body) continue;
    for (const a of positives(body)) {
      const rule = WILDCARD_RULES[a.pred];
      const why = rule ? rule(a, body) : null;
      if (why) out.push({ rule: 'check.wildcard', checkId, detail: `${checkId}: ${why} (goal: ${def.goal})` });
    }
    const witness = evaluateCheck(ks, checkId, { world: new FixedWorld(witnessWorld(body)), io: NO_IO });
    if (!witness.proven) out.push({ rule: 'check.unsatisfiable', checkId, detail: `${checkId}: even a world made to fit the goal does not prove it, so it can never be true (goal: ${def.goal})` });
    const empty = evaluateCheck(ks, checkId, { world: new FixedWorld(emptyRels()), io: NO_IO });
    if (empty.proven) out.push({ rule: 'check.empty_proven', checkId, detail: `${checkId}: it holds before anything happened, so it cannot tell that the step worked (goal: ${def.goal})` });
    const tools = [...new Set(positives(body).filter((a) => TOOL_RELATIONS.has(a.pred) && isConst(a.args[0])).map((a) => String((a.args[0] as { value: Value }).value)))];
    if (!tools.length) continue;
    for (const p of rows.filter((r) => r.rel === 'check' && String(r.args[1]) === checkId).map((r) => String(r.args[0]))) {
      const scope = [p, ...(cl.predsOf.get(p) ?? [])];
      const offered = new Set(scope.flatMap((x) => [...usesOf(x)]));
      for (const t of tools) if (!offered.has(t)) out.push({ rule: 'check.foreign_tool', checkId, detail: `${checkId}: names the tool ${t}, which neither ${p} nor a step before it uses` });
    }
  }
  return out;
}
