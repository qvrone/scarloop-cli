/**
 * The derived plan sweep, on the candidate ALONE (the property is of its own rows). For every scenario of its
 * external keys and condition keys, each in {unknown, has, lacks}, with `task_class` = the candidate's class and
 * `tool_offered` = the tools of the live catalogue, the REAL pass 0 and pass 1 run (`deriveProcedure`). Findings:
 * `derive.never_runs` no scenario reaches pass 0 `go` with pass 1 `plan_ready` or `needs_input`; `derive.dead_step` a
 * step never active in any scenario where the candidate is chosen; `derive.ungrounded_step` a step that cites no
 * span; `derive.uncovered_span` a span no step cites and F did not list as `ignored`. The enumeration, the "never
 * active in any scenario" aggregation and the set differences are plain TypeScript (Datalog cannot count); every plan
 * in it is derived by the engine. The S1 key cap (at most 6) bounds the sweep at 3^6 = 729 derivations.
 */
import { deriveProcedure, procFacts, type ProcDerivation, type ProcEngine } from '../project-reasoner/derive.js';
import { allRows, factKeysOf } from '../project-reasoner/knowledge.js';
import type { KnowledgeSet } from '../project-reasoner/schema.js';
import { ENVELOPE_BOUNDS, spansOfLocator, type Span } from './candidate.js';
import { toolOffered, type Catalogue } from './catalogue.js';

export type KeyState = 'unknown' | 'has' | 'lacks';
export const EXTERNAL_STATES: readonly KeyState[] = Object.freeze(['unknown', 'has', 'lacks'] as KeyState[]);
export const CONDITION_STATES: readonly KeyState[] = Object.freeze(['unknown', 'has', 'lacks'] as KeyState[]);
/** Derivations run side by side in batches (the engine's verdict step is asynchronous); the results do not depend on the batch. */
const BATCH = 27;

export interface SweepInput {
  ks: KnowledgeSet;
  kind: string;
  cls: string;
  catalogue: Catalogue;
  spans: readonly Span[];
  /** The span numbers F listed as `ignored`. */
  ignored: readonly number[];
  engine?: ProcEngine;
  /**
   * The spans each step cites, keyed by the full phase id (`u_<id>.<label>`). Given for an `epf` skeleton, whose locators are
   * library locators, not `span n`. Absent: the spans are read from the locators of the `phase_of` rows, as before.
   */
  cited?: Readonly<Record<string, readonly number[]>>;
}
export interface SweepFinding { rule: string; detail: string }
export interface SweepResult {
  findings: SweepFinding[];
  /** How many scenarios were derived, and in how many the candidate could run (go, then plan_ready or needs_input). */
  scenarios: number;
  runnable: number;
  /** Steps active in at least one scenario where the candidate is chosen (sorted). */
  active: string[];
  keys: string[];
}

/** Every assignment of the keys to their states (the first key changes slowest). */
export function scenariosOf(keys: ReadonlyArray<{ key: string; states: readonly KeyState[] }>): Array<Record<string, KeyState>> {
  let out: Array<Record<string, KeyState>> = [{}];
  for (const { key, states } of keys) out = out.flatMap((sc) => states.map((st) => ({ ...sc, [key]: st })));
  return out;
}

export async function sweep(input: SweepInput): Promise<SweepResult> {
  const { ks, kind, cls, catalogue } = input;
  const rows = allRows(ks);
  const phaseRows = rows.filter((r) => r.rel === 'phase_of' && String(r.args[1]) === kind);
  const steps = [...new Set(phaseRows.map((r) => String(r.args[0])))].sort();
  const mine = new Set(steps);
  const declared = factKeysOf(ks);
  const conditionKeys = new Set<string>();
  for (const r of rows) {
    if ((r.rel === 'phase_when' && mine.has(String(r.args[0]))) || (r.rel === 'needs_when' && mine.has(String(r.args[0])))) conditionKeys.add(String(r.rel === 'phase_when' ? r.args[1] : r.args[2]));
    if (r.rel === 'check_when') conditionKeys.add(String(r.args[1]));
  }
  const externalKeys = new Set(rows.filter((r) => r.rel === 'external').map((r) => String(r.args[0])));
  const keys = [...new Set([...externalKeys, ...conditionKeys])].filter((k) => declared.has(k)).sort();
  const findings: SweepFinding[] = [];
  if (keys.length > ENVELOPE_BOUNDS.maxExternal) {
    findings.push({ rule: 'env.bounds', detail: `${keys.length} external and condition keys: at most ${ENVELOPE_BOUNDS.maxExternal} (the sweep is 3^k)` });
    return { findings, scenarios: 0, runnable: 0, active: [], keys };
  }
  const plan = scenariosOf(keys.map((key) => ({ key, states: conditionKeys.has(key) ? CONDITION_STATES : EXTERNAL_STATES })));
  const offered = toolOffered(catalogue);
  const factsOf = (sc: Record<string, KeyState>) => procFacts({
    task_class: cls, tool_offered: offered,
    has: Object.keys(sc).filter((k) => sc[k] === 'has'), lacks: Object.keys(sc).filter((k) => sc[k] === 'lacks'),
  });
  const derivations: ProcDerivation[] = [];
  for (let i = 0; i < plan.length; i += BATCH) {
    derivations.push(...(await Promise.all(plan.slice(i, i + BATCH).map((sc) => deriveProcedure(ks, factsOf(sc), input.engine ? { engine: input.engine } : {})))));
  }
  const activeSeen = new Set<string>();
  let runnable = 0;
  for (const d of derivations) {
    const p1 = d.p1;
    if (d.verdict0 === 'go' && p1 && (p1.verdict === 'plan_ready' || p1.verdict === 'needs_input')) runnable += 1;
    if (!p1 || !d.chosen.includes(kind)) continue;
    for (const p of p1.active) if (mine.has(p)) activeSeen.add(p);
  }
  if (runnable === 0) findings.push({ rule: 'derive.never_runs', detail: `in none of the ${derivations.length} scenarios of ${keys.join(', ') || 'no keys'} does the procedure reach a plan (pass 0 go, then plan ready or needs input)` });
  else for (const p of steps) if (!activeSeen.has(p)) findings.push({ rule: 'derive.dead_step', detail: `step ${p} is never active in any scenario where the procedure is chosen: nothing it makes is needed` });
  const cited = new Set<number>();
  for (const r of phaseRows) {
    const ns = input.cited ? [...(input.cited[String(r.args[0])] ?? [])] : spansOfLocator(r.src.locator) ?? [];
    if (ns.length === 0) findings.push({ rule: 'derive.ungrounded_step', detail: `step ${String(r.args[0])} cites no span of the source` });
    for (const n of ns) cited.add(n);
  }
  const ignored = new Set(input.ignored);
  const uncovered = input.spans.filter((s) => !cited.has(s.n) && !ignored.has(s.n));
  for (const s of uncovered) findings.push({ rule: 'derive.uncovered_span', detail: `span ${s.n} ("${s.text}") is cited by no step and not listed as ignored` });
  return { findings, scenarios: derivations.length, runnable, active: [...activeSeen].sort(), keys };
}
