/**
 * Raw-argument replay.
 *
 * An approval for a tool with sensitive arguments (`ToolDefinition.sensitiveArgs`)
 * stores and shows only the EXPOSED arguments: the sensitive values are
 * placeholders. Those placeholders are not what the person approved, so they
 * can never be executed from. Before this module that made such an approval
 * dead outside the conversation that asked: approving it in the panel, on the
 * phone or from an MCP approval link ran nothing (`args_not_stored`).
 *
 * The vault holds the RAW argument set for exactly one pending approval,
 * sealed server-side (the Postgres implementation encrypts it under a key
 * derived from the credentials key), so the approvals service can replay the
 * action with the real values once a person says yes.
 *
 * What keeps it narrow:
 *   - a sealed set opens only for its own workspace, approval id AND binding
 *     digest, and only until it expires;
 *   - it is discarded after any decision and after the approval is spent;
 *   - it adds no authority: the replay still goes through the gateway, which
 *     spends the approval only when the HMAC of the actual arguments matches
 *     the binding --- a sealed set that differs from what was approved is a
 *     different action and never reaches the handler;
 *   - nothing here logs, returns or throws a value.
 */

/** The largest raw argument set (UTF-8 JSON) the vault seals. Larger: not sealed, so not replayable. */
export const MAX_SEALED_ARGS_BYTES = 64 * 1024;

export interface SealArgsInput {
  workspaceId: string;
  approvalId: string;
  bindingDigest: string;
  /** The raw (pre-redaction) arguments the approval was requested with. */
  args: Record<string, unknown>;
  /** Same lifetime as the approval request. */
  ttlMs: number;
}

export interface OpenArgsInput {
  workspaceId: string;
  approvalId: string;
  bindingDigest: string;
}

export interface ApprovalArgsVault {
  /** Seal the raw arguments of one pending approval. Throws (with no value in the message) when it cannot. */
  seal(input: SealArgsInput): Promise<void>;
  /** The raw arguments, or undefined when absent, expired, sealed for another binding, or unreadable. */
  open(input: OpenArgsInput): Promise<Record<string, unknown> | undefined>;
  /** Forget the sealed arguments of one approval. Idempotent. */
  discard(input: { workspaceId: string; approvalId: string }): Promise<void>;
}

export class SealedArgsError extends Error {
  constructor(readonly kind: 'too_large' | 'not_serialisable' | 'invalid_input') {
    super(`raw arguments cannot be sealed (${kind})`);
    this.name = 'SealedArgsError';
  }
}

/** Serialise and size-check a raw argument set. Shared by every vault, so the limits are one rule. */
export function serialiseSealedArgs(input: SealArgsInput): string {
  if (!input.workspaceId || !input.approvalId || !/^[0-9a-f]{64}$/.test(input.bindingDigest)) {
    throw new SealedArgsError('invalid_input');
  }
  if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) throw new SealedArgsError('invalid_input');
  let json: string | undefined;
  try {
    json = JSON.stringify(input.args);
  } catch {
    throw new SealedArgsError('not_serialisable');
  }
  if (typeof json !== 'string' || !json.startsWith('{')) throw new SealedArgsError('not_serialisable');
  if (Buffer.byteLength(json, 'utf8') > MAX_SEALED_ARGS_BYTES) throw new SealedArgsError('too_large');
  return json;
}

/**
 * For tests and scripts. Keeps the serialised copy in process memory only;
 * enforces the same digest, expiry and discard rules as the Postgres vault.
 */
export class InMemoryApprovalArgsVault implements ApprovalArgsVault {
  private readonly rows = new Map<string, { bindingDigest: string; json: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  private static key(workspaceId: string, approvalId: string): string {
    return `${workspaceId}\u0000${approvalId}`;
  }

  async seal(input: SealArgsInput): Promise<void> {
    const json = serialiseSealedArgs(input);
    const key = InMemoryApprovalArgsVault.key(input.workspaceId, input.approvalId);
    // An approval id is never re-pointed: the first sealed set stands.
    if (this.rows.has(key)) return;
    this.rows.set(key, { bindingDigest: input.bindingDigest, json, expiresAt: this.now() + input.ttlMs });
  }

  async open(input: OpenArgsInput): Promise<Record<string, unknown> | undefined> {
    const row = this.rows.get(InMemoryApprovalArgsVault.key(input.workspaceId, input.approvalId));
    if (!row || row.bindingDigest !== input.bindingDigest || row.expiresAt <= this.now()) return undefined;
    return JSON.parse(row.json) as Record<string, unknown>;
  }

  async discard(input: { workspaceId: string; approvalId: string }): Promise<void> {
    this.rows.delete(InMemoryApprovalArgsVault.key(input.workspaceId, input.approvalId));
  }

  /** Test helper: how many sealed sets are held. */
  size(): number {
    return this.rows.size;
  }
}
