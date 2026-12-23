import type { ToolInvocationResult } from './gateway.js';
import type { AuditRecord } from './types.js';
import { readIntentHistoryFrom, type AuditClaimResult, type HistoryRow, type IntentClaim, type IntentHistory, type IntentQuery } from './audit-intent-history.js';
import type { SettleRow } from './types.js';
import {
  ApprovalConflictError,
  LEGACY_UNBOUND_TEST_GRANT,
  canonicalBindingForm,
  digestsEqual,
  isLegacyUnboundTestGrant,
  type BoundApprovalRequest,
  type ConsumeApprovalInput,
  type InvocationBinding,
  type ResolveAuthority,
} from './invocation-approval.js';

// The binding contract travels with the store contract (and so the package barrel).
export * from './invocation-approval.js';
export * from './audit-intent-history.js';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface ApprovalRecord {
  workspaceId: string;
  toolName: string;
  approvalId: string;
  /**
   * The decision.
   *
   * This did not exist before, and its absence was the real defect: a record
   * merely EXISTING counted as approval, so a durable store would have
   * persisted rows that silently authorised the actions they were meant to
   * hold. The gateway now requires `approved`.
   */
  status: ApprovalStatus;
  subjectId?: string | null;
  /** EXPOSED arguments only (sensitive values are placeholders): what a person is shown, never what is executed from blindly. */
  args?: Record<string, unknown>;
  /** `args` hide actual values, so they can never be executed from (see `BoundApprovalRequest.argsRedacted`). */
  argsRedacted?: boolean;
  requestedBy?: string | null;
  resolvedBy?: string | null;
  decisionNote?: string | null;
  requestedAt?: string;
  /**
   * The exact invocation this approval authorises (BUB-03) and its keyed
   * digest. ABSENT on records written before binding existed: such a record
   * authorises nothing (`unbound_legacy`), whatever its status says.
   */
  binding?: InvocationBinding;
  bindingDigest?: string;
  /** After this instant the request can be neither decided nor used. */
  expiresAt?: string | null;
  /** Set once, atomically, at the gateway's single consumption point. */
  consumedAt?: string | null;
  consumedBy?: string | null;
  /** Only `InMemoryApprovalStore.register()` sets this; see `LEGACY_UNBOUND_TEST_GRANT`. */
  readonly [LEGACY_UNBOUND_TEST_GRANT]?: true;
}

export interface CreateApprovalInput {
  workspaceId: string;
  toolName: string;
  approvalId: string;
  subjectId?: string | null;
  args?: Record<string, unknown>;
  requestedBy?: string | null;
}

export interface ResolveApprovalInput {
  workspaceId: string;
  approvalId: string;
  status: Exclude<ApprovalStatus, 'pending'>;
  resolvedBy?: string | null;
  decisionNote?: string | null;
  /**
   * Who is deciding, established by the server. When present the STORE refuses
   * (in the same statement that decides the winner) a decider the request is
   * not for, and approving a request that predates binding.
   */
  authority?: ResolveAuthority;
}

export interface ApprovalStore {
  get(workspaceId: string, toolName: string, approvalId: string): Promise<ApprovalRecord | undefined>;
  /** Record a PENDING request with no binding (pre-BUB-03 shape). It can never authorise anything. */
  create?(input: CreateApprovalInput): Promise<ApprovalRecord>;
  /**
   * Approve or reject, exactly once.
   *
   * Returns the resolved record, or undefined when this caller did not win —
   * because the approval does not exist, belongs to another workspace, was
   * already resolved, has expired, or `authority` does not cover it. The
   * winner is decided by the database, not here.
   */
  resolve?(input: ResolveApprovalInput): Promise<ApprovalRecord | undefined>;
  /**
   * Record the pending request for exactly this binding, OUT OF BAND (it must
   * survive the throw that stops the call). Idempotent for the same binding;
   * an id already naming a different invocation throws `ApprovalConflictError`
   * and changes nothing.
   */
  request?(input: BoundApprovalRequest): Promise<ApprovalRecord>;
  /**
   * Spend an approval: approved, not yet spent, not expired, decided by the
   * person it is for, spent BY that person (`consumedBy` equals the bound
   * actor; null when none is bound), and bound to exactly this digest ---
   * checked and set in one atomic step, so exactly one concurrent caller gets
   * the record. Every other caller gets undefined and must not act.
   */
  consume?(input: ConsumeApprovalInput): Promise<ApprovalRecord | undefined>;
}

