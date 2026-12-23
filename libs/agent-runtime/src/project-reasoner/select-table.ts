/**
 * The pass-0 verdict table `procedure_verdict`: a ZEN decision table, first hit wins, each row names itself. The host
 * passes nine real booleans made from the pass-0 Evaluation (Datalog cannot count). Rows 1 to 10 are pairwise
 * disjoint by construction (each row negates the guards of the rows before it); row 11 is the all-`any` catch-all, so
 * an input outside the nine yes/no columns is `unknown` (`p0.r11.outside`), never an error. On `p0.r8.go` pass 1 runs
 * and its own table names the final verdict.
 */
import { ZenDecisionContent, ZenEngine } from '@gorules/zen-engine';
import { firstHit, tableOf, type TableContent } from '../logic/table-check.js';
import { matchedRow } from './table.js';

export const P0_VERDICTS = Object.freeze(['unknown', 'kb_refused', 'none', 'needs_input', 'choose', 'escalate', 'already_done', 'go', 'blocked'] as const);
export type P0Verdict = (typeof P0_VERDICTS)[number];

export const P0_COLUMNS = Object.freeze(['complete', 'kb_bad', 'class_known', 'ask_apply', 'clash', 'escalate', 'chosen', 'open', 'blocked'] as const);
export interface P0Input { complete: boolean; kb_bad: boolean; class_known: boolean; ask_apply: boolean; clash: boolean; escalate: boolean; chosen: boolean; open: boolean; blocked: boolean }

type Cell = 'true' | 'false' | '';
interface RowSpec { id: string; cells: Cell[]; verdict: P0Verdict; meaning: string }
/** Row order IS the rule (first hit wins). */
export const P0_ROWS: readonly RowSpec[] = Object.freeze([
  { id: 'p0.r1.limit', cells: ['false', '', '', '', '', '', '', '', ''], verdict: 'unknown', meaning: 'a limit was hit; nothing derived counts' },
  { id: 'p0.r2.kb', cells: ['true', 'true', '', '', '', '', '', '', ''], verdict: 'kb_refused', meaning: 'the knowledge is inconsistent (a refinement cycle): a harness fault, never shown as the job\'s problem' },
  { id: 'p0.r3.no_class', cells: ['true', 'false', 'false', '', '', '', '', '', ''], verdict: 'none', meaning: 'no procedure serves this class: the plain harness runs' },
  { id: 'p0.r4.ask', cells: ['true', 'false', 'true', 'true', '', '', '', '', ''], verdict: 'needs_input', meaning: 'an applicability question, a contradiction, a stated fact whose check condition is unknown, or a skipped goal step' },
  { id: 'p0.r5.clash', cells: ['true', 'false', 'true', 'false', 'true', '', '', '', ''], verdict: 'choose', meaning: 'two unrelated procedures serve one class: you choose, never silently' },
  { id: 'p0.r6.escalate', cells: ['true', 'false', 'true', 'false', 'false', 'true', '', '', ''], verdict: 'escalate', meaning: 'a step is at its retry cap and names no premise to doubt: one question to you' },
  { id: 'p0.r7.done', cells: ['true', 'false', 'true', 'false', 'false', 'false', 'true', 'false', ''], verdict: 'already_done', meaning: 'chosen, and no wanted fact is open' },
  { id: 'p0.r8.go', cells: ['true', 'false', 'true', 'false', 'false', 'false', 'true', 'true', ''], verdict: 'go', meaning: 'chosen with a wanted fact open: pass 1 runs' },
  { id: 'p0.r9.blocked', cells: ['true', 'false', 'true', 'false', 'false', 'false', 'false', '', 'true'], verdict: 'blocked', meaning: 'a procedure applies but a tool it needs is not offered here' },
  { id: 'p0.r10.no_match', cells: ['true', 'false', 'true', 'false', 'false', 'false', 'false', '', 'false'], verdict: 'none', meaning: 'the class is known but nothing applies' },
  { id: 'p0.r11.outside', cells: ['', '', '', '', '', '', '', '', ''], verdict: 'unknown', meaning: 'an input outside the nine yes/no columns (the open-domain guard)' },
]);

/** The JDM document of the table (a ZEN decision graph with one decision-table node). */
export function p0Jdm(rows: readonly RowSpec[] = P0_ROWS): object {
  return {
    nodes: [
      { id: 'in', type: 'inputNode', name: 'in' },
      {
        id: 't', type: 'decisionTableNode', name: 'procedure_verdict',
        content: {
          hitPolicy: 'first',
          inputs: P0_COLUMNS.map((c) => ({ id: `i_${c}`, name: c, field: c })),
          outputs: [{ id: 'o_verdict', name: 'verdict', field: 'verdict' }],
          rules: rows.map((r) => ({ _id: r.id, ...Object.fromEntries(P0_COLUMNS.map((c, i) => [`i_${c}`, r.cells[i] ?? ''])), o_verdict: JSON.stringify(r.verdict) })),
        },
      },
      { id: 'out', type: 'outputNode', name: 'out' },
    ],
    edges: [{ id: 'e1', sourceId: 'in', targetId: 't' }, { id: 'e2', sourceId: 't', targetId: 'out' }],
  };
}
export const P0_JDM: object = p0Jdm();
export const p0Table = (jdm: object = P0_JDM): TableContent => tableOf(jdm)!;

export interface P0Answer { verdict: P0Verdict; rule: string }
export type P0Runner = (input: Record<string, unknown>) => Promise<P0Answer>;

export function p0RunnerFor(jdm: object): P0Runner {
  const engine = new ZenEngine();
  const d = engine.createDecision(new ZenDecisionContent(jdm));
  return async (input) => {
    const r = await d.evaluate(input, { trace: true });
    const verdict = (r.result as { verdict?: unknown })?.verdict;
    if (typeof verdict !== 'string' || !(P0_VERDICTS as readonly string[]).includes(verdict)) return { verdict: 'unknown', rule: matchedRow(r.trace) };
    return { verdict: verdict as P0Verdict, rule: matchedRow(r.trace) };
  };
}

let shipped: P0Runner | null = null;
/** The real engine over the shipped table. The input is passed as given: a non-boolean falls through to row 11. */
export const p0ZenRunner: P0Runner = (input) => (shipped ??= p0RunnerFor(P0_JDM))(input);

/** The second, independent evaluator of the table (the checker's `firstHit`, no engine): the row id for a concrete input. */
export const p0SecondOpinion = (input: Record<string, unknown>, jdm: object = P0_JDM): string => firstHit(p0Table(jdm), input);
