/**
 * Exact, single-use approval of ONE tool invocation (BUB-03A).
 *
 * Before this module an approval was a status on `(workspace, tool, id)`: once
 * a row said `approved`, any call to that tool in that workspace presenting the
 * id ran --- with any arguments, as anyone, in any conversation, under whatever
 * policy was current, as many times as it was presented. The person who said
 * yes to "cancel Asha's 3pm" had also said yes to every other cancellation.
 *
 * An approval now authorises exactly the invocation the person saw:
 *
 *   workspace + authenticated actor + subject + surface + conversation (session,
 *   Bubble) + turn + tool name and contract version + the canonical VALIDATED
 *   ACTUAL arguments + the workspace's current policy fingerprint
 *
 * sealed by a keyed digest, valid until it expires, spent atomically once. A
 * call that differs in any of those facts is a different action and needs its
 * own decision. Every refusal happens before credentials or the handler, so it
 * has no effect.
 *
 * SECRETS. The arguments digest is taken from the actual values BEFORE the
 * sensitive-argument contract replaces them (`sensitive-args.ts`) --- otherwise
 * changing only a typed password would still match the approval --- and it is
 * an HMAC under a server-held key, never a bare hash: a bare SHA-256 of a
 * six-digit code is reversed by trying all million codes. The key is never
 * emitted; stored records, cards, prompts and logs carry only exposed args and
 * keyed digests.
 *
 * Code review's `review/approval-binding.ts` is a separate contract (a
 * reviewer's decision on one diff); it does not certify this one, and this one
 * does not certify it.
 */
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { ApprovalRequiredError } from './errors.js';
import type { ApprovalRecord, ApprovalStatus } from './stores.js';
import type { DecisionTableRecord, DecisionTableStore } from './policy/types.js';
import type { ReversibilityClass, RiskClass, RunContext, RunSurface, ToolDefinition } from './types.js';
import type { DecisionRecord } from './decision/record.js';

export const INVOCATION_BINDING_VERSION = 1;

/** How long a person has to decide, and the approval to be used. */
export const DEFAULT_APPROVAL_TTL_MS = 60 * 60 * 1000;
export const MAX_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Bound when the gateway has no policy layer at all. */
export const NO_POLICY_FINGERPRINT = 'policy:none';

/** What one approval authorises. Every field is compared on use; none is optional. */
export interface InvocationBinding {
  readonly version: number;
  readonly workspaceId: string;
  /** The authenticated operator the run acts for (`RunContext.userId`); null on public/system runs. */
  readonly actorUserId: string | null;
  readonly subjectId: string | null;
  readonly surface: RunSurface | null;
  readonly sessionId: string | null;
  /** The Bubble (`RunContext.agentId`). */
  readonly agentId: string | null;
  /** The run's turn identity (`RunContext.idempotencyKey`), so a later turn asking for the same thing is a new decision. */
  readonly turnKey: string | null;
  readonly toolName: string;
  readonly toolVersion: string;
  /** HMAC of the canonical validated ACTUAL arguments (pre-redaction). */
  readonly argsDigest: string;
  readonly policyFingerprint: string;
}

export const BINDING_FIELDS = [
  'version', 'workspaceId', 'actorUserId', 'subjectId', 'surface', 'sessionId', 'agentId',
  'turnKey', 'toolName', 'toolVersion', 'argsDigest', 'policyFingerprint',
] as const;
export type BindingField = (typeof BINDING_FIELDS)[number];

/** The server-held HMAC key. At least 32 bytes; never logged, stored or sent to a model. */
export type ApprovalBindingKey = Uint8Array;

export type PolicyFingerprintSource = (workspaceId: string) => Promise<string>;

/** A request for a person's decision on exactly this invocation. `args` are the EXPOSED args only. */
export interface BoundApprovalRequest {
  workspaceId: string;
  toolName: string;
  approvalId: string;
  subjectId?: string | null;
  args: Record<string, unknown>;
  requestedBy?: string | null;
  binding: InvocationBinding;
  bindingDigest: string;
  /**
   * True when `args` differ from the actual arguments (a sensitive value was
   * replaced by its placeholder). Such an approval can be spent only by the
   * call that still holds the actual values; nothing may resume it from `args`.
   */
  argsRedacted: boolean;
  /** Expiry is `now + ttlMs` on the STORE's clock (the database's, for Postgres). */
  ttlMs: number;
}

