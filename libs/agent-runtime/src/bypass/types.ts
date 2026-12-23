import type { ReversibilityClass, RunContext } from '../types.js';

/** Caps enforced per (workspace, playbook). Counters live in Redis (or in-memory for tests). */
export interface BlastRadiusCaps {
  maxActionsPerHour: number;
  /**
   * Cumulative monetary exposure in **paise**, matching the rest of the
   * codebase (`wallet_ledger.amount_paise`, `NUMBER_ASSIGN_PAISE`). Mixing
   * units here would silently move the cap by 100x.
   */
  maxCumulativeValue: number;
  maxRecordsTouched: number;
}

export const DEFAULT_BLAST_RADIUS_CAPS: BlastRadiusCaps = {
  maxActionsPerHour: 100,
  // The previous 10_000 was paise-denominated by accident — ₹100, which one refund would exhaust, suspending the
  // playbook on its first real action.
  maxCumulativeValue: 1_000_000,
  maxRecordsTouched: 1_000,
};

export interface BlastRadiusDelta {
  actions?: number;
  value?: number;
  records?: number;
}

export interface BlastRadiusSnapshot {
  actions: number;
  value: number;
  records: number;
}

/**
 * Discriminated on a STRING, not on `allowed: true | false`.
 *
 * `apps/backend-api` typechecks this library's source under its own
 * `strict: false`, and with strictNullChecks off TypeScript does not narrow a
 * boolean-literal discriminant — `if (!r.allowed) r.reason` compiles here and
 * fails there with TS2339. A string tag narrows under both configurations, so
 * the type keeps its guarantee instead of being loosened to make the check
 * pass.
 */
export type BlastRadiusCheckResult =
  | { outcome: 'within_caps'; snapshot: BlastRadiusSnapshot }
  | {
      outcome: 'cap_exceeded';
      reason: 'max_actions_per_hour' | 'max_cumulative_value' | 'max_records_touched';
      snapshot: BlastRadiusSnapshot;
      caps: BlastRadiusCaps;
    };

/**
 * Workspace-scoped blast-radius counters.
 * Keys MUST include workspaceId + playbookId — never global.
 */
export interface BlastRadiusCounterStore {
  checkAndIncrement(
    workspaceId: string,
    playbookId: string,
    delta: BlastRadiusDelta,
    caps: BlastRadiusCaps,
  ): Promise<BlastRadiusCheckResult>;

  get(
    workspaceId: string,
    playbookId: string,
  ): Promise<BlastRadiusSnapshot>;

  reset(workspaceId: string, playbookId: string): Promise<void>;
}

export type CircuitBreakerEvent = 'success' | 'failure' | 'policy_denial';

export interface CircuitBreakerConfig {
  /** Consecutive failures or policy denials before suspend. */
  threshold: number;
}

export const DEFAULT_CIRCUIT_BREAKER: CircuitBreakerConfig = {
  threshold: 5,
};

export interface CircuitBreakerStore {
  record(
    workspaceId: string,
    playbookId: string,
    event: CircuitBreakerEvent,
    config?: CircuitBreakerConfig,
  ): Promise<{ consecutiveFailures: number; tripped: boolean }>;

  getConsecutiveFailures(workspaceId: string, playbookId: string): Promise<number>;

  reset(workspaceId: string, playbookId: string): Promise<void>;
}

export type SuspensionReason =
  | 'blast_radius'
  | 'circuit_breaker'
  | 'manual'
  | 'authorisation_revoked';

export interface PlaybookSuspension {
  id: string;
  workspaceId: string;
  playbookId: string;
  reason: SuspensionReason;
  details: Record<string, unknown>;
  suspendedAt: Date;
  /** null until manually re-enabled */
  reEnabledAt: Date | null;
  reEnabledBy: string | null;
}

export interface PlaybookSuspensionStore {
  suspend(input: {
    workspaceId: string;
    playbookId: string;
    reason: SuspensionReason;
    details?: Record<string, unknown>;
  }): Promise<PlaybookSuspension>;

