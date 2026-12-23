/**
 * The ask/act boundary as deterministic rules.
 *
 * Ordered; the first rule that matches decides. A rule that cannot decide
 * (the blast radius is not known) leaves the call to the second model
 * (`AA-REST`), and only those calls. The boundary only ever ADDS a question:
 * `act` here means "these rules do not require asking", never "skip the
 * approval another gate requires" (standing rule 13).
 */
import type { ReversibilityClass, RiskClass } from '../types.js';
import type { AskAct, BlastRadius } from './record.js';
import { taintAsks, type TaintFacts } from './taint.js';

export const MAX_RECORDS_WITHOUT_ASK = 25;
export const MAX_RECIPIENTS_WITHOUT_ASK = 1;

export interface AskActFacts {
  riskClass: RiskClass;
  reversibility: ReversibilityClass;
  blastRadius: BlastRadius;
  /** The business owner's own setting for this tool, after the reversibility clamp. */
  ownerLevel?: 2 | 3;
  /** What the run has taken in and where this call lands (decision/taint.ts). Absent: no taint state. */
  taint?: TaintFacts;
}

export type RuleOutcome =
  | { verdict: AskAct; rule: string }
  | { verdict: 'undetermined'; rule: 'AA-REST' };

interface AskActRule {
  id: string;
  /** Plain words, for the audit reader and the eval table. */
  says: string;
  decide(facts: AskActFacts): AskAct | undefined;
}

export const ASK_ACT_RULES: readonly AskActRule[] = [
  { id: 'AA-READ', says: 'a read performs nothing', decide: (f) => (f.riskClass === 'read' ? 'act' : undefined) },
  {
    // Before the owner's own settings, so even an "automatic" tool asks when hostile-looking content may be driving
    // it. Only an outward effect to a place the owner never named: a benign run that stays inside the workspace, or
    // writes where the owner pointed, gains no card.
    id: 'AA-TAINT',
    says: 'the run took in content the owner did not write, and this action reaches a place the owner never named',
    decide: (f) => (f.taint?.mode === 'enforce' && taintAsks(f.taint) ? 'ask' : undefined),
  },
  { id: 'AA-OWNER-ASK', says: 'the owner chose to be asked for this action', decide: (f) => (f.ownerLevel === 2 ? 'ask' : undefined) },
  { id: 'AA-OWNER-ACT', says: 'the owner chose automatic for this action', decide: (f) => (f.ownerLevel === 3 && f.reversibility !== 'terminal' ? 'act' : undefined) },
  { id: 'AA-TERMINAL', says: 'the action cannot be undone', decide: (f) => (f.reversibility === 'terminal' ? 'ask' : undefined) },
  { id: 'AA-HIGH-RISK', says: 'the tool is declared high risk', decide: (f) => (f.riskClass === 'high_risk' ? 'ask' : undefined) },
  { id: 'AA-MONEY', says: 'the action moves money', decide: (f) => ((f.blastRadius.amountMinor ?? 0) > 0 ? 'ask' : undefined) },
  {
    id: 'AA-RECIPIENTS',
    says: `the action reaches more than ${MAX_RECIPIENTS_WITHOUT_ASK} person outside the workspace`,
    decide: (f) => ((f.blastRadius.externalRecipients ?? 0) > MAX_RECIPIENTS_WITHOUT_ASK ? 'ask' : undefined),
  },
  {
    id: 'AA-BULK',
    says: `the action changes more than ${MAX_RECORDS_WITHOUT_ASK} records`,
    decide: (f) => ((f.blastRadius.records ?? 0) > MAX_RECORDS_WITHOUT_ASK ? 'ask' : undefined),
  },
  {
    id: 'AA-SMALL',
    says: 'a small, undoable action with a known reach',
    decide: (f) => {
      const b = f.blastRadius;
      if (f.riskClass === 'escalate') return undefined;
      if (b.records === null || b.externalRecipients === null || b.amountMinor === null) return undefined;
      return b.records <= MAX_RECORDS_WITHOUT_ASK && b.externalRecipients <= MAX_RECIPIENTS_WITHOUT_ASK && b.amountMinor === 0 ? 'act' : undefined;
    },
  },
];

export function classifyAskAct(facts: AskActFacts): RuleOutcome {
  for (const rule of ASK_ACT_RULES) {
    const verdict = rule.decide(facts);
    if (verdict) return { verdict, rule: rule.id };
  }
  return { verdict: 'undetermined', rule: 'AA-REST' };
}