export interface ConsumeApprovalInput {
  workspaceId: string;
  approvalId: string;
  bindingDigest: string;
  /**
   * Who is spending it. Must be exactly the bound actor --- null (or omitted)
   * only for an approval no person is bound to. Anything else spends nothing.
   */
  consumedBy?: string | null;
}

/** Who may decide, freshly established by the server --- never taken from a request body or a model. */
export interface ResolveAuthority {
  resolverUserId: string;
  /** Owner or active admin: may decide approvals no operator is bound to (public/system runs). */
  mayResolveUnowned: boolean;
}

// ---------------------------------------------------------------- errors

export class ApprovalBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalBindingError';
  }
}

/**
 * An approval id already names a DIFFERENT invocation. Ids are never re-pointed:
 * the old store answered `ON CONFLICT ... SET tool_name = EXCLUDED.tool_name`,
 * which could turn an approval for one tool into an approval for another.
 */
export class ApprovalConflictError extends Error {
  constructor(readonly approvalId: string) {
    super(`Approval ${approvalId} already exists for a different invocation; an approval id is never reused.`);
    this.name = 'ApprovalConflictError';
  }
}

export type ApprovalRefusalReason =
  | 'awaiting_decision'
  | 'declined'
  | 'expired'
  | 'already_used'
  | 'not_found'
  | 'binding_mismatch'
  | 'unbound_legacy'
  | 'resolver_not_actor'
  | 'conflicting_id'
  | 'binding_unavailable'
  | 'store_cannot_bind'
  | 'policy_changed'
  | 'not_spendable';

const REFUSAL_TEXT: Record<ApprovalRefusalReason, string> = {
  policy_changed: 'the workspace policy changed after this approval was given; ask again',
  not_spendable: 'the approval is no longer valid (already used, expired, or its owner no longer has access)',
  awaiting_decision: 'waiting for a decision',
  declined: 'the request was declined',
  expired: 'the approval has expired; ask again',
  already_used: 'the approval has already been used',
  not_found: 'no approval with this id exists for this action',
  binding_mismatch: 'the approval was given for a different action',
  unbound_legacy: 'this approval predates exact binding and cannot authorise anything; ask again',
  resolver_not_actor: 'the approval was not decided by the person it was requested for',
  conflicting_id: 'the approval id belongs to a different action',
  binding_unavailable: 'the action could not be bound to an approval',
  store_cannot_bind: 'no approval store that can bind and spend approvals is configured',
};

/** What a chat card needs to show a decision. Carries exposed arguments only. */
export interface PendingApprovalCard {
  approvalId: string;
  status: ApprovalStatus;
  toolName: string;
  toolVersion: string | null;
  riskClass: RiskClass;
  reversibility: ReversibilityClass;
  args: Record<string, unknown>;
  /** The shown args hide actual values; approving cannot resume it from here (see `BoundApprovalRequest.argsRedacted`). */
  argsRedacted: boolean;
  /** The tool's approval-card lines (`ToolDefinition.approvalDetails`), bounded and scrubbed. Absent when the tool defines none. */
  details?: string[];
  actorUserId: string | null;
  sessionId: string | null;
  agentId: string | null;
  requestedAt: string | null;
  expiresAt: string | null;
  /** Why this call asks --- its decision record, attached by the gateway at refusal time. */
  decision?: DecisionRecord;
}

/** At most this many approval-card lines per card (`boundApprovalDetails`). */
export const APPROVAL_DETAIL_MAX_LINES = 5;
/** Each approval-card line is cut to this many characters, ending in an ellipsis. */
export const APPROVAL_DETAIL_MAX_CHARS = 200;
/** The one line a card carries when the tool's details hook throws or returns something that is not a list of text. */
export const APPROVAL_DETAILS_UNREADABLE = 'Details could not be read for this change; the approval is still required.';

/**
 * Bound and scrub the lines a tool's approval hook returned. Scrubbing runs BEFORE the cut, so a secret is
 * replaced whole and never split into a fragment that slips past the scrubber. Non-text and empty lines are
 * dropped; newlines become spaces so one line stays one line; anything past the line limit is not shown.
 * Throws for a value that is not a list, so the caller can fall back to APPROVAL_DETAILS_UNREADABLE.
 */