  /** Active (not re-enabled) suspension, if any. */
  getActive(workspaceId: string, playbookId: string): Promise<PlaybookSuspension | null>;

  /** Manual re-enable — circuit breakers do not auto-clear. */
  reEnable(workspaceId: string, playbookId: string, reEnabledBy: string): Promise<PlaybookSuspension | null>;
}

/** Versioned, revocable bypass grant — not a boolean column. */
export interface BypassAuthorisation {
  id: string;
  workspaceId: string;
  playbookId: string;
  playbookVersion: number;
  /** Authorisation trail version (increments on each enable). */
  version: number;
  enabledBy: string;
  enabledAt: Date;
  /** Snapshot of what the approver saw when enabling bypass. */
  approvalSnapshot: Record<string, unknown>;
  revokedAt: Date | null;
  revokedBy: string | null;
}

export interface BypassAuthorisationStore {
  enable(input: {
    workspaceId: string;
    playbookId: string;
    playbookVersion: number;
    enabledBy: string;
    approvalSnapshot: Record<string, unknown>;
  }): Promise<BypassAuthorisation>;

  revoke(workspaceId: string, authorisationId: string, revokedBy: string): Promise<BypassAuthorisation | null>;

  /** Active (non-revoked) grant for this playbook version, if any. */
  getActive(
    workspaceId: string,
    playbookId: string,
    playbookVersion: number,
  ): Promise<BypassAuthorisation | null>;

  /**
   * Full trail, newest first, INCLUDING revoked grants.
   *
   * Part of the port rather than a convenience on one implementation: an
   * authorisation trail nobody can read is not a trail. This is what answers
   * "who enabled bypass, when, and against which version" after an incident.
   */
  history(workspaceId: string, playbookId: string): Promise<BypassAuthorisation[]>;
}

export interface AutonomousAuditEntry {
  workspaceId: string;
  playbookId: string;
  playbookVersion: number;
  toolName: string;
  inputs: Record<string, unknown>;
  /** Decision-table / rule id that permitted the call, when known. */
  permittedByRule: string | null;
  outcome: 'success' | 'failure' | 'blocked' | 'replayed' | 'escalated';
  error?: string;
  timestamp: Date;
  actor: string;
  bypassAuthorisationId?: string;
}

/**
 * Append-only autonomous-action audit. Enqueue only — never write inline
 * on the request path. Retention: 1 year (DPDP) — see migration comment.
 */
export interface AutonomousAuditQueue {
  enqueue(entry: AutonomousAuditEntry): Promise<void>;
}

export interface PlaybookNotifier {
  notifySuspended(input: {
    workspaceId: string;
    playbookId: string;
    reason: SuspensionReason;
    details?: Record<string, unknown>;
  }): Promise<void>;
}

export class StubPlaybookNotifier implements PlaybookNotifier {
  public readonly events: Array<{
    workspaceId: string;
    playbookId: string;
    reason: SuspensionReason;
    details?: Record<string, unknown>;
  }> = [];

  async notifySuspended(input: {
    workspaceId: string;
    playbookId: string;
    reason: SuspensionReason;
    details?: Record<string, unknown>;
  }): Promise<void> {
    this.events.push(input);
  }
}

export interface ToolReversibilityRef {
  name: string;
  reversibility: ReversibilityClass;
}

export type BypassSafetyBlockCode =
  | 'TERMINAL_NOT_BYPASS_ELIGIBLE'
  | 'PLAYBOOK_SUSPENDED'
  | 'BLAST_RADIUS_EXCEEDED'
  | 'CIRCUIT_BREAKER_OPEN'
  | 'BYPASS_AUTHORISATION_REQUIRED'
  | 'BYPASS_AUTHORISATION_REVOKED';

export interface BypassSafetyBlock {
  allowed: false;
  code: BypassSafetyBlockCode;
  message: string;
}

export interface BypassSafetyAllow {
  allowed: true;
  authorisationId?: string;
  permittedByRule?: string;
}

export type BypassSafetyDecision = BypassSafetyAllow | BypassSafetyBlock;

export function isBypassMode(context: RunContext): boolean {
  return context.executionMode === 'bypass';
}