/** Whether `authority` may make this decision on this record (the rule both stores enforce). */
export function mayDecideApproval(
  record: Pick<ApprovalRecord, 'binding'>,
  decision: Exclude<ApprovalStatus, 'pending'>,
  authority: ResolveAuthority,
): boolean {
  if (!record.binding) return decision === 'rejected' && authority.mayResolveUnowned;
  if (record.binding.actorUserId !== null) return record.binding.actorUserId === authority.resolverUserId;
  return authority.mayResolveUnowned;
}

function sameArgs(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  try {
    return canonicalBindingForm(a ?? {}) === canonicalBindingForm(b ?? {});
  } catch {
    return false;
  }
}

/**
 * NOT durable. Kept for unit tests and as a fast path only.
 *
 * Everything in it dies with the process, which is the whole reason
 * PostgresApprovalStore exists: a pending approval that vanishes on redeploy
 * either loses a human decision or blocks approved work, and neither failure
 * announces itself.
 */
export class InMemoryApprovalStore implements ApprovalStore {
  private readonly approvals = new Map<string, ApprovalRecord>();

  /**
   * `now` is injectable so expiry is testable without waiting. `access`, when
   * given, mirrors what the durable consume checks in SQL: whether a person is
   * STILL a member (and, for unowned approvals, still an owner/admin) at the
   * moment of spending --- not only when they decided.
   */
  constructor(private readonly options: {
    now?: () => number;
    access?: { isMember(workspaceId: string, userId: string): boolean; isAdmin(workspaceId: string, userId: string): boolean };
  } = {}) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private byId(workspaceId: string, approvalId: string): [string, ApprovalRecord] | undefined {
    for (const entry of this.approvals) {
      if (entry[1].workspaceId === workspaceId && entry[1].approvalId === approvalId) return entry;
    }
    return undefined;
  }

  private expired(record: ApprovalRecord): boolean {
    if (!record.expiresAt) return true;
    const at = Date.parse(record.expiresAt);
    return !Number.isFinite(at) || at <= this.now();
  }

  /**
   * LEGACY TEST FIXTURE, pre-BUB-03: an unbound grant, `approved` unless told
   * otherwise, that the gateway honours for any arguments and any number of
   * calls --- exactly the old status-only semantics, kept so older specs that
   * seed an approval by id keep passing. It carries `LEGACY_UNBOUND_TEST_GRANT`,
   * an in-process symbol no durable store can produce, so this shortcut cannot
   * reach the live factory. New tests use `request` + `resolve`.
   */
  register(record: Omit<ApprovalRecord, 'status'> & { status?: ApprovalStatus }): void {
    this.approvals.set(
      `${record.workspaceId}:${record.toolName}:${record.approvalId}`,
      { ...record, status: record.status ?? 'approved', [LEGACY_UNBOUND_TEST_GRANT]: true },
    );
  }

  async create(input: CreateApprovalInput): Promise<ApprovalRecord> {
    const existing = this.byId(input.workspaceId, input.approvalId);
    if (existing) {
      // The same request again returns the record unchanged; the same id for
      // anything else is refused. Never re-pointed.
      const record = existing[1];
      if (record.toolName === input.toolName && sameArgs(record.args, input.args)) return record;
      throw new ApprovalConflictError(input.approvalId);
    }
    const record: ApprovalRecord = { ...input, status: 'pending', requestedAt: new Date(this.now()).toISOString() };
    this.approvals.set(`${input.workspaceId}:${input.toolName}:${input.approvalId}`, record);
    return record;
  }

  async request(input: BoundApprovalRequest): Promise<ApprovalRecord> {
    const existing = this.byId(input.workspaceId, input.approvalId);
    if (existing) {
      const record = existing[1];
      if (record.toolName === input.toolName && digestsEqual(record.bindingDigest, input.bindingDigest)) return record;
      throw new ApprovalConflictError(input.approvalId);
    }
    const now = this.now();
    const record: ApprovalRecord = {
      workspaceId: input.workspaceId,
      toolName: input.toolName,
      approvalId: input.approvalId,
      status: 'pending',
      subjectId: input.subjectId ?? null,
      args: input.args,
      argsRedacted: input.argsRedacted,
      requestedBy: input.requestedBy ?? null,
      requestedAt: new Date(now).toISOString(),
      binding: input.binding,
      bindingDigest: input.bindingDigest,
      expiresAt: new Date(now + input.ttlMs).toISOString(),
      consumedAt: null,
      consumedBy: null,
    };
    this.approvals.set(`${input.workspaceId}:${input.toolName}:${input.approvalId}`, record);
    return record;
  }