export function boundApprovalDetails(lines: unknown, scrub: (text: string) => string): string[] {
  if (!Array.isArray(lines)) throw new TypeError('approval details must be a list of text lines');
  const out: string[] = [];
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    const clean = scrub(line).replace(/\s*\n\s*/g, ' ').trim();
    if (!clean) continue;
    out.push(clean.length > APPROVAL_DETAIL_MAX_CHARS ? `${clean.slice(0, APPROVAL_DETAIL_MAX_CHARS - 1)}…` : clean);
    if (out.length === APPROVAL_DETAIL_MAX_LINES) break;
  }
  return out;
}

/**
 * An approval-gated call that did not run. Still an `ApprovalRequiredError`
 * (every existing `instanceof` check holds), plus WHY and, where one exists,
 * the card for the decision it is waiting on.
 */
export class InvocationApprovalRequiredError extends ApprovalRequiredError {
  readonly reason: ApprovalRefusalReason;
  readonly approval?: PendingApprovalCard;
  readonly mismatched: readonly string[];

  constructor(input: {
    toolName: string;
    workspaceId: string;
    reason: ApprovalRefusalReason;
    approvalId?: string;
    approval?: PendingApprovalCard;
    mismatched?: readonly string[];
  }) {
    super(input.toolName, input.workspaceId, input.approvalId);
    this.reason = input.reason;
    if (input.approval) this.approval = input.approval;
    this.mismatched = [...(input.mismatched ?? [])];
    if (input.reason !== 'awaiting_decision') this.message = `${this.message}: ${REFUSAL_TEXT[input.reason]}`;
  }

  /** The same refusal with a scrubbed message, stack and card: how the gateway rethrows without losing the structure. */
  static rebuild(
    original: InvocationApprovalRequiredError,
    scrub: { message: string; stack: string | undefined; card: (card: PendingApprovalCard) => PendingApprovalCard },
  ): InvocationApprovalRequiredError {
    const rebuilt = Object.create(InvocationApprovalRequiredError.prototype) as InvocationApprovalRequiredError;
    Object.defineProperty(rebuilt, 'message', { value: scrub.message, enumerable: false, configurable: true, writable: true });
    Object.assign(rebuilt, {
      name: original.name,
      stack: scrub.stack,
      reason: original.reason,
      mismatched: [...original.mismatched],
      ...(original.approval ? { approval: scrub.card(original.approval) } : {}),
    });
    return rebuilt;
  }
}

/**
 * The card an approval refusal carries, or undefined for any other error.
 *
 * For the agent loop: `Agent.invokeTool` turns a thrown error into a `failure`
 * result holding only the message, which drops the card. The integration is
 * one call here, in that catch, putting the card on the server-owned result
 * the Main response and the Bubble transcript are built from --- never
 * reconstructed from text, never taken from the model.
 */
export function approvalCardFromError(error: unknown): { card: PendingApprovalCard; reason: ApprovalRefusalReason } | undefined {
  if (!(error instanceof InvocationApprovalRequiredError) || !error.approval) return undefined;
  return { card: error.approval, reason: error.reason };
}

// ---------------------------------------------------------------- the legacy fixture seam

/**
 * Marks an `InMemoryApprovalStore.register()` record: the pre-BUB-03 test
 * fixture (approved, unbound, reusable). It exists so older specs that seed an
 * approval by id keep passing; the gateway honours it as that and nothing else.
 *
 * An in-process symbol on purpose: no database row, JSON document or request
 * can carry it, so a durable store --- and therefore the live factory --- can
 * never produce one. A durable row without a binding is `unbound_legacy` and
 * authorises nothing.
 */
export const LEGACY_UNBOUND_TEST_GRANT: unique symbol = Symbol('scarloop.approval.legacyUnboundTestGrant');

export function isLegacyUnboundTestGrant(record: ApprovalRecord | undefined): boolean {
  return Boolean(record && (record as unknown as Record<symbol, unknown>)[LEGACY_UNBOUND_TEST_GRANT] === true);
}

// ---------------------------------------------------------------- canonical form and digests

