/**
 * Versioned `learned_tool` rows, one-step rollback, and the first-write approval.
 *
 * Only an `Admission` (made by `admitLearnedTool`, nowhere else) registers, and its spec must still hash to the
 * digest it was admitted with. Each registration is a new version: the active one retires, the new one is active and
 * starts read-only-until-approved (no first write recorded). `rollback` retires the active version and re-activates
 * the one before it, one step per call; with nothing before it, it refuses. The first write is recorded once per
 * version, only for an approval the approval store holds as `approved` for that exact tool.
 *
 * `InMemoryLearnedToolStore` here; `PostgresLearnedToolStore` (`postgres-store.ts`) for `learned_tool` (migration 487).
 */
import type { ApprovalStore } from '../../stores.js';
import { isAdmission, type Admission } from './admission.js';
import { specDigest, type LearnedToolSpec } from './spec.js';

export type LearnedToolStatus = 'active' | 'retired' | 'rolled_back';
export interface LearnedToolRow {
  workspaceId: string;
  name: string;
  version: number;
  spec: LearnedToolSpec;
  specSha256: string;
  riskClass: LearnedToolSpec['riskClass'];
  sourceRunIds: string[];
  heldoutCases: number;
  heldoutPassed: number;
  status: LearnedToolStatus;
  firstWriteApprovalId: string | null;
}
export type NewLearnedTool = Omit<LearnedToolRow, 'version' | 'status' | 'firstWriteApprovalId'>;

export interface LearnedToolStore {
  /** Atomically: retire the active version of `name` (if any) and insert the next version as active. */
  insertVersion(row: NewLearnedTool): Promise<LearnedToolRow>;
  /** Active rows of the workspace, at most 50. */
  active(workspaceId: string): Promise<LearnedToolRow[]>;
  /** Atomically: active → rolled_back, the newest earlier retired version → active. Undefined when there is none. */
  rollback(workspaceId: string, name: string): Promise<LearnedToolRow | undefined>;
  /** Set once, from null only. False when the version is unknown or already approved. */
  setFirstWrite(workspaceId: string, name: string, version: number, approvalId: string): Promise<boolean>;
}

export const LEARNED_TOOL_PREFIX = 'learned__';
export const gatewayName = (name: string) => `${LEARNED_TOOL_PREFIX}${name}`;

export class LearnedToolRegistryError extends Error {
  constructor(readonly code: 'NOT_ADMITTED' | 'DIGEST_MISMATCH' | 'NO_PREVIOUS_VERSION' | 'APPROVAL_NOT_APPROVED', message: string) {
    super(message);
    this.name = 'LearnedToolRegistryError';
  }
}

export class LearnedToolRegistry {
  constructor(private readonly store: LearnedToolStore) {}

  async register(workspaceId: string, admission: Admission): Promise<LearnedToolRow> {
    if (!isAdmission(admission)) throw new LearnedToolRegistryError('NOT_ADMITTED', 'only an admission from admitLearnedTool registers');
    if (specDigest(admission.spec) !== admission.digest) throw new LearnedToolRegistryError('DIGEST_MISMATCH', 'the spec changed after admission');
    return this.store.insertVersion({
      workspaceId,
      name: admission.spec.name,
      spec: structuredClone(admission.spec),
      specSha256: admission.digest,
      riskClass: admission.spec.riskClass,
      sourceRunIds: [...admission.spec.sourceRunIds],
      heldoutCases: admission.heldOut.cases,
      heldoutPassed: admission.heldOut.passed,
    });
  }

  active(workspaceId: string): Promise<LearnedToolRow[]> {
    return this.store.active(workspaceId);
  }

  async rollback(workspaceId: string, name: string): Promise<LearnedToolRow> {
    const row = await this.store.rollback(workspaceId, name);
    if (!row) throw new LearnedToolRegistryError('NO_PREVIOUS_VERSION', `${name} has no earlier version to roll back to`);
    return row;
  }

  /** Record the owner's approval of this version's first write. The approval must be `approved` for this tool. */
  async recordFirstWrite(approvals: ApprovalStore, row: Pick<LearnedToolRow, 'workspaceId' | 'name' | 'version'>, approvalId: string): Promise<boolean> {
    const record = await approvals.get(row.workspaceId, gatewayName(row.name), approvalId);
    if (record?.status !== 'approved' || record.toolName !== gatewayName(row.name) || record.workspaceId !== row.workspaceId) {
      throw new LearnedToolRegistryError('APPROVAL_NOT_APPROVED', `approval ${approvalId} is not an approved request for ${gatewayName(row.name)}`);
    }
    return this.store.setFirstWrite(row.workspaceId, row.name, row.version, approvalId);
  }
}

export class InMemoryLearnedToolStore implements LearnedToolStore {
  readonly rows: LearnedToolRow[] = [];

  async insertVersion(row: NewLearnedTool): Promise<LearnedToolRow> {
    const mine = this.rows.filter((r) => r.workspaceId === row.workspaceId && r.name === row.name);
    for (const r of mine) if (r.status === 'active') r.status = 'retired';
    const created: LearnedToolRow = { ...structuredClone(row), version: mine.length + 1, status: 'active', firstWriteApprovalId: null };
    this.rows.push(created);
    return structuredClone(created);
  }

  async active(workspaceId: string): Promise<LearnedToolRow[]> {
    return this.rows.filter((r) => r.workspaceId === workspaceId && r.status === 'active').slice(0, 50).map((r) => structuredClone(r));
  }

  async rollback(workspaceId: string, name: string): Promise<LearnedToolRow | undefined> {
    const mine = this.rows.filter((r) => r.workspaceId === workspaceId && r.name === name);
    const current = mine.find((r) => r.status === 'active');
    if (!current) return undefined;
    const previous = mine.filter((r) => r.version < current.version && r.status === 'retired').sort((a, b) => b.version - a.version)[0];
    if (!previous) return undefined;
    current.status = 'rolled_back';
    previous.status = 'active';
    return structuredClone(previous);
  }

  async setFirstWrite(workspaceId: string, name: string, version: number, approvalId: string): Promise<boolean> {
    const row = this.rows.find((r) => r.workspaceId === workspaceId && r.name === name && r.version === version);
    if (!row || row.firstWriteApprovalId !== null) return false;
    row.firstWriteApprovalId = approvalId;
    return true;
  }
}