  async resolve(input: ResolveApprovalInput): Promise<ApprovalRecord | undefined> {
    const found = this.byId(input.workspaceId, input.approvalId);
    if (!found) return undefined;
    const [key, record] = found;
    if (record.status !== 'pending') return undefined;
    if (record.binding && this.expired(record)) return undefined;
    if (input.authority && !mayDecideApproval(record, input.status, input.authority)) return undefined;
    const next: ApprovalRecord = {
      ...record,
      status: input.status,
      // With authority, the decider IS the authority --- not a caller's claim.
      resolvedBy: input.authority ? input.authority.resolverUserId : (input.resolvedBy ?? null),
      decisionNote: input.decisionNote ?? null,
    };
    this.approvals.set(key, next);
    return next;
  }

  /** No await between the checks and the write: two callers in one process cannot both win. */
  async consume(input: ConsumeApprovalInput): Promise<ApprovalRecord | undefined> {
    const found = this.byId(input.workspaceId, input.approvalId);
    if (!found) return undefined;
    const [key, record] = found;
    if (isLegacyUnboundTestGrant(record) || !record.binding) return undefined;
    if (!digestsEqual(record.bindingDigest, input.bindingDigest)) return undefined;
    if (record.status !== 'approved' || record.consumedAt || this.expired(record)) return undefined;
    if (record.binding.actorUserId !== null && record.resolvedBy !== record.binding.actorUserId) return undefined;
    // The spender is the person it was for (or nobody, when none is bound).
    if ((input.consumedBy ?? null) !== record.binding.actorUserId) return undefined;
    const access = this.options.access;
    if (access) {
      const actor = record.binding.actorUserId;
      if (actor !== null ? !access.isMember(record.workspaceId, actor)
        : !record.resolvedBy || !access.isAdmin(record.workspaceId, record.resolvedBy)) return undefined;
    }
    const next: ApprovalRecord = {
      ...record,
      consumedAt: new Date(this.now()).toISOString(),
      consumedBy: input.consumedBy ?? null,
    };
    this.approvals.set(key, next);
    return next;
  }

  async get(workspaceId: string, toolName: string, approvalId: string): Promise<ApprovalRecord | undefined> {
    return this.approvals.get(`${workspaceId}:${toolName}:${approvalId}`);
  }

  /** One approval by id, whatever its tool. */
  async find(workspaceId: string, approvalId: string): Promise<ApprovalRecord | undefined> {
    return this.byId(workspaceId, approvalId)?.[1];
  }
}

export interface IdempotencyStore {
  get(key: string): Promise<ToolInvocationResult | undefined>;
  set(key: string, value: ToolInvocationResult): Promise<void>;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly values = new Map<string, ToolInvocationResult>();

  async get(key: string): Promise<ToolInvocationResult | undefined> {
    return this.values.get(key);
  }

  async set(key: string, value: ToolInvocationResult): Promise<void> {
    this.values.set(key, value);
  }
}

export interface AuditSink {
  /** The call's outcome, written after it. A failure here is reported, not thrown (`onAuditError`). */
  record(entry: AuditRecord): Promise<void>;
  /**
   * The write-ahead record of an action (outcome `started`), written before it
   * runs. Must resolve only once the entry is durable and reject otherwise: the
   * gateway refuses the action on a rejection, so a sink that swallows its own
   * failure here would let an action run unrecorded.
   *
   * Optional in the type so a `{ record }` sink stays valid, but the gateway
   * refuses every action through a sink without it.
   */
  recordStarted?(entry: AuditRecord): Promise<void>;
  /**
   * 3 Phase 2: the write-ahead record, claimed. Inside the sink's own serialisation (the per-workspace advisory lock
   * for Postgres), re-read the call's intent history, and only if the newest matched `seq` is still `claim.expectSeq`
   * append the optional `claim.settle` row and then the `started` row (`claimed`); otherwise append nothing
   * (`changed`). Same durability as `recordStarted`: resolves only once the rows are durable and rejects otherwise.
   *
   * Optional in the type, like `recordStarted`. A wrapper that forwards `recordStarted` forwards this too; the
   * gateway (S2) refuses an in-scope write through a sink without it.
   */
  claimStarted?(entry: AuditRecord, claim: IntentClaim): Promise<AuditClaimResult>;
  /**
   * 3 Phase 1: the `doubt` and `done` reads and the fingerprint, outside any lock (database only, no network read).
   * Rejects when the history cannot be read; the gateway then refuses the write (unreadable history refuses). A
   * wrapper that forwards `claimStarted` forwards this too; the gateway refuses an in-scope write through a sink
   * without either.
   */
  readIntentHistory?(workspaceId: string, query: IntentQuery): Promise<IntentHistory>;
}