/**
 * The exact canonical form of a value, for binding. INJECTIVE: two values
 * encode the same only if they are the same value, kind included.
 *
 * Not JSON, deliberately. An earlier draft wrote a `Date` as the JSON object
 * `{"$date":"…"}`, so a real date and a plain object spelling that out
 * encoded identically (likewise bigint, NaN and undefined) --- two different
 * calls sharing one approval. Here every kind has its own tag and plain
 * objects live in their own domain, so no object can impersonate another kind:
 *
 *   null  n          boolean  b0 | b1       undefined  u
 *   number  d<decimal>|d-0|dNaN|dInfinity|d-Infinity     bigint  i<digits>
 *   string  s<JSON string>       date  t<JSON ISO string>
 *   array   a[<item>,<item>]     plain object  o{<JSON key>:<value>,...}
 *
 * Every token is self-delimiting (strings are JSON-quoted, numbers never
 * contain `,` `]` `}`), so the grammar is prefix-free. Object keys are sorted;
 * a property whose value is `undefined` is PRESENT (`u`) and differs from an
 * absent one. Sparse arrays, arrays with extra properties, symbol keys,
 * accessors, class instances, functions, symbols, invalid dates and cycles are
 * REFUSED --- a value without one exact meaning cannot be approved exactly.
 */
export function canonicalBindingForm(value: unknown): string {
  return canonical(value, new Set<object>());
}

function canonical(value: unknown, stack: Set<object>): string {
  if (value === null) return 'n';
  switch (typeof value) {
    case 'string':
      return `s${JSON.stringify(value)}`;
    case 'boolean':
      return value ? 'b1' : 'b0';
    case 'number':
      // `String(-0)` is "0"; the sign is kept rather than folded.
      return Object.is(value, -0) ? 'd-0' : `d${String(value)}`;
    case 'bigint':
      return `i${value.toString()}`;
    case 'undefined':
      return 'u';
    case 'object':
      break;
    default:
      throw new ApprovalBindingError(`cannot bind a ${typeof value} value`);
  }
  const object = value as object;
  if (stack.has(object)) throw new ApprovalBindingError('cannot bind a circular value');
  if (object instanceof Date) {
    if (!Number.isFinite(object.getTime())) throw new ApprovalBindingError('cannot bind an invalid date');
    return `t${JSON.stringify(object.toISOString())}`;
  }
  if (Object.getOwnPropertySymbols(object).length > 0) {
    throw new ApprovalBindingError('cannot bind a value with symbol keys');
  }
  stack.add(object);
  try {
    if (Array.isArray(object)) {
      const keys = Object.keys(object);
      if (keys.length !== object.length) throw new ApprovalBindingError('cannot bind a sparse array or one with extra properties');
      const items: string[] = [];
      for (let i = 0; i < object.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(object, i)) throw new ApprovalBindingError('cannot bind a sparse array');
        items.push(canonical(object[i], stack));
      }
      return `a[${items.join(',')}]`;
    }
    const prototype = Object.getPrototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new ApprovalBindingError('cannot bind a non-plain object value');
    }
    const record = object as Record<string, unknown>;
    const entries: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (!descriptor || !('value' in descriptor)) throw new ApprovalBindingError('cannot bind a value with accessor properties');
      entries.push(`${JSON.stringify(key)}:${canonical(descriptor.value, stack)}`);
    }
    return `o{${entries.join(',')}}`;
  } finally {
    stack.delete(object);
  }
}

