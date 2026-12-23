/**
 * P5 — the replaceable isolated-execution contract.
 *
 * This is the ONLY interface the router-facing sandbox tool may accept. It is
 * deliberately separate from `apps/backend-api`'s `TrustedLocalExecutionProvider`
 * (a trusted-fixture runner with `isolation: 'none'`): nothing in this contract
 * can be satisfied by "run it on the application server", because `isolation`
 * has no `'none'` member.
 *
 * Results and errors discriminate on STRINGS (`code`, `state`), never on a
 * boolean `ok` --- apps/backend-api compiles this library under `strict:false`,
 * where a boolean discriminant stops narrowing.
 */
import type { ProviderHealth } from '../action-router/types.js';

export type { ProviderHealth };

/** How the sandbox is isolated from the host. There is intentionally no `'none'`. */
export type IsolationKind = 'container' | 'microvm';

export interface IsolatedExecRequest {
  /** Must be an exact member of the provider's allowlist. Never parsed by a shell. */
  command: string;
  args?: readonly string[];
  /** Relative to the sandbox workspace root. No `..`, no absolute paths. */
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /**
   * After the command's client exits, kill every process it left in the sandbox (detached, double-forked, setsid). A
   * provider that cannot prove it did ends the sandbox instead. Only honoured where `reapsStrays` is set.
   */
  reapStrays?: boolean;
}

export interface IsolatedExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  /**
   * True when this exec ended the sandbox (timeout, cancellation, or the
   * container dying under it). A terminated sandbox refuses further execs; the
   * caller must allocate a fresh one (and restore a snapshot if it has one).
   */
  sandboxTerminated: boolean;
  durationMs: number;
  /** Set only when `reapStrays` was asked for and the sandbox is still alive: processes killed after the command. */
  straysKilled?: number;
  /** Set only by a read-only twin: false when the twin's removal could not be verified. The run must stop. */
  twinCleanupConfirmed?: boolean;
  /**
   * TB-1 attempt 4: set only by `execReadOnly`, after the daemon confirmed the
   * command's container had `/workspace` mounted read-only.
   */
  workspaceMount?: 'read-only';
}

export type SandboxState = 'ready' | 'busy' | 'terminated' | 'released';

/** Optional human-controlled development capability; batch tools keep their allowlist. */
export interface TerminalSink {
  onData(data: Uint8Array): void;
  onExit(exit: { exitCode: number | null; reason: 'exited' | 'stopped' | 'expired' | 'failed' }): void;
}
export interface SandboxTerminal {
  write(data: Uint8Array): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  /** Stops the entire sandbox and verifies removal, including detached descendants. */
  close(): Promise<void>;
}
export interface InteractiveSandbox extends IsolatedSandbox {
  openTerminal(options: { cols: number; rows: number }, sink: TerminalSink): Promise<SandboxTerminal>;
}

/**
 * An in-memory capability for one host-side tar snapshot of `/workspace`. It
 * carries no host path: the issuing provider keeps the file in a private store
 * and accepts only handle objects it issued, for the task that took them.
 * Process-lifetime only --- a handle rebuilt from these fields is refused.
 */
export interface WorkspaceSnapshotHandle {
  /** 128-bit random identifier; not a path and not sufficient on its own. */
  readonly id: string;
  readonly sha256: string;
  readonly byteLength: number;
  /** The task whose sandbox was snapshotted; restore is refused into any other task. */
  readonly taskId: string;
}

/** Bounded file read from inside the workspace for human or policy review. */
export interface CollectedWorkspaceFile {
  relativePath: string;
  sha256: string;
  byteLength: number;
  mediaType: string;
  bytes: Buffer;
}

