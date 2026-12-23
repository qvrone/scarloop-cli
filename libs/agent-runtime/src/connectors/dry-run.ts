import { createHash } from 'node:crypto';
import type { ZodType } from 'zod';
import type { McpCallResult } from './mcp-session.js';
import { resultObject, type ConnectorReader } from './contract.js';
import type { RunContext } from '../types.js';

/**
 * The exemption list is EMPTY. Every terminal write now declares a dry run, so no write is exempt. The list and its
 * expiry guard are kept: a name added here is refused by `expiredGrandfathers` on and after the expiry, so an
 * exemption cannot outlive the date.
 */
export const DRY_RUN_GRANDFATHER_EXPIRES_AT = Date.parse('2026-11-15T00:00:00Z');
export const DRY_RUN_GRANDFATHERED: readonly { connectorId: string; toolName: string }[] = [];

const grandfatherKey = (connectorId: string, toolName: string) => `${connectorId}/${toolName}`;

/** True while the name is listed and the clock is before the expiry. */
export function isGrandfathered(connectorId: string, toolName: string, nowMs: number): boolean {
  if (nowMs >= DRY_RUN_GRANDFATHER_EXPIRES_AT) return false;
  return DRY_RUN_GRANDFATHERED.some((g) => grandfatherKey(g.connectorId, g.toolName) === grandfatherKey(connectorId, toolName));
}

/** On or after the expiry, every name still listed (the suite goes red while any remain). */
export function expiredGrandfathers(nowMs: number): string[] {
  if (nowMs < DRY_RUN_GRANDFATHER_EXPIRES_AT) return [];
  return DRY_RUN_GRANDFATHERED.map((g) => grandfatherKey(g.connectorId, g.toolName));
}

/**
 * A one-step dry run before an irreversible or money-moving connector write.
 *
 * Two calls to the same tool. `dry_run: 'plan'` reads the real target through the
 * contract's own read tool, predicts the state the write would leave, and stores
 * that plan durably; the write is NOT sent. `dry_run: <plan id>` consumes the plan
 * (single use, same tool, same arguments, not expired), re-reads the real target,
 * and sends the write only if the real state and the predicted state are the ones
 * the plan recorded. The decision is deterministic: hashes of canonical JSON, no model.
 */

/** The kernel-only argument. Removed before the app is reached, like a precondition's arg. */
export const DRY_RUN_ARG = 'dry_run';
/** The value that asks for a plan rather than an execution. */
export const DRY_RUN_PLAN = 'plan';
/** A plan is usable for this long after it is made. */
export const DRY_RUN_TTL_MS = 15 * 60_000;
/** The largest predicted state a plan may store (canonical JSON bytes). */
export const DRY_RUN_PREDICTED_MAX_BYTES = 16_384;

/**
 * What a gated tool declares to be planned, when a read of the contract can see the target. `predict` is pure: the
 * same read response and arguments always give the same answer. `kind` may be left out (the default kind).
 */
export interface TargetReadDryRunSpec {
  kind?: 'targetRead';
  /** A read tool of the same contract, run with `readArgs(serverArgs)` to see the real target. */
  read: string;
  /** The read's arguments, or null when the call does not name its target (refused, nothing read). */
  readArgs: (args: Record<string, unknown>) => Record<string, unknown> | null;
  /** Parses the read response. A response this refuses is a refusal, never a blank target. */
  schema: ZodType;
  /** True when a failed read means the target does not exist (a create needs this). The state is then ABSENT (null). */
  absentWhen?: (result: McpCallResult) => boolean;
  /** The state the write would leave, or a reason it must not run. */
  predict: (args: Record<string, unknown>, current: unknown) => { ok: true; predicted: Record<string, unknown> } | { ok: false; reason: string };
  /**
   * §3.6 item 1 (S2a): set when the write lands content the read returns (a draft sent by its id, a document
   * published by its id), with why. The plan's state hash then stands for that referenced content and its revision,
   * and the `freeze` digest includes it (`commit-view.ts`); without a plan that held, no digest is made. Unset: the
   * read only checks the target, and the digest is of the arguments' content alone.
   */
  referencesContent?: string;
}

/**
 * A dry run that reads nothing, for a write whose target no read of today's contract can see (a create that names no
 * existing object). The plan predicts from the arguments alone; the execute must carry the same arguments
 * (`argsHash`), within the TTL, once. It compares no target state, so a plan of this kind is never evidence that the
 * target was read.
 */
export interface NoTargetReadDryRunSpec {
  kind: 'noTargetRead';
  /** Why no read can see the target: written in the contract, shown with the plan. */
  reason: string;
  /**
   * The state the write would leave, from the arguments only, or a reason it must not run. `current` is always null
   * (nothing was read); the signature is the target-read one so both kinds type the same way under every compiler setting.
   */
  predict: (args: Record<string, unknown>, current: unknown) => { ok: true; predicted: Record<string, unknown> } | { ok: false; reason: string };
}

/** What a gated tool declares to be planned. */
export type DryRunSpec = TargetReadDryRunSpec | NoTargetReadDryRunSpec;

