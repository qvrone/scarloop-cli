import type { AutonomyLevel } from './autonomy.js';
import type { ReversibilityClass } from './types.js';

/**
 * How much the agent may do on its own in ONE session, on top of the workspace's per-tool levels
 * (`autonomy_settings`).
 *
 *   plan          level 1: the agent plans and proposes; no tool writes. The plan
 *                 is approved by switching the session to another mode.
 *   ask           level 2 for every write.
 *   accept_edits  reversible writes at level 3 (within caps); everything else asks.
 *   auto          the risk class decides: reversible and compensatable writes run
 *                 at level 3 within caps; terminal actions always ask.
 *
 * There is NO bypass mode, and a mode is a CEILING: the effective level is
 * min(level as resolved, ceiling), so a mode can only lower a tool below the
 * owner's setting, never raise it. Terminal actions (money, delete, send,
 * production) are capped at 2 in every mode.
 */
export const SESSION_MODES = ['plan', 'ask', 'accept_edits', 'auto'] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

/** The mode a session has when nobody set one. With the ladder configured it equals the workspace levels. */
export const DEFAULT_SESSION_MODE: SessionMode = 'auto';

export function isSessionMode(value: unknown): value is SessionMode {
  return typeof value === 'string' && (SESSION_MODES as readonly string[]).includes(value);
}

/** What the signed audit records about the mode on every gate decision. */
export interface SessionModeAudit {
  mode: SessionMode;
  /**
   * `session`: the session's stored mode. `default`: none was set. `invalid`: an
   * unknown value, treated as plan. `unreadable`: the store failed, treated as plan.
   */
  source: 'session' | 'default' | 'invalid' | 'unreadable';
  ceiling?: AutonomyLevel;
  levelBefore?: AutonomyLevel;
  level?: AutonomyLevel;
  lowered?: boolean;
  /** The rule that decided, in words: which mode, which risk, which ceiling. */
  rule: string;
}

/** The ceiling a mode puts on a tool of this reversibility, and the rule that names it. */
export function sessionModeCeiling(mode: SessionMode, reversibility: ReversibilityClass): { ceiling: AutonomyLevel; rule: string } {
  let ceiling: AutonomyLevel;
  let why: string;
  switch (mode) {
    case 'plan':
      ceiling = 1; why = 'plan: no tool writes until the plan is approved';
      break;
    case 'ask':
      ceiling = 2; why = 'ask: every write asks';
      break;
    case 'accept_edits':
      ceiling = reversibility === 'reversible' ? 3 : 2;
      why = reversibility === 'reversible' ? 'accept_edits: a reversible write runs within caps' : `accept_edits: a ${reversibility} write asks`;
      break;
    case 'auto':
      ceiling = reversibility === 'terminal' ? 2 : 3;
      why = reversibility === 'terminal' ? 'auto: a terminal action always asks' : `auto: a ${reversibility} write runs within caps`;
      break;
    default:
      ceiling = 1; why = 'unknown mode: treated as plan';
  }
  // Terminal never runs unasked, whatever the mode.
  if (reversibility === 'terminal' && ceiling > 2) ceiling = 2;
  return { ceiling, rule: `session-mode/${why} (ceiling ${ceiling})` };
}

/** The audit entry before the ladder has run (a refusal earlier in the gate still names the mode). */
export function sessionModeAuditOf(raw: unknown): SessionModeAudit {
  if (raw === undefined || raw === null) {
    return { mode: DEFAULT_SESSION_MODE, source: 'default', rule: `session-mode/${DEFAULT_SESSION_MODE}: no mode set for this session` };
  }
  if (!isSessionMode(raw)) return { mode: 'plan', source: 'invalid', rule: 'session-mode/unknown mode: treated as plan' };
  return { mode: raw, source: 'session', rule: `session-mode/${raw}` };
}

/**
 * Where the gateway reads a session's stored mode (`agent_session_modes`, 419).
 * MUST throw when it cannot read: `resolveSessionMode` turns a throw into plan.
 */
export interface SessionModeStore {
  get(workspaceId: string, sessionId: string): Promise<string | undefined>;
}

/**
 * The mode for this call. A server-set `RunContext.sessionMode` wins; otherwise
 * the session's stored mode, read at CALL time so a switch (for example plan to
 * ask: the plan approved) applies to the next call of a running turn. A read
 * that fails is plan, the most restrictive mode, never the default.
 */
export async function resolveSessionMode(
  store: SessionModeStore | undefined,
  ctx: { workspaceId: string; sessionId?: string; sessionMode?: unknown },
): Promise<SessionModeAudit> {
  if (ctx.sessionMode !== undefined) return sessionModeAuditOf(ctx.sessionMode);
  if (!store || !ctx.sessionId) return sessionModeAuditOf(undefined);
  try {
    return sessionModeAuditOf(await store.get(ctx.workspaceId, ctx.sessionId));
  } catch {
    return { mode: 'plan', source: 'unreadable', rule: 'session-mode/unreadable: the session mode could not be read, treated as plan' };
  }
}

/**
 * Lower a resolved autonomy to the session's mode. Last lowering step in the gate.
 *
 * An explicit mode applies even with no autonomy store (harnesses): the base then
 * counts as 3, as for the crew ceiling, and the ladder becomes configured. The
 * default mode applies only when the ladder is configured, where it changes
 * nothing (every configured level already clamps terminal to 2).
 */
export function applySessionMode<T extends { level: AutonomyLevel; configured: boolean; reason?: string }>(
  autonomy: T,
  modeOrEntry: unknown,
  reversibility: ReversibilityClass,
): { autonomy: T; audit: SessionModeAudit } {
  const entry = isModeAudit(modeOrEntry) ? modeOrEntry : sessionModeAuditOf(modeOrEntry);
  const { ceiling, rule } = sessionModeCeiling(entry.mode, reversibility);
  const rulePrefix = entry.source === 'invalid' ? 'session-mode/unknown mode: treated as plan; '
    : entry.source === 'unreadable' ? 'session-mode/unreadable: treated as plan; ' : '';
  if (entry.source === 'default' && !autonomy.configured) {
    return { autonomy, audit: { ...entry, ceiling, rule: `${rule}; default mode, autonomy ladder not configured` } };
  }
  const base: AutonomyLevel = autonomy.configured ? autonomy.level : 3;
  const level = Math.min(base, ceiling) as AutonomyLevel;
  const lowered = level < base || !autonomy.configured;
  const audit: SessionModeAudit = { ...entry, ceiling, levelBefore: base, level, lowered: level < base, rule: `${rulePrefix}${rule}` };
  if (!lowered) return { autonomy, audit };
  return {
    autonomy: {
      ...autonomy,
      level,
      configured: true,
      reason: level < base ? `lowered by the session mode "${entry.mode}" to ${level}` : autonomy.reason,
    },
    audit,
  };
}

function isModeAudit(value: unknown): value is SessionModeAudit {
  return typeof value === 'object' && value !== null && isSessionMode((value as SessionModeAudit).mode)
    && typeof (value as SessionModeAudit).source === 'string' && typeof (value as SessionModeAudit).rule === 'string';
}
