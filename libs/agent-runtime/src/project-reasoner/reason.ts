/**
 * The reasoner's one entry point: project facts + shipped knowledge in, a derivation out. No model call, no network,
 * no clock but the Datalog engine's own 100 ms bound. The symbolic part DERIVES: which phases are on, the forced
 * order with proofs, what is missing, what must be asked, the done-when contract; it is re-derived from scratch on
 * every call (milliseconds), so new facts or `skip_phase` change the plan by derivation, not by patching.
 */
import { evaluate, type CheckedProgram, type EvalContext, type Evaluation, type Tuple } from '../logic/datalog.js';
import { allRows, factKeysOf, kindOfPhase, knowledgeTuples, posOfPhase } from './knowledge.js';
import { totalOrder, byPosRankId, type OrderCompare, type OrderKey } from './order.js';
import { CHECKED, OBSERVED } from './program.js';
import { rankOf } from './registry.js';
import type { KnowledgeSet, ProjectFacts } from './schema.js';
import { splitKinds, validateFacts } from './facts.js';
import { zenRunner, type Verdict, type VerdictInput, type VerdictRunner } from './table.js';

export interface Engine {
  checked: CheckedProgram;
  evaluate: typeof evaluate;
  verdict: VerdictRunner;
  compare: OrderCompare;
}
export const defaultEngine: Engine = Object.freeze({ checked: CHECKED, evaluate, verdict: zenRunner, compare: byPosRankId });

export interface DeriveOptions {
  /** Lint mode: `lint` is true, so every conditional phase and need is ACTIVE; use with no has/lacks facts. */
  lint?: boolean;
  engine?: Engine;
}

type Pair = [string, string];
type Triple = [string, string, string];
const s = (v: unknown): string => String(v);
const rows = (ev: Evaluation, pred: string): Tuple[] => ev.db.all(pred);
const sortPairs = <T extends string[]>(xs: T[]): T[] => xs.sort((a, b) => (a.join('\u0000') < b.join('\u0000') ? -1 : a.join('\u0000') > b.join('\u0000') ? 1 : 0));

export interface Derivation {
  facts: ProjectFacts;
  /** The program that ran (the engine's, so `why` and `checkProof` use the same clauses). */
  checked: CheckedProgram;
  lint: boolean;
  /** Did the engine stay inside its limits? When false nothing below counts and the verdict is `unknown`. */
  complete: boolean;
  limit?: string;
  verdict: Verdict;
  /** The name of the table row that decided (for example `pr.r5.ask`). */
  rule: string;
  inputs: VerdictInput;
  /** Kinds that were planned, kinds named but with no admitted knowledge, and the kind words that were refused. */
  planned: string[];
  unplanned: string[];
  active: string[];
  /** The total order. `unplaced` is non-empty only when the knowledge has a cycle (verdict `kb_refused`). */
  order: string[];
  unplaced: string[];
  /** P cannot start before Q is done (derived `edge`). */
  edges: Pair[];
  need: Pair[];
  missing: Pair[];
  ask: Pair[];
  askCond: Pair[];
  askPhase: Pair[];
  askCheck: Pair[];
  skipBreaks: Triple[];
  skipDep: Pair[];
  stuck: string[];
  halted: string[];
  startable: string[];
  due: Pair[];
  naCheck: Pair[];
  maybeSupplied: Pair[];
  kb: { cycle: string[]; order_conflict: Pair[]; dup_pos: Pair[]; multi_producer: string[]; orphan_need: Pair[]; ext_made: string[]; no_exit_check: string[] };
  contradictions: string[];
  /** For `why` and the second evaluator: the engine's own evaluation and the context it ran on. */
  ev: Evaluation;
  ctx: EvalContext;
}

/** Everything the engine is given as OBSERVED for one project (knowledge rows of ALL shipped kinds, then the project facts). */
export function observedFor(ks: KnowledgeSet, facts: ProjectFacts, lint: boolean, planned: readonly string[]): Record<string, Tuple[]> {
  const t = knowledgeTuples(ks);
  const one = (xs: readonly string[]): Tuple[] => [...new Set(xs)].sort().map((x) => [x]);
  return {
    lint: lint ? [[]] : [],
    ...t,
    proj_kind: one(planned),
    has: one(facts.has), lacks: one(facts.lacks), skip_phase: one(facts.skip), done: one(facts.done),
    off: one(facts.off), denied: one(facts.denied),
  };
}