/** True for a dry run that reads nothing. */
export function isNoTargetRead(spec: DryRunSpec): spec is NoTargetReadDryRunSpec {
  return spec.kind === 'noTargetRead';
}

/** Canonical JSON: object keys sorted at every depth, so equal values serialise equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(',')}}`;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Vendor "not found" wording on a failed read. Unverified against live vendors: a different wording refuses (fail closed). */
export const NOT_FOUND_TEXT = /not\s*found|does not exist|no such|404/i;
export const isNotFound = (result: McpCallResult): boolean => NOT_FOUND_TEXT.test(result.text);

/** Hash of the arguments the app will be sent. The kernel-only arguments are not part of it. */
export function argsHash(serverArgs: Record<string, unknown>): string {
  return sha256(canonicalJson(serverArgs));
}

/** Hash of the real target as the read showed it (the parsed response, not raw text). */
export function stateHash(current: unknown): string {
  return sha256(canonicalJson(current));
}

/** Hash of the predicted state a plan recorded. */
export function planHash(predicted: Record<string, unknown>): string {
  return sha256(canonicalJson(predicted));
}

/**
 * A gated tool is one whose write cannot be taken back (`terminal`), whose risk is a money-moving class (`high_risk`,
 * `escalate`), or whose declared `effect` is anything but `stage`: every non-stage write is planned first.
 * `riskClass` and `reversibility` are the effective ones (after the vendor's destructive hint); `effect` is the
 * contract's.
 */
export function isGatedTool(effective: { riskClass: string; reversibility: string; effect?: string }): boolean {
  if (effective.riskClass === 'read') return false;
  if (effective.effect !== undefined && effective.effect !== 'stage') return true;
  return effective.reversibility === 'terminal' || effective.riskClass === 'high_risk' || effective.riskClass === 'escalate';
}

/** A stored plan, as the store returns it. */
export interface DryRunRecord {
  id: string;
  connectorId: string;
  toolName: string;
  argsHash: string;
  stateHash: string;
  planHash: string;
  predicted: Record<string, unknown>;
  expiresAt: number;
}

/**
 * Durable plans. Every method is workspace-scoped by `ctx` (RLS in Postgres). `consume`
 * is a compare-and-set: it returns the row only when it is unused, unexpired, and matches
 * the connector, tool and arguments exactly, and it marks the row used in the same step.
 */
export interface DryRunStore {
  create(ctx: RunContext, record: Omit<DryRunRecord, 'id' | 'expiresAt'> & { ttlMs: number; nowMs: number }): Promise<{ id: string; expiresAt: number }>;
  consume(ctx: RunContext, id: string, expect: { connectorId: string; toolName: string; argsHash: string }, nowMs: number): Promise<DryRunRecord | null>;
  /**
   * The same match as `consume` (unused, unexpired, same connector, tool and arguments) as a read only: it NEVER
   * marks the plan used, so the execute call that follows can still consume it. Optional: a store without it gives no
   * `target_read` (fails closed).
   */
  peek?(ctx: RunContext, id: string, expect: { connectorId: string; toolName: string; argsHash: string }, nowMs: number): Promise<DryRunRecord | null>;
}

/**
 * Read the real target through the contract's read. A failed read is a refusal, unless the spec says the
 * failure means the target is absent: then the state is null (ABSENT), which predict may accept for a create.
 */
async function readCurrent(
  spec: TargetReadDryRunSpec,
  readArgs: Record<string, unknown>,
  read: ConnectorReader,
): Promise<{ ok: true; current: unknown } | { ok: false; reason: string }> {
  try {
    const result: McpCallResult = await read(spec.read, readArgs);
    if (result.isError) {
      if (spec.absentWhen?.(result)) return { ok: true, current: null };
      return { ok: false, reason: 'the target could not be read' };
    }
    const parsed = spec.schema.safeParse(resultObject(result));
    if (!parsed.success) return { ok: false, reason: 'the target was read in a shape its schema refuses' };
    return { ok: true, current: parsed.data };
  } catch {
    return { ok: false, reason: 'the target could not be read' };
  }
}

export type PlanOutcome =
  | { status: 'planned'; id: string; expiresAt: number; predicted: Record<string, unknown> }
  | { status: 'refused'; reason: string };

/**
 * Plan a write: read the real target, predict, store. The write is never sent here.
 * Every failure to read, parse or predict is a refusal, and no row is stored for it.
 */