/**
 * The `settled` row for an in-doubt earlier attempt: the old call's tool name and intent key on the row's own
 * columns, so it matches every later claim and moves its fingerprint, and a copy of the old call in `policy.settle`.
 * No `callId` and no `idempotencyKey` of its own: it is not a call. One builder for every sink (Postgres re-exports
 * it).
 */
export function settledRowFor(started: AuditRecord, settle: SettleRow): AuditRecord {
  return {
    toolName: settle.oldToolName, args: {}, outcome: 'settled', latencyMs: 0, workspaceId: started.workspaceId,
    riskClass: started.riskClass, intentKey: settle.oldIntentKey, ...(started.authority ? { authority: started.authority } : {}),
    policy: { decision: 'not_checked', settle },
  };
}

export class InMemoryAuditSink implements AuditSink {
  public readonly entries: AuditRecord[] = [];
  /** Write-ahead records, kept apart so `entries` stays one outcome per call. */
  public readonly started: AuditRecord[] = [];
  /** `settled` rows, kept apart for the same reason. */
  public readonly settled: AuditRecord[] = [];
  private readonly log: HistoryRow[] = [];
  private readonly lastSeq = new Map<string, number>();

  /** @param now the clock the look-alike window reads; a spec injects its own. */
  constructor(private readonly now: () => number = Date.now) {}

  async record(entry: AuditRecord): Promise<void> {
    this.entries.push(entry);
    this.append(entry);
  }

  async recordStarted(entry: AuditRecord): Promise<void> {
    this.started.push(entry);
    this.append(entry);
  }

  /** Same semantics as `PostgresAuditSink.claimStarted`; serialised because nothing awaits between the read and the appends. */
  async claimStarted(entry: AuditRecord, claim: IntentClaim): Promise<AuditClaimResult> {
    const history = readIntentHistoryFrom(this.log, entry.workspaceId, claim, this.now());
    if (history.newestSeq !== claim.expectSeq) return { kind: 'changed' };
    if (claim.settleOnly && !claim.settle) throw new Error('a settle-only claim needs a settle row');
    this.appendClaimed(entry, claim);
    return { kind: 'claimed' };
  }

  async readIntentHistory(workspaceId: string, query: IntentQuery): Promise<IntentHistory> {
    return readIntentHistoryFrom(this.log, workspaceId, query, this.now());
  }

  /**
   * Appends what a claimed write-ahead appends (the settle row, then `started` unless settle-only) with no check: for a
   * mirror of a sink that already decided the claim (the coding-step tee).
   */
  appendClaimed(entry: AuditRecord, claim: Pick<IntentClaim, 'settle' | 'settleOnly'>): void {
    if (claim.settle) {
      const row = settledRowFor(entry, claim.settle);
      this.settled.push(row);
      this.append(row);
    }
    if (claim.settleOnly) return;
    this.started.push(entry);
    this.append(entry);
  }

  private append(entry: AuditRecord): void {
    const seq = (this.lastSeq.get(entry.workspaceId) ?? 0) + 1;
    this.lastSeq.set(entry.workspaceId, seq);
    this.log.push({
      seq, workspaceId: entry.workspaceId, outcome: entry.outcome, ...(entry.error ? { error: entry.error } : {}),
      ...(entry.intentKey ? { intentKey: entry.intentKey } : {}), toolName: entry.toolName,
      args: entry.args, ...(entry.callId ? { callId: entry.callId } : {}),
      ...(entry.policy?.settle ? { settle: { startedCallId: entry.policy.settle.startedCallId, verdict: entry.policy.settle.verdict } } : {}),
      ...(entry.policy?.sentUnderKey ? { sentUnderKey: entry.policy.sentUnderKey } : {}),
      ...(typeof entry.authority?.userId === 'string' ? { actorUserId: entry.authority.userId } : {}),
      recordedAtMs: this.now(),
    });
  }
}
