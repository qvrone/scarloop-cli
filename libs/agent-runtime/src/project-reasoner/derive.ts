/**
 * The procedure reasoner's two-pass pipeline: typed facts in, a derivation out. pass 0 (select-program.ts): which
 *   procedures apply and why, what is stale after a failure, which steps this job needs; the pass-0 verdict
 *   (select-table.ts, the real ZEN engine) names go / ask / choose / escalate / already_done / blocked / none; pass 1
 *   runs ONLY on `p0.r8.go`, with `has` = has_eff, `done` = done_eff, `off`, `denied`. No model call, no network, no
 *   clock but the Datalog engine's own 100 ms bound. The AI's whole part is the typed facts that enter here (its one
 *   turn, a FAKE in this slice); it never chooses a procedure, a step, an order or whether the job is done.
 */
import { evaluate, type CheckedProgram, type EvalContext, type Evaluation, type Tuple } from '../logic/datalog.js';
import { allRows, factKeysOf } from './knowledge.js';
import { deriveProject, defaultEngine, type Derivation, type Engine } from './reason.js';
import { P0_CHECKED, P0_OBSERVED, procTuples } from './select-program.js';
import { p0ZenRunner, type P0Input, type P0Runner, type P0Verdict } from './select-table.js';
import { SchemaError, type KnowledgeSet } from './schema.js';

/** What the run knows. Facts you or the AI state are `has`/`lacks`/`want_stated`; only code states `has_obs`, `done`, `failed_check`, `attempts`, `denied`, `tool_offered`. */
export interface ProcFacts {
  /** The AI's one word (`fix_bug`, `triage_ticket`); a word no procedure serves is the verdict `none`, never an error. */
  task_class: string | null;
  /** Stated by you or the AI: prunes work and satisfies needs, but is NOT evidence. */
  has: string[];
  /** Observed by code, or made by a step whose check was proven: evidence. */
  has_obs: string[];
  lacks: string[];
  want_stated: string[];
  tool_offered: string[];
  done: string[];
  failed_check: string[];
  attempts: Record<string, number>;
  skip: string[];
  denied: string[];
}
export const emptyProcFacts = (): ProcFacts => ({ task_class: null, has: [], has_obs: [], lacks: [], want_stated: [], tool_offered: [], done: [], failed_check: [], attempts: {}, skip: [], denied: [] });
export const procFacts = (over: Partial<ProcFacts> = {}): ProcFacts => ({ ...emptyProcFacts(), ...over });

export interface ProcEngine {
  p0: CheckedProgram;
  evaluate: typeof evaluate;
  verdict0: P0Runner;
  /** Pass 1 is engine (its own table `project_verdict`). */
  p1: Engine;
}
export const defaultProcEngine: ProcEngine = Object.freeze({ p0: P0_CHECKED, evaluate, verdict0: p0ZenRunner, p1: defaultEngine });

const s = (v: unknown): string => String(v);
const uniq = (xs: readonly string[]): string[] => [...new Set(xs)].sort();
const one = (xs: readonly string[]): Tuple[] => uniq(xs).map((x) => [x]);

/** The closed-list check: fact keys, phases and check ids must exist in the knowledge. */
export function validateProcFacts(ks: KnowledgeSet, f: ProcFacts): void {
  const keys = factKeysOf(ks);
  const rows = allRows(ks);
  const phases = new Set(rows.filter((r) => r.rel === 'phase_of').map((r) => s(r.args[0])));
  const checks = new Set(rows.filter((r) => r.rel === 'check').map((r) => s(r.args[1])));
  for (const k of [...f.has, ...f.has_obs, ...f.lacks, ...f.want_stated]) if (!keys.has(k)) throw new SchemaError(`unknown fact key "${k}"`, 'unknown_fact');
  for (const p of [...f.done, ...f.skip, ...f.denied, ...Object.keys(f.attempts)]) if (!phases.has(p)) throw new SchemaError(`unknown phase "${p}"`, 'unknown_phase');
  for (const c of f.failed_check) if (!checks.has(c)) throw new SchemaError(`unknown check "${c}"`, 'unknown_check');
  for (const [p, n] of Object.entries(f.attempts)) if (!Number.isInteger(n) || n < 0) throw new SchemaError(`attempts of ${p} must be a whole number from 0`, 'bad_attempts');
}

