/** True when `error` is a fetch/DOM-style abort rejection. */
export function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') {
    return true;
  }
  return (
    typeof DOMException !== 'undefined' &&
    error instanceof DOMException &&
    error.name === 'AbortError'
  );
}

/**
 * Abort rejections only count as cancellation when the run signal is already
 * aborted — avoids treating arbitrary AbortErrors as a clean cancel.
 */
export function isCancellationError(error: unknown, signal?: AbortSignal): boolean {
  if (!signal?.aborted) {
    return false;
  }
  return isAbortError(error);
}

export class ToolValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolValidationError';
  }
}

/**
 * An outside tool's action without both names (the member and the tool). Refused before anything runs, inside the
 * audited path, so the refusal itself is recorded. A ToolValidationError: the caller sent a call that cannot run,
 * nothing ran.
 */
export class ActorUnnamedError extends ToolValidationError {
  readonly code = 'actor_unnamed';
  constructor(missing: readonly ('member' | 'tool')[]) {
    super(`actor_unnamed: an action from an outside tool needs the member and the tool (missing: ${missing.join(', ')})`);
    this.name = 'ActorUnnamedError';
  }
}

export class ApprovalRequiredError extends Error {
  constructor(toolName: string, workspaceId: string, approvalId?: string) {
    super(`Approval required for ${toolName} in workspace ${workspaceId}${approvalId ? ` (${approvalId})` : ''}`);
    this.name = 'ApprovalRequiredError';
  }
}

export class ToolExecutionError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'ToolExecutionError';
    if (cause) {
      this.cause = cause;
    }
  }
}

export class ToolTimeoutError extends Error {
  constructor(toolName: string, timeoutMs: number) {
    super(`Tool ${toolName} timed out after ${timeoutMs}ms`);
    this.name = 'ToolTimeoutError';
  }
}

export function redactSecrets(value: string | undefined, secrets: Array<string | undefined>): string {
  if (!value) {
    return '';
  }
  let nextValue = value;
  for (const secret of secrets) {
    if (!secret) {
      continue;
    }
    nextValue = nextValue.split(secret).join('[REDACTED]');
  }
  return nextValue;
}

/**
 * Redacts resolved credential values out of an arbitrary handler result before
 * it reaches callers, idempotency stores, or audit records. Uses a JSON round
 * trip so nested occurrences are covered; unserializable values fall back to
 * their redacted string form.
 */
export function redactValue<T>(value: T, secrets: Array<string | undefined>): T {
  const activeSecrets = secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length > 0);
  if (activeSecrets.length === 0 || value === undefined || value === null) {
    return value;
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return redactSecrets(String(value), activeSecrets) as unknown as T;
  }
  if (serialized === undefined) {
    return value;
  }
  const redacted = redactSecrets(serialized, activeSecrets);
  if (redacted === serialized) {
    return value;
  }
  try {
    return JSON.parse(redacted) as T;
  } catch {
    return redacted as unknown as T;
  }
}