export interface IsolatedSandbox {
  readonly id: string;
  readonly taskId: string;
  readonly isolation: IsolationKind;
  readonly state: SandboxState;
  /**
   * TB-2 attempt 2: epoch ms at which the provider's lease ends and the sandbox is gone, whatever `state` says.
   * The lease end does not change `state`, so a holder must check this before it reuses a sandbox.
   */
  readonly expiresAtMs: number;
  /** True when `exec` honours `reapStrays` (and reports `straysKilled`). */
  readonly reapsStrays?: true;
  exec(request: IsolatedExecRequest, signal?: AbortSignal): Promise<IsolatedExecResult>;
  /** TB-1 attempt 4: true when `execReadOnly` is offered. */
  readonly readOnlyExec?: true;
  /**
   * TB-1 attempt 4: run the command against a COPY of the current workspace
   * mounted read-only, in a second container from the same pinned image with
   * the same isolation and caps; nothing it does can change this sandbox's
   * workspace. A time-cap or cancellation stop terminates this sandbox too.
   */
  execReadOnly?(request: IsolatedExecRequest, signal?: AbortSignal): Promise<IsolatedExecResult>;
  /** Bounded tar of `/workspace` held in the provider's private snapshot store (never extracted on the host). */
  snapshotWorkspace(options?: { maxBytes?: number }): Promise<WorkspaceSnapshotHandle>;
  /**
   * Restore a snapshot this provider issued for this sandbox's task. The
   * sandbox must be freshly allocated and must not have run any command yet
   * (PID 1 is only the lease sleep). Restore is refused after the first exec.
   */
  restoreWorkspace(snapshot: WorkspaceSnapshotHandle, options?: { maxBytes?: number }): Promise<void>;
  /** Read one regular file under `/workspace` with path and symlink checks. */
  collectWorkspaceFile(relativePath: string, options?: { maxBytes?: number }): Promise<CollectedWorkspaceFile>;
  /** Idempotent. Stops any running work, removes every resource, and verifies removal. */
  release(): Promise<void>;
}

/**
 * A sandbox the coding worker may edit. Separate from `IsolatedSandbox` so a provider that cannot enforce the
 * write/search contract simply does not offer it, rather than stubbing it.
 */
export interface WorkspaceEditingSandbox extends IsolatedSandbox {
  /** Revision-checked create/replace of one regular file. See `workspace-write.ts`. */
  writeWorkspaceFile(
    relativePath: string,
    content: Buffer,
    precondition: import('./workspace-write.js').WorkspaceWritePrecondition,
    options?: { maxBytes?: number },
  ): Promise<import('./workspace-write.js').WorkspaceWriteResult>;
  /** Bounded literal search that never follows links. See `workspace-search.ts`. */
  searchWorkspace(
    query: string,
    options?: import('./workspace-search.js').WorkspaceSearchOptions,
  ): Promise<import('./workspace-search.js').WorkspaceSearchResult>;
}

export interface AllocateOptions {
  /** Server-generated task identifier. Used for labelling only; never trusted for authorization. */
  taskId: string;
  /**
   * TB-2c attempt 2: the lease fence this sandbox was allocated under. Labelled on the
   * container and on its read-only twins, so a takeover can remove older-fence containers.
   */
  fence?: number;
  /**
   * TB-2c attempt 2: the caller's own lease check. The provider calls it before a
   * container is executed in (before a write exec spawns, and between a read-only
   * twin's creation and its exec). A throw refuses the execution.
   */
  assertCurrent?: () => Promise<void>;
}

export interface ReapOrphansReport {
  inspected: number;
  removed: string[];
  skipped: Array<{ name: string; reason: string }>;
  /** Host-side snapshot store directories of dead processes that were deleted (provider reap only). */
  snapshotStoresRemoved?: string[];
}

export interface IsolatedExecutionProvider {
  readonly isolation: IsolationKind;
  health(): Promise<ProviderHealth>;
  allocate(options: AllocateOptions): Promise<IsolatedSandbox>;
  /**
   * Removes labelled, name-matched sandbox containers that are exited or past
   * lease expiry, and snapshot stores left by dead processes.
   */
  reapOrphans(): Promise<ReapOrphansReport>;
  /** Deletes a snapshot this provider issued. Idempotent; a handle it did not issue is refused. */
  releaseWorkspaceSnapshot(snapshot: WorkspaceSnapshotHandle): Promise<void>;
  /**
   * TB-2c attempt 2 takeover sweep: removes every container of `taskId` whose fence
   * label is older than `fence` (or absent), and verifies it gone. Returns the count
   * removed. Throws `SANDBOX_BUSY` when a stale container cannot be verified gone.
   */
  removeStaleForTask?(taskId: string, fence: number): Promise<number>;
  /**
   * TB-2c reaper alarm: the distinct fence labels of the RUNNING containers of
   * `taskId` (unlabelled containers are not counted). Two or more means two
   * owners' sandboxes are live for one workspace. Throws `SANDBOX_BUSY` on failure.
   */
  fencesForTask?(taskId: string): Promise<number[]>;
}

