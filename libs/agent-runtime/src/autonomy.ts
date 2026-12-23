import { logSafeError } from './guard/log-safe.js';
import type { ReversibilityClass } from './types.js';

/**
 * How much the agent may do on its own, for one tool, in one workspace.
 *
 *   0 assist              the tool is not offered to the model at all
 *   1 recommend           same; the agent proposes the action in prose
 *   2 approval_required   creates a pending approval and blocks until resolved
 *   3 guardrailed         executes alone, within caps, reversible only
 *
 * Levels 4 (event-driven) and 5 (cross-functional) exist in the blueprint and
 * are deliberately NOT representable yet. Storing an aspiration that silently
 * behaves like something else is worse than not storing it.
 */
export type AutonomyLevel = 0 | 1 | 2 | 3;

export const AUTONOMY_ASSIST = 0 as const;
export const AUTONOMY_RECOMMEND = 1 as const;
export const AUTONOMY_APPROVAL_REQUIRED = 2 as const;
export const AUTONOMY_GUARDRAILED = 3 as const;

export interface AutonomyCaps {
  maxActionsPerHour?: number | null;
  maxCumulativeValue?: number | null;
  maxRecordsTouched?: number | null;
}

export interface AutonomySetting {
  level: AutonomyLevel;
  caps?: AutonomyCaps;
}

/**
 * Resolves the configured level for (workspace, tool).
 *
 * MUST FAIL CLOSED. An implementation that cannot read its configuration has to
 * surface that — see `resolveAutonomy` for why returning a level here on error
 * would be the dangerous choice.
 */
export interface AutonomyStore {
  get(workspaceId: string, toolName: string): Promise<AutonomySetting | undefined>;
}

/**
 * Terminal actions are never eligible for level 3.
 *
 * "Terminal" means no programmatic undo — a payment cleared, an email read, a
 * record gone. Autonomous execution removes the human who would have caught the
 * mistake, and the two together leave no recovery path at all.
 *
 * `reversible` and `compensatable` are both eligible. A booking is
 * `compensatable`: it can be cancelled, but the slot was held and the customer
 * may have been told. That is recoverable, which is the bar for autonomy —
 * "leaves no trace" is not.
 */
export function isAutonomyEligible(reversibility: ReversibilityClass): boolean {
  return reversibility !== 'terminal';
}

/**
 * The effective level for a call: configuration, clamped by what the action's
 * reversibility permits.
 *
 * THE CLAMP IS AT CALL TIME, ON PURPOSE.
 *
 * `TerminalToolNotBypassEligibleError` already refuses a terminal tool at
 * playbook WRITE time, and that stays. It is necessary and not sufficient: a
 * row can arrive by direct SQL, by an older migration, or a tool's
 * `reversibility` can change after the config was written. Write-time
 * validation cannot see any of those, and the failure it misses is an
 * irreversible action taken with nobody watching.
 *
 * A clamp rather than a refusal, deliberately: refusing outright would take a
 * misconfigured workspace's flow offline, whereas clamping degrades it to "ask
 * a human", which is the safe direction to fail in.
 */
export function clampAutonomy(
  configured: AutonomyLevel,
  reversibility: ReversibilityClass,
): { level: AutonomyLevel; clamped: boolean } {
  if (configured === AUTONOMY_GUARDRAILED && !isAutonomyEligible(reversibility)) {
    return { level: AUTONOMY_APPROVAL_REQUIRED, clamped: true };
  }
  return { level: configured, clamped: false };
}

/**
 * Read the level, and fall to ASSIST if anything goes wrong.
 *
 * Both failure modes land on 0, and they are different failures worth naming:
 *
 *   no row      the workspace has not configured this tool. The safe default is
 *               that a new tool does nothing on its own until someone says so.
 *   store threw the configuration is unreadable. Defaulting to anything other
 *               than the safest level would mean a database blip silently
 *               granting autonomy nobody approved.
 */
export async function resolveAutonomy(
  store: AutonomyStore | undefined,
  workspaceId: string,
  toolName: string,
  reversibility: ReversibilityClass,
): Promise<{
  level: AutonomyLevel;
  /** False when no autonomy store is wired; true when the ladder applies (including no row). */
  configured: boolean;
  caps?: AutonomyCaps;
  clamped: boolean;
  reason?: string;
}> {
  if (!store) {
    return { level: AUTONOMY_ASSIST, configured: false, clamped: false };
  }

  let setting: AutonomySetting | undefined;
  try {
    setting = await store.get(workspaceId, toolName);
  } catch (error) {
    // UNREADABLE is not the same as UNCONFIGURED, and conflating them is
    // dangerous in both directions. A fault must fail closed — `configured:
    // true` at level 0 means the ladder applies and blocks.
    return {
      level: AUTONOMY_ASSIST,
      configured: true,
      clamped: false,
      reason: `autonomy config unreadable, defaulting to assist: ${logSafeError(error)}`,
    };
  }

  // NO ROW: fail closed at assist (level 0). Non-read tools are blocked; reads
  // are exempt in ToolGateway because assist means "may propose, must not act".
  if (!setting) {
    return {
      level: AUTONOMY_ASSIST,
      configured: true,
      clamped: false,
      reason: `no autonomy row for "${toolName}"; defaulting to assist (non-read tools blocked)`,
    };
  }

  const { level, clamped } = clampAutonomy(setting.level, reversibility);
  return {
    level,
    configured: true,
    caps: setting.caps,
    clamped,
    reason: clamped
      ? `level 3 requested for a ${reversibility} tool; clamped to approval-required`
      : undefined,
  };
}

/** Raised when a tool is invoked at a level that does not permit acting at all. */
export class AutonomyLevelTooLowError extends Error {
  readonly code = 'AUTONOMY_LEVEL_TOO_LOW';
  constructor(readonly toolName: string, readonly level: AutonomyLevel) {
    super(
      `Tool "${toolName}" is at autonomy level ${level} (${
        level === 0 ? 'assist' : 'recommend'
      }) in this workspace: the agent may propose this action but must not perform it.`,
    );
    this.name = 'AutonomyLevelTooLowError';
  }
}

/** Raised when a level-3 action exceeds its configured blast-radius caps. */
export class AutonomyCapExceededError extends Error {
  readonly code = 'AUTONOMY_CAP_EXCEEDED';
  constructor(readonly toolName: string, readonly detail: string) {
    super(
      `Tool "${toolName}" exceeded its autonomy cap (${detail}). ` +
        'The action was not performed; it needs approval.',
    );
    this.name = 'AutonomyCapExceededError';
  }
}