/** Everything pass 0 is given as OBSERVED: the knowledge rows of every kind in the set, then the run's facts. */
export function p0ObservedFor(ks: KnowledgeSet, f: ProcFacts): Record<string, Tuple[]> {
  const obs: Record<string, Tuple[]> = {
    ...procTuples(ks),
    skip_phase: one(f.skip),
    task_class: f.task_class === null ? [] : [[f.task_class]],
    want_stated: one(f.want_stated), has: one(f.has), has_obs: one(f.has_obs), lacks: one(f.lacks), tool_offered: one(f.tool_offered),
    done: one(f.done), failed_check: one(f.failed_check),
    attempts: Object.entries(f.attempts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, n]) => [p, n]),
  };
  for (const name of Object.keys(P0_OBSERVED)) if (!(name in obs)) throw new Error(`pass-0 observed relation "${name}" was not supplied`);
  return obs;
}

export interface ProcDerivation {
  facts: ProcFacts;
  complete: boolean;
  limit?: string;
  /** The pass-0 verdict and the row that named it (`p0.r8.go`, `p0.r4.ask`, ...). */
  verdict0: P0Verdict;
  rule0: string;
  flags: P0Input;
  /** Procedures chosen by pass 0 (empty unless the verdict is `go` or `already_done`/`escalate`). */
  chosen: string[];
  /** Effective facts after truth maintenance (what a failure made stale is gone). */
  hasEff: string[];
  doneEff: string[];
  off: string[];
  /** Pass 1, only on `go`. */
  p1: Derivation | null;
  /** The verdict the person sees: pass 1's when pass 0 said `go`, else pass 0's. */
  verdict: string;
  rule: string;
  /** Read a pass-0 relation (empty when the engine hit a limit: nothing derived counts). */
  p0(pred: string): Tuple[];
  ev0: Evaluation;
  ctx0: EvalContext;
  /** The pass-0 program that ran (so `why` and `checkProof` use the same clauses). */
  checked0: CheckedProgram;
}

export async function deriveProcedure(ks: KnowledgeSet, facts: ProcFacts, options: { engine?: ProcEngine } = {}): Promise<ProcDerivation> {
  validateProcFacts(ks, facts);
  const engine = options.engine ?? defaultProcEngine;
  const ctx0: EvalContext = { observed: p0ObservedFor(ks, facts), host: {} };
  const ev0 = engine.evaluate(engine.p0, ctx0);
  const p0 = (pred: string): Tuple[] => (ev0.complete ? ev0.db.all(pred) : []);
  const ones = (pred: string): string[] => p0(pred).map((t) => s(t[0])).sort();
  const flag = (pred: string): boolean => p0(pred).length > 0;
  const flags: P0Input = {
    complete: ev0.complete, kb_bad: flag('any_kb'), class_known: flag('any_class'), ask_apply: flag('any_ask_apply'), clash: flag('any_clash'),
    escalate: flag('any_escalate'), chosen: flag('any_chosen'), open: flag('any_open'), blocked: flag('any_blocked'),
  };
  const answer = await engine.verdict0({ ...flags });
  const chosen = ones('chosen');
  const hasEff = ones('has_eff');
  const doneEff = ones('done_eff');
  const off = ones('off');
  let p1: Derivation | null = null;
  if (answer.rule === 'p0.r8.go') {
    p1 = await deriveProject(ks, { project: 'procedure', kinds: chosen, has: hasEff, lacks: uniq(facts.lacks), skip: uniq(facts.skip), done: doneEff, off, denied: uniq(facts.denied) }, { engine: engine.p1 });
  }
  return {
    facts, complete: ev0.complete, ...(ev0.limit ? { limit: ev0.limit } : {}), verdict0: answer.verdict, rule0: answer.rule, flags, chosen, hasEff, doneEff, off, p1,
    verdict: p1 ? p1.verdict : answer.verdict, rule: p1 ? p1.rule : answer.rule, p0, ev0, ctx0, checked0: engine.p0,
  };
}
