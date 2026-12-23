import type { AutonomyLevel } from './autonomy.js';
import { AUTONOMY_APPROVAL_REQUIRED } from './autonomy.js';
import { OUTCOME_UNKNOWN_PREFIX } from './connectors/contract.js';

/**
 * DM-1 port: the per-action-class ceiling from the autonomy ladder
 * (apps/backend-api/src/modules/enterprise/autonomy-ladder.ts). It can only
 * LOWER what the tool-level ladder in autonomy.ts allows. See
 * evals/lanes/E/c1acb8be5d/BAR.md §0 and §5.
 *
 *   0 propose-only            the tool may not act
 *   1 approve-each            a person approves each action
 *   2 approve-plan            enforced as approve-each (plan approval not built)
 *   3 autonomous-with-notify  no restriction from this layer
 *   4 autonomous              no restriction from this layer
 */
export type LadderLevel = 0 | 1 | 2 | 3 | 4;

/**
 * What the ladder counts. Only two writers produce these, and neither is the model: the gateway (from a tool's own
 * read-back, `readBackOutcome`) and the approvals path (a rejected approval, `human_reversal`). BAR §4 and DM-3. adds
 * a third, the agent loop's denial breaker (`denial_limit`: a run ended on 3 consecutive or 20 refusals).
 */
export type LadderOutcome = 'verified' | 'failed_readback' | 'human_reversal' | 'denial_limit';

export interface ActionLadderFacts {
  reversibility: 'reversible' | 'compensatable' | 'terminal';
  riskClass: string;
}

export interface ActionLadderPort {
  /**
   * The level this action class may use in this workspace, read at call time.
   * Must not cache: a demotion has to take effect on the next call. A throw
   * refuses the call (the gateway treats it as level 0).
   */
  levelFor(workspaceId: string, actionName: string, facts: ActionLadderFacts): Promise<LadderLevel>;
  /**
   * Records one outcome for the action class. A throw is reported by the caller
   * and does not change the call's own result: the effect already happened.
   */
  recordOutcome(workspaceId: string, actionName: string, facts: ActionLadderFacts, outcome: LadderOutcome, ref: string): Promise<void>;
}

/**
 * The outcome a tool's own read-back gives for its effect, or undefined when the
 * read-back said nothing. Undefined records nothing: no credit and no demotion.
 *
 *   - the handler threw OUTCOME_UNKNOWN (connectors' verify: the read-back did not
 *     match, did not read back, or threw) → `failed_readback`
 *   - the handler returned `verification.status === 'confirmed'` with a proof → `verified`
 *   - the handler returned `verification.status === 'unknown'` → `failed_readback`
 *
 * Any other thrown error (a timeout, a refusal, a validation failure) says nothing
 * about the effect, so it records nothing.
 */
export function readBackOutcome(value: unknown, error: unknown): 'verified' | 'failed_readback' | undefined {
  if (error !== undefined) {
    return error instanceof Error && error.message.startsWith(OUTCOME_UNKNOWN_PREFIX) ? 'failed_readback' : undefined;
  }
  const verification = (value as { verification?: { status?: unknown; proof?: unknown } } | null | undefined)?.verification;
  if (!verification) return undefined;
  if (verification.status === 'confirmed' && typeof verification.proof === 'string' && verification.proof) return 'verified';
  if (verification.status === 'unknown') return 'failed_readback';
  return undefined;
}

export interface LadderSubject {
  level: AutonomyLevel;
  configured: boolean;
  reason?: string;
}

/**
 * Applies one ladder reading to the tool-level autonomy decision. Levels 3 and 4
 * never grant anything: they return the subject unchanged, and the existing
 * layer still decides. Levels 0 and 1-2 only lower it.
 */
export function applyLadderToAutonomy<T extends LadderSubject>(autonomy: T, ladder: LadderLevel, toolName: string): T {
  if (ladder >= 3) return autonomy;
  if (ladder === 0) {
    // Level 0 reuses the existing refusal: the gateway throws AutonomyLevelTooLowError for an acting tool at level < 2.
    return { ...autonomy, level: 0, configured: true, reason: `${toolName}: action ladder is propose-only` };
  }
  // Approve-each. An unconfigured tool gets approval too, since the approval path only runs when configured.
  const level = autonomy.configured ? (Math.min(autonomy.level, AUTONOMY_APPROVAL_REQUIRED) as AutonomyLevel) : AUTONOMY_APPROVAL_REQUIRED;
  return { ...autonomy, level, configured: true, reason: `${toolName}: action ladder is approve-each` };
}