export type IsolatedExecutionErrorCode =
  | 'PROVIDER_CONFIG_INVALID'
  | 'IMAGE_NOT_PINNED'
  | 'PROVIDER_UNAVAILABLE'
  | 'IMAGE_MISSING'
  | 'ALLOCATION_FAILED'
  | 'SANDBOX_POLICY_VIOLATION'
  | 'TASK_ID_INVALID'
  | 'COMMAND_NOT_ALLOWED'
  | 'ARGUMENT_INVALID'
  | 'CWD_INVALID'
  | 'LIMITS_INVALID'
  | 'CANCELLED_BEFORE_LAUNCH'
  | 'READ_ONLY_SETUP_TIMEOUT'
  | 'SANDBOX_BUSY'
  | 'SANDBOX_LEASE_LOST'
  | 'SANDBOX_TERMINATED'
  | 'SANDBOX_RELEASED'
  | 'EXEC_FAILED'
  | 'RELEASE_FAILED'
  | 'CLEANUP_UNCERTAIN'
  | 'WORKSPACE_PATH_INVALID'
  | 'SNAPSHOT_INVALID'
  | 'SNAPSHOT_TOO_LARGE'
  | 'SNAPSHOT_FAILED'
  | 'RESTORE_FAILED'
  | 'RESTORE_NOT_PRISTINE'
  | 'ARTIFACT_NOT_FOUND'
  | 'ARTIFACT_INVALID'
  | 'ARTIFACT_TOO_LARGE'
  | 'WORKSPACE_WRITE_NOT_FOUND'
  | 'WORKSPACE_WRITE_EXISTS'
  | 'WORKSPACE_WRITE_STALE'
  | 'WORKSPACE_WRITE_NESTED_REPO'
  | 'WORKSPACE_WRITE_TOO_LARGE'
  | 'WORKSPACE_WRITE_INVALID'
  | 'WORKSPACE_SEARCH_FAILED'
  | 'VALIDATION_BASE_REFUSED'
  /** F1 U4: a trusted seed commit was refused (after user code ran, no checkout, an existing path, or a git failure). */
  | 'SEED_REFUSED'
  | 'REVISION_READ_FAILED'
  | 'CREDENTIAL_INVALID'
  | 'CREDENTIAL_EXPIRED'
  | 'CREDENTIAL_REVOKE_FAILED'
  | 'REPOSITORY_URL_INVALID'
  | 'REPOSITORY_SCOPE_INVALID'
  | 'GIT_CLONE_FAILED'
  | 'GIT_CLONE_TOO_LARGE'
  | 'GIT_METADATA_INVALID'
  | 'CHECKOUT_FAILED'
  | 'DEPENDENCY_ARCHIVE_INVALID'
  | 'DEPENDENCY_IMPORT_NOT_ALLOWED'
  | 'DEPENDENCY_IMPORT_FAILED';

export class IsolatedExecutionError extends Error {
  readonly code: IsolatedExecutionErrorCode;

  constructor(code: IsolatedExecutionErrorCode, message: string) {
    super(message);
    this.name = 'IsolatedExecutionError';
    this.code = code;
  }
}

/**
 * Structured lifecycle events. Carry no argument VALUES and no output --- only
 * counts and codes --- so a log sink never becomes a second channel for
 * whatever a command was given or printed.
 */
export type SandboxLogEvent =
  | { event: 'sandbox.allocated'; sandboxId: string; taskId: string }
  | { event: 'sandbox.policy_violation'; sandboxId: string; failures: string[] }
  | { event: 'sandbox.exec_started'; sandboxId: string; command: string; argCount: number }
  | {
    event: 'sandbox.exec_finished'; sandboxId: string; command: string; exitCode: number | null;
    timedOut: boolean; cancelled: boolean; truncated: boolean; sandboxTerminated: boolean; durationMs: number;
  }
  | { event: 'sandbox.terminated'; sandboxId: string; reason: 'timeout' | 'cancelled' | 'released' | 'died' }
  | { event: 'sandbox.released'; sandboxId: string }
  | { event: 'sandbox.release_failed'; sandboxId: string; detail: string }
  | { event: 'sandbox.teardown_failed'; sandboxId: string; reason: string; detail: string }
  /** TB-2c attempt 2: the Docker daemon this provider uses, logged once at its first allocation. */
  | { event: 'sandbox.daemon'; daemonId: string };

export type SandboxLogger = (event: SandboxLogEvent) => void;
