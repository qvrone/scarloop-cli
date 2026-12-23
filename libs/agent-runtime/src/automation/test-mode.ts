import type { ToolDefinition } from '../types.js';

/**
 * How a step that WRITES may be tested, and what a test of it can later be approved for.
 *
 * Two named rules, both deterministic, neither decided by a model:
 *
 *   ANY1-TEST-MODE-1  A write in an automation test runs only (a) on a connection a workspace admin set to test mode,
 *                     where it is read back like any write, or (b) as the DECLARED dry run of its tool (the app's own
 *                     validate/preview, or an argument the app defines to validate without performing), where it is
 *                     recorded as a dry run and never as verified. Anything else (a live connection, an unknown mode,
 *                     no connection, a tool that declares no dry run) is not run.
 *   ANY1-DRYRUN-APPROVE-1  A turn-on accepts a dry-run step only when its tool is a reversible write. A write that
 *                     moves money, deletes, sends outward, touches production, or whose class is unknown must have
 *                     been verified on a test-mode connection.
 *
 * Nothing here keys on an app's or a tool's name: the class comes from the tool's declared risk and reversibility.
 */

export const TEST_MODE_RULE = 'ANY1-TEST-MODE-1';
export const DRY_RUN_APPROVE_RULE = 'ANY1-DRYRUN-APPROVE-1';

export type ConnectionMode = 'test' | 'live';

/**
 * `reversible_write`: a write whose tool declares `reversibility: 'reversible'` (the app lets a person take it back) and
 * that has no outward target: the only class a dry run may stand in for at turn-on. `committing_write`: a write that
 * stays but can be compensated. `strict_write`: money (`high_risk`, `escalate`), delete or anything final (`terminal`),
 * outbound send (an egress target), production, or anything not known to be milder (unknown is strictest). `read`: no
 * effect. The class comes from the tool's declared fields, never from its name; a connector tool is never registered
 * with the bare `reversible_write` risk class (the gateway wants an undo descriptor for that), so a reversible connector
 * write is declared `committing_write` with `reversibility: 'reversible'`.
 */
export type ActionClass = 'read' | 'reversible_write' | 'committing_write' | 'strict_write';

/** How one write step was tested, kept with its result so the turn-on decides from the record, not from a guess. */
export interface TestedAs {
  /** `test`: really written on a test-mode connection. `dry_run`: the tool's declared dry run. `none`: not run. */
  mode: 'test' | 'dry_run' | 'none';
  actionClass: ActionClass;
  rule: typeof TEST_MODE_RULE;
}

type ClassFacts = Pick<ToolDefinition<any>, 'riskClass' | 'reversibility' | 'egressTargets'>;

export function actionClassOf(tool: ClassFacts): ActionClass {
  if (tool.riskClass === 'read') return 'read';
  const outward = (tool.egressTargets?.length ?? 0) > 0;
  const mild = tool.riskClass === 'reversible_write' || tool.riskClass === 'committing_write';
  if (!mild || tool.reversibility === 'terminal' || outward) return 'strict_write';
  return tool.reversibility === 'reversible' ? 'reversible_write' : 'committing_write';
}

export interface TestPlan {
  kind: 'verify' | 'dry_run' | 'refuse';
  testedAs: TestedAs;
}

/** Rule ANY1-TEST-MODE-1: what a test may do with one write step. */
export function planWriteTest(
  tool: ClassFacts & Pick<ToolDefinition<any>, 'testRun'>,
  environment: ConnectionMode | null,
): TestPlan {
  const actionClass = actionClassOf(tool);
  if (environment === 'test') return { kind: 'verify', testedAs: { mode: 'test', actionClass, rule: TEST_MODE_RULE } };
  if (tool.testRun !== undefined) return { kind: 'dry_run', testedAs: { mode: 'dry_run', actionClass, rule: TEST_MODE_RULE } };
  return { kind: 'refuse', testedAs: { mode: 'none', actionClass, rule: TEST_MODE_RULE } };
}

/** Rule ANY1-DRYRUN-APPROVE-1: whether a dry-run step may let a plan go live. */
export function dryRunMayApprove(testedAs: TestedAs | undefined): boolean {
  return testedAs !== undefined && testedAs.mode === 'dry_run' && testedAs.actionClass === 'reversible_write';
}

const CLASS_WORDS: Record<ActionClass, string> = {
  read: 'read',
  reversible_write: 'reversible write',
  committing_write: 'committing write',
  strict_write: 'write that moves money, deletes, sends outward, touches production or is not known to be milder',
};

export const describeActionClass = (actionClass: ActionClass): string => CLASS_WORDS[actionClass];