function hmacHex(key: ApprovalBindingKey, label: string, text: string): string {
  return createHmac('sha256', key).update(label).update('\u0000').update(text).digest('hex');
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Keyed digest of the validated ACTUAL arguments, taken before any redaction. */
export function invocationArgsDigest(key: ApprovalBindingKey, validatedArgs: Record<string, unknown>): string {
  return hmacHex(key, 'qvrone.approval.args.v1', canonicalBindingForm(validatedArgs));
}

export function invocationBindingDigest(key: ApprovalBindingKey, binding: InvocationBinding): string {
  return hmacHex(key, 'qvrone.approval.binding.v1', canonicalBindingForm(binding));
}

/**
 * The approval's id, derived from its binding: the same invocation asks under
 * the same id (one card, however often the model retries), and a different
 * one --- other args, turn, person, policy --- cannot land on it.
 */
export function approvalIdForBinding(bindingDigest: string): string {
  return `apr_${bindingDigest.slice(0, 32)}`;
}

export function assertApprovalBindingKey(key: ApprovalBindingKey): ApprovalBindingKey {
  if (!(key instanceof Uint8Array) || key.byteLength < 32) {
    throw new ApprovalBindingError('the approval binding key must be at least 32 bytes');
  }
  return key;
}

/** Constant-time comparison of two hex digests. */
export function digestsEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------- tool version and policy fingerprint

/** The validation schema's exact form, or null when zod cannot represent it. */
function validationSchemaForm(definition: ToolDefinition<any>): string | null {
  try {
    return canonicalBindingForm(z.toJSONSchema(definition.argsSchema as z.ZodType, { io: 'input' }));
  } catch {
    return null;
  }
}

/**
 * The tool's contract version: its declared `version`, plus a hash of what the
 * call means --- risk, reversibility, vendor, scoping, sensitive paths, the
 * schema the arguments are VALIDATED by, and the schema the model was SHOWN
 * (`parametersJsonSchema`, when it differs). A tool whose contract changes
 * after approval is a different action, whether or not anyone bumped a number.
 *
 * Recomputed on every gated call, never cached against the definition object:
 * a definition mutated after registration (its schema, risk or version)
 * must not keep the fingerprint of what it used to be.
 *
 * A validation schema zod cannot represent (dates, transforms that only exist
 * as code) cannot be fingerprinted. Such a tool gets an exact approval only if
 * it declares a governed `version`; otherwise binding fails closed, instead of
 * every unrepresentable schema sharing one "version".
 */
export function toolVersionOf(definition: ToolDefinition<any>): string {
  const validation = validationSchemaForm(definition);
  if (validation === null && !definition.version) {
    throw new ApprovalBindingError(
      `${definition.name}: its argument schema cannot be fingerprinted; declare a contract version to make it approvable`,
    );
  }
  let shown: string | null = null;
  if (definition.parametersJsonSchema !== undefined) {
    try {
      shown = canonicalBindingForm(definition.parametersJsonSchema);
    } catch {
      throw new ApprovalBindingError(`${definition.name}: its shown parameter schema cannot be fingerprinted`);
    }
  }
  const contract = canonicalBindingForm({
    name: definition.name,
    version: definition.version ?? null,
    vendor: definition.vendor,
    riskClass: definition.riskClass,
    reversibility: definition.reversibility,
    argsScoping: definition.argsScoping ?? 'tenant',
    sensitivePaths: [...(definition.sensitiveArgs?.paths ?? [])],
    validation: validation ?? 'declared-only',
    shown,
  });
  return `${definition.version ?? 'unversioned'}#${sha256Hex(contract).slice(0, 16)}`;
}

/**
 * The workspace's policy, as a fingerprint: every active decision table's
 * name, version and content. ZEN evaluates all active tables on every call, so
 * any change to any of them makes an earlier approval stale.
 */
export function policyFingerprintOfTables(tables: readonly DecisionTableRecord[]): string {
  const entries = tables
    .map((table) => ({ name: table.name, version: table.version, jdm: sha256Hex(canonicalBindingForm(table.jdm)) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version - b.version));
  return `zen:${sha256Hex(canonicalBindingForm(entries)).slice(0, 32)}`;
}

/** Fingerprint source over the SAME decision-table store the policy engine reads. */
export function decisionTablePolicyFingerprint(store: Pick<DecisionTableStore, 'listActive'>): PolicyFingerprintSource {
  return async (workspaceId) => policyFingerprintOfTables(await store.listActive(workspaceId));
}

// ---------------------------------------------------------------- binding and judgement

export function invocationBinding(input: {
  runContext: RunContext;
  toolName: string;
  toolVersion: string;
  argsDigest: string;
  policyFingerprint: string;
}): InvocationBinding {
  const ctx = input.runContext;
  return Object.freeze({
    version: INVOCATION_BINDING_VERSION,
    workspaceId: ctx.workspaceId,
    actorUserId: ctx.userId ?? null,
    subjectId: ctx.subjectId ?? null,
    surface: ctx.surface ?? null,
    sessionId: ctx.sessionId ?? null,
    agentId: ctx.agentId ?? null,
    turnKey: ctx.idempotencyKey ?? null,
    toolName: input.toolName,
    toolVersion: input.toolVersion,
    argsDigest: input.argsDigest,
    policyFingerprint: input.policyFingerprint,
  });
}

/** Which bound facts differ. Names only --- never the values. */
export function bindingMismatches(bound: InvocationBinding, current: InvocationBinding): BindingField[] {
  return BINDING_FIELDS.filter((field) => (bound[field] ?? null) !== (current[field] ?? null));
}

export type ApprovalVerdict =
  | { kind: 'absent' }
  | { kind: 'pending' }
  | { kind: 'usable' }
  | { kind: 'spent' }
  | { kind: 'legacy_test_grant' }
  | { kind: 'refused'; reason: ApprovalRefusalReason; fields: readonly string[] };

function expired(record: ApprovalRecord, nowMs: number): boolean {
  if (!record.expiresAt) return true;
  const at = Date.parse(record.expiresAt);
  return !Number.isFinite(at) || at <= nowMs;
}

/**
 * The decision about one approval record for one invocation. Pure: the gateway
 * acts on it, and the store's atomic consume re-checks the parts that can
 * change underneath (status, consumption, expiry) on its own clock.
 */
export function judgeApproval(
  record: ApprovalRecord | undefined,
  current: InvocationBinding,
  bindingDigest: string,
  nowMs: number,
): ApprovalVerdict {
  if (!record) return { kind: 'absent' };
  if (isLegacyUnboundTestGrant(record)) {
    if (record.status === 'approved') return { kind: 'legacy_test_grant' };
    return { kind: 'refused', reason: record.status === 'rejected' ? 'declined' : 'awaiting_decision', fields: [] };
  }
  if (!record.binding || !record.bindingDigest) return { kind: 'refused', reason: 'unbound_legacy', fields: [] };
  const fields: string[] = bindingMismatches(record.binding, current);
  if (record.toolName !== current.toolName && !fields.includes('toolName')) fields.push('toolName');
  if (record.workspaceId !== current.workspaceId && !fields.includes('workspaceId')) fields.push('workspaceId');
  if (fields.length > 0 || !digestsEqual(record.bindingDigest, bindingDigest)) {
    return { kind: 'refused', reason: 'binding_mismatch', fields };
  }
  // Spent wins over expired: replaying a stored result performs nothing.
  if (record.consumedAt) return { kind: 'spent' };
  if (record.status === 'rejected') return { kind: 'refused', reason: 'declined', fields: [] };
  if (expired(record, nowMs)) return { kind: 'refused', reason: 'expired', fields: [] };
  if (record.status === 'pending') return { kind: 'pending' };
  if (record.status !== 'approved') return { kind: 'refused', reason: 'awaiting_decision', fields: [] };
  // The decision belongs to the person the action is for. A colleague's yes
  // (or a row resolved by anything that is not that person) is not it.
  if (record.binding.actorUserId !== null && record.resolvedBy !== record.binding.actorUserId) {
    return { kind: 'refused', reason: 'resolver_not_actor', fields: [] };
  }
  return { kind: 'usable' };
}

export function approvalCard(
  record: ApprovalRecord,
  tool: { riskClass: RiskClass; reversibility: ReversibilityClass },
  details?: string[],
): PendingApprovalCard {
  return {
    approvalId: record.approvalId,
    status: record.status,
    toolName: record.toolName,
    toolVersion: record.binding?.toolVersion ?? null,
    riskClass: tool.riskClass,
    reversibility: tool.reversibility,
    args: record.args ?? {},
    argsRedacted: record.argsRedacted === true,
    ...(details ? { details } : {}),
    actorUserId: record.binding?.actorUserId ?? null,
    sessionId: record.binding?.sessionId ?? null,
    agentId: record.binding?.agentId ?? null,
    requestedAt: record.requestedAt ?? null,
    expiresAt: record.expiresAt ?? null,
  };
}

/** The card for a request that could not be stored (no durable store): says what was asked, promises nothing. */
export function unstoredApprovalCard(input: {
  approvalId: string;
  binding: InvocationBinding;
  args: Record<string, unknown>;
  argsRedacted: boolean;
  tool: { riskClass: RiskClass; reversibility: ReversibilityClass };
  details?: string[];
}): PendingApprovalCard {
  return {
    approvalId: input.approvalId,
    status: 'pending',
    toolName: input.binding.toolName,
    toolVersion: input.binding.toolVersion,
    riskClass: input.tool.riskClass,
    reversibility: input.tool.reversibility,
    args: input.args,
    argsRedacted: input.argsRedacted,
    ...(input.details ? { details: input.details } : {}),
    actorUserId: input.binding.actorUserId,
    sessionId: input.binding.sessionId,
    agentId: input.binding.agentId,
    requestedAt: null,
    expiresAt: null,
  };
}
