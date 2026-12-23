import type { RiskClass, RunContext } from '../types.js';

/**
 * Result of a policy check at the tool-call boundary.
 * Denied calls must never execute the handler.
 */
export type PolicyDecision =
  | { allowed: true; rules?: PolicyRuleHit[]; shadow?: ShadowHit[] }
  | { allowed: false; code: string; message: string; rule?: PolicyRuleHit; shadow?: ShadowHit[] };

/**
 * A shadow candidate evaluated beside the active table on the same call. Recorded in the signed audit row; it never
 * decides the call.
 */
export interface ShadowHit {
  candidateId: string;
  table: string;
  /** The call's verdict had the candidate replaced its table, and the candidate row that decided. */
  allowed: boolean;
  rule: string;
  wouldChange: boolean;
}

/** Open shadow candidates of a workspace, each a full JDM for one table and the version it was diffed against. */
export interface ShadowCandidate { id: string; name: string; jdm: unknown; fromVersion: number }
export interface ShadowCandidateSource { listShadow(workspaceId: string): Promise<ShadowCandidate[]> }

/**
 * Which row of which table decided (the explain trace). Recorded in the
 * signed audit record, so a person can see the rule behind every call.
 */
export interface PolicyRuleHit {
  table: string;
  version: number;
  /** The decision-table row's `_id`, e.g. "RZP-2"; "unknown" when the engine reported none. */
  rule: string;
}

export interface PolicyCheckInput {
  toolName: string;
  args: Record<string, unknown>;
  context: RunContext;
  /**
   * The tool's risk class, from its definition (never an argument). With no tables installed, only a read is allowed;
   * a call that acts, or does not say what it is, is denied.
   */
  riskClass?: RiskClass;
  /**
   * Extra facts for decision tables (identityVerified, hour, etc.).
   * Merged into the evaluation context after args/context flattening.
   */
  facts?: Record<string, unknown>;
}

export type PolicyChecker = (input: PolicyCheckInput) => Promise<PolicyDecision>;

export interface DecisionTableRecord {
  workspaceId: string;
  name: string;
  /** GoRules JDM decision graph JSON. */
  jdm: unknown;
  version: number;
  validFrom: Date;
  validTo: Date | null;
}

export interface DecisionTableStore {
  /** Currently valid row for (workspace, name), or null. */
  getActive(
    workspaceId: string,
    name: string,
    at?: Date,
  ): Promise<DecisionTableRecord | null>;

  /** All currently valid tables for a workspace. */
  listActive(workspaceId: string, at?: Date): Promise<DecisionTableRecord[]>;

  /**
   * Insert a new version. Closes any currently-open version of the same name
   * (sets valid_to) so version bumps take effect without restart.
   */
  upsert(input: {
    workspaceId: string;
    name: string;
    jdm: unknown;
    version: number;
    validFrom?: Date;
  }): Promise<DecisionTableRecord>;
}

export interface PolicyEngine {
  check(input: PolicyCheckInput): Promise<PolicyDecision>;
  /**
   * Whether the workspace has an active table of this name. The gate asks it
   * for tools that declare `governedBy`; an engine without it cannot confirm
   * a governing table, so those tools are denied (fail closed).
   */
  hasActiveTable?(workspaceId: string, name: string): Promise<boolean>;
  /** Drop compiled cache for a workspace, or one named table within it. */
  invalidate(workspaceId: string, name?: string): void;
}