export async function planDryRun(input: {
  ctx: RunContext;
  spec: DryRunSpec;
  connectorId: string;
  toolName: string;
  serverArgs: Record<string, unknown>;
  read: ConnectorReader;
  store: DryRunStore;
  nowMs: number;
}): Promise<PlanOutcome> {
  const refused = (reason: string): PlanOutcome => ({ status: 'refused', reason });
  const spec = input.spec;
  let current: unknown = null;
  let decided: ReturnType<TargetReadDryRunSpec['predict']>;
  if (isNoTargetRead(spec)) {
    // Nothing is read; the prediction is from the arguments alone, and the state hash is that of "not read".
    decided = spec.predict(input.serverArgs, null);
  } else {
    const readArgs = spec.readArgs(input.serverArgs);
    if (readArgs === null) return refused('the target is not named, so it cannot be read');
    const found = await readCurrent(spec, readArgs, input.read);
    if ('reason' in found) return refused(found.reason);
    current = found.current;
    decided = spec.predict(input.serverArgs, current);
  }
  if ('reason' in decided) return refused(decided.reason);
  const predicted = decided.predicted;
  if (Buffer.byteLength(canonicalJson(predicted), 'utf8') > DRY_RUN_PREDICTED_MAX_BYTES) return refused('the predicted state is too large to plan');
  const made = await input.store.create(input.ctx, {
    connectorId: input.connectorId,
    toolName: input.toolName,
    argsHash: argsHash(input.serverArgs),
    stateHash: stateHash(current),
    planHash: planHash(predicted),
    predicted,
    ttlMs: DRY_RUN_TTL_MS,
    nowMs: input.nowMs,
  });
  return { status: 'planned', id: made.id, expiresAt: made.expiresAt, predicted };
}

export type ExecuteOutcome = { status: 'ok' } | { status: 'refused'; reason: string };

/**
 * Check an execute call against its plan. Consumes the plan first (one plan, one attempt),
 * then re-reads the real target and compares both hashes. `ok` means the write may be sent.
 */
export async function executeDryRun(input: {
  ctx: RunContext;
  spec: DryRunSpec;
  connectorId: string;
  toolName: string;
  serverArgs: Record<string, unknown>;
  planId: string;
  read: ConnectorReader;
  store: DryRunStore;
  nowMs: number;
}): Promise<ExecuteOutcome> {
  const refused = (reason: string): ExecuteOutcome => ({ status: 'refused', reason });
  const plan = await input.store.consume(
    input.ctx,
    input.planId,
    { connectorId: input.connectorId, toolName: input.toolName, argsHash: argsHash(input.serverArgs) },
    input.nowMs,
  );
  if (plan === null) return refused('there is no matching plan: it is missing, already used, expired, or made for other arguments. Plan again.');
  const spec = input.spec;
  if (isNoTargetRead(spec)) {
    // The consume above already held the arguments, the TTL and single use; there is no target state to compare.
    const again = spec.predict(input.serverArgs, null);
    if ('reason' in again) return refused(again.reason);
    if (planHash(again.predicted) !== plan.planHash) return refused('the predicted state no longer matches the plan. Plan again.');
    return { status: 'ok' };
  }
  const readArgs = spec.readArgs(input.serverArgs);
  if (readArgs === null) return refused('the target is not named, so it cannot be read');
  const found = await readCurrent(spec, readArgs, input.read);
  if ('reason' in found) return refused(found.reason);
  const current = found.current;
  const decided = spec.predict(input.serverArgs, current);
  if ('reason' in decided) return refused(decided.reason);
  if (stateHash(current) !== plan.stateHash) return refused('the real state changed since the plan. Plan again.');
  if (planHash(decided.predicted) !== plan.planHash) return refused('the predicted state no longer matches the plan. Plan again.');
  return { status: 'ok' };
}

/** An in-process store with the same single-use rule as the database: test kit and specs only. */
export class InMemoryDryRunStore implements DryRunStore {
  private readonly rows = new Map<string, DryRunRecord & { consumed: boolean }>();
  private next = 0;

  async create(_ctx: RunContext, record: Omit<DryRunRecord, 'id' | 'expiresAt'> & { ttlMs: number; nowMs: number }): Promise<{ id: string; expiresAt: number }> {
    this.next += 1;
    const id = `plan-${this.next}`;
    const expiresAt = record.nowMs + record.ttlMs;
    const { ttlMs: _ttl, nowMs: _now, ...rest } = record;
    this.rows.set(id, { ...rest, id, expiresAt, consumed: false });
    return { id, expiresAt };
  }

  async consume(_ctx: RunContext, id: string, expect: { connectorId: string; toolName: string; argsHash: string }, nowMs: number): Promise<DryRunRecord | null> {
    const row = this.rows.get(id);
    if (!row || row.consumed || row.expiresAt <= nowMs) return null;
    if (row.connectorId !== expect.connectorId || row.toolName !== expect.toolName || row.argsHash !== expect.argsHash) return null;
    row.consumed = true;
    const { consumed: _consumed, ...record } = row;
    return record;
  }

  async peek(_ctx: RunContext, id: string, expect: { connectorId: string; toolName: string; argsHash: string }, nowMs: number): Promise<DryRunRecord | null> {
    const row = this.rows.get(id);
    if (!row || row.consumed || row.expiresAt <= nowMs) return null;
    if (row.connectorId !== expect.connectorId || row.toolName !== expect.toolName || row.argsHash !== expect.argsHash) return null;
    const { consumed: _consumed, ...record } = row;
    return { ...record, predicted: { ...record.predicted } };
  }
}
