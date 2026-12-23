/**
 * The verdict table `project_verdict`: a ZEN decision table, first hit wins, each row names itself. The host passes
 * five real booleans made from the Evaluation (Datalog cannot count). The last row is an all-`any` catch-all (R2 B3):
 * the shipped table checkers read an OPEN domain, so without it `checkTable` reports a gap and `uncovered` is
 * reachable; with it, an input outside the five yes/no columns is `unknown` (`pr.r7.outside`), never an error.
 */
import { ZenDecisionContent, ZenEngine } from '@gorules/zen-engine';
import { firstHit, tableOf, type TableContent } from '../logic/table-check.js';

export const VERDICTS = Object.freeze(['unknown', 'cannot', 'kb_refused', 'blocked', 'needs_input', 'plan_ready'] as const);
export type Verdict = (typeof VERDICTS)[number];

export const VERDICT_COLUMNS = Object.freeze(['complete', 'has_kind', 'kb_bad', 'any_missing', 'any_ask'] as const);
export interface VerdictInput { complete: boolean; has_kind: boolean; kb_bad: boolean; any_missing: boolean; any_ask: boolean }

interface RowSpec { id: string; cells: Array<'true' | 'false' | ''>; verdict: Verdict; meaning: string }
/** Row order IS the rule (first hit wins). Row 3 sits before row 4: an inconsistent knowledge base is a harness fault, never the project's problem. */
export const VERDICT_ROWS: readonly RowSpec[] = Object.freeze([
  { id: 'pr.r1.limit', cells: ['false', '', '', '', ''], verdict: 'unknown', meaning: 'a limit was hit; nothing derived counts' },
  { id: 'pr.r2.no_kind', cells: ['true', 'false', '', '', ''], verdict: 'cannot', meaning: 'no admitted knowledge for this kind' },
  { id: 'pr.r3.kb', cells: ['true', 'true', 'true', '', ''], verdict: 'kb_refused', meaning: 'the knowledge itself is inconsistent (a harness fault)' },
  { id: 'pr.r4.missing', cells: ['true', 'true', 'false', 'true', ''], verdict: 'blocked', meaning: 'a prerequisite is missing' },
  { id: 'pr.r5.ask', cells: ['true', 'true', 'false', 'false', 'true'], verdict: 'needs_input', meaning: 'something needs your answer' },
  { id: 'pr.r6.ready', cells: ['true', 'true', 'false', 'false', 'false'], verdict: 'plan_ready', meaning: 'nothing missing, nothing to ask' },
  { id: 'pr.r7.outside', cells: ['', '', '', '', ''], verdict: 'unknown', meaning: 'an input outside the five yes/no columns (the open-domain guard)' },
]);

/** The JDM document of the table (a ZEN decision graph with one decision-table node). */
export function verdictJdm(rows: readonly RowSpec[] = VERDICT_ROWS): object {
  return {
    nodes: [
      { id: 'in', type: 'inputNode', name: 'in' },
      {
        id: 't', type: 'decisionTableNode', name: 'project_verdict',
        content: {
          hitPolicy: 'first',
          inputs: VERDICT_COLUMNS.map((c) => ({ id: `i_${c}`, name: c, field: c })),
          outputs: [{ id: 'o_verdict', name: 'verdict', field: 'verdict' }],
          rules: rows.map((r) => ({ _id: r.id, ...Object.fromEntries(VERDICT_COLUMNS.map((c, i) => [`i_${c}`, r.cells[i] ?? ''])), o_verdict: JSON.stringify(r.verdict) })),
        },
      },
      { id: 'out', type: 'outputNode', name: 'out' },
    ],
    edges: [{ id: 'e1', sourceId: 'in', targetId: 't' }, { id: 'e2', sourceId: 't', targetId: 'out' }],
  };
}
export const VERDICT_JDM: object = verdictJdm();
export const verdictTable = (jdm: object = VERDICT_JDM): TableContent => tableOf(jdm)!;

/** The `_id` of the row that matched, from the engine's trace (same shape the gate reads); 'unknown' when it has none. */
export function matchedRow(trace: unknown): string {
  if (!trace || typeof trace !== 'object') return 'unknown';
  for (const node of Object.values(trace as Record<string, unknown>)) {
    const rule = (node as { traceData?: { rule?: { _id?: unknown } } } | null)?.traceData?.rule;
    if (rule && typeof rule._id === 'string' && rule._id) return rule._id;
  }
  return 'unknown';
}

export interface VerdictAnswer { verdict: Verdict; rule: string }
export type VerdictRunner = (input: Record<string, unknown>) => Promise<VerdictAnswer>;

let zen: ZenEngine | null = null;
let decision: ReturnType<ZenEngine['createDecision']> | null = null;

/** The real engine over the shipped table. The input is passed as given: a non-boolean falls through to row 7. */
export const zenRunner: VerdictRunner = async (input) => {
  zen ??= new ZenEngine();
  decision ??= zen.createDecision(new ZenDecisionContent(VERDICT_JDM));
  const r = await decision.evaluate(input, { trace: true });
  const verdict = (r.result as { verdict?: unknown })?.verdict;
  if (typeof verdict !== 'string' || !(VERDICTS as readonly string[]).includes(verdict)) return { verdict: 'unknown', rule: 'pr.r7.outside' };
  return { verdict: verdict as Verdict, rule: matchedRow(r.trace) };
};

export function runnerFor(jdm: object): VerdictRunner {
  const engine = new ZenEngine();
  const d = engine.createDecision(new ZenDecisionContent(jdm));
  return async (input) => {
    const r = await d.evaluate(input, { trace: true });
    const verdict = (r.result as { verdict?: unknown })?.verdict;
    if (typeof verdict !== 'string' || !(VERDICTS as readonly string[]).includes(verdict)) return { verdict: 'unknown', rule: matchedRow(r.trace) };
    return { verdict: verdict as Verdict, rule: matchedRow(r.trace) };
  };
}

/** The second, independent evaluator of the table (the checker's `firstHit`, no engine): the row id for a concrete input. */
export const secondOpinion = (input: Record<string, unknown>, jdm: object = VERDICT_JDM): string => firstHit(verdictTable(jdm), input);
