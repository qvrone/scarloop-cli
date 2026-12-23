import { ALLOW_REST, buildDecisionTableJdm, POLICY_OUTPUTS } from './fixtures.js';
import type { DecisionTableRecord, DecisionTableStore, PolicyEngine, PolicyRuleHit } from './types.js';
import type { SqlPool } from '../memory/sql.js';
import { readForDecision, worldFloor, type WorldRefusalCode } from '../world/gate.js';
import { WORLD_PREDICATES, type PredicateRegistry } from '../world/registry.js';
import { CI_STATUS } from '../world/predicates/ci-status.js';

/**
 * Each factory step that could go ahead without a person asks this table, and the answer names the rule that allowed
 * it, like every other action.
 *
 * Version 1 is what every workspace gets: the autopilot is OFF, so every step
 * waits for a person exactly as before F3. The owner turns it on by installing
 * FACTORY_AUTONOMY_ON_JDM as a newer version, and off again by installing the
 * off table as a newer version still (`setFactoryAutopilot`).
 *
 * The facts are true/false values the system works out — whether checks were
 * proven, whether the independent reviewer approves — never claims the model
 * makes. A missing fact matches no allow row, so the answer falls to "a person
 * decides": the safe outcome is the default one.
 */
export const FACTORY_AUTONOMY_TABLE = 'factory_autonomy';
export const FACTORY_STEPS = ['approve_done_test', 'start_build', 'review', 'deliver', 'merge', 'repair', 'followup'] as const;
export type FactoryStep = (typeof FACTORY_STEPS)[number];
export const factoryStepTool = (step: FactoryStep): string => `factory_${step}`;

const GOVERNED = JSON.stringify(FACTORY_AUTONOMY_TABLE);