export function redactError(error: unknown, secrets: Array<string | undefined>): Error {
  if (error instanceof Error) {
    const message = redactSecrets(error.message, secrets);
    const stack = redactSecrets(error.stack, secrets);
    const serializedCause = redactSecrets(error.cause ? String(error.cause) : '', secrets);
    const redacted = Object.create(error.constructor.prototype) as Error & { cause?: unknown };
    Object.defineProperty(redacted, 'message', {
      value: message,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    redacted.name = error.name;
    redacted.stack = stack || undefined;
    if (serializedCause) {
      redacted.cause = serializedCause;
    }
    return redacted;
  }
  return new Error(redactSecrets(String(error), secrets));
}

/**
 * No ambient workspace context when a tool was invoked.
 *
 * The bug this makes impossible to write: without context, RLS returns zero
 * rows rather than raising, so the agent reads an empty world and answers
 * plausibly. It shipped four times before becoming a throw.
 */
export class MissingWorkspaceContextError extends Error {
  constructor(readonly workspaceId: string, readonly toolName?: string) {
    super(
      `No workspace context established for ${toolName ? `tool "${toolName}"` : 'this tool call'} ` +
        `(workspace ${workspaceId}). Wrap the call in runInWorkspace — without it every ` +
        `RLS-protected read returns zero rows instead of failing.`,
    );
    this.name = 'MissingWorkspaceContextError';
  }
}

/**
 * Ambient context exists, but for a different workspace than the call targets.
 *
 * A separate error from the one above because it is a separate mistake: not a
 * forgotten wrapper but a wrapper around the wrong workspace, which is a
 * cross-tenant shape. Sharing a message would make this look like the first and
 * get "fixed" by adding a wrapper that is already there.
 */
export class WorkspaceContextMismatchError extends Error {
  constructor(readonly ambientWorkspaceId: string, readonly requestedWorkspaceId: string, readonly toolName?: string) {
    super(
      `Workspace context mismatch${toolName ? ` for tool "${toolName}"` : ''}: the ambient ` +
        `transaction is scoped to ${ambientWorkspaceId} but the call targets ${requestedWorkspaceId}.`,
    );
    this.name = 'WorkspaceContextMismatchError';
  }
}

/**
 * An automation test step was stopped at the gateway before it could act
 * (AB-1): its claim was cancelled (the plan was declined, revised or tested
 * again), its test is no longer the current one, or the gateway has no
 * automation-test fence to ask. Thrown before the write-ahead, so nothing ran.
 */
export class AutomationTestFencedError extends Error {
  constructor(readonly toolName: string) {
    super(`${toolName} was not run: this automation test step is no longer current (the plan was declined, revised or tested again).`);
    this.name = 'AutomationTestFencedError';
  }
}

/**
 * A write in an automation test reached the gateway on a connection that is not in test mode, and not as a declared
 * dry run. Thrown before the write-ahead and the handler, so nothing ran.
 */
export class AutomationTestModeError extends Error {
  constructor(readonly toolName: string, readonly reason: 'not_test_mode' | 'no_dry_run_declared') {
    super(
      reason === 'not_test_mode'
        ? `${toolName} was not run: a test writes only to a connection in test mode, and this one is not (rule ANY1-TEST-MODE-1). Nothing was written.`
        : `${toolName} was not run: it declares no dry run, so it cannot be tested as one (rule ANY1-TEST-MODE-1). Nothing was written.`,
    );
    this.name = 'AutomationTestModeError';
  }
}

export type ToolCapCode = 'TOOL_NOT_IN_CAP' | 'AUTOMATION_RUN_UNCAPPED' | 'AUTOMATION_CANNOT_SCHEDULE' | 'READ_ONLY_RUN';

const TOOL_CAP_REASONS: Record<ToolCapCode, string> = {
  TOOL_NOT_IN_CAP: 'this run may not use it',
  AUTOMATION_RUN_UNCAPPED: 'a run started by an automation must name the tools it may use',
  AUTOMATION_CANNOT_SCHEDULE: 'a run started by an automation cannot create or change automations',
  READ_ONLY_RUN: 'this run is read-only (RET4-READONLY-1): only a read tool may run in it',
};

/**
 * The gateway refused a call against the run's tool cap (`RunContext.toolCap`, `RunContext.automationRun`). Thrown
 * before any credential, write-ahead, approval or handler, for every risk class, so nothing ran.
 */
export class ToolCapError extends Error {
  constructor(readonly toolName: string, readonly code: ToolCapCode) {
    super(`${toolName} was not run: ${TOOL_CAP_REASONS[code]} (${code}).`);
    this.name = 'ToolCapError';
  }
}

/**
 * An automation run was assembled wrongly: trigger text for a run no automation started, an automation run with no
 * tool cap, or a recipe whose allowlist is not exactly its steps' tools. Thrown before the model is called or any
 * tool runs: each case would let outside text or a wider tool set into a run nobody approved that way.
 */
export class AutomationRunContextError extends Error {
  readonly code = 'AUTOMATION_RUN_CONTEXT';
  constructor(detail: string) {
    super(`Cannot start this automation run: ${detail}`);
    this.name = 'AutomationRunContextError';
  }
}

/**
 * A public-surface run (website widget, phone line) that did not name its tools.
 *
 * Without `allowedTools` the model is offered every registered tool, operator
 * tools included — `find_customer` returned other customers' names and emails
 * to anonymous widget visitors that way (found 2026-09-28). Failing here means
 * a new public entry point that forgets the list cannot expose anything.
 */
export class PublicSurfaceToolsRequiredError extends Error {
  constructor() {
    super(
      'A public-surface run must pass allowedTools (e.g. PUBLIC_SURFACE_TOOLS); ' +
        'without it every registered tool, operator tools included, would be offered to the public.',
    );
    this.name = 'PublicSurfaceToolsRequiredError';
  }
}

/**
 * A persistent-Bubble run was assembled wrongly. Thrown before the model is called, because each case would quietly
 * weaken a guarantee:
 *
 * - a Bubble profile together with `systemPrompt` would REPLACE the stable,
 *   trusted system prefix with operator-written text;
 * - a Bubble profile without `runContext.agentId` would run with Bubble
 *   instructions and shared (non-Bubble) memory;
 * - a history entry with a role other than user/assistant would smuggle text
 *   into a higher-trust position than conversation.
 */
export class BubbleContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BubbleContextError';
  }
}

/**
 * An action was not performed because its audit record could not be made
 * durable first. Thrown by the gateway when an action's write-ahead record
 * (`AuditSink.recordStarted`) fails, and by the autonomous-bypass audit for a
 * terminal action (`bypass/audit.ts`). Nothing ran. The message reaches the
 * model, so it names only the tool; the sink's own error goes to the
 * caller's error hook (and, from the bypass, to `cause`).
 */
export class AuditUnavailableError extends Error {
  readonly code = 'AUDIT_UNAVAILABLE';
  constructor(toolName: string, cause?: unknown) {
    super(`${toolName} was not run: its audit record could not be written first (AUDIT_UNAVAILABLE).`);
    this.name = 'AuditUnavailableError';
    if (cause !== undefined) this.cause = cause;
  }
}

/** A successful handler's replay receipt could not be persisted. The owning run must roll back. */
export class ToolCommitFailedError extends Error {
  constructor() {
    super('The tool success receipt could not be persisted.');
    this.name = 'ToolCommitFailedError';
  }
}