/** Derive the plan. Throws `SchemaError` for a fact outside the closed lists; every other outcome is a verdict. */
export async function deriveProject(ks: KnowledgeSet, facts: ProjectFacts, options: DeriveOptions = {}): Promise<Derivation> {
  validateFacts(ks, facts);
  const engine = options.engine ?? defaultEngine;
  const lint = options.lint ?? false;
  const { planned, unplanned } = splitKinds(ks, facts.kinds);
  const observed = observedFor(ks, facts, lint, planned);
  for (const name of Object.keys(OBSERVED)) if (!(name in observed)) throw new Error(`observed relation "${name}" was not supplied`);
  const ctx: EvalContext = { observed, host: {} };
  const ev = engine.evaluate(engine.checked, ctx);
  const get = (pred: string): Tuple[] => (ev.complete ? rows(ev, pred) : []);
  const pairs = (pred: string): Pair[] => sortPairs(get(pred).map((t) => [s(t[0]), s(t[1])] as Pair));
  const triples = (pred: string): Triple[] => sortPairs(get(pred).map((t) => [s(t[0]), s(t[1]), s(t[2])] as Triple));
  const ones = (pred: string): string[] => get(pred).map((t) => s(t[0])).sort();
  const flag = (pred: string): boolean => get(pred).length > 0;

  const active = ones('active');
  const edges = pairs('edge');
  const kindOf = kindOfPhase(ks);
  const pos = posOfPhase(ks);
  const keyOf = (p: string): OrderKey => ({ pos: pos.get(p) ?? 0, kindRank: rankOf(ks, kindOf.get(p) ?? ''), id: p });
  const ord = totalOrder(active, edges, keyOf, engine.compare);

  const kb = {
    cycle: ones('cycle'), order_conflict: pairs('order_conflict'), dup_pos: pairs('dup_pos'), multi_producer: ones('multi_producer'),
    orphan_need: pairs('orphan_need'), ext_made: ones('ext_made'), no_exit_check: ones('no_exit_check'),
  };
  const inputs: VerdictInput = {
    complete: ev.complete,
    has_kind: ev.complete && flag('has_kind'),
    kb_bad: ev.complete && flag('kb_bad'),
    any_missing: ev.complete && flag('any_missing'),
    any_ask: ev.complete && flag('any_ask'),
  };
  const answer = await engine.verdict({ ...inputs });
  return {
    facts, checked: engine.checked, lint, complete: ev.complete, ...(ev.limit ? { limit: ev.limit } : {}), verdict: answer.verdict, rule: answer.rule, inputs,
    planned, unplanned, active, order: ord.order, unplaced: ord.unplaced, edges, need: pairs('need'),
    missing: pairs('missing'), ask: pairs('ask'), askCond: pairs('ask_cond'), askPhase: pairs('ask_phase'), askCheck: pairs('ask_check'),
    skipBreaks: triples('skip_breaks'), skipDep: pairs('skip_dep'), stuck: ones('stuck'), halted: ones('halted'), startable: ones('startable'),
    due: pairs('due'), naCheck: pairs('na_check'), maybeSupplied: pairs('maybe_supplied'), kb,
    contradictions: ones('contradiction'), ev, ctx,
  };
}

/** The shipped knowledge's own consistency for one subset of kinds, as the program derives it in LINT MODE. */
export async function lintSubset(ks: KnowledgeSet, subset: readonly string[], engine?: Engine): Promise<Derivation> {
  return deriveProject(ks, { project: 'lint', kinds: [...subset], has: [], lacks: [], skip: [], done: [], off: [], denied: [] }, { lint: true, ...(engine ? { engine } : {}) });
}

/**
 * Every subset of the shipped kinds, the empty one included.
 */
export function subsetsOf(kinds: readonly string[]): string[][] {
  const out: string[][] = [[]];
  for (const k of [...kinds].sort()) for (const have of [...out]) out.push([...have, k]);
  return out;
}

/** A short reading of the knowledge faults in a lint derivation (empty when clean). */
export function kbFaults(d: Derivation): string[] {
  const f: string[] = [];
  for (const p of d.kb.cycle) f.push(`cycle at ${p}`);
  for (const [p, q] of d.kb.order_conflict) f.push(`order_conflict ${p} after ${q}`);
  for (const [p, q] of d.kb.dup_pos) f.push(`dup_pos ${p} ${q}`);
  for (const x of d.kb.multi_producer) f.push(`multi_producer ${x}`);
  for (const [p, x] of d.kb.orphan_need) f.push(`orphan_need ${p} ${x}`);
  for (const x of d.kb.ext_made) f.push(`ext_made ${x}`);
  for (const p of d.kb.no_exit_check) f.push(`no_exit_check ${p}`);
  return f;
}

export { factKeysOf, allRows };