/** Version 1, every workspace's default: a person does every step. */
export const FACTORY_AUTONOMY_OFF_JDM = buildDecisionTableJdm({
  name: FACTORY_AUTONOMY_TABLE,
  inputs: [
    { id: 'i1', name: 'GovernedBy', field: 'governedBy' },
    { id: 'i2', name: 'Unused', field: 'unused' },
    { id: 'i3', name: 'Unused', field: 'unused' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    {
      _id: 'autopilot_off',
      i1: GOVERNED,
      i2: '',
      i3: '',
      o1: 'false',
      o2: '"FACTORY_AUTOPILOT_OFF"',
      o3: '"The factory autopilot is off in this workspace, so a person does this step."',
    },
    ALLOW_REST,
  ],
});

/** The steps whose approval is a reviewer's, so the reviewer must be independent of the builder. */
export const REVIEWED_STEPS: readonly FactoryStep[] = ['review', 'approve_done_test', 'deliver'];
export const REVIEWER_NOT_INDEPENDENT = 'FACTORY_REVIEWER_NOT_INDEPENDENT';

const ANY = { i3: '', i4: '', i5: '', i6: '', i7: '', i8: '', i9: '', i10: '', i11: '', i12: '', i13: '' };
/** The code that sends a failed milestone to a person instead of a follow-up. */
export const FOLLOW_UP_NOT_ALLOWED = 'FACTORY_FOLLOW_UP_NOT_ALLOWED';
const ALLOW = { o1: 'true', o2: '""', o3: '""' };

/** The autopilot ON: each step goes ahead only when all of its conditions hold. */
export const FACTORY_AUTONOMY_ON_JDM = buildDecisionTableJdm({
  name: FACTORY_AUTONOMY_TABLE,
  inputs: [
    { id: 'i1', name: 'GovernedBy', field: 'governedBy' },
    { id: 'i2', name: 'Step', field: 'toolName' },
    { id: 'i3', name: 'ReviewerApproves', field: 'reviewerApproves' },
    { id: 'i4', name: 'ChecksProven', field: 'checksProven' },
    { id: 'i5', name: 'BlockingFinding', field: 'blockingFinding' },
    { id: 'i6', name: 'ProtectedPathsTouched', field: 'protectedPathsTouched' },
    { id: 'i7', name: 'ReviewApproved', field: 'reviewApproved' },
    { id: 'i8', name: 'CiGreen', field: 'ciGreen' },
    { id: 'i9', name: 'WithinBudget', field: 'withinBudget' },
    // Worked out from the build's recorded model routes (reviewer-independence.ts), never claimed.
    { id: 'i10', name: 'ReviewerIndependent', field: 'reviewerIndependent' },
    // Worked out from the mission snapshot (mission/state.ts followUpFacts), never claimed by the model.
    { id: 'i11', name: 'FollowUpsLeft', field: 'followUpsLeft' },
    { id: 'i12', name: 'SameFailureTwice', field: 'sameFailureTwice' },
    { id: 'i13', name: 'ScopeWidened', field: 'scopeWidened' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    // A reviewer of the builder's own model family never counts. First hit, so these rows come before the allows.
    ...REVIEWED_STEPS.map((step) => ({
      _id: `deny_reviewer_not_independent_${step === 'approve_done_test' ? 'done_test' : step}`,
      i1: GOVERNED,
      i2: JSON.stringify(factoryStepTool(step)),
      ...ANY,
      i10: 'false',
      o1: 'false',
      o2: `"${REVIEWER_NOT_INDEPENDENT}"`,
      o3: '"The reviewer is not a model family independent of the one that built this, so a person reviews."',
    })),
    { _id: 'allow_done_test_confirmed', i1: GOVERNED, i2: '"factory_approve_done_test"', ...ANY, i3: 'true', i10: 'true', ...ALLOW },
    { _id: 'allow_build_within_budget', i1: GOVERNED, i2: '"factory_start_build"', ...ANY, i9: 'true', ...ALLOW },
    { _id: 'allow_clean_review', i1: GOVERNED, i2: '"factory_review"', ...ANY, i3: 'true', i4: 'true', i5: 'false', i6: 'false', i10: 'true', ...ALLOW },
    { _id: 'allow_approved_delivery', i1: GOVERNED, i2: '"factory_deliver"', ...ANY, i7: 'true', i10: 'true', ...ALLOW },
    { _id: 'allow_merge_on_green_ci', i1: GOVERNED, i2: '"factory_merge"', ...ANY, i8: 'true', ...ALLOW },
    // One repair build of a refused or red change, while the repair and daily build budgets hold.
    { _id: 'allow_repair_within_budget', i1: GOVERNED, i2: '"factory_repair"', ...ANY, i9: 'true', ...ALLOW },
    // One follow-up milestone after a failed validation, under the mission's follow-up and spend caps, for a new
    // failure, inside the failed milestone's files.
    { _id: 'allow_followup_within_caps', i1: GOVERNED, i2: '"factory_followup"', ...ANY, i9: 'true', i11: 'true', i12: 'false', i13: 'false', ...ALLOW },
    {
      _id: 'deny_conditions_unmet',
      i1: GOVERNED,
      i2: '',
      ...ANY,
      o1: 'false',
      o2: '"FACTORY_CONDITIONS_NOT_MET"',
      o3: '"Not every condition for doing this step without a person was met, so a person decides."',
    },
    { ...ALLOW_REST, ...ANY },
  ],
});

/**
 * What a step's caller knows. Only `true` ever counts; anything else is "not
 * known to hold". CI is deliberately absent: whether CI is green is never the
 * caller's to say (GAP 4 WS-3b); `decideFactoryStep` reads it from the world.
 */
export interface FactoryFacts {
  reviewerApproves?: boolean;
  checksProven?: boolean;
  blockingFinding?: boolean;
  protectedPathsTouched?: boolean;
  reviewApproved?: boolean;
  withinBudget?: boolean;
  /** From `reviewerIndependence(...)` on the recorded routes. Anything but `true` is "not independent". */
  reviewerIndependent?: boolean;
  /** From `followUpFacts(...)` on the mission snapshot. */
  followUpsLeft?: boolean;
  sameFailureTwice?: boolean;
  scopeWidened?: boolean;
}

/** Where a merge's CI is read from: the delivery's `ci.status`, under the decision's workspace. */
export interface FactoryCiSource {
  db: SqlPool;
  deliveryId: string;
  /** Defaults to WORLD_PREDICATES. */
  registry?: PredicateRegistry;
}

/** String-tagged: backend-api compiles this library with strict:false. */
export type CiGreenResult = { kind: 'decided'; ciGreen: boolean } | { kind: 'refused'; code: WorldRefusalCode };

/**
 * GAP 4 WS-3b: the ONLY supplier of the table's `ciGreen` input. Read through
 * the same reader and floor as the gate: unless `ci.status` for this delivery
 * is verified and fresh, there is no answer at all (refused); when it is, CI is
 * green only if its value is 'passed'. Until the GitHub read at merge (WS-4b)
 * exists every CI row is `reported`, so this refuses and a person merges.
 */
export async function ciGreenFromWorld(ci: FactoryCiSource | undefined, workspaceId: string): Promise<CiGreenResult> {
  if (!ci) return { kind: 'refused', code: 'WORLD_FACT_UNREAD' };
  const decl = { predicate: CI_STATUS, entityArg: 'deliveryId' };
  const read = await readForDecision(ci.db, ci.registry ?? WORLD_PREDICATES, {
    workspaceId,
    predicate: CI_STATUS,
    entity: { kind: 'delivery', id: ci.deliveryId },
  });
  const floor = worldFloor([decl], { deliveryId: ci.deliveryId }, [read]);
  if (floor.ok === false) return { kind: 'refused', code: floor.code };
  return { kind: 'decided', ciGreen: read.verification === 'verified' && read.value === 'passed' };
}

/**
 * The CI input column for another table that gates on CI (deploy_autonomy,
 * GAP-3 U12). Declared here so the fact's name lives in one module only; not
 * exported from the package.
 */
export const CI_TABLE_INPUT = { name: 'CiGreen', field: 'ciGreen' } as const;

/**
 * GAP 4 WS-3b for a CI-gated table other than this one (merge rehearsal
 * 2026-10-14 C3): the caller's facts with any CI claim dropped, and CI added
 * from `ciGreenFromWorld` only. Refused, with no facts, unless `ci.status` is
 * verified and fresh. Not exported from the package.
 */
export async function withCiFromWorld(
  facts: object,
  ci: FactoryCiSource | undefined,
  workspaceId: string,
): Promise<{ kind: 'decided'; facts: Record<string, unknown> } | { kind: 'refused'; code: WorldRefusalCode }> {
  const { ciGreen: _claimed, ...callerFacts } = facts as Record<string, unknown>;
  const ciResult = await ciGreenFromWorld(ci, workspaceId);
  if (ciResult.kind === 'refused') return ciResult;
  return { kind: 'decided', facts: { ...callerFacts, ciGreen: ciResult.ciGreen } };
}

export type FactoryDecision =
  | { autonomous: true; rule: PolicyRuleHit }
  | { autonomous: false; code: string; message: string };

/**
 * Autonomous only when the decision is allowed AND the factory table itself
 * names the row that allowed it. Without that second condition a workspace
 * with no factory table would pass every other table's catch-all and look
 * approved — a silent yes. Any error is a no: a person decides.
 */
export async function decideFactoryStep(
  engine: Pick<PolicyEngine, 'check'>,
  workspaceId: string,
  step: FactoryStep,
  facts: FactoryFacts,
  ci?: FactoryCiSource,
): Promise<FactoryDecision> {
  const person = (code: string, message: string): FactoryDecision => ({ autonomous: false, code, message });
  // A `ciGreen` smuggled in past the type is dropped: only the world supplies it.
  const { ciGreen: _claimed, ...callerFacts } = facts as FactoryFacts & { ciGreen?: unknown };
  const tableFacts: Record<string, unknown> = { ...callerFacts };
  // On a reviewed step the fact is always a boolean, so a missing one hits the named deny row, not a gap.
  const reviewed = REVIEWED_STEPS.includes(step);
  if (reviewed) tableFacts.reviewerIndependent = callerFacts.reviewerIndependent === true;
  // Every follow-up fact is a boolean on this step; only an explicit `false` counts as "not the same failure" and "not
  // widened", so a missing fact can never read as the safe answer.
  const followup = step === 'followup';
  if (followup) {
    tableFacts.followUpsLeft = callerFacts.followUpsLeft === true;
    tableFacts.withinBudget = callerFacts.withinBudget === true;
    tableFacts.sameFailureTwice = callerFacts.sameFailureTwice !== false;
    tableFacts.scopeWidened = callerFacts.scopeWidened !== false;
  }
  if (step === 'merge') {
    let ciResult: CiGreenResult;
    try {
      ciResult = await ciGreenFromWorld(ci, workspaceId);
    } catch {
      return person('FACTORY_CI_UNVERIFIED', 'CI on the delivered commit could not be read, so a person decides the merge.');
    }
    if (ciResult.kind === 'refused') {
      return person('FACTORY_CI_UNVERIFIED', `CI on the delivered commit is not verified and current (${ciResult.code}), so a person decides the merge.`);
    }
    tableFacts.ciGreen = ciResult.ciGreen;
  }
  let decision;
  try {
    decision = await engine.check({
      toolName: factoryStepTool(step),
      args: {},
      context: { workspaceId },
      riskClass: 'committing_write',
      // The table is named by the system, after the caller's facts, so no fact can re-route the decision.
      facts: { ...tableFacts, governedBy: FACTORY_AUTONOMY_TABLE },
    });
  } catch {
    return person('FACTORY_DECISION_ERROR', 'The factory rules could not be read, so a person decides.');
  }
  if (!decision.allowed) {
    return person(decision.code ?? 'FACTORY_DENIED', decision.message ?? 'The factory rules did not allow this step, so a person decides.');
  }
  const rule = decision.rules?.find((hit) => hit.table === FACTORY_AUTONOMY_TABLE && hit.rule !== 'allow_rest');
  if (!rule) return person('FACTORY_RULES_MISSING', 'No factory rule allowed this step, so a person decides.');
  // floor, tighten-only: a workspace still holding an ON table from before the column cannot approve on a reviewer of
  // the builder's family. It can only turn a yes into a no.
  if (reviewed && tableFacts.reviewerIndependent !== true) {
    return person(REVIEWER_NOT_INDEPENDENT, 'The reviewer is not a model family independent of the one that built this, so a person reviews.');
  }
  // floor, tighten-only: whatever table a workspace holds, a follow-up past a cap, of a repeated failure or wider than
  // the failed milestone is never added without a person.
  if (followup && !(tableFacts.followUpsLeft === true && tableFacts.withinBudget === true
    && tableFacts.sameFailureTwice === false && tableFacts.scopeWidened === false)) {
    return person(FOLLOW_UP_NOT_ALLOWED, 'This follow-up is past a cap, repeats the same failure or reaches beyond the failed milestone, so a person decides.');
  }
  return { autonomous: true, rule };
}

/**
 * The owner's switch: install the ON or OFF table as the next version. The
 * engine caches by version, so the change takes effect on the next decision.
 */
export async function setFactoryAutopilot(store: DecisionTableStore, workspaceId: string, on: boolean): Promise<DecisionTableRecord> {
  const active = await store.getActive(workspaceId, FACTORY_AUTONOMY_TABLE);
  return store.upsert({
    workspaceId,
    name: FACTORY_AUTONOMY_TABLE,
    jdm: on ? FACTORY_AUTONOMY_ON_JDM : FACTORY_AUTONOMY_OFF_JDM,
    version: (active?.version ?? 0) + 1,
  });
}
