import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { logSafeError } from './guard/log-safe.js';
import { ActorUnnamedError, AuditUnavailableError, ToolCommitFailedError, AutomationTestFencedError, AutomationTestModeError, ToolCapError, ToolValidationError, ToolExecutionError, ToolTimeoutError, redactError, redactSecrets, redactValue } from './errors.js';
import { effectiveKeyFloor, type KeyFloor } from './key-floor.js';
import { ALREADY_IN_STATE_SCHEMA, effectiveStateCheck, stateCheckRegistrationProblems, valueAtPath, type StateCheckDecl, type StateCheckEntry, type StateCheckReader } from './state-check.js';
import { READBACK_RULE, type AuditRecord, type DecidedOnReceipt, type DecidesOn, type ReadBackVerdict, type RiskClass, type RunContext, type ToolDefinition, type ToolFallback, type ToolSource } from './types.js';
import { isReadBackGrandfathered } from './readback-grandfather.js';
import type { ApprovalRecord, ApprovalStore, AuditSink, IdempotencyStore } from './stores.js';
import { intentDigestOf, type IntentHistory, type IntentQuery } from './audit-intent-history.js';
import { isConnectorVendor } from './connectors/vendor.js';
import {
  assertWriteSettlePinned, decideWriteSettle, recheckAtMs, settleFactsOf, settleShapeOf, SETTLE_VERDICT, WRITE_SETTLE_TABLE, WRITE_SETTLE_VERSION,
  type SettleRead, type SettleShape, type WriteSettleDecision,
} from './write-settle.js';
import type { ExactlyOnce } from './connectors/exactly-once.js';
import type { CommitViewWithPlan } from './connectors/commit-view.js';
import { ONCE_KEY_FIELD, ONCE_NOT_SENT_FIELD, isMarkedNotSent, isOnceKey } from './connectors/once.js';
import {
  APPROVAL_DETAILS_UNREADABLE,
  ApprovalBindingError,
  ApprovalConflictError,
  DEFAULT_APPROVAL_TTL_MS,
  InvocationApprovalRequiredError,
  MAX_APPROVAL_TTL_MS,
  NO_POLICY_FINGERPRINT,
  approvalCard,
  approvalIdForBinding,
  assertApprovalBindingKey,
  boundApprovalDetails,
  invocationArgsDigest,
  invocationBinding,
  invocationBindingDigest,
  judgeApproval,
  toolVersionOf,
  unstoredApprovalCard,
  type ApprovalBindingKey,
  type ApprovalRefusalReason,
  type InvocationBinding,
  type PendingApprovalCard,
  type PolicyFingerprintSource,
} from './invocation-approval.js';
import type { CredentialResolver } from './credentials.js';
import { createGovernedAuditGate, GOVERNED_AUDIT_TOOL_NAMES, type GovernedAuditCounter } from './crew/governed-audit-read-back.js';
import { CREW_DELEGATE_RULE } from './crew/crew-grant.js';
import {
  declaredSensitivePaths, resolveSensitiveExposure, scrubSensitiveError, scrubSensitiveText, scrubSensitiveValue, validateSensitiveArgsContract,
} from './sensitive-args.js';
import { SealedArgsError, type ApprovalArgsVault } from './approval-args-vault.js';
import type { PolicyChecker, PolicyDecision, PolicyEngine } from './policy/types.js';
import { specificRuleOf } from './policy/specific-rule.js';
import { identityFacts } from './policy/identity.js';
import {
  AUTONOMY_APPROVAL_REQUIRED, AUTONOMY_GUARDRAILED, AutonomyCapExceededError,
  AutonomyLevelTooLowError, clampAutonomy, resolveAutonomy,
  type AutonomyCaps, type AutonomyLevel, type AutonomyStore,
} from './autonomy.js';
import type { AutonomyCeiling, Ceiling } from './autonomy-evidence.js';
import { applySessionMode, resolveSessionMode, type SessionModeAudit, type SessionModeStore } from './session-mode.js';
import { applyLadderToAutonomy, readBackOutcome, type ActionLadderPort, type LadderLevel } from './action-ladder.js';
import { TableFacts, worldFloor } from './world/gate.js';
import { boundaryThrewDecision, type AskActBoundaryLike, type AskActDecision, type AskActInput } from './decision/boundary.js';
// Wave B: two taint gates, both kept: AA-TAINT (decision/taint.ts, the run's RunTaint) and outbound_taint
// (connectors/taint.ts, where each target came from). Aliased so their names do not collide.
import { taintFactsFor as runTaintFactsFor, taintModeOf as runTaintModeOf, type TaintFacts as RunTaintFacts } from './decision/taint.js';
import { withGateTables } from './decision/record.js';
import type { FactRead } from './world/types.js';
import { outboundGate, type OutboundAllowed } from './guard/outbound.js';
import {
  OUTBOUND_TAINT_TABLE, TAINTED_TARGET_NEEDS_APPROVAL, taintCardLines, taintModeOf, taintVerdict, type TaintFacts, type TaintMode,
} from './connectors/taint.js';
import { OUTBOUND_CONTACT_TABLE, OUTBOUND_DEFERRED, recipientPaths, recipientValues, type ContactOutcome, type OutboundContactGate, type OutboundContactReading } from './connectors/outbound-contact.js';

const KNOWN_RISK_CLASSES: ReadonlySet<unknown> = new Set<RiskClass>(['read', 'reversible_write', 'committing_write', 'high_risk', 'escalate']);
const KNOWN_REVERSIBILITY: ReadonlySet<unknown> = new Set(['reversible', 'compensatable', 'terminal']);

/** Whether a stored result for the same intent is replayed: always for a committing write, for a reversible write only when it opts in (F5). */
function replaysOnIntent(definition: ToolDefinition<any>): boolean {
  // A committing write that says `replayOnIntentKey: false` runs every time: each call observes the world as it is now
  // (the throwaway-database test run), so the same arguments twice are two observations, not one write sent twice.
  if (definition.replayOnIntentKey === false) return false;
  return definition.riskClass === 'committing_write'
    || (definition.riskClass === 'reversible_write' && definition.replayOnIntentKey === true);
}

export interface ToolInvocationResultBase {
  toolName: string;
  outcome: 'success' | 'failure' | 'blocked' | 'replayed' | 'escalated';
  latencyMs: number;
  workspaceId: string;
  riskClass: RiskClass;
  idempotencyKey?: string;
  args: Record<string, unknown>;
  /**
   * This invocation's id, the same one its `started` and outcome audit records carry. Set on a success and on a
   * replay, the two outcomes whose effect is read back: the read-back finds THIS execution's signed row, never an
   * older one that happens to share its run key.
   */
  callId?: string;
}

export interface ToolSuccessResult extends ToolInvocationResultBase {
  outcome: 'success';
  value: unknown;
  /**
   * The rows of the workspace's decision tables that allowed this call, when
   * a table decided it: the same explain trace the signed audit records, so a
   * caller can name the rule that allowed an action. Absent when no table
   * ran (reads, or no policy layer).
   */
  rules?: { table: string; version: number; rule: string }[];
}

export interface ToolFailureResult extends ToolInvocationResultBase {
  outcome: 'failure';
  error: string;
  /** The refusal's code when an autonomy error refused the call (AUTONOMY_LEVEL_TOO_LOW, AUTONOMY_CAP_EXCEEDED). */
  code?: string;
  /**
   * The decision this call is waiting on, when the failure is an approval
   * refusal: the agent loop lifts it off the thrown error with
   * `approvalCardFromError` so the server-owned result (Main response, Bubble
   * transcript, run events) carries the card. Never set from model output.
   */
  approval?: PendingApprovalCard;
  approvalReason?: ApprovalRefusalReason;
}

export interface ToolBlockedResult extends ToolInvocationResultBase {
  outcome: 'blocked';
  /** Human-readable denial reason (also fed back to the agent loop). */
  reason: string;
  /** Stable machine code from the policy decision table, when available. */
  code?: string;
  /**
   * The call was deferred (`code: OUTBOUND_DEFERRED`), not refused: the same call (same run key and arguments, so the
   * same intent key) may be made again from this instant, and is judged again then. Nothing was committed.
   */
  deferredUntil?: string;
  /**
   * 3 row 2b (`code: ALREADY_IN_STATE`): the target row is already in the state this call asks for, so it was not
   * sent again. Declared columns only. It never says an earlier call made the change (E5), never counts as a success
   * or a completed write, and nothing is saved under any key (C7).
   */
  alreadyInState?: import('./state-check.js').AlreadyInState;
}

export interface ToolReplayedResult extends ToolInvocationResultBase {
  outcome: 'replayed';
  value: unknown;
  /** The `callId` of the execution whose stored result this replays; absent when it was stored without one. */
  replayOf?: string;
}

export interface ToolEscalatedResult extends ToolInvocationResultBase {
  outcome: 'escalated';
  fallback: ToolFallback;
  error: string;
}

export type ToolInvocationResult = ToolSuccessResult | ToolFailureResult | ToolBlockedResult | ToolReplayedResult | ToolEscalatedResult;

/**
 * Per-call options. `onPersonWait` is called once, when the call ends (success,
 * refusal or throw), with the sum of what a `waitsForPerson` handler reported.
 * Never called for a tool that does not declare `waitsForPerson`, or when the sum is 0.
 */
export interface InvokeOptions {
  onPersonWait?: (personWaitMs: number) => void;
  /**
   * Where each outbound target of this call came from, from the agent loop's run state (`connectors/taint.ts`).
   * Absent (the MCP server path, the approvals service), the taint rule does not judge the call.
   */
  taint?: TaintFacts;
}

/** The tools of one run: the registered tools plus what the sources gave for this run. */
export interface RunTools {
  list(): ToolDefinition<any>[];
  exposeArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown>;
  /**
   * R3-1: the args this gateway's own audit line signs for this call (tenant-scoped, then the outbound secret guard's
   * withheld copy when it refuses, then exposed), built by the same function invokeResolved uses; null for a tool
   * this run does not know. m1: the audit line signs redactValue(these, [resolvedCredential]), so the two differ
   * exactly where the value of the credential resolved for the call appears in the args (redacted there, present
   * here). m2: required, so a wrapper that drops it fails to compile.
   */
  auditArgs(toolName: string, args: Record<string, unknown>, runContext: RunContext): Record<string, unknown> | null;
  /** m3: the outbound secret guard's refusal of this call, decided exactly as invokeResolved's first check (same auditView), or null when it passes; null for an unknown tool. Nothing is recorded, counted or run. */
  outboundRefusal(toolName: string, args: Record<string, unknown>, runContext: RunContext): { code: string; message: string } | null;
  invoke<TArgs extends Record<string, unknown>>(toolName: string, args: TArgs, runContext: RunContext, options?: InvokeOptions): Promise<ToolInvocationResult>;
  /** Sources that failed for this run, with a reason safe to show; their tools are absent. */
  unavailable: { source: string; reason: string }[];
  /** Names of the tools that came from a source (connectors) for this run, not registered ones. */
  sourced: ReadonlySet<string>;
  /**
   * Run once by the agent at the end of the turn (session-end hooks). Returns notes for the run's result; it can only
   * annotate, never change what ran. Absent on a gateway with no run-tools wrapper.
   */
  finish?(event: { runContext: RunContext; toolCalls: number }): Promise<string[]>;
}

/**
 * Wraps the tools one run sees, after the gateway built them. A wrapper may only add a check AFTER the gateway's own
 * decision (post-tool hooks: annotate or block a result) or a `finish` step; every call still goes through the
 * gateway's `invoke`, gate and audit first.
 */
export type RunToolsWrapper = (tools: RunTools, runContext: RunContext) => Promise<RunTools>;

/**
 * What a pre-dispatch guard is told about the call it may refuse. Deliberately
 * the pre-scoping facts only — tool identity, its declared risk, and the run's
 * context (workspace, authority, mission lease). No arguments: a guard that
 * needs to inspect arguments belongs after validation, which is what the
 * existing `policyEngine` seam already does with EXPOSED (secret-scrubbed) args.
 */
export interface PreDispatchContext {
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly runContext: RunContext;
  /** The tool's `vendor` exactly as its definition declares it (e.g. `mcp:<connectorId>`); names are slugged and may be hashed. */
  readonly vendor?: string;
}

/**
 * THE ONE PRE-DISPATCH CONTRACT.
 *
 * A guard that runs at the single chokepoint every tool call passes through
 * (`invokeResolved`), immediately after the workspace-context assertion and
 * before any handler, credential resolution, or idempotency commit. It runs
 * for BOTH registered tools and per-run source tools, because both paths reach
 * `invokeResolved`. `check` returns for allow and THROWS to refuse — a refusal
 * must throw (fail-closed, exactly like `assertWorkspaceContext`) rather than
 * be softened into a `blocked`/`escalated` result, so it fences every risk
 * class the same way.
 *
 * ONE contract, three intended consumers; only P8 fencing is implemented here.
 *   - P8 mission fencing  — IMPLEMENTED: `mission/fencing-guard.ts` refuses a
 *       tool call whose `runContext.missionLease` is no longer the current
 *       lease on that milestone (reclaimed / expired / cancelled worker).
 *   - P6 child-action scoping — EXTENSION POINT (not built): a guard that
 *       confirms a sub-agent's run is still within its parent's granted scope,
 *       read from `runContext`.
 *   - P10 connector scopes — EXTENSION POINT (not built): a guard that confirms
 *       a connector tool (identified by `toolName`'s source prefix) is within
 *       the workspace's granted connector scopes.
 * Adding either is: implement `PreDispatchGuard`, and register it in the
 * composition root's `preDispatchGuards` list. Nothing in the gateway changes.
 */
export interface PreDispatchGuard {
  /** Greppable identifier, so a stack of guards names which one refused. */
  readonly name: string;
  check(context: PreDispatchContext): Promise<void> | void;
}

/**
 * Admits one step of an automation test at the last moment before it can act (after every gate that can refuse,
 * before the write-ahead). True only while the step's claim is still current; the backend marks it dispatched in the
 * same atomic step, so a decline, revision or newer test committed before this point stops the call with no effect,
 * and one committed after it finds the call already in flight.
 */
export interface AutomationTestFence {
  admit(context: PreDispatchContext): Promise<boolean>;
}

/**
 * Reads the facts one governing table judges a call on (see `governingTableFacts`).
 * The world reader (world/gate.ts) returns a `TableFacts`, which also carries
 * the reads behind its values so the gate can hold them to the floor.
 */
export type GoverningTableFacts = (input: {
  toolName: string;
  args: Record<string, unknown>;
  context: RunContext;
  /** The tool definition's declared world facts (GAP 4 WS-3a), never an argument. */
  decidesOn?: readonly DecidesOn[];
}) => Promise<Record<string, unknown> | TableFacts>;

/**
 * The handler's context carries `onceStarted` (K and this call's id) only when this call's started line carries K; a
 * value the gateway did not set (one copied in from an outer call's context) is removed.
 */
function onceHandlerContext(context: RunContext, onceKey: string | undefined, callId: string): RunContext {
  if (onceKey !== undefined) return { ...context, onceStarted: { key: onceKey, callId } };
  if (context.onceStarted === undefined) return context;
  const { onceStarted: _dropped, ...rest } = context;
  return rest;
}

interface ToolGatewayDependencies {
  credentialResolver: CredentialResolver;
  /**
   * Where the view of each contracted write is handed, made from the validated, unredacted arguments after validation
   * and before the approval gate. Unset (everywhere before S3): the hook is not called. It changes nothing about the
   * call: a throw from the hook or the sink is swallowed, and the view the sink gets carries the server arguments
   * with the declared sensitive paths redacted.
   */
  commitViewSink?: (input: { toolName: string; context: RunContext; view: CommitViewWithPlan } | { toolName: string; context: RunContext; failed: string }) => void;
  approvalStore?: ApprovalStore;
  /**
   * Raw-argument replay (`approval-args-vault.ts`). When set, an approval
   * request whose stored args are redacted also seals the RAW arguments here,
   * so the approvals service can run the approved action with the real values.
   * Omitted: such an approval runs only from the conversation that asked.
   */
  approvalArgsVault?: ApprovalArgsVault;
  idempotencyStore?: IdempotencyStore;
  auditSink?: AuditSink;
  /**
   * Deterministic policy layer. Evaluated after arg validation and before
   * credentials / handler / idempotency commit. Deny → blocked, zero side effects.
   */
  policyEngine?: PolicyEngine;
  /** Alternate to policyEngine: a single callback with the same contract. */
  policyChecker?: PolicyChecker;
  /**
   * What happens when the policy layer allows a non-read governed call but no row of the tool's OWN table that is not
   * a catch-all matched (`policy/specific-rule.ts`). `enforce`: refused, POLICY_NO_SPECIFIC_RULE, nothing runs.
   * `shadow` (when unset): the rollout period the item requires before enforcing, so no workspace is locked out on
   * upgrade; the call runs and its signed audit records `specificRule: 'would_deny'`, which turns the ledger query
   * (`specificRuleCoverage`) red. The live composition root sets this explicitly (`GATE_SPECIFIC_RULE_MODE`).
   */
  specificRuleMode?: 'enforce' | 'shadow';
  /**
   * Facts a governing table judges on that only the product's own data can supply, keyed by the table's name. Asked
   * for every call of a tool whose `governedBy` names the table, just before the policy step. Like a source tool's
   * `policyFacts` they sit under the gate's own facts, and a throw denies the call (POLICY_FACTS_UNAVAILABLE).
   *
   * Here and not on the definition: `register` refuses `policyFacts` on a
   * registered tool (one definition serves every workspace; per-run sources
   * build theirs for one), so the composition root, which owns the data,
   * supplies them per table. A gateway without them sends the table no facts,
   * and the table must then refuse rather than allow (fixtures.ts).
   */
  governingTableFacts?: Readonly<Record<string, GoverningTableFacts>>;
  /**
   * Called when the audit sink itself fails, for either record:
   *   - the WRITE-AHEAD record of an action (`recordStarted`): the action is
   *     refused with `AuditUnavailableError` and never runs unrecorded;
   *   - the OUTCOME record after a call: not propagated, because the call has
   *     already happened and its result is real.
   * Either way this hook is the only signal that auditing has stopped working.
   */
  onAuditError?: (error: unknown, entry: AuditRecord) => void;
  /**
   * Assert that the caller established workspace context before any tool runs.
   *
   * Injected rather than imported: this library must not know about the
   * backend's AsyncLocalStorage. The composition root supplies an
   * implementation that throws when there is no ambient context, or when the
   * ambient context belongs to a DIFFERENT workspace than the call targets.
   *
   * WHY THIS EXISTS. The same unscoped-context bug shipped four times — the
   * nightly jobs, the widget socket, the eval harness, and a prover — because
   * establishing context is a caller responsibility spread across eleven
   * callers, and a missing one does not fail. RLS returns ZERO ROWS, so the
   * agent reads an empty world and says "no services are configured" or
   * "nothing free that day" — sentences a correct agent might also say. That is
   * what let it survive review every time.
   *
   * REQUIRED, and that is the whole point.
   *
   * An optional guard is the same forgettable-caller-responsibility that caused the original bug, moved one level up.
   *
   * Required means the compiler names every construction site. A unit test with
   * no backend opts out by passing UNCHECKED_WORKSPACE_CONTEXT, which is
   * greppable and says what it is.
   */
  assertWorkspaceContext: (workspaceId: string) => void;
  /**
   * Pre-dispatch guards, run in order after the workspace-context assertion and
   * before any handler (see `PreDispatchGuard`). The composition root supplies
   * the mission-fencing guard here; a unit gateway with no missions omits it.
   * Any guard throwing refuses the call fail-closed, for every risk class.
   */
  preDispatchGuards?: readonly PreDispatchGuard[];
  /** Applied in order to every `forRun` result (see `RunToolsWrapper`). */
  runToolsWrappers?: readonly RunToolsWrapper[];
  /**
   * OC-GATE. When set, every call of a tool with an effect whose contract marks a `recipient` argument (R1) is judged
   * by the `outbound_contact` table on facts this reads once (suppression, recipient-local time, contacts in the
   * window); the decision goes into the signed audit record as `policy.contact`. An allowed contact is reserved in
   * the contact log before the handler runs. After a successful read, `observe` writes suppression for inbound
   * opt-outs and bounces.
   */
  outboundContact?: OutboundContactGate;
  /**
   * The fence a call carrying `runContext.automationTest` must pass before any effect. Absent, such a call is
   * refused: a test step never runs unfenced.
   */
  automationTestFence?: AutomationTestFence;
  /**
   * How much this workspace lets the agent do on its own, per tool.
   *
   * Optional: a gateway with no store runs every tool at the level it would
   * have run at before the ladder existed. Supplying it is what turns the
   * ladder on, and `resolveAutonomy` falls to ASSIST on any read failure — a
   * database blip must never silently grant autonomy nobody approved.
   */
  autonomyStore?: AutonomyStore;
  /**
   * Where a session's mode is read at call time (`session-mode.ts`). Absent: every session runs in the default mode.
   * A read failure is plan.
   */
  sessionModeStore?: SessionModeStore;
  /**
   * Whether measured evidence lets a tool act alone. When supplied, a
   * configured level 3 becomes level 2 (approval) unless the tool's workflow
   * has recent eval evidence meeting its risk tier's bar; unreadable evidence
   * does the same. See `autonomy-evidence.ts`.
   */
  autonomyCeiling?: AutonomyCeiling;
  /**
   * The per-action-class ceiling from the action ladder. Applied after the tool-level decision and can only lower it.
   * Off unless supplied. See action-ladder.ts.
   */
  actionLadder?: ActionLadderPort;
  /** Counts an action against the workspace's blast-radius caps. Level 3 only. */
  checkAutonomyCaps?: (input: {
    workspaceId: string;
    toolName: string;
    caps?: AutonomyCaps;
    args: Record<string, unknown>;
  }) => Promise<{ withinCaps: boolean; detail?: string }>;
  /**
   * Told when an approval-gated call is waiting for a decision. A NOTIFICATION:
   * the approval itself is recorded, bound, by `approvalStore.request` before
   * this is called (it used to be this hook's job, and the record it wrote
   * carried no binding). `args` are exposed args; `approval` is the card.
   */
  requestApproval?: (input: {
    workspaceId: string;
    toolName: string;
    approvalId: string;
    args: Record<string, unknown>;
    approval?: PendingApprovalCard;
  }) => Promise<void>;
  /**
   * Exact approvals (BUB-03, `invocation-approval.ts`).
   *
   * `key`: the server-held HMAC key (>= 32 bytes) for the arguments and binding
   * digests. Omitted, the gateway makes a random one, so its approvals cannot
   * outlive this instance --- that fails closed, and is why the live factory
   * derives a stable key.
   *
   * `policyFingerprint`: the workspace's current policy version. REQUIRED
   * whenever `policyEngine`/`policyChecker` is set: an approval that cannot tell
   * the policy it was given under from today's is refused
   * (`binding_unavailable`), not bound loosely.
   *
   * `ttlMs` (default one hour) and `now` (for tests) govern expiry.
   */
  approvalBinding?: {
    key?: ApprovalBindingKey;
    policyFingerprint?: PolicyFingerprintSource;
    ttlMs?: number;
    now?: () => number;
  };
  /**
   * Records that a level-3 action actually happened, so the hourly cap has
   * something to count.
   *
   * Without this the cap reads an empty table forever: enforced in tests and
   * dead in production, which is the same false-green shape as a
   * stored-but-unenforced cap, one layer further down.
   */
  recordAutonomousAction?: (input: { workspaceId: string; toolName: string }) => Promise<void>;
  /**
   * The ask/act boundary (`decision/boundary.ts`). Asked once per call, right after autonomy resolves; its decision
   * record goes into every audit record of the call and onto the approval card. An `ask` makes the call
   * approval-gated --- it never runs without a bound approval --- and an `act` removes no gate another rule requires.
   * A boundary that throws asks. Absent, calls run as before with no record.
   */
  askActBoundary?: AskActBoundaryLike;
  /**
   * rule `AA-TAINT`: `enforce` (the default everywhere) makes a tainted run's outward effect to a place the owner
   * never named ask; `shadow` records what it would have done and decides nothing; `off` leaves the rule out. The
   * environment value `TAINT_GATE` (off | shadow | enforce) sets it when this is left unset.
   */
  taintMode?: TaintMode;
  /**
   * mode. `shadow` (the default, also for an unset or unknown `TAINT_GATE_MODE`): the `outbound_taint` table judges
   * and the audit row says whether a person would have been asked, and the call runs. `enforce`: a target that came
   * only from third-party content goes to a person.
   */
  outboundTaintMode?: TaintMode;
  /**
   * rule 'writes_require_readback': when true, `register` refuses a `committing_write` or `high_risk` tool that
   * declares no `readBack` and is not on the dated grandfather set (`readback-grandfather.ts`). The live composition
   * root (agent-runtime.factory.ts) turns it on; a unit gateway built to test something else leaves it off.
   */
  requireReadBack?: boolean;
  /** Clock for the grandfather expiry (tests only). */
  readBackNow?: () => number;
  /** The grandfather set to test against (tests only: proves the mechanism still bites). Default: the module's own, which is empty. */
  readBackGrandfathered?: readonly string[];
  /** Time a tool's `readBack` may take before its verdict is `unreadable` (default READBACK_TIMEOUT_MS). */
  readBackTimeoutMs?: number;
  /**
   * Settle in-doubt native writes with `write_settle@1` (Phase 1 before the approval prompt, Phase 2 claim at the
   * write-ahead). OFF unless a caller passes 'on' (fail-safe at every root, review B-1): unset is today's behaviour
   * exactly. A composition root sets it from `WRITE_SETTLE_ENABLED` (`writeSettleModeFromEnv()`).
   * NO_WRITE_SETTLE_FOR_UNIT_TESTS stays as a greppable explicit 'off' for unit tests.
   */
  writeSettle?: 'on' | 'off';
  /**
   * The generic key-floor reader for a native tool that declares `keyFloor` (S3 wires the backend's `SELECT * FROM
   * <table> WHERE workspace_id = $1 AND <column> = $2 LIMIT 1` under RLS). Called in Phase 1 only, outside any lock,
   * and only when an attempt is in doubt, with that attempt's own key. Unset: no native tool is read, so every one is
   * `manual`.
   */
  keyFloorReader?: (input: { workspaceId: string; table: string; column: string; key: string }) => Promise<Record<string, unknown> | null>;
  /**
   * Replaces the pinned `KEY_FLOOR_ALLOW_LIST` (tests only). A declared `keyFloor` counts only when it equals the
   * tool's allow-list entry, so a fixture tool needs its own list. Never set in a composition root (grep spec).
   */
  keyFloorAllowListForTests?: Readonly<Record<string, KeyFloor>>;
  /**
   * Amendment 1 (SC0): the state-check reader for a native tool whose declared `stateCheck` equals its allow-list
   * entry (the backend's `createStateCheckReader`: declared columns only, through the handler's own read-only scope).
   * Called in Phase 1 only, outside any lock, only when an attempt BY THE SAME ACTOR is in doubt, and once more after
   * a guarded resend's 409 (row 3b). Unset: no tool is `state_check`, so every one stays `manual`.
   */
  stateCheckReader?: StateCheckReader;
  /** Replaces the pinned `STATE_CHECK_ALLOW_LIST` (tests only; never in a composition root). */
  stateCheckAllowListForTests?: Readonly<Record<string, StateCheckEntry>>;
  /** The clock `write_settle@2` reads for the bound and the window (tests only). */
  settleNow?: () => number;
}

/** No attempt in doubt and nothing done by the audit's account. */
const plan7 = (plan: SettlePlan): boolean => plan.decision.action === 'run';

/** What Phase 1 found and decided, kept for the claim (its `newestSeq` is the claim's `expectSeq`). */
interface SettlePlan {
  history: IntentHistory;
  read: SettleRead;
  /** The row the key-floor reader found (S2-FOUND). */
  found?: Record<string, unknown>;
  /** The state check this call was read with, and the row it saw (S2-HOLDS replies with it). */
  state?: { actionKey: string; decl: StateCheckDecl; row: Record<string, unknown> | null };
  decision: WriteSettleDecision;
}

/** The call's allow-listed state check, resolved once per call (absent = the call is not `state_check`). */
interface CallStateCheck {
  actionKey: string;
  decl: StateCheckDecl;
  userId: string;
  /** The arguments the read compares against: the tool's own parse of the call (a failed parse reads `unreadable`). */
  args: Record<string, unknown> | undefined;
}

/**
 * An explicit opt-out of the write settle, for unit tests whose hand-built audit sink has no `claimStarted`. Named so
 * every place it is off is greppable (the `UNCHECKED_WORKSPACE_CONTEXT` pattern).
 */
export const NO_WRITE_SETTLE_FOR_UNIT_TESTS = 'off' as const;

/** How long the gateway waits for a tool's `readBack` before the verdict is `unreadable`. */
export const READBACK_TIMEOUT_MS = 3_000;

/** An approval the gateway will act under: bound (spent at the one consumption point) or a legacy test fixture. */
type ApprovalGrant =
  | { kind: 'bound'; record: ApprovalRecord; bindingDigest: string }
  | { kind: 'legacy_test'; record: ApprovalRecord };

type ApprovalGate =
  | { kind: 'grant'; grant: ApprovalGrant }
  | { kind: 'replay'; stored: ToolInvocationResult; approvalId: string };

export class ToolGateway {
  /**
   * A configured level 3 is a request; measured evidence decides. Below the
   * ceiling the call runs at level 2, where a person approves it, which is the
   * same safe direction the terminal-tool clamp fails in.
   */
  /** Reads the ladder for this call. Any failure, or no workspace, is level 0 (refused). */
  private async actionLadderLevel(
    toolName: string,
    reversibility: 'reversible' | 'compensatable' | 'terminal',
    riskClass: string,
    workspaceId: string | undefined,
  ): Promise<LadderLevel> {
    if (!workspaceId) return 0;
    try {
      return await this.dependencies.actionLadder!.levelFor(workspaceId, toolName, { reversibility, riskClass });
    } catch (error) {
      console.warn(`[action-ladder] ${toolName} @ ${workspaceId}: unreadable, refused: ${logSafeError(error)}`);
      return 0;
    }
  }

  /**
   * Records the outcome the tool's own read-back gives, for an acting tool only. A failure to record is logged, not
   * thrown: the effect already happened, and the call's own result must not change because the ledger was
   * unreachable.
   */
  private async recordLadderOutcome(
    definition: ToolDefinition<any>,
    runContext: RunContext,
    intentKey: string | undefined,
    value: unknown,
    error: unknown,
  ): Promise<void> {
    const port = this.dependencies.actionLadder;
    if (!port || definition.riskClass === 'read' || !runContext.workspaceId) return;
    const outcome = readBackOutcome(value, error);
    if (!outcome) return;
    try {
      await port.recordOutcome(
        runContext.workspaceId,
        definition.name,
        { reversibility: definition.reversibility, riskClass: definition.riskClass },
        outcome,
        (intentKey ?? runContext.runId ?? 'no-ref').slice(0, 200),
      );
    } catch (err) {
      console.warn(`[action-ladder] ${definition.name} @ ${runContext.workspaceId}: ${outcome} not recorded: ${logSafeError(err)}`);
    }
  }

  /**
   * The denial breaker's demotion signal to the DM-1 action ladder for one action class. A rule-driven consequence of
   * the run ending on `denial_limit`, never a model's. Contained like recordLadderOutcome: a throw changes nothing
   * else, and the result says it was not recorded.
   */
  async recordDenialLimit(
    definition: Pick<ToolDefinition<any>, 'name' | 'reversibility' | 'riskClass'>,
    runContext: RunContext,
    ref: string,
  ): Promise<'recorded' | 'no_ladder' | 'not_recorded'> {
    const port = this.dependencies.actionLadder;
    if (!port || !runContext.workspaceId) return 'no_ladder';
    try {
      await port.recordOutcome(
        runContext.workspaceId,
        definition.name,
        { reversibility: definition.reversibility, riskClass: definition.riskClass },
        'denial_limit',
        ref.slice(0, 200),
      );
      return 'recorded';
    } catch {
      // Reported by the caller: the run's onDenialLimit event carries `ladder: 'not_recorded'`.
      return 'not_recorded';
    }
  }

  private async earnedAutonomy<T extends { level: AutonomyLevel; configured: boolean; reason?: string }>(
    autonomy: T,
    toolName: string,
  ): Promise<T> {
    const ceiling = this.dependencies.autonomyCeiling;
    if (!ceiling || !autonomy.configured || autonomy.level !== AUTONOMY_GUARDRAILED) return autonomy;
    let verdict: Ceiling;
    try {
      verdict = await ceiling.ceilingFor(toolName);
    } catch (error) {
      verdict = {
        maxLevel: AUTONOMY_APPROVAL_REQUIRED,
        reason: `autonomy evidence unreadable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (verdict.maxLevel >= AUTONOMY_GUARDRAILED) return autonomy;
    return { ...autonomy, level: AUTONOMY_APPROVAL_REQUIRED, reason: `level 3 not earned, approval required: ${verdict.reason}` };
  }

  private readonly tools = new Map<string, ToolDefinition<any>>();
  private readonly sources: ToolSource[] = [];
  /** Guards carried by sources, run after `preDispatchGuards`. */
  private readonly sourceGuards: PreDispatchGuard[] = [];
  private readonly rateLimitBuckets = new Map<string, number[]>();
  private readonly bindingKey: ApprovalBindingKey;
  /** TB-2c attempt 3 (carve-out): Main's per-call audit read-back for governed exec tools. Bound at registration. */
  private governedAuditReadBack?: GovernedAuditCounter;
  private readonly approvalTtlMs: number;

  constructor(private readonly dependencies: ToolGatewayDependencies) {
    // I10/J13: an edited cell of write_settle@2 (or of the kept @1) stops the gateway from starting.
    assertWriteSettlePinned();
    this.bindingKey = assertApprovalBindingKey(dependencies.approvalBinding?.key ?? randomBytes(32));
    const ttlMs = dependencies.approvalBinding?.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_APPROVAL_TTL_MS) {
      throw new ApprovalBindingError(`approval ttlMs must be between 1 and ${MAX_APPROVAL_TTL_MS}`);
    }
    this.approvalTtlMs = ttlMs;
  }

  private approvalNow(): number {
    return (this.dependencies.approvalBinding?.now ?? Date.now)();
  }

  /**
   * Tool definitions currently registered. The agent needs these to build the
   * schemas it offers the model — it must never read the private map directly.
   */
  list(): ToolDefinition<any>[] {
    return [...this.tools.values()];
  }

  /**
   * `args` as they may appear OUTSIDE the handler call: the tool's declared
   * sensitive paths (`ToolDefinition.sensitiveArgs`) replaced by the
   * placeholder. For callers that hold a model's raw tool call and put it
   * somewhere --- an event, a transcript, a synthesized result --- so they
   * apply the SAME contract the gateway does rather than a copy of it. An
   * unregistered tool has no contract, so its args come back unchanged.
   */
  exposeArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
    return resolveSensitiveExposure(this.tools.get(toolName)?.sensitiveArgs, args).expose(args);
  }

  register<TArgs extends Record<string, unknown>>(definition: ToolDefinition<TArgs>): void {
    if (definition.argsScoping === 'external') {
      throw new Error(`${definition.name}: only per-run source tools may skip tenant argument scoping`);
    }
    if (definition.ownerAutonomy !== undefined || definition.policyFacts) {
      throw new Error(`${definition.name}: only per-run source tools may carry an owner setting or policy facts`);
    }
    if (definition.commitView) throw new Error(`${definition.name}: only per-run source tools may carry a commit view`);
    this.assertDefinition(definition);
    // E1/E6/J14: a connector may not declare a state check; a declared guard's argument must be required.
    const stateCheckProblems = stateCheckRegistrationProblems(definition as never, isConnectorVendor(definition.vendor));
    if (stateCheckProblems.length > 0) throw new Error(stateCheckProblems.join('; '));
    // 'writes_require_readback', registration time. Registered built-ins only: a per-run source tool (an outside
    // connector) is verified by its contract's own read-back (connectors/), not by this rule.
    if (this.dependencies.requireReadBack
      && (definition.riskClass === 'committing_write' || definition.riskClass === 'high_risk')
      && !definition.readBack
      && !isReadBackGrandfathered(definition.name, (this.dependencies.readBackNow ?? Date.now)(), this.dependencies.readBackGrandfathered)) {
      throw new Error(`${definition.name}: rule ${READBACK_RULE}: a ${definition.riskClass} tool must declare readBack (an exact read of what it stored), or be on the dated grandfather set`);
    }
    this.tools.set(definition.name, definition);
  }

  /**
   * Adds a source of per-run tools. Registered tools are unaffected: a run
   * with no sources gets exactly the registered tools, as before.
   */
  addSource(source: ToolSource): void {
    if (!/^[a-z][a-z0-9_]*__$/.test(source.prefix)) {
      throw new Error(`tool source ${source.name}: prefix must look like "name__"`);
    }
    this.sources.push(source);
    if (source.guard) this.sourceGuards.push(source.guard);
  }

  /**
   * The tools of one run. Each source is asked once; a source that fails is
   * listed in `unavailable` rather than failing the run, and a tool that
   * breaks the contract (wrong prefix, a name already taken, a definition
   * `register` would refuse) is left out. Tools resolved for one workspace
   * cannot be invoked for another.
   */
  /** Binds the audit read-back that governed exec tools use on every `forRun` invoke (TB-2c attempt 3). */
  bindGovernedAuditReadBack(readBack: GovernedAuditCounter): void {
    this.governedAuditReadBack = readBack;
  }

  async forRun(runContext: RunContext): Promise<RunTools> {
    const extra = new Map<string, ToolDefinition<any>>();
    const unavailable: RunTools['unavailable'] = [];
    for (const source of this.sources) {
      let definitions: ToolDefinition<any>[];
      try {
        definitions = await source.list(runContext);
      } catch {
        unavailable.push({ source: source.name, reason: 'unavailable' });
        continue;
      }
      for (const definition of definitions) {
        if (!definition.name.startsWith(source.prefix) || this.tools.has(definition.name) || extra.has(definition.name)) continue;
        try {
          this.assertDefinition(definition);
        } catch (error) {
          // Never skip silently: the run lists the refusal, so the model is told instead of meeting "Unknown tool" later.
          unavailable.push({ source: definition.name, reason: `refused: ${error instanceof Error ? error.message : 'invalid tool definition'}` });
          continue;
        }
        extra.set(definition.name, definition);
      }
    }
    const lookup = (name: string) => this.tools.get(name) ?? extra.get(name);
    const workspaceId = runContext.workspaceId;
    // TB-2c attempt 3: one audit gate per run, used only for registered governed exec tools (flag off: nothing changes).
    const governedAudit = createGovernedAuditGate(this.governedAuditReadBack);
    let tools: RunTools = {
      list: () => [...this.tools.values(), ...extra.values()],
      exposeArgs: (toolName, args) => resolveSensitiveExposure(lookup(toolName)?.sensitiveArgs, args).expose(args),
      auditArgs: (toolName, args, context) => { const definition = lookup(toolName); return definition ? this.auditView(definition, args, context).exposedArgs : null; },
      // m3: the same first check invokeResolved makes (outboundBlocked), its reason scrubbed the same way; pure.
      outboundRefusal: (toolName, args, context) => {
        const definition = lookup(toolName);
        if (!definition) return null;
        const { outbound, sensitive } = this.auditView(definition, args, context);
        return outbound.ok ? null : { code: outbound.decision.code, message: scrubSensitiveText(outbound.decision.message, sensitive.secrets) };
      },
      invoke: (toolName, args, context, options) => {
        if (extra.has(toolName) && context.workspaceId !== workspaceId) {
          return Promise.reject(new Error(`Tool ${toolName} was resolved for another workspace`));
        }
        if (GOVERNED_AUDIT_TOOL_NAMES.has(toolName) && lookup(toolName)) {
          return governedAudit.invoke((name, a, c) => this.invokeResolved(name, a, c, lookup, options), toolName, args, context);
        }
        return this.invokeResolved(toolName, args, context, lookup, options);
      },
      unavailable,
      sourced: new Set(extra.keys()),
    };
    for (const wrap of this.dependencies.runToolsWrappers ?? []) tools = await wrap(tools, runContext);
    return tools;
  }

  private assertDefinition(definition: ToolDefinition<any>): void {
    // A class the gate does not know is decided by no rule: refuse the tool.
    if (!KNOWN_RISK_CLASSES.has(definition.riskClass) || !KNOWN_REVERSIBILITY.has(definition.reversibility)) {
      throw new Error(`${definition.name}: unknown risk or reversibility class`);
    }
    if (definition.riskClass === 'reversible_write' && !definition.undo) {
      throw new Error('reversible_write tools require an undo descriptor');
    }
    if (definition.riskClass === 'escalate' && !definition.fallback) {
      throw new Error('escalate tools require a fallback descriptor');
    }
    // A write retried without first checking whether it already took effect
    // performs it twice whenever the first attempt landed but reported an error.
    if (definition.riskClass !== 'read' && (definition.retry?.maxAttempts ?? 1) > 1 && !definition.postcondition) {
      throw new Error(`${definition.name}: a write tool that retries must declare a postcondition, so a retry never repeats an effect that already happened`);
    }
    validateSensitiveArgsContract(definition.name, definition.sensitiveArgs);
    // GAP 4 WS-3a: a declared world fact is read through the governing table's
    // facts reader. Without a table, or a gateway without a reader for it, the
    // fact could never be read: refuse the tool now rather than at every call.
    if (definition.decidesOn?.length) {
      if (!definition.governedBy) {
        throw new Error(`${definition.name}: a tool that decides on world facts must name its governing table`);
      }
      if (!this.governingTableFactsFor(definition.governedBy)) {
        throw new Error(`${definition.name}: no facts reader for ${definition.governedBy}, so its world facts could never be read`);
      }
      const seen = new Set<string>();
      for (const decl of definition.decidesOn) {
        if (typeof decl?.predicate !== 'string' || !decl.predicate || typeof decl.entityArg !== 'string' || !decl.entityArg || seen.has(decl.predicate)) {
          throw new Error(`${definition.name}: each world fact needs a predicate and an entity argument, once each`);
        }
        seen.add(decl.predicate);
      }
    }
  }

  async invoke<TArgs extends Record<string, unknown>>(
    toolName: string,
    args: TArgs,
    runContext: RunContext,
    options?: InvokeOptions,
  ): Promise<ToolInvocationResult> {
    // TB-2c attempt 4 (finding 5): the public entry (the approvals service's path) runs the same Main audit gate as forRun().invoke.
    // One gate per call here: nothing is poisoned across calls on this path.
    const lookup = (name: string) => this.tools.get(name);
    if (GOVERNED_AUDIT_TOOL_NAMES.has(toolName) && lookup(toolName)) {
      return createGovernedAuditGate(this.governedAuditReadBack).invoke((name, a, c) => this.invokeResolved(name, a, c, lookup, options), toolName, args, runContext);
    }
    return this.invokeResolved(toolName, args, runContext, lookup, options);
  }

  /**
   * Build the commit view and hand it to the sink; nothing here can refuse, delay past the hook, or change the call.
   * Returns the call's `once` key K when the view has one (it goes on the call's audit lines), else undefined. A
   * throw from the hook gives no K; a throw from the sink does not take the K away.
   */
  private async handCommitView(
    definition: ToolDefinition<any>,
    validatedArgs: Record<string, unknown>,
    sensitive: { expose: (args: Record<string, unknown>) => Record<string, unknown>; secrets: readonly string[] },
    runContext: RunContext,
  ): Promise<string | undefined> {
    const sink = this.dependencies.commitViewSink!;
    let view: CommitViewWithPlan;
    try {
      view = await definition.commitView!({ args: validatedArgs, context: runContext, sensitivePaths: definition.sensitiveArgs?.paths ?? [] });
    } catch (error) {
      try {
        sink({ toolName: definition.name, context: runContext, failed: error instanceof Error ? error.name : 'error' });
      } catch {
        // A sink that throws changes nothing about the call.
      }
      return undefined;
    }
    try {
      sink({ toolName: definition.name, context: runContext, view: scrubSensitiveValue({ ...view, serverArgs: sensitive.expose(view.serverArgs) }, sensitive.secrets) });
    } catch {
      // A sink that throws changes nothing about the call.
    }
    const once = view.once;
    return once !== undefined && 'key' in once && isOnceKey(once.key) ? once.key : undefined;
  }

  /**
   * R3-1: the copies of a call's args invokeResolved works from, built in ONE place for RunTools.auditArgs,
   * RunTools.outboundRefusal and invokeResolved. Pure: reads, records and runs nothing. m1: the audit line signs
   * redactValue(exposedArgs, [resolvedCredential]) (auditEntryFor), so it differs from auditArgs exactly where the
   * value of the credential resolved for the call appears in the args.
   */
  private auditView(definition: ToolDefinition<any>, args: Record<string, unknown>, runContext: RunContext) {
    // Tenant scoping for internal tools; source tools that talk to an outside
    // system get the model's arguments unchanged (see ToolDefinition.argsScoping).
    const scopedArgs = definition.argsScoping === 'external' ? { ...args } : this.scopeArgs(args, runContext);
    const outbound = outboundGate(scopedArgs, definition.name, declaredSensitivePaths(definition.sensitiveArgs, scopedArgs));
    const shownArgs = outbound.ok ? scopedArgs : outbound.safeArgs;
    const sensitive = resolveSensitiveExposure(definition.sensitiveArgs, shownArgs);
    const exposedArgs = sensitive.expose(shownArgs);
    return { scopedArgs, outbound, shownArgs, sensitive, exposedArgs };
  }

  private async invokeResolved<TArgs extends Record<string, unknown>>(
    toolName: string,
    args: TArgs,
    runContext: RunContext,
    lookup: (name: string) => ToolDefinition<any> | undefined,
    options?: InvokeOptions,
  ): Promise<ToolInvocationResult> {
    const definition = lookup(toolName);
    if (!definition) {
      throw new Error(`Unknown tool: ${toolName}`);
    }
    // A harness-only tool (the handoff the agent loop asks for after a denial limit or a defer) runs only from the
    // harness's own call, never from a model or an MCP client naming it. Refused before anything is read or run.
    if (definition.harnessOnly && runContext.harnessCall !== true) {
      return {
        toolName: definition.name,
        outcome: 'blocked',
        code: 'tool_not_allowed',
        reason: `Tool ${definition.name} is not permitted for this run`,
        latencyMs: 0,
        workspaceId: runContext.workspaceId,
        riskClass: definition.riskClass,
        args: {},
      };
    }

    // BEFORE the try, deliberately. Inside it, the catch below re-throws for
    // most tools but converts an error into a ToolEscalatedResult for a tool
    // with riskClass 'escalate' and a fallback — and a missing workspace
    // context must never be softened into a plausible escalation. It has to
    // throw for every tool class, every time.
    this.dependencies.assertWorkspaceContext(runContext.workspaceId);

    // On the same before-the-try reasoning: a call outside the run's tool cap, or one that would schedule from a run
    // an automation started, throws for every risk class with nothing read, recorded, spent or run.
    try {
      assertWithinCap(definition, runContext);
    } catch (error) {
      // A crew child's call outside the cap it inherited is refused here, before the guards, so no guard would write
      // the row. Write the blocked row the way CrewScopeGuard does for its own refusals. Other runs keep the
      // behaviour: refused, nothing recorded.
      if (error instanceof ToolCapError && runContext.crewGrant !== undefined) {
        const entry: AuditRecord = {
          toolName: definition.name,
          args: {},
          outcome: 'blocked',
          latencyMs: 0,
          workspaceId: runContext.workspaceId,
          riskClass: definition.riskClass,
          error: error.message,
          authority: authorityOf(runContext),
          policy: { decision: 'denied', code: error.code, rules: [{ table: CREW_DELEGATE_RULE, version: 1, rule: error.code }] },
        };
        try {
          await this.dependencies.auditSink?.record(entry);
        } catch (auditError) {
          this.dependencies.onAuditError?.(auditError, entry);
        }
      }
      throw error;
    }
    // L0 (mac/ui-linear): a person-initiated call is honoured only for an opted-in tool on a plain operator run.
    assertPersonInitiated(definition, runContext);

    // The pre-dispatch guard chain (P8 fencing today), on the same before-the-try
    // reasoning as the assertion above: a refusal from a guard — e.g. a mission
    // worker whose lease was reclaimed — must throw for every risk class, never
    // be softened into an escalation. This runs for registered and source tools
    // alike, because both reach this method.
    for (const guard of [...(this.dependencies.preDispatchGuards ?? []), ...this.sourceGuards]) {
      await guard.check({ toolName: definition.name, riskClass: definition.riskClass, runContext, vendor: definition.vendor });
    }

    const startedAt = Date.now();
    // The taint rule's reading of this call's outbound targets (null: not judged).
    const taintMode: TaintMode = this.dependencies.outboundTaintMode ?? taintModeOf(process.env.TAINT_GATE_MODE);
    const taint = taintMode !== 'off' && (definition.riskClass === 'committing_write' || definition.riskClass === 'high_risk')
      ? taintVerdict(definition, options?.taint)
      : null;
    const taintLines = taint ? taintCardLines(taint) : [];
    let taintAudit: NonNullable<NonNullable<AuditRecord['policy']>['taint']> | undefined;
    // R3-1: scopedArgs, outbound, sensitive and exposedArgs come from auditView, the one function RunTools.auditArgs
    // also uses; the line signs them with the resolved credential redacted. (shownArgs is built inside auditView;
    // nothing below read it, so it is not unpacked here.)
    const { scopedArgs, outbound, sensitive, exposedArgs } = this.auditView(definition, args as Record<string, unknown>, runContext);
    // THE SENSITIVE-ARGUMENT CONTRACT (`sensitive-args.ts`). From here on,
    // `scopedArgs` / `validatedArgs` go to the HANDLER ONLY. Every other copy
    // --- result, audit, idempotency, policy, caps, approval request, credential resolver --- is `exposedArgs`, and
    // every string that leaves this method has `sensitive.secrets` scrubbed from it. The arguments the handler will
    // send, unredacted, scanned before anything stores, shows or sends them. A refusal's copy has the flagged values
    // withheld, and every copy below is built from it. AT-0b Q2: a value at a path THIS tool declares sensitive by
    // design is allowed there only, and recorded by kind and position in the signed audit record
    // (`policy.sensitiveAllowed`).
    const sensitiveAllowed: OutboundAllowed[] = [...(outbound.allowed ?? [])];
    const scrubText = (text: string): string => scrubSensitiveText(text, sensitive.secrets);
    // Exactly-once is per INTENT. The run key is per message turn, and one turn
    // may legitimately make two different writes ("book 3pm and 5pm"); keyed on
    // the run alone, the second was answered with the first's result. The
    // intent adds a hash of the exposed arguments (never secret values), so the
    // same write replays and a different one runs. The handler receives it
    // too, so the database floor (a unique index on the key) is per intent.
    const intentKey = runContext.idempotencyKey
      ? intentKeyFor(runContext.idempotencyKey, definition.name, exposedArgs)
      : undefined;
    let handlerContext: RunContext = intentKey ? { ...runContext, idempotencyKey: intentKey } : runContext;
    // Whether this call is settled by write_settle (a native write the gateway replays on intent, or since S4 a
    // connector write HX-5 guards), its class and window, the Phase 1 plan, and what the signed rows say about a
    // settle this call made. A step of an automation test is outside it: AB-1's per-step claim (the fence's
    // `dispatchClaim`) already holds an unconfirmed test write until it is reconciled, and records a person's "it did
    // not happen". Two holds on one write would keep it held after that person settled it. A connector write HX-5
    // guards is settled by the same claim (its match names the call's own reference).
    const connectorMatch = intentKey !== undefined && !runContext.automationTest ? this.connectorSettleMatch(definition, exposedArgs) : null;
    const settleInScope = intentKey !== undefined && !runContext.automationTest && this.settleInScope(definition, connectorMatch);
    // The call's allow-listed state check. It needs the reader and the verified actor (C2: no userId = manual).
    const callStateCheck = settleInScope ? this.callStateCheckOf(definition, scopedArgs, runContext) : undefined;
    const settleShape = settleInScope ? this.settleShapeFor(definition, callStateCheck !== undefined) : undefined;
    const settleQuery: IntentQuery | undefined = settleShape && intentKey
      ? {
        intentKey, digest: intentDigestOf(intentKey) ?? '', toolName: definition.name, windowMs: settleShape.windowMs,
        // E4/C2: a state-check call is settled only by an attempt of the same actor.
        ...(settleShape.cls === 'state_check' && callStateCheck ? { actorUserId: callStateCheck.userId } : {}),
        // HX-5's match by the connector's own reference (`args @> ref`), no window (B2).
        ...(connectorMatch?.ref !== undefined ? { ref: connectorMatch.ref } : {}),
      }
      : undefined;
    let settleAudit: { settles: string; sentUnderKey: string; settleRule: string } | undefined;
    if (definition.receiptScope === 'actor' && !runContext.userId) throw new ToolValidationError('actor-scoped receipts require a userId');
    const intentStoreKey = intentKey ? definition.receiptScope === 'actor'
      ? this.idempotencyStoreKey(definition.name, runContext.workspaceId, JSON.stringify(['actor-receipt-v1', runContext.userId, intentKey]))
      : this.idempotencyStoreKey(definition.name, runContext.workspaceId, intentKey) : undefined;
    // One id per invocation, on both its audit records and its result: a run
    // key is deliberately reusable (a retried turn, a widget conversation), so
    // it cannot say which execution a signed row belongs to. This can.
    const callId = randomUUID();
    let resolvedCredential: string | undefined;
    // What a `waitsForPerson` handler reported for THIS call, summed.
    const personWait = { ms: 0 };
    let result: ToolInvocationResult | undefined;
    let auditErrorMessage: string | undefined;
    let policyAudit: NonNullable<AuditRecord['policy']> = { decision: 'not_checked' };
    let ownerSetting: { level: number; setBy: 'owner' } | undefined;
    // The session mode, on every record from the first one (a refusal before the ladder still names it); its level and
    // rule fill in below.
    let modeAudit: SessionModeAudit = await resolveSessionMode(this.dependencies.sessionModeStore, runContext);
    // The approval this call ran (or replayed) under, for the audit record.
    let usedApprovalId: string | undefined;
    // The call's ask/act decision and its record (absent with no boundary).
    let askAct: AskActDecision | undefined;
    // The call's `once` key K, from its commit view; on the started and outcome lines when set.
    let onceKey: string | undefined;
    // The handler ran once and threw an error the connector source marked as thrown before the write was sent. Only
    // then does the result line of a call with K say `notSent: true`.
    let handlerNotSent = false;
    const handlerRuns = { n: 0 };
    // One shape for both records: the write-ahead before an action runs and
    // the outcome after. Reads the variables above when called, not now.
    const auditEntryFor = (outcome: AuditRecord['outcome'], error?: string): AuditRecord => ({
      toolName: definition.name,
      args: redactValue(exposedArgs, [resolvedCredential]),
      outcome,
      latencyMs: Date.now() - startedAt,
      workspaceId: runContext.workspaceId,
      riskClass: definition.riskClass,
      idempotencyKey: runContext.idempotencyKey,
      error,
      authority: authorityOf(runContext, usedApprovalId),
      policy: {
        ...(ownerSetting ? { ...policyAudit, autonomy: ownerSetting } : policyAudit),
        ...(sensitiveAllowed.length > 0 ? { sensitiveAllowed: sensitiveAllowed.map((a) => ({ ...a })) } : {}),
        ...(askAct ? { decisionRecord: withGateTables(askAct.record, policyAudit.rules) } : {}),
        ...(taintAudit ? { taint: { ...taintAudit, paths: [...taintAudit.paths], sources: taintAudit.sources.map((s) => ({ ...s })) } } : {}),
        ...(onceKey !== undefined ? { [ONCE_KEY_FIELD]: onceKey } : {}),
        ...(onceKey !== undefined && handlerNotSent ? { [ONCE_NOT_SENT_FIELD]: true as const } : {}),
      },
      sessionMode: { ...modeAudit },
      ...(intentKey ? { intentKey } : {}),
      callId,
    });
    // The signed rows of a call that settled an earlier attempt name it and the key the handler got.
    const auditEntryWithSettle = (outcome: AuditRecord['outcome'], error?: string): AuditRecord => {
      const entry = auditEntryFor(outcome, error);
      return settleAudit ? { ...entry, policy: { ...(entry.policy ?? { decision: 'not_checked' as const }), ...settleAudit } } : entry;
    };

    try {
      // An outside tool's action names the member AND the tool, or it does not run. First in the audited try, so the
      // refusal is recorded.
      if (runContext.actorClient !== undefined && definition.riskClass !== 'read') {
        const missing = unnamedActor(runContext.actorClient);
        if (missing.length > 0) throw new ActorUnnamedError(missing);
      }
      if (!outbound.ok) {
        result = this.outboundBlocked(outbound.decision, exposedArgs, startedAt, definition, runContext, scrubText);
        policyAudit = { decision: 'denied', code: outbound.decision.code, rules: [outbound.decision.rule] };
        return result;
      }
      // THE AUTONOMY LADDER. Resolved from configuration at CALL time and
      // enforced here, not in the prompt — the same reason the context assertion
      // lives here: the model cannot talk its way past a check it never sees.
      //
      // Levels 0 and 1 mean the agent may propose but must not act. The tool is
      // also filtered out of the schema list the model sees (see Agent), so this
      // is the second line rather than the only one: a model that names the tool
      // anyway still cannot run it.
      //
      // Inside the audited try so a fail-closed denial still lands in the tool audit trail exactly once (same finally
      // as success / policy / handler paths). The business owner's own setting wins over the workspace default and the
      // earned-autonomy ceiling; reversibility still clamps it. A Crew run is lowered to its grant's ceiling, after
      // every other source of the level (owner setting, workspace row, earned evidence). It can only lower: min(),
      // never a raise.
      const autonomyBeforeLadder = crewCeilingOf(definition.ownerAutonomy !== undefined
        ? ownerAutonomyFor(definition.ownerAutonomy, definition.reversibility)
        : await this.earnedAutonomy(
          await resolveAutonomy(
            this.dependencies.autonomyStore,
            runContext.workspaceId,
            definition.name,
            definition.reversibility,
          ),
          definition.name,
        ), runContext);
      // The action ladder can lower the decision above, never raise it. Reads are exempt, as in the tool-level gate.
      // (AT-0c: T's crew ceiling and the ladder both only lower.)
      const autonomyAfterLadder = definition.riskClass !== 'read' && this.dependencies.actionLadder
        ? applyLadderToAutonomy(
          autonomyBeforeLadder,
          await this.actionLadderLevel(definition.name, definition.reversibility, definition.riskClass, runContext.workspaceId),
          definition.name,
        )
        : autonomyBeforeLadder;
      // The session mode is the last lowering step: min(), never a raise. Reads are exempt, as for the ladder: a read
      // performs nothing. L0 (wave B merge): a person's own action is not an agent acting alone. The ladder, the
      // session mode and the ask/act boundary are about what an agent may do unasked; a person who typed and clicked
      // has asked. Everything else (policy table, idempotency, guards, read-back, the signed row) still runs below. A
      // workspace API key is a standing write grant its owner or admin made in Settings > Developer, re-checked
      // (scope, role, revocation) on every request. Its call is NOT a person's click (no personInitiated; the signed
      // row names the key as its client and says nothing of a person), and it is not an agent acting unasked either:
      // the three agent limits below are skipped for it exactly as for a click, on the same narrow conditions
      // (standingKeyGrant). Unchanged from before this fix, when a key's write was sent as a click.
      const keyGrant = standingKeyGrant(definition, runContext);
      const person = runContext.personInitiated === true || keyGrant;
      let autonomy = person
        ? { level: AUTONOMY_GUARDRAILED, configured: false, clamped: false } as typeof autonomyAfterLadder
        : autonomyAfterLadder;
      if (definition.riskClass === 'read') {
        modeAudit = { ...modeAudit, rule: `${modeAudit.rule}; a read is not limited by the mode` };
      } else if (person) {
        modeAudit = { ...modeAudit, rule: `${modeAudit.rule}; ${keyGrant ? "a member's API key (a standing grant)" : "a person's own action"} is not limited by the mode` };
      } else {
        const moded = applySessionMode(autonomyAfterLadder, modeAudit, definition.reversibility);
        autonomy = moded.autonomy;
        modeAudit = moded.audit;
      }
      if (definition.ownerAutonomy !== undefined) ownerSetting = { level: autonomy.level, setBy: 'owner' };
      if (autonomy.reason) {
        console.warn(`[autonomy] ${definition.name} @ ${runContext.workspaceId}: ${autonomy.reason}`);
      }
      // DM-2 THE ASK/ACT BOUNDARY: deterministic rules, a second model only for the rest, `ask` on any failure.
      // Decided before any refusal below, so every audited proposal carries its record. What this run has taken in and
      // where the call lands, from the run's own state (never the model).
      const taintFacts: RunTaintFacts = runTaintFactsFor(this.taintMode(), definition, exposedArgs, runContext.taint);
      if (this.dependencies.askActBoundary && !person) {
        const askInput: AskActInput = {
          definition,
          args: exposedArgs,
          taint: taintFacts,
          ...(ownerSetting && (ownerSetting.level === 2 || ownerSetting.level === 3) ? { ownerLevel: ownerSetting.level } : {}),
        };
        try {
          askAct = await this.dependencies.askActBoundary.decide(askInput);
        } catch {
          askAct = boundaryThrewDecision(askInput);
        }
        if (askAct?.verdict !== 'ask' && askAct?.verdict !== 'act') askAct = boundaryThrewDecision(askInput);
      }
      // When the ladder is wired (`configured`), levels 0 and 1 block tools that
      // ACT. Reads are exempt: assist/recommend mean "may propose, must not
      // perform", and a read performs nothing.
      if (autonomy.configured && definition.riskClass !== 'read'
          && autonomy.level < AUTONOMY_APPROVAL_REQUIRED) {
        throw new AutonomyLevelTooLowError(definition.name, autonomy.level);
      }

      // A tool that acts must name the table that governs it, so every action can name the rule that allowed it. Only
      // where a policy layer exists: without one nothing can decide (test harnesses); the live gateway always has one
      // (agent-runtime.approval-wiring.spec.ts).
      const hasPolicyLayer = Boolean(this.dependencies.policyEngine || this.dependencies.policyChecker);
      if (hasPolicyLayer && definition.riskClass !== 'read' && !definition.governedBy) {
        policyAudit = { decision: 'denied', code: 'POLICY_UNGOVERNED' };
        const blocked: ToolBlockedResult = {
          toolName: definition.name,
          outcome: 'blocked',
          latencyMs: Date.now() - startedAt,
          workspaceId: runContext.workspaceId,
          riskClass: definition.riskClass,
          idempotencyKey: runContext.idempotencyKey,
          args: exposedArgs,
          reason: `${definition.name} names no rules table, so this workspace's rules cannot decide it; the call was not made.`,
          code: 'POLICY_UNGOVERNED',
        };
        result = blocked;
        return blocked;
      }

      // A tool that names its governing table (connector contracts, C1-RZP) never has an effect without that table
      // active in this workspace. Checked before the approval gate, so nobody is asked to approve a call that could
      // not run, and failing closed when no engine can confirm the table. Each way of not confirming the table keeps
      // its own code: no workspace, an unreadable store, or the table simply not installed.
      const governing = definition.governedBy && definition.riskClass !== 'read'
        ? (!runContext.workspaceId ? 'no_workspace' : await this.governingTable(definition.governedBy, runContext.workspaceId))
        : 'active';
      if (governing !== 'active') {
        const code = governing === 'no_workspace' ? 'POLICY_MISSING_WORKSPACE'
          : governing === 'unreadable' ? 'POLICY_STORE_ERROR'
            : 'POLICY_TABLE_MISSING';
        policyAudit = { decision: 'denied', code };
        const blocked: ToolBlockedResult = {
          toolName: definition.name,
          outcome: 'blocked',
          latencyMs: Date.now() - startedAt,
          workspaceId: runContext.workspaceId,
          riskClass: definition.riskClass,
          idempotencyKey: runContext.idempotencyKey,
          args: exposedArgs,
          reason: governing === 'missing'
            ? `No rules are installed for ${definition.name} in this workspace (table ${definition.governedBy}); the call was not made.`
            : `The rules for ${definition.name} could not be confirmed (${code}); the call was not made.`,
          code,
        };
        result = blocked;
        return blocked;
      }

      if (definition.riskClass === 'read' && definition.rateLimit) {
        this.enforceRateLimit(definition, runContext.workspaceId);
      }

      // Does a person have to decide? ONE determination for both reasons a call
      // can need one: level 2 turns ANY acting tool into an approval-gated one
      // (autonomy is the workspace's trust in this tool, not only its declared
      // risk), and a `high_risk` tool always needs one. These used to be two
      // branches that each looked the approval up; a `high_risk` tool at level 2
      // checked it twice. Now there is one gate below and one consumption point.
      const approvalGated =
        (autonomy.configured && autonomy.level === AUTONOMY_APPROVAL_REQUIRED && definition.riskClass !== 'read')
        || definition.riskClass === 'high_risk'
        || askAct?.verdict === 'ask';

      // Level 3: act alone, but only inside the configured blast radius.
      if (autonomy.configured && autonomy.level === AUTONOMY_GUARDRAILED) {
        const capCheck = await this.dependencies.checkAutonomyCaps?.({
          workspaceId: runContext.workspaceId,
          toolName: definition.name,
          caps: autonomy.caps,
          args: exposedArgs,
        });
        if (capCheck && !capCheck.withinCaps) {
          // Over cap does not silently proceed and does not silently drop — it
          // needs a human, which is the same place level 2 sends it.
          throw new AutonomyCapExceededError(definition.name, capCheck.detail ?? 'cap exceeded');
        }
      }

      if (definition.riskClass === 'committing_write' && !runContext.idempotencyKey) {
        throw new ToolValidationError('committing_write tools require an idempotencyKey');
      }
      // 1, outside any lock and BEFORE the approval prompt (D7): the doubt/done reads, the read by the earlier
      // attempt's own key when one is in doubt, and write_settle@1. S1 replays, S2 returns the found row, S6 refuses
      // with no approval card; S3/S4/S5/S7 go on and the claim at the write-ahead re-checks the fingerprint.
      let settlePlan: SettlePlan | undefined;
      if (settleShape && settleQuery) {
        settlePlan = await this.settlePhase1(definition, runContext, settleQuery, settleShape, sensitive.secrets, callStateCheck);
        const early = await this.settleEarlyResult(settlePlan, approvalGated);
        if (early === 'hold') {
          policyAudit = this.settleDenied(settlePlan);
          result = this.inDoubtBlocked(definition, runContext, exposedArgs, startedAt, settlePlan, settleShape);
          return result;
        }
        // S1 replays the saved result. With no attempt in doubt (S7) a saved result is still replayed as today: a result
        // stored before its audit row named the intent (`tool_call_idempotency` rows older than the intent key) must not
        // run again. Only an in-doubt attempt (S2-S6) is decided without looking at the saved results first (I16).
        if ((early === 'replay' || (plan7(settlePlan) && !approvalGated)) && intentStoreKey) {
          const replay = await this.dependencies.idempotencyStore?.get(intentStoreKey);
          if (replay) {
            result = this.replayed(replay, sensitive.secrets, exposedArgs, startedAt, definition, runContext, callId);
            return result;
          }
        }
        if (early === 'holds') {
          // Row 2b (S2-HOLDS), before the approval prompt: append `settled:holds` for the old call (settle-only, no
          // `started` row), answer "already in that state", issue no card, spend no approval, save nothing (C7).
          const held = await this.settleFound(definition, runContext, settleQuery, settleShape, settlePlan, auditEntryFor('started'), sensitive.secrets, approvalGated, callStateCheck);
          if (held.kind === 'holds') {
            const reply = this.alreadyInStateResult(definition, runContext, exposedArgs, startedAt, held.plan, settleShape);
            policyAudit = this.settleDenied(held.plan, reply.code === 'ALREADY_IN_STATE' ? 'ALREADY_IN_STATE' : undefined);
            result = reply;
            return result;
          }
          if (held.kind === 'hold') {
            policyAudit = this.settleDenied(held.plan);
            result = this.inDoubtBlocked(definition, runContext, exposedArgs, startedAt, held.plan, settleShape);
            return result;
          }
          if (held.kind === 'replay' && intentStoreKey) {
            const replay = await this.dependencies.idempotencyStore?.get(intentStoreKey);
            if (replay) {
              result = this.replayed(replay, sensitive.secrets, exposedArgs, startedAt, definition, runContext, callId);
              return result;
            }
          }
          settlePlan = held.plan;
        }
        if (early === 'found') {
          const found = await this.settleFound(definition, runContext, settleQuery, settleShape, settlePlan, auditEntryFor('started'), sensitive.secrets, approvalGated, callStateCheck);
          if (found.kind === 'hold') {
            policyAudit = this.settleDenied(found.plan);
            result = this.inDoubtBlocked(definition, runContext, exposedArgs, startedAt, found.plan, settleShape);
            return result;
          }
          if (found.kind === 'replay' && intentStoreKey) {
            const replay = await this.dependencies.idempotencyStore?.get(intentStoreKey);
            if (replay) {
              result = this.replayed(replay, sensitive.secrets, exposedArgs, startedAt, definition, runContext, callId);
              return result;
            }
          }
          if (found.kind === 'found') {
            result = await this.foundResult(definition, runContext, exposedArgs, startedAt, found.plan, intentStoreKey, sensitive.secrets, callId);
            return result;
          }
          // `run`: the history moved to a decision that sends; the claim below re-checks it.
          settlePlan = found.plan;
        }
      } else if (replaysOnIntent(definition) && intentStoreKey) {
        // An approval-gated write replays only for the invocation its approval
        // names (the gate below), never on a matching key alone.
        const replay = approvalGated ? undefined : await this.dependencies.idempotencyStore?.get(intentStoreKey);
        if (replay) {
          result = this.replayed(replay, sensitive.secrets, exposedArgs, startedAt, definition, runContext, callId);
          return result;
        }
      }

      // Validated BEFORE anyone is asked to approve: what a person approves is
      // the canonical validated call, and a call that cannot run must not
      // produce a card.
      const parsedArgs = definition.argsSchema.safeParse(scopedArgs);
      if (!parsedArgs.success) {
        throw new ToolValidationError(
          scrubText(`Invalid arguments for ${definition.name}: ${parsedArgs.error.issues.map((issue) => issue.message).join(', ')}`),
        );
      }

      const validatedArgs = parsedArgs.data as Record<string, unknown>;
      // A schema transform can add a value the raw arguments did not hold.
      const outboundValidated = outboundGate(validatedArgs, definition.name, declaredSensitivePaths(definition.sensitiveArgs, validatedArgs));
      for (const a of outboundValidated.allowed ?? []) {
        if (!sensitiveAllowed.some((b) => b.path === a.path && b.rule === a.rule && b.form === a.form && b.start === a.start && b.end === a.end)) sensitiveAllowed.push(a);
      }
      if (!outboundValidated.ok) {
        policyAudit = { decision: 'denied', code: outboundValidated.decision.code, rules: [outboundValidated.decision.rule] };
        result = this.outboundBlocked(outboundValidated.decision, exposedArgs, startedAt, definition, runContext, scrubText);
        return result;
      }

      // The commit view, from the VALIDATED, UNREDACTED arguments (what the handler will send), after validation and
      // before the approval gate. Only with a sink (none before S3); it never changes the call. The view's K (none for
      // a plan call) goes on this call's started and outcome lines; same switch (the sink). At-most-once rests on the
      // order (review #269 m6): the started line with K is committed below, BEFORE the handler runs, and the look-up
      // of earlier lines with K runs in the handler, after it. A look-up moved before the started line would be
      // check-then-act (two concurrent calls could both pass). once.gateway.spec pins the order.
      if (definition.commitView && this.dependencies.commitViewSink) {
        onceKey = await this.handCommitView(definition, validatedArgs, sensitive, runContext);
      }

      // A row existing is NOT approval, and nor is `approved` on its own: the
      // approval must be for THIS invocation (`invocation-approval.ts`). The gate
      // decides; nothing is spent here.
      let grant: ApprovalGrant | undefined;
      if (approvalGated) {
        // `expose` returns the very same object when it replaced nothing, so a new object means the stored arguments
        // will NOT be the actual ones. The tool's own deterministic precheck, before any approvals row exists (and
        // again before the approved run spends it). A refusal here is the call's error: nobody is asked to approve it.
        if (definition.beforeApproval) await definition.beforeApproval(validatedArgs, runContext);
        const argsRedacted = exposedArgs !== scopedArgs;
        const gate = await this.approvalGate(definition, validatedArgs, exposedArgs, argsRedacted, runContext, intentStoreKey, sensitive.secrets, scopedArgs, taintLines);
        usedApprovalId = gate.kind === 'replay' ? gate.approvalId : gate.grant.record.approvalId;
        if (gate.kind === 'replay') {
          result = this.replayed(gate.stored, sensitive.secrets, exposedArgs, startedAt, definition, runContext, callId);
          return result;
        }
        grant = gate.grant;
      }

      // Policy check runs BEFORE credentials / handler / idempotency commit, and
      // BEFORE the approval is spent: a denial leaves it unused. Denied calls
      // produce zero side effects and return a readable reason so the agent
      // loop can replan. `hasApproval` is the gate's verdict --- never a
      // model-supplied `hasApproval` argument.
      // Facts only the tool's source can supply (e.g. a customer's count in the
      // window), and those the governing table reads from the product's data
      // (e.g. a booking's local start against that day's hours); the table's
      // win over the source's. Unavailable facts deny: a limit that cannot be
      // checked holds.
      let sourceFacts: Record<string, unknown> = {};
      const tableFacts = this.governingTableFactsFor(definition.governedBy);
      const decidesOn = definition.decidesOn ?? [];
      let worldReads: readonly FactRead[] = [];
      if (definition.policyFacts || tableFacts) {
        try {
          const factArgs = sensitive.expose(validatedArgs);
          const fromSource = definition.policyFacts ? await definition.policyFacts({ args: factArgs, context: runContext }) : {};
          const fromTable = tableFacts ? await tableFacts({ toolName: definition.name, args: factArgs, context: runContext, ...(decidesOn.length > 0 ? { decidesOn } : {}) }) : {};
          if (fromTable instanceof TableFacts) worldReads = fromTable.reads;
          sourceFacts = {
            ...fromSource,
            ...(fromTable instanceof TableFacts ? fromTable.facts : fromTable),
          };
        } catch {
          policyAudit = { decision: 'denied', code: 'POLICY_FACTS_UNAVAILABLE' };
          const blocked: ToolBlockedResult = {
            toolName: definition.name,
            outcome: 'blocked',
            latencyMs: Date.now() - startedAt,
            workspaceId: runContext.workspaceId,
            riskClass: definition.riskClass,
            idempotencyKey: runContext.idempotencyKey,
            args: exposedArgs,
            reason: `The facts ${definition.name}'s rules need could not be read; the call was not made.`,
            code: 'POLICY_FACTS_UNAVAILABLE',
          };
          result = blocked;
          return blocked;
        }
      }
      // GAP 4 WS-3a, the floor: every declared world fact must have been read
      // for exactly the entity in these arguments, and be verified and fresh.
      // Harness code, before ZEN: the owner's table decides on values only.
      let worldReceipts: DecidedOnReceipt[] | undefined;
      if (decidesOn.length > 0) {
        const floor = worldFloor(decidesOn, sensitive.expose(validatedArgs), worldReads);
        worldReceipts = scrubSensitiveValue(floor.receipts, sensitive.secrets) as DecidedOnReceipt[];
        // `=== false`, not `!`: backend-api compiles this file with strict:false (see below).
        if (floor.ok === false) {
          policyAudit = { decision: 'denied', code: floor.code, facts: worldReceipts };
          const blocked: ToolBlockedResult = {
            toolName: definition.name,
            outcome: 'blocked',
            latencyMs: Date.now() - startedAt,
            workspaceId: runContext.workspaceId,
            riskClass: definition.riskClass,
            idempotencyKey: runContext.idempotencyKey,
            args: exposedArgs,
            reason: `${definition.name} depends on facts that are not verified and current (${floor.code}); the call was not made.`,
            code: floor.code,
          };
          result = blocked;
          return blocked;
        }
      }
      // OC-GATE: a call that contacts a person (an R1 `recipient` argument on a tool with an effect) is judged by
      // `outbound_contact` on facts read here, once. They are set after every other fact, so neither a source nor an
      // argument can override them. The table must be active: facts with no table to judge them would allow every
      // send.
      let contact: { reading: OutboundContactReading; recipients: number } | undefined;
      const contactGate = this.dependencies.outboundContact;
      const contactPaths = contactGate && definition.riskClass !== 'read' ? recipientPaths(definition.argRoles) : [];
      if (contactGate && contactPaths.length > 0) {
        const recipients = recipientValues(sensitive.expose(validatedArgs), contactPaths);
        if (recipients.length > 0) {
          const table = await this.governingTable(OUTBOUND_CONTACT_TABLE, runContext.workspaceId);
          if (table !== 'active') {
            const code = table === 'unreadable' ? 'POLICY_STORE_ERROR' : 'POLICY_TABLE_MISSING';
            policyAudit = { decision: 'denied', code, contact: { outcome: 'blocked', rule: code, tzSource: 'none', recipients: recipients.length } };
            const blocked: ToolBlockedResult = {
              toolName: definition.name,
              outcome: 'blocked',
              latencyMs: Date.now() - startedAt,
              workspaceId: runContext.workspaceId,
              riskClass: definition.riskClass,
              idempotencyKey: runContext.idempotencyKey,
              args: exposedArgs,
              reason: `${definition.name} contacts a person, and the outbound-contact rules (table ${OUTBOUND_CONTACT_TABLE}) could not be confirmed in this workspace (${code}); the call was not made.`,
              code,
            };
            result = blocked;
            return blocked;
          }
          let reading: OutboundContactReading;
          try {
            reading = await contactGate.read({ workspaceId: runContext.workspaceId, recipients });
          } catch {
            // The reader does not throw; if a replacement does, the facts are unreadable (DEFER).
            reading = {
              facts: { outboundContact: true, contactFactsReadable: false, recipientSuppressed: false, tzKnown: false, tzSource: 'none', localHour: -1, isHoliday: false, contactsInWindow: 0 },
              hashes: [],
              zone: null,
              resumeAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
            };
          }
          contact = { reading, recipients: recipients.length };
          sourceFacts = { ...sourceFacts, ...reading.facts };
        }
      }
      // A committing or high-risk write with an outbound target the agent reported on is judged by `outbound_taint` on
      // these facts, set after every other so no source can override them. In enforce mode the table must be active:
      // facts with no table to judge them allow every send.
      if (taint) {
        taintAudit = {
          mode: taintMode === 'enforce' ? 'enforce' : 'shadow',
          wouldAsk: taint.taintedOnly,
          rule: 'not_checked',
          argOrigin: taint.argOrigin,
          targetRole: taint.targetRole,
          paths: taint.paths,
          sources: taint.sources,
        };
        const table = await this.governingTable(OUTBOUND_TAINT_TABLE, runContext.workspaceId);
        if (table !== 'active') {
          const code = table === 'unreadable' ? 'POLICY_STORE_ERROR' : 'POLICY_TABLE_MISSING';
          taintAudit = { ...taintAudit, rule: code };
          if (taintAudit.mode === 'enforce') {
            policyAudit = { decision: 'denied', code };
            const blocked: ToolBlockedResult = {
              toolName: definition.name,
              outcome: 'blocked',
              latencyMs: Date.now() - startedAt,
              workspaceId: runContext.workspaceId,
              riskClass: definition.riskClass,
              idempotencyKey: runContext.idempotencyKey,
              args: exposedArgs,
              reason: `${definition.name} sends something somewhere, and the taint rules (table ${OUTBOUND_TAINT_TABLE}) could not be confirmed in this workspace (${code}); the call was not made.`,
              code,
            };
            result = blocked;
            return blocked;
          }
        } else {
          sourceFacts = {
            ...sourceFacts,
            taintChecked: true,
            untrustedSeen: taint.untrustedSeen,
            argOrigin: taint.argOrigin,
            targetRole: taint.targetRole,
            riskClass: definition.riskClass,
            taintMode: taintAudit.mode,
          };
        }
      }
      let policyDecision = await this.runPolicyCheck(
        definition.name,
        sensitive.expose(validatedArgs),
        runContext,
        grant !== undefined,
        definition.governedBy,
        { ...sourceFacts, ...taintPolicyFacts(taintFacts) },
        definition.riskClass,
        identityFacts(definition, runContext),
      );
      const taintRuleOf = (decision: PolicyDecision | null): string | undefined => {
        if (!decision) return undefined;
        if (decision.allowed === false) return decision.rule?.table === OUTBOUND_TAINT_TABLE ? `${OUTBOUND_TAINT_TABLE}.${decision.rule.rule}` : undefined;
        const hit = decision.rules?.find((r) => r.table === OUTBOUND_TAINT_TABLE);
        return hit ? `${OUTBOUND_TAINT_TABLE}.${hit.rule}` : undefined;
      };
      if (taintAudit && sourceFacts.taintChecked === true) taintAudit = { ...taintAudit, rule: taintRuleOf(policyDecision) ?? 'not_reached' };
      // Enforce: the table asked for a person. The same approval gate as every
      // other approval (one binding, one consumption point), with the tainted
      // source on the card. It throws while no decision exists; a granted
      // invocation is judged again with the gate's verdict.
      if (policyDecision && policyDecision.allowed === false && policyDecision.code === TAINTED_TARGET_NEEDS_APPROVAL
          && grant === undefined && this.dependencies.approvalStore) {
        policyAudit = { decision: 'denied', code: policyDecision.code, ...(policyDecision.rule ? { rules: [policyDecision.rule] } : {}) };
        const gate = await this.approvalGate(definition, validatedArgs, exposedArgs, exposedArgs !== scopedArgs, runContext, intentStoreKey, sensitive.secrets, scopedArgs, taintLines);
        usedApprovalId = gate.kind === 'replay' ? gate.approvalId : gate.grant.record.approvalId;
        if (gate.kind === 'replay') {
          result = this.replayed(gate.stored, sensitive.secrets, exposedArgs, startedAt, definition, runContext, callId);
          return result;
        }
        grant = gate.grant;
        policyDecision = await this.runPolicyCheck(
          definition.name,
          sensitive.expose(validatedArgs),
          runContext,
          true,
          definition.governedBy,
          sourceFacts,
          definition.riskClass,
        );
        if (taintAudit) taintAudit = { ...taintAudit, rule: taintRuleOf(policyDecision) ?? 'not_reached' };
      }
      if (policyDecision) {
        policyAudit = policyDecision.allowed === false
          ? { decision: 'denied', code: policyDecision.code, ...(policyDecision.rule ? { rules: [policyDecision.rule] } : {}) }
          : { decision: 'allowed', ...(policyDecision.rules ? { rules: policyDecision.rules } : {}) };
        // What each shadow candidate would have decided, in the signed row; the call was decided above.
        if (policyDecision.shadow?.length) policyAudit = { ...policyAudit, shadow: policyDecision.shadow };
      }
      if (worldReceipts) policyAudit = { ...policyAudit, facts: worldReceipts };
      let contactOutcome: ContactOutcome | undefined;
      if (contact && policyDecision) {
        const deferred = policyDecision.allowed === false && policyDecision.code === OUTBOUND_DEFERRED;
        contactOutcome = policyDecision.allowed === false ? (deferred ? 'deferred' : 'blocked') : 'allowed';
        const rule = policyDecision.allowed === false
          ? (policyDecision.rule ? `${policyDecision.rule.table}.${policyDecision.rule.rule}` : policyDecision.code)
          : `${OUTBOUND_CONTACT_TABLE}.${policyDecision.rules?.find((r) => r.table === OUTBOUND_CONTACT_TABLE)?.rule ?? 'unknown'}`;
        policyAudit = {
          ...policyAudit,
          contact: {
            outcome: contactOutcome,
            rule,
            tzSource: contact.reading.facts.tzSource,
            recipients: contact.recipients,
            ...(deferred && contact.reading.resumeAt ? { resumeAt: contact.reading.resumeAt } : {}),
          },
        };
      }
      // An allow must name a specific row of the tool's OWN governing table. Catch-alls (`allow_rest`, `not_governed`,
      // `allow_not_*`) only say a table had no objection; with nothing else, no rule allowed the call. Only a call
      // that acts: reads are not judged here (they act on nothing).
      if (policyDecision && policyDecision.allowed !== false && definition.riskClass !== 'read' && definition.governedBy) {
        const { governing, catchAllHits } = specificRuleOf(policyDecision.rules, definition.governedBy);
        const enforce = this.dependencies.specificRuleMode === 'enforce';
        const specificRule = governing ? 'named' : enforce ? 'denied' : 'would_deny';
        policyAudit = { ...policyAudit, governedBy: definition.governedBy, governingRule: governing, catchAllHits, specificRule };
        if (!governing && enforce) {
          policyAudit = { ...policyAudit, decision: 'denied', code: 'POLICY_NO_SPECIFIC_RULE' };
          const blocked: ToolBlockedResult = {
            toolName: definition.name,
            outcome: 'blocked',
            latencyMs: Date.now() - startedAt,
            workspaceId: runContext.workspaceId,
            riskClass: definition.riskClass,
            idempotencyKey: runContext.idempotencyKey,
            args: exposedArgs,
            reason: `No rule of ${definition.governedBy} allows ${definition.name}; only catch-all rows matched, so the call was not made.`,
            code: 'POLICY_NO_SPECIFIC_RULE',
          };
          result = blocked;
          return blocked;
        }
      }
      // `allowed === false`, not `!allowed`: apps/backend-api compiles this file
      // under strict:false, where truthiness does NOT narrow a union and the
      // two field reads below become TS2339. An explicit comparison narrows
      // under both configurations.
      if (policyDecision && policyDecision.allowed === false) {
        const blocked: ToolBlockedResult = {
          toolName: definition.name,
          outcome: 'blocked',
          latencyMs: Date.now() - startedAt,
          workspaceId: runContext.workspaceId,
          riskClass: definition.riskClass,
          idempotencyKey: runContext.idempotencyKey,
          args: exposedArgs,
          reason: scrubText(policyDecision.message),
          code: policyDecision.code,
          ...(contactOutcome === 'deferred' && contact?.reading.resumeAt ? { deferredUntil: contact.reading.resumeAt } : {}),
        };
        result = blocked;
        return blocked;
      }

      // An allowed contact counts against the cap before it is sent, so a crash after the send still counts. If it
      // cannot be counted, it waits.
      if (contact && contactOutcome === 'allowed' && contactGate) {
        try {
          await contactGate.reserve({ workspaceId: runContext.workspaceId, hashes: contact.reading.hashes, toolName: definition.name, callId });
        } catch {
          const resumeAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
          policyAudit = {
            ...policyAudit,
            decision: 'denied',
            code: OUTBOUND_DEFERRED,
            contact: { outcome: 'deferred', rule: 'contact_log_unwritable', tzSource: contact.reading.facts.tzSource, recipients: contact.recipients, resumeAt },
          };
          const blocked: ToolBlockedResult = {
            toolName: definition.name,
            outcome: 'blocked',
            latencyMs: Date.now() - startedAt,
            workspaceId: runContext.workspaceId,
            riskClass: definition.riskClass,
            idempotencyKey: runContext.idempotencyKey,
            args: exposedArgs,
            reason: `The contact could not be counted against this recipient's limit, so the send waits.`,
            code: OUTBOUND_DEFERRED,
            deferredUntil: resumeAt,
          };
          result = blocked;
          return blocked;
        }
      }

      resolvedCredential = await this.dependencies.credentialResolver.resolve({
        workspaceId: runContext.workspaceId,
        toolName: definition.name,
        vendor: definition.vendor,
        args: sensitive.expose(validatedArgs),
        runId: runContext.runId,
        userId: runContext.userId,
      });

      // AB-1 FENCE. A step of an automation test acts only while its claim is
      // current: here, after every gate that can still refuse and before the
      // write-ahead, so a refusal leaves no `started` row and no effect. With
      // no fence configured the call is refused, never run unfenced.
      if (runContext.automationTest) {
        // A write in a test runs only on a connection in test mode, or as a declared dry run of a tool that declares
        // one. Anything else (live, unknown, or no connection) is refused before the fence dispatches the claim and
        // before any write-ahead, so nothing ran and nothing was recorded as started.
        if (definition.riskClass !== 'read') {
          if (runContext.automationTest.dryRun === true) {
            if (!definition.testRun) throw new AutomationTestModeError(definition.name, 'no_dry_run_declared');
          } else if (definition.connectionMode !== 'test') {
            throw new AutomationTestModeError(definition.name, 'not_test_mode');
          }
        }
        const fence = this.dependencies.automationTestFence;
        const admitted = fence
          ? await fence.admit({ toolName: definition.name, riskClass: definition.riskClass, runContext })
          : false;
        if (!admitted) throw new AutomationTestFencedError(definition.name);
      }

      // An action never runs unrecorded: its `started` record must be durable before the first effect (the approval
      // spend, then the handler), and if it cannot be written the action does not run. After every gate that can
      // refuse, so a blocked call writes none. Reads act on nothing and are exempt. Inside the try: an escalate tool
      // with a fallback still escalates, without running its handler.
      if (definition.riskClass !== 'read' && this.dependencies.auditSink) {
        if (settlePlan && settleShape && settleQuery) {
          // 2: the write-ahead is a claim, inside the audit lock, on the fingerprint Phase 1 saw. `changed` runs Phase
          // 1 once more; a second `changed` refuses IN_DOUBT. Before the consume below, so a refusal here leaves any
          // approval unspent (B6).
          const claim = await this.settleClaim(definition, runContext, settleQuery, settleShape, settlePlan, approvalGated,
            (audit) => { settleAudit = audit; return auditEntryWithSettle('started'); }, sensitive.secrets, false, callStateCheck);
          if (claim.kind === 'hold') {
            settleAudit = undefined;
            policyAudit = this.settleDenied(claim.plan);
            result = this.inDoubtBlocked(definition, runContext, exposedArgs, startedAt, claim.plan, settleShape);
            return result;
          }
          if (claim.kind === 'replay' && intentStoreKey) {
            const replay = await this.dependencies.idempotencyStore?.get(intentStoreKey);
            if (replay) {
              result = this.replayed(replay, sensitive.secrets, exposedArgs, startedAt, definition, runContext, callId);
              return result;
            }
            // Nothing saved to replay: one more claim would be a third read; refuse rather than loop.
            policyAudit = this.settleDenied(claim.plan);
            result = this.inDoubtBlocked(definition, runContext, exposedArgs, startedAt, claim.plan, settleShape);
            return result;
          }
          if (claim.kind === 'found') {
            result = await this.foundResult(definition, runContext, exposedArgs, startedAt, claim.plan, intentStoreKey, sensitive.secrets, callId);
            return result;
          }
          if (claim.kind === 'holds') {
            const reply = this.alreadyInStateResult(definition, runContext, exposedArgs, startedAt, claim.plan, settleShape);
            policyAudit = this.settleDenied(claim.plan, reply.code === 'ALREADY_IN_STATE' ? 'ALREADY_IN_STATE' : undefined);
            result = reply;
            return result;
          }
          // Claimed. A resend (S3/S4) runs under the earlier attempt's key `k0`, so the key floor makes no second effect.
          if (settleAudit && settleAudit.sentUnderKey !== intentKey) handlerContext = { ...runContext, idempotencyKey: settleAudit.sentUnderKey };
        } else {
          await this.recordStarted(this.dependencies.auditSink, auditEntryFor('started'), sensitive.secrets);
        }
      }

      // THE ONE CONSUMPTION POINT, after every gate that can still refuse and
      // immediately before the handler. The store re-checks and spends in one
      // atomic step (committed on its own, so a failing handler cannot hand the
      // approval back for a second attempt); of concurrent callers exactly one
      // gets it, and every other stops here with no effect.
      if (grant?.kind === 'bound') {
        const bound = grant;
        const refuseSpend = (reason: ApprovalRefusalReason) => new InvocationApprovalRequiredError({
          toolName: definition.name,
          workspaceId: runContext.workspaceId,
          reason,
          approvalId: bound.record.approvalId,
        });
        // The policy fingerprint was read when the call was bound; the policy
        // check, the credential lookup and (next) the consume each awaited
        // since. Re-read it after the last of them rather than trusting the old
        // read as a snapshot: a revision in any of those windows refuses here.
        // Before the spend the approval stays unspent (it can never match the
        // new policy anyway); after the spend it is burned. Either way the
        // handler never runs under a policy the person did not approve under.
        const policyStill = async (): Promise<void> => {
          let fingerprint: string;
          try {
            fingerprint = await this.currentPolicyFingerprint(runContext.workspaceId);
          } catch {
            throw refuseSpend('binding_unavailable');
          }
          if (fingerprint !== bound.record.binding!.policyFingerprint) throw refuseSpend('policy_changed');
        };
        await policyStill();
        const spent = await this.dependencies.approvalStore?.consume?.({
          workspaceId: runContext.workspaceId,
          approvalId: bound.record.approvalId,
          bindingDigest: bound.bindingDigest,
          consumedBy: runContext.userId ?? null,
        });
        // Used by a concurrent caller, expired, or its owner's access changed
        // since the decision: the store re-checked each atomically.
        if (!spent) throw refuseSpend('not_spendable');
        await policyStill();
        // Spent: a sealed raw-argument set for it can never be used again.
        await this.dependencies.approvalArgsVault?.discard({ workspaceId: runContext.workspaceId, approvalId: bound.record.approvalId })
          .catch(() => console.warn(`[approval] ${definition.name} @ ${runContext.workspaceId}: sealed arguments not discarded (store_failed)`));
      }

      // The tool's own read-back is the only evidence the ladder counts, and it is recorded here, after the effect,
      // from the handler's result or its read-back error.
      let rawValue: unknown;
      try {
        rawValue = await this.executeWithRetry(definition, validatedArgs, onceHandlerContext(handlerContext, onceKey, callId), resolvedCredential, personWait, settleShape !== undefined, handlerRuns);
      } catch (error: unknown) {
        // row 3b (S3-GUARDED): the revision guard refused the resend (409). Read once more, outside any lock: if the
        // row now holds (a late first attempt landed, or someone made the change), answer as 2b; else the 409 stands.
        if (settleAudit?.settleRule === 'S3-GUARDED' && settlePlan && settleShape && callStateCheck && isGuardConflict(error)) {
          const again = await this.readState(definition, runContext, callStateCheck);
          if (again.read === 'holds') {
            const plan: SettlePlan = { ...settlePlan, read: 'holds', state: { actionKey: callStateCheck.actionKey, decl: callStateCheck.decl, row: again.row ?? null } };
            const reply = this.alreadyInStateResult(definition, runContext, exposedArgs, startedAt, plan, settleShape);
            if (reply.code === 'ALREADY_IN_STATE') {
              policyAudit = { decision: 'denied', code: 'ALREADY_IN_STATE', rules: [{ table: WRITE_SETTLE_TABLE, version: WRITE_SETTLE_VERSION, rule: 'S3-GUARDED' }] };
              result = reply;
              return result;
            }
          }
        }
        // One run only: after a retry an earlier attempt may have reached the app, whatever the last one threw.
        handlerNotSent = handlerRuns.n === 1 && isMarkedNotSent(error);
        await this.recordLadderOutcome(definition, runContext, intentKey, undefined, error);
        throw error;
      }
      await this.recordLadderOutcome(definition, runContext, intentKey, rawValue, undefined);
      let value = scrubSensitiveValue(redactValue(rawValue, [resolvedCredential]), sensitive.secrets);
      // 'writes_require_readback': a tool that declares readBack is judged by an exact read of what it stored, run
      // here after the handler returned. The gateway's verdict REPLACES any `verification` the handler put in its own
      // value, so a handler's claim can never produce a confirmed row. Never throws out of the call.
      if (definition.readBack && definition.riskClass !== 'read') {
        const verdict = await this.runReadBack(definition, validatedArgs, rawValue, handlerContext);
        const proof = scrubText(verdict.proof).slice(0, 500);
        value = withGatewayVerification(value, { status: verdict.status, proof });
        policyAudit = {
          ...policyAudit,
          readBack: { rule: READBACK_RULE, status: verdict.status, proof },
          ...(verdict.status === 'confirmed' ? { verification: { status: 'confirmed' as const, proof } } : {}),
        };
      }
      // A tool with an effect may return the read-back that confirmed it
      // (connector contracts); it goes into the signed audit record.
      const confirmed = confirmedVerification(value);
      if (confirmed && definition.riskClass !== 'read') policyAudit = { ...policyAudit, verification: confirmed };
      // A tool that read its own write back and found other bytes says so in its value (match: false and the digest it
      // found): the signed row records it as a read-back that differs, so an UNCERTAIN row shows what landed.
      const landed = landedDigest(value);
      if (landed && !confirmed && !policyAudit.readBack && definition.riskClass !== 'read') {
        policyAudit = { ...policyAudit, readBack: { rule: READBACK_RULE, status: 'differs', proof: landed } };
      }
      // Inbound opt-outs and bounces in what a read returned become suppression by a keyword rule. The read itself
      // already happened.
      if (definition.riskClass === 'read' && contactGate?.observe) {
        await contactGate.observe({ workspaceId: runContext.workspaceId, toolName: definition.name, vendor: definition.vendor, value: rawValue })
          .catch(() => console.warn(`[outbound-contact] ${definition.name} @ ${runContext.workspaceId}: inbound opt-out not recorded (store_failed)`));
      }

      // Count it only if it ACTUALLY ran, and only if it ran autonomously.
      // Counting before execution would charge the cap for actions that failed;
      // counting approved or assisted calls would charge it for work a human
      // authorised, and the cap is a limit on what the agent does alone.
      if (autonomy.configured && autonomy.level === AUTONOMY_GUARDRAILED) {
        await this.dependencies
          .recordAutonomousAction?.({ workspaceId: runContext.workspaceId, toolName: definition.name })
          .catch((err) => console.warn('[autonomy] failed to record autonomous action:', logSafeError(err)));
      }
      const successResult: ToolSuccessResult = {
        toolName: definition.name,
        outcome: 'success',
        latencyMs: Date.now() - startedAt,
        workspaceId: runContext.workspaceId,
        riskClass: definition.riskClass,
        idempotencyKey: runContext.idempotencyKey,
        args: exposedArgs,
        value,
        ...(policyAudit.decision === 'allowed' && policyAudit.rules?.length ? { rules: policyAudit.rules } : {}),
        callId,
      };

      try {
        if (replaysOnIntent(definition) && intentStoreKey) {
          await this.dependencies.idempotencyStore?.set(intentStoreKey, successResult);
        } else if (grant?.kind === 'bound') {
          // What a spent approval replays for a tool the intent key does not cover.
          await this.dependencies.idempotencyStore?.set(
            this.approvalReplayKey(definition.name, runContext.workspaceId, grant.record.approvalId),
            successResult,
          );
        }
      } catch {
        throw new ToolCommitFailedError();
      }

      result = successResult;
      return successResult;
    } catch (error) {
      if (error instanceof ToolCommitFailedError) {
        auditErrorMessage = error.message;
        throw error;
      }
      // A fenced test step is a refusal, never an escalation to a fallback.
      if (error instanceof AutomationTestFencedError || error instanceof AutomationTestModeError) {
        auditErrorMessage = error.message;
        throw error;
      }
      // An unnamed actor (MB-4) is a refusal, never softened into an escalation.
      if (definition.riskClass === 'escalate' && definition.fallback && !(error instanceof ActorUnnamedError)) {
        const escalation: ToolEscalatedResult = {
          toolName: definition.name,
          outcome: 'escalated',
          latencyMs: Date.now() - startedAt,
          workspaceId: runContext.workspaceId,
          riskClass: definition.riskClass,
          idempotencyKey: runContext.idempotencyKey,
          args: exposedArgs,
          fallback: definition.fallback,
          error: scrubText(redactSecrets(error instanceof Error ? error.message : String(error), [resolvedCredential])),
        };
        result = escalation;
        return escalation;
      }

      const scrubbed = scrubSensitiveError(redactError(error, [resolvedCredential]), sensitive.secrets);
      // The redaction helpers rebuild the error from message/stack/cause; an
      // approval refusal keeps its reason and card through the same scrubbing.
      const redactedError = error instanceof InvocationApprovalRequiredError
        ? InvocationApprovalRequiredError.rebuild(error, {
          message: scrubbed.message,
          stack: scrubbed.stack,
          card: (card) => scrubSensitiveValue(redactValue(
            askAct ? { ...card, decision: withGateTables(askAct.record, policyAudit.rules) } : card,
            [resolvedCredential],
          ), sensitive.secrets),
        })
        : scrubbed;
      auditErrorMessage = redactedError.message;
      throw redactedError;
    } finally {
      // Reported on every end of the call, a throw included: a wait that ends
      // in a refusal still happened, and the run's clock must not count it.
      if (definition.waitsForPerson === true && personWait.ms > 0) options?.onPersonWait?.(personWait.ms);
      const currentOutcome = result?.outcome ?? 'failure';
      const errorMessage = result?.outcome === 'failure' || result?.outcome === 'blocked' || result?.outcome === 'escalated'
        ? result.outcome === 'escalated' ? (result as ToolEscalatedResult).error : result.outcome === 'blocked' ? (result as ToolBlockedResult).reason : (result as ToolFailureResult).error
        : auditErrorMessage;
      const auditEntry = auditEntryWithSettle(currentOutcome, errorMessage);
      // A throw here would replace the value this function is about to return —
      // including an `escalated` fallback, which the contract says must never
      // hard-fail. By now an action has already run, under its write-ahead
      // record, so the outcome record's failure is reported and swallowed
      // rather than propagated.
      try {
        await this.dependencies.auditSink?.record(auditEntry);
      } catch (auditError) {
        // The entry is already the safe copy; the sink's own error is scrubbed
        // too before it reaches the hook (which typically logs it).
        this.dependencies.onAuditError?.(
          auditError instanceof Error ? scrubSensitiveError(auditError, sensitive.secrets) : scrubSensitiveValue(auditError, sensitive.secrets),
          auditEntry,
        );
      }
    }
  }

  /**
   * Runs the tool's own `readBack`. A reader that throws, hangs past READBACK_TIMEOUT_MS or returns something that is
   * not a verdict is `unreadable`: a fault in the harness, never `confirmed` and never a failed call.
   */
  private async runReadBack(
    definition: ToolDefinition<any>,
    args: Record<string, unknown>,
    result: unknown,
    context: RunContext,
  ): Promise<ReadBackVerdict> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('read-back timed out')), this.dependencies.readBackTimeoutMs ?? READBACK_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
      });
      const verdict = await Promise.race([Promise.resolve().then(() => definition.readBack!({ args, result, context })), timeout]);
      if (!verdict || !READBACK_STATUSES.has(verdict.status) || typeof verdict.proof !== 'string' || !verdict.proof) {
        return { status: 'unreadable', proof: `the ${definition.name} reader returned no verdict` };
      }
      return verdict;
    } catch (error) {
      return { status: 'unreadable', proof: `the ${definition.name} read-back failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private outboundBlocked(
    decision: { code: string; message: string },
    exposedArgs: Record<string, unknown>,
    startedAt: number,
    definition: ToolDefinition<any>,
    runContext: RunContext,
    scrubText: (text: string) => string,
  ): ToolBlockedResult {
    return {
      toolName: definition.name,
      outcome: 'blocked',
      latencyMs: Date.now() - startedAt,
      workspaceId: runContext.workspaceId,
      riskClass: definition.riskClass,
      idempotencyKey: runContext.idempotencyKey,
      args: exposedArgs,
      reason: scrubText(decision.message),
      code: decision.code,
    };
  }

  // ---------------------------------------------------------------------------------------------------------------:
  // settle in-doubt writes.

  /**
   * Whether `write_settle` governs this call: the switch is explicitly 'on', an audit sink exists (no sink, no
   * write-ahead: the test-harness case, unchanged), the gateway replays it on intent (D1), and it is native, or it is
   * a connector write HX-5 guards (`connectorMatch` non-null). HX-5 is then a caller of the same claim; its own
   * refusal in the source stays as it is, after the claim (I14).
   */
  private settleInScope(definition: ToolDefinition<any>, connectorMatch: { ref?: Record<string, unknown> } | null): boolean {
    return this.dependencies.writeSettle === 'on'
      && this.dependencies.auditSink !== undefined
      && replaysOnIntent(definition)
      && (!isConnectorVendor(definition.vendor) || connectorMatch !== null);
  }

  /**
   * The connector tool's HX-5 match for this call (`settleMatch`), or null: a native tool, a connector tool that
   * declares none (it stays outside the claim), or a call HX-5 does not guard. A reference with no value (absent,
   * null or an empty string, which the source refuses before the app anyway) is dropped, so `args @> {}` never
   * matches every row.
   */
  private connectorSettleMatch(definition: ToolDefinition<any>, exposedArgs: Record<string, unknown>): { ref?: Record<string, unknown> } | null {
    if (!isConnectorVendor(definition.vendor) || typeof definition.settleMatch !== 'function') return null;
    const match = definition.settleMatch(exposedArgs);
    if (!match) return null;
    const ref = match.ref;
    if (!ref || Object.keys(ref).length === 0) return {};
    const usable = Object.values(ref).every((v) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === ''));
    return usable ? { ref } : {};
  }

  private settleShapeFor(definition: ToolDefinition<any>, hasStateCheck = false): SettleShape {
    return settleShapeOf({
      native: !isConnectorVendor(definition.vendor),
      hasKeyFloorReader: this.keyFloorOf(definition) !== undefined && this.dependencies.keyFloorReader !== undefined,
      hasStateCheck,
      exactlyOnce: (definition as { exactlyOnce?: ExactlyOnce }).exactlyOnce,
    });
  }

  /**
   * This call's state check, when its declaration equals the allow-listed one for the call's action (E7: an unmapped
   * `classBy` value is `manual`), a reader is wired, the tool is native and the call names its actor (C2).
   */
  private callStateCheckOf(definition: ToolDefinition<any>, scopedArgs: Record<string, unknown>, runContext: RunContext): CallStateCheck | undefined {
    if (!this.dependencies.stateCheckReader || isConnectorVendor(definition.vendor)) return undefined;
    if (typeof runContext.userId !== 'string' || runContext.userId.length === 0) return undefined;
    const resolved = effectiveStateCheck(definition as never, scopedArgs, this.dependencies.stateCheckAllowListForTests);
    if (!resolved) return undefined;
    const parsed = definition.argsSchema.safeParse(scopedArgs);
    return { actionKey: resolved.actionKey, decl: resolved.decl, userId: runContext.userId, args: parsed.success ? parsed.data as Record<string, unknown> : undefined };
  }

  /**
   * Section 12.3 `read` for `state_check`: the reader through the handler's own read-only scope, as the same actor,
   * bounded by the read-back timeout. A throw, a timeout, unparsable arguments or a malformed answer = `unreadable`.
   */
  private async readState(definition: ToolDefinition<any>, runContext: RunContext, check: CallStateCheck): Promise<{ read: SettleRead; row?: Record<string, unknown> | null }> {
    const reader = this.dependencies.stateCheckReader;
    if (!reader || !check.args) return { read: 'unreadable' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('state-check read timed out')), this.dependencies.readBackTimeoutMs ?? READBACK_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
      });
      const got = await Promise.race([reader({
        workspaceId: runContext.workspaceId, userId: check.userId, toolName: definition.name, actionKey: check.actionKey, decl: check.decl, args: check.args,
      }), timeout]);
      if (!got || (got.verdict !== 'holds' && got.verdict !== 'differs')) return { read: 'unreadable' };
      return { read: got.verdict, row: got.row ?? null };
    } catch {
      return { read: 'unreadable' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** E6: the call carries its action's declared guard argument (its schema requiring it is checked at registration). */
  private guardedCall(check: CallStateCheck | undefined): boolean {
    if (!check?.decl.guard || !check.args) return false;
    const v = valueAtPath(check.args, check.decl.guard.arg);
    return v !== undefined && v !== null;
  }

  /**
   * Row 2b's reply (C7, N4): `blocked` with `code: ALREADY_IN_STATE` (never `success` or `replayed`, so no reader counts it
   * done), the declared columns of the row it read, validated against ALREADY_IN_STATE_SCHEMA. A row that does not fit
   * the schema holds instead (IN_DOUBT): an unchecked reply is never sent.
   */
  private alreadyInStateResult(
    definition: ToolDefinition<any>, runContext: RunContext, exposedArgs: Record<string, unknown>, startedAt: number, plan: SettlePlan, shape: SettleShape,
  ): ToolBlockedResult {
    const row = plan.state?.row ?? null;
    const guard = plan.state?.decl.guard?.column;
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row ?? {})) if (k !== 'id' && k !== guard) fields[k] = v;
    const revision = guard && row && typeof row[guard] === 'number' ? row[guard] as number : undefined;
    const marker = ALREADY_IN_STATE_SCHEMA.safeParse({ alreadyInState: true, id: row?.id ?? null, ...(revision !== undefined ? { revision } : {}), fields });
    if (!marker.success) return this.inDoubtBlocked(definition, runContext, exposedArgs, startedAt, { ...plan, decision: { action: 'hold', rule: 'S6-HOLD' } }, shape);
    const doubt = plan.history.doubt;
    return {
      toolName: definition.name,
      outcome: 'blocked',
      latencyMs: Date.now() - startedAt,
      workspaceId: runContext.workspaceId,
      riskClass: definition.riskClass,
      idempotencyKey: runContext.idempotencyKey,
      args: exposedArgs,
      reason: `ALREADY_IN_STATE: the ${definition.name} target is already in the state this call asks for, so Scarloop did not send it again.`
        + (doubt ? ` An earlier identical call by you (call ${doubt.callId ?? 'with no id'}) may or may not have made the change; this does not confirm that it did.` : ''),
      code: 'ALREADY_IN_STATE',
      alreadyInState: marker.data,
    };
  }

  /** The declared floor only when it equals the pinned allow-list entry (else the tool is `manual`). */
  private keyFloorOf(definition: ToolDefinition<any>): KeyFloor | undefined {
    return effectiveKeyFloor(definition, this.dependencies.keyFloorAllowListForTests);
  }

  private settleNow(): number {
    return (this.dependencies.settleNow ?? Date.now)();
  }

  /** Reports an audit-side failure of the settle path and returns the refusal (the write never runs). */
  private settleUnavailable(definition: ToolDefinition<any>, runContext: RunContext, error: unknown, secrets: readonly string[]): AuditUnavailableError {
    this.dependencies.onAuditError?.(
      error instanceof Error ? scrubSensitiveError(error, secrets) : scrubSensitiveValue(error, secrets),
      { toolName: definition.name, args: {}, outcome: 'started', latencyMs: 0, workspaceId: runContext.workspaceId, riskClass: definition.riskClass },
    );
    return new AuditUnavailableError(definition.name);
  }

  /**
   * PHASE 1, outside any lock: the `doubt`/`done` reads, the read by the in-doubt attempt's own key (only then, and
   * never inside the lock: I18), and the table. A sink that cannot read the history or claim refuses (fail closed).
   * No model is called anywhere on this path (I11).
   */
  private async settlePhase1(
    definition: ToolDefinition<any>, runContext: RunContext, query: IntentQuery, shape: SettleShape, secrets: readonly string[],
    stateCheck?: CallStateCheck,
  ): Promise<SettlePlan> {
    const sink = this.dependencies.auditSink!;
    if (!sink.readIntentHistory || !sink.claimStarted) {
      throw this.settleUnavailable(definition, runContext, new Error('the audit sink cannot claim a write (no readIntentHistory/claimStarted)'), secrets);
    }
    let history: IntentHistory;
    try {
      history = await sink.readIntentHistory(runContext.workspaceId, query);
    } catch (error) {
      throw this.settleUnavailable(definition, runContext, error, secrets);
    }
    let read: SettleRead = 'none';
    let found: Record<string, unknown> | undefined;
    let state: SettlePlan['state'];
    if (history.doubt && shape.cls === 'state_check' && stateCheck) {
      // Look instead of guess. C2: the attempt is by this same actor (the query narrowed it), or none was found.
      if (history.doubt.actorUserId !== stateCheck.userId) {
        read = 'unreadable';
      } else {
        const got = await this.readState(definition, runContext, stateCheck);
        read = got.read;
        state = { actionKey: stateCheck.actionKey, decl: stateCheck.decl, row: got.row ?? null };
      }
    } else if (history.doubt) {
      const got = await this.readByKey(definition, runContext, history.doubt.sentUnderKey ?? history.doubt.intentKey);
      read = got.read;
      found = got.row;
    }
    const decision = await decideWriteSettle(settleFactsOf(history, shape, read, this.settleNow(), this.guardedCall(stateCheck)));
    return { history, read, ...(found ? { found } : {}), ...(state ? { state } : {}), decision };
  }

  /** Section 3.1 `read`: by the earlier attempt's own key only, never by content. No reader, a throw or a timeout = unreadable. */
  private async readByKey(definition: ToolDefinition<any>, runContext: RunContext, key: string): Promise<{ read: SettleRead; row?: Record<string, unknown> }> {
    const floor = this.keyFloorOf(definition);
    const reader = this.dependencies.keyFloorReader;
    if (!floor || !reader) return { read: 'unreadable' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('key-floor read timed out')), this.dependencies.readBackTimeoutMs ?? READBACK_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
      });
      const row = await Promise.race([reader({ workspaceId: runContext.workspaceId, table: floor.table, column: floor.column, key }), timeout]);
      return row ? { read: 'happened', row } : { read: 'not_found' };
    } catch {
      return { read: 'unreadable' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** What Phase 1's decision means before the approval prompt. An approval-gated write never replays on a key (`GW:1153`). */
  private async settleEarlyResult(plan: SettlePlan, approvalGated: boolean): Promise<'hold' | 'replay' | 'found' | 'holds' | 'go'> {
    const action = plan.decision.action;
    if (action === 'hold' || action === 'fault') return 'hold';
    if (action === 'replay') return approvalGated ? 'go' : 'replay';
    // A settle needs the earlier attempt's call id to name it; a row without one can never be settled, so it is held.
    if ((action === 'found' || action === 'holds' || action === 'resend' || action === 'absent' || action === 'expired' || action === 'guarded') && !plan.history.doubt?.callId) return 'hold';
    if (action === 'found') return 'found';
    if (action === 'holds') return 'holds';
    return 'go';
  }

  /** The `settled` row for the plan's in-doubt attempt (B4: a copy of the old call). */
  private settleRowOf(definition: ToolDefinition<any>, plan: SettlePlan, sentUnderKey?: string): NonNullable<AuditRecord['policy']>['settle'] {
    const doubt = plan.history.doubt!;
    const floor = this.keyFloorOf(definition);
    const verdict = SETTLE_VERDICT[plan.decision.action as keyof typeof SETTLE_VERDICT]!;
    return {
      rule: plan.decision.rule,
      reader: plan.state ? `state_check:${plan.state.decl.table}` : floor && this.dependencies.keyFloorReader ? `key_floor:${floor.table}.${floor.column}` : 'none',
      verdict,
      startedCallId: doubt.callId!,
      ...(sentUnderKey ? { sentUnderKey } : {}),
      oldToolName: doubt.toolName,
      oldIntentKey: doubt.intentKey,
      oldArgs: doubt.args,
      oldCallId: doubt.callId!,
    };
  }

  /**
   * PHASE 2 (and the settle-only append of S2-FOUND): `claimStarted` inside the audit lock on Phase 1's fingerprint.
   * `changed` runs Phase 1 once more; a second `changed` holds (IN_DOUBT). `stopOnGo` (Phase 1's S2-FOUND path): a
   * re-run that would send returns `run` instead of claiming, so the approval and policy gates still come first.
   * The key-floor read happens only in `settlePhase1`, outside the lock.
   */
  private async settleClaim(
    definition: ToolDefinition<any>, runContext: RunContext, query: IntentQuery, shape: SettleShape, first: SettlePlan, approvalGated: boolean,
    entryFor: (audit: { settles: string; sentUnderKey: string; settleRule: string } | undefined) => AuditRecord, secrets: readonly string[],
    stopOnGo = false, stateCheck?: CallStateCheck,
  ): Promise<{ kind: 'claimed' | 'hold' | 'replay' | 'found' | 'holds' | 'run'; plan: SettlePlan }> {
    const sink = this.dependencies.auditSink!;
    let plan = first;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const early = await this.settleEarlyResult(plan, approvalGated);
      if (early === 'hold') return { kind: 'hold', plan };
      if (attempt > 0 && early === 'replay') return { kind: 'replay', plan };
      if (attempt > 0 && early === 'go' && stopOnGo) return { kind: 'run', plan };
      const action = plan.decision.action;
      let settle: NonNullable<AuditRecord['policy']>['settle'] | undefined;
      let audit: { settles: string; sentUnderKey: string; settleRule: string } | undefined;
      // S2-FOUND and S2-HOLDS append only the settle row (no `started` row): nothing is sent.
      const settleOnly = early === 'found' || early === 'holds';
      if (settleOnly) {
        settle = this.settleRowOf(definition, plan);
      } else if (action === 'resend' || action === 'absent' || action === 'expired' || action === 'guarded') {
        const doubt = plan.history.doubt!;
        // S3/S4 resend under the earlier attempt's key k0 (D5); S5 and S3-GUARDED run under this turn's key (the
        // revision guard, not a key, makes the two attempts mutually exclusive: section 12.3 row 3b).
        const sentUnderKey = action === 'expired' || action === 'guarded' ? query.intentKey : (doubt.sentUnderKey ?? doubt.intentKey);
        settle = this.settleRowOf(definition, plan, sentUnderKey);
        audit = { settles: doubt.callId!, sentUnderKey, settleRule: plan.decision.rule };
      }
      const entry = entryFor(settleOnly ? undefined : audit);
      let claimed: { kind: 'claimed' } | { kind: 'changed' };
      try {
        claimed = await sink.claimStarted!(entry, {
          ...query, expectSeq: plan.history.newestSeq, ...(settle ? { settle } : {}), ...(settleOnly ? { settleOnly: true } : {}),
        });
      } catch (error) {
        throw this.settleUnavailable(definition, runContext, error, secrets);
      }
      if (claimed.kind === 'claimed') return { kind: early === 'found' ? 'found' : early === 'holds' ? 'holds' : 'claimed', plan };
      if (attempt === 1) return { kind: 'hold', plan };
      plan = await this.settlePhase1(definition, runContext, query, shape, secrets, stateCheck);
    }
    return { kind: 'hold', plan };
  }

  /** Phase 1's S2-FOUND: append `settled:happened` for the old call (no `started` row), never sending. */
  private settleFound(
    definition: ToolDefinition<any>, runContext: RunContext, query: IntentQuery, shape: SettleShape, plan: SettlePlan,
    startedEntry: AuditRecord, secrets: readonly string[], approvalGated: boolean, stateCheck?: CallStateCheck,
  ): Promise<{ kind: 'claimed' | 'hold' | 'replay' | 'found' | 'holds' | 'run'; plan: SettlePlan }> {
    return this.settleClaim(definition, runContext, query, shape, plan, approvalGated, () => startedEntry, secrets, true, stateCheck);
  }

  /** S2-FOUND's answer: the row found by the earlier key, as a replay of the earlier call, saved under both keys. */
  private async foundResult(
    definition: ToolDefinition<any>, runContext: RunContext, exposedArgs: Record<string, unknown>, startedAt: number, plan: SettlePlan,
    intentStoreKey: string | undefined, secrets: readonly string[], callId: string,
  ): Promise<ToolInvocationResult> {
    const doubt = plan.history.doubt!;
    const stored: ToolSuccessResult = {
      toolName: definition.name,
      outcome: 'success',
      latencyMs: 0,
      workspaceId: runContext.workspaceId,
      riskClass: definition.riskClass,
      idempotencyKey: runContext.idempotencyKey,
      args: exposedArgs,
      value: scrubSensitiveValue(plan.found ?? {}, secrets),
      callId: doubt.callId ?? callId,
    };
    const k0 = doubt.sentUnderKey ?? doubt.intentKey;
    const store = this.dependencies.idempotencyStore;
    if (store) {
      for (const key of [intentStoreKey, this.idempotencyStoreKey(definition.name, runContext.workspaceId, k0)]) {
        if (key) await store.set(key, stored).catch(() => console.warn(`[write-settle] ${definition.name} @ ${runContext.workspaceId}: found row not saved (store_failed)`));
      }
    }
    return this.replayed(stored, secrets, exposedArgs, startedAt, definition, runContext, callId);
  }

  private settleDenied(plan: SettlePlan, code?: 'ALREADY_IN_STATE'): NonNullable<AuditRecord['policy']> {
    return {
      decision: 'denied',
      code: code ?? (plan.decision.action === 'fault' ? 'WRITE_SETTLE_FAULT' : 'IN_DOUBT'),
      rules: [{ table: WRITE_SETTLE_TABLE, version: WRITE_SETTLE_VERSION, rule: plan.decision.rule }],
    };
  }

  /** IN_DOUBT (section 3.3 Texts): names the earlier attempt and when it is looked at again. Nothing was sent. */
  private inDoubtBlocked(
    definition: ToolDefinition<any>, runContext: RunContext, exposedArgs: Record<string, unknown>, startedAt: number, plan: SettlePlan, shape: SettleShape,
  ): ToolBlockedResult {
    const doubt = plan.history.doubt;
    const fault = plan.decision.action === 'fault';
    let reason: string;
    if (fault) {
      reason = `WRITE_SETTLE_FAULT: whether an earlier ${definition.name} call took effect could not be decided (write_settle@${WRITE_SETTLE_VERSION} gave no answer); it was not sent.`;
    } else if (doubt) {
      const recheck = recheckAtMs(doubt.recordedAtMs, shape);
      reason = `IN_DOUBT: an earlier ${doubt.toolName} call (call ${doubt.callId ?? 'with no id'}, started ${new Date(doubt.recordedAtMs).toISOString()}) may or may not have taken effect, and Scarloop could not find out yet. It was not sent again. `
        + (recheck !== null ? `It is checked again at ${new Date(recheck).toISOString()}.` : 'It is not sent again automatically.');
    } else {
      reason = `IN_DOUBT: another identical ${definition.name} call is in flight, so it was not sent a second time.`;
    }
    return {
      toolName: definition.name,
      outcome: 'blocked',
      latencyMs: Date.now() - startedAt,
      workspaceId: runContext.workspaceId,
      riskClass: definition.riskClass,
      idempotencyKey: runContext.idempotencyKey,
      args: exposedArgs,
      reason,
      code: fault ? 'WRITE_SETTLE_FAULT' : 'IN_DOUBT',
    };
  }

  /**
   * Writes an action's `started` record, or refuses the action. A sink without
   * `recordStarted` cannot confirm the record, so it refuses too: skipping would
   * be a silent no-op. The sink's error goes to `onAuditError`, scrubbed; the
   * thrown error names only the tool.
   */
  private async recordStarted(sink: AuditSink, entry: AuditRecord, secrets: readonly string[]): Promise<void> {
    try {
      if (!sink.recordStarted) throw new Error('the audit sink cannot record an action before it runs (no recordStarted)');
      await sink.recordStarted(entry);
    } catch (auditError) {
      this.dependencies.onAuditError?.(
        auditError instanceof Error ? scrubSensitiveError(auditError, secrets) : scrubSensitiveValue(auditError, secrets),
        entry,
      );
      throw new AuditUnavailableError(entry.toolName);
    }
  }

  private taintMode(): TaintMode {
    return this.dependencies.taintMode ?? runTaintModeOf(typeof process !== 'undefined' ? process.env.TAINT_GATE : undefined, 'enforce');
  }

  /** The facts reader for a governing table, if one was supplied. Own keys only: a table name is never a prototype member. */
  private governingTableFactsFor(table: string | undefined): GoverningTableFacts | undefined {
    const readers = this.dependencies.governingTableFacts;
    if (!table || !readers || !Object.prototype.hasOwnProperty.call(readers, table)) return undefined;
    return readers[table];
  }

  /**
   * Whether the workspace has the governing table active. 'missing' when it is
   * not, or when no engine can say; 'unreadable' when the store failed.
   */
  private async governingTable(table: string, workspaceId: string): Promise<'active' | 'missing' | 'unreadable'> {
    const engine = this.dependencies.policyEngine;
    if (!engine?.hasActiveTable) return 'missing';
    try {
      return (await engine.hasActiveTable(workspaceId, table)) ? 'active' : 'missing';
    } catch {
      return 'unreadable';
    }
  }

  private async runPolicyCheck(
    toolName: string,
    args: Record<string, unknown>,
    runContext: RunContext,
    hasApproval: boolean,
    governedBy?: string,
    sourceFacts: Record<string, unknown> = {},
    riskClass?: RiskClass,
    identity: { identityVerified: boolean; disclosesSensitive: boolean } = { identityVerified: false, disclosesSensitive: false },
  ): Promise<PolicyDecision | null> {
    const checker = this.dependencies.policyChecker;
    const engine = this.dependencies.policyEngine;
    if (!checker && !engine) {
      return null;
    }
    // `facts` outrank `args` in the evaluation context (`buildEvaluationContext`). Without this, a model passing
    // `hasApproval: true` as an ARGUMENT satisfied a table such as `refund_threshold`, and so did a bare `approvalId`
    // on the context that nothing had validated. Only the gate's verdict counts now. `governedBy` is the tool
    // definition's, never an argument. Identity is the gate's fact too (`policy/identity.ts`), spread over what a
    // tool's source or a table reader supplied.
    const input = { toolName, args, context: runContext, riskClass, facts: { ...sourceFacts, ...identity, hasApproval, governedBy: governedBy ?? null } };
    try {
      return checker ? await checker(input) : await engine!.check(input);
    } catch {
      // Fail closed: a broken policy layer must never open the gate.
      return {
        allowed: false,
        code: 'POLICY_CHECK_FAILED',
        message: 'Policy check failed; tool call denied.',
      };
    }
  }

  /**
   * The approval gate for one invocation. Binds the call, finds its approval
   * (the presented id, else the id its binding derives), and either returns a
   * grant to be spent at the consumption point, returns a stored result to
   * replay, or throws --- having recorded a pending request if there was none.
   * Nothing here performs the action or spends the approval.
   */
  private async approvalGate(
    definition: ToolDefinition<any>,
    validatedArgs: Record<string, unknown>,
    exposedArgs: Record<string, unknown>,
    argsRedacted: boolean,
    runContext: RunContext,
    intentStoreKey: string | undefined,
    secrets: readonly string[],
    rawArgs: Record<string, unknown>,
    extraLines: readonly string[] = [],
  ): Promise<ApprovalGate> {
    const store = this.dependencies.approvalStore;
    const tool = { riskClass: definition.riskClass, reversibility: definition.reversibility };
    // The card's lines are computed only when a card is built (a granted call never runs the hook). The taint rule's
    // lines (where a target came from) come first, bounded with the hook's.
    const detailsOf = async () => {
      const hook = await this.cardDetails(definition, exposedArgs, runContext, secrets);
      if (extraLines.length === 0) return hook;
      return boundApprovalDetails([...extraLines, ...(hook ?? [])], (text) => scrubSensitiveText(text, secrets));
    };
    const presentedId = runContext.approvalId;
    const refuse = (
      reason: ApprovalRefusalReason,
      extra: { approvalId?: string; approval?: PendingApprovalCard; mismatched?: readonly string[] } = {},
    ) => new InvocationApprovalRequiredError({
      toolName: definition.name,
      workspaceId: runContext.workspaceId,
      reason,
      approvalId: extra.approvalId ?? presentedId,
      ...(extra.approval ? { approval: extra.approval } : {}),
      ...(extra.mismatched ? { mismatched: extra.mismatched } : {}),
    });

    // A binding that cannot be computed is a refusal, never a looser binding.
    let binding: InvocationBinding;
    let bindingDigest: string;
    try {
      binding = invocationBinding({
        runContext,
        toolName: definition.name,
        toolVersion: toolVersionOf(definition),
        // The ACTUAL validated values: taken before the sensitive-argument
        // contract replaces anything, so changing only a secret is a new action.
        argsDigest: invocationArgsDigest(this.bindingKey, validatedArgs),
        policyFingerprint: await this.currentPolicyFingerprint(runContext.workspaceId),
      });
      bindingDigest = invocationBindingDigest(this.bindingKey, binding);
    } catch (error) {
      // Our own messages name no values; anything else (a failing policy
      // store) is reported by kind only.
      const why = error instanceof ApprovalBindingError ? error.message : 'the policy fingerprint source failed';
      console.warn(`[approval] ${definition.name} @ ${runContext.workspaceId}: cannot bind (${why})`);
      throw refuse('binding_unavailable');
    }
    const derivedId = approvalIdForBinding(bindingDigest);
    const approvalId = presentedId ?? derivedId;

    const record = store ? await store.get(runContext.workspaceId, definition.name, approvalId) : undefined;
    const verdict = judgeApproval(record, binding, bindingDigest, this.approvalNow());
    switch (verdict.kind) {
      case 'legacy_test_grant': {
        // Old status-only semantics, including the old replay of a committed intent.
        if (replaysOnIntent(definition) && intentStoreKey) {
          const done = await this.dependencies.idempotencyStore?.get(intentStoreKey);
          if (done) return { kind: 'replay', stored: done, approvalId };
        }
        return { kind: 'grant', grant: { kind: 'legacy_test', record: record! } };
      }
      case 'usable': {
        // An approval nobody can spend atomically authorises nothing.
        if (!store?.consume) throw refuse('store_cannot_bind', { approvalId });
        // The same intent already ran (under this approval's turn, by another
        // path): hand that result back and leave the approval unspent.
        if (replaysOnIntent(definition) && intentStoreKey) {
          const done = await this.dependencies.idempotencyStore?.get(intentStoreKey);
          if (done) return { kind: 'replay', stored: done, approvalId };
        }
        return { kind: 'grant', grant: { kind: 'bound', record: record!, bindingDigest } };
      }
      case 'spent': {
        // Idempotent: the approved action already happened; return what it
        // returned. With no stored result there is nothing safe to return, and
        // acting again is never an option.
        const stored = await this.approvedResult(definition, runContext.workspaceId, approvalId, intentStoreKey);
        if (stored) return { kind: 'replay', stored, approvalId };
        throw refuse('already_used', { approvalId, approval: approvalCard(record!, tool, await detailsOf()) });
      }
      case 'pending': {
        const card = approvalCard(record!, tool, await detailsOf());
        // The same call asked again: the same card, not a second request.
        if (!presentedId) await this.notifyApprovalRequested(runContext, definition, exposedArgs, card);
        throw refuse('awaiting_decision', { approvalId, approval: card });
      }
      case 'refused': {
        // A card only when the record is THIS invocation's; a mismatched
        // record is someone else's action and is not described back.
        const own = verdict.reason !== 'binding_mismatch' && verdict.reason !== 'unbound_legacy' && record?.binding;
        throw refuse(verdict.reason, {
          approvalId,
          mismatched: verdict.fields,
          ...(own ? { approval: approvalCard(record!, tool, await detailsOf()) } : {}),
        });
      }
      case 'absent': {
        // An id nobody issued for this action is not a request to issue one.
        if (presentedId) throw refuse('not_found', { approvalId: presentedId });
        const card = await this.requestPendingApproval(definition, exposedArgs, argsRedacted, runContext, binding, bindingDigest, derivedId, tool, await detailsOf(), rawArgs);
        throw refuse('awaiting_decision', { approvalId: derivedId, approval: card });
      }
    }
  }

  private async requestPendingApproval(
    definition: ToolDefinition<any>,
    exposedArgs: Record<string, unknown>,
    argsRedacted: boolean,
    runContext: RunContext,
    binding: InvocationBinding,
    bindingDigest: string,
    approvalId: string,
    tool: { riskClass: RiskClass; reversibility: ToolDefinition['reversibility'] },
    details: string[] | undefined,
    rawArgs: Record<string, unknown>,
  ): Promise<PendingApprovalCard> {
    const store = this.dependencies.approvalStore;
    let card: PendingApprovalCard;
    if (store?.request) {
      let record: ApprovalRecord;
      try {
        record = await store.request({
          workspaceId: runContext.workspaceId,
          toolName: definition.name,
          approvalId,
          subjectId: runContext.subjectId ?? null,
          args: exposedArgs,
          requestedBy: runContext.userId ?? null,
          binding,
          bindingDigest,
          argsRedacted,
          ttlMs: this.approvalTtlMs,
        });
      } catch (error) {
        if (error instanceof ApprovalConflictError) {
          throw new InvocationApprovalRequiredError({
            toolName: definition.name, workspaceId: runContext.workspaceId, reason: 'conflicting_id', approvalId,
          });
        }
        throw error;
      }
      card = approvalCard(record, tool, details);
      if (argsRedacted) await this.sealRawArgs(definition, runContext, record.approvalId, bindingDigest, rawArgs);
    } else {
      // Nowhere durable to record it: say what is being asked and promise
      // nothing. Such a request can never be spent (no `consume`).
      card = unstoredApprovalCard({ approvalId, binding, args: exposedArgs, argsRedacted, tool, details });
    }
    await this.notifyApprovalRequested(runContext, definition, exposedArgs, card);
    return card;
  }

  /**
   * The approval-card lines a tool's `approvalDetails` hook gives for this call: bounded and scrubbed. A hook
   * that throws (or returns something that is not a list) does not stop the card: the card says it could not
   * be read, and the approval is still required, because the gate never depended on the hook.
   */
  private async cardDetails(
    definition: ToolDefinition<any>,
    exposedArgs: Record<string, unknown>,
    runContext: RunContext,
    secrets: readonly string[],
  ): Promise<string[] | undefined> {
    if (!definition.approvalDetails) return undefined;
    try {
      const lines = await definition.approvalDetails(exposedArgs, runContext);
      return boundApprovalDetails(lines, (text) => scrubSensitiveText(text, secrets));
    } catch {
      return [APPROVAL_DETAILS_UNREADABLE];
    }
  }

  /**
   * Seal the raw arguments of a redacted approval request for replay. A
   * failure leaves the request standing (it can still be spent from the
   * conversation that holds the values) and is reported by kind only.
   */
  private async sealRawArgs(
    definition: ToolDefinition<any>,
    runContext: RunContext,
    approvalId: string,
    bindingDigest: string,
    rawArgs: Record<string, unknown>,
  ): Promise<void> {
    const vault = this.dependencies.approvalArgsVault;
    if (!vault) return;
    try {
      await vault.seal({ workspaceId: runContext.workspaceId, approvalId, bindingDigest, args: rawArgs, ttlMs: this.approvalTtlMs });
    } catch (error) {
      const kind = error instanceof SealedArgsError ? error.kind : 'store_failed';
      console.warn(`[approval] ${definition.name} @ ${runContext.workspaceId}: raw arguments not sealed (${kind})`);
    }
  }

  private async notifyApprovalRequested(
    runContext: RunContext,
    definition: ToolDefinition<any>,
    exposedArgs: Record<string, unknown>,
    card: PendingApprovalCard,
  ): Promise<void> {
    await this.dependencies.requestApproval?.({
      workspaceId: runContext.workspaceId,
      toolName: definition.name,
      approvalId: card.approvalId,
      args: exposedArgs,
      approval: card,
    });
  }

  private async currentPolicyFingerprint(workspaceId: string): Promise<string> {
    const source = this.dependencies.approvalBinding?.policyFingerprint;
    if (source) {
      const fingerprint = await source(workspaceId);
      if (typeof fingerprint !== 'string' || fingerprint.length === 0) {
        throw new ApprovalBindingError('the policy fingerprint is unavailable');
      }
      return fingerprint;
    }
    if (this.dependencies.policyEngine || this.dependencies.policyChecker) {
      throw new ApprovalBindingError('a policy layer is configured without a policy fingerprint source');
    }
    return NO_POLICY_FINGERPRINT;
  }

  /** The result a spent approval replays: the intent record for a write that replays on its intent, else the approval's own. */
  private async approvedResult(
    definition: ToolDefinition<any>,
    workspaceId: string,
    approvalId: string,
    intentStoreKey: string | undefined,
  ): Promise<ToolInvocationResult | undefined> {
    const store = this.dependencies.idempotencyStore;
    if (!store) return undefined;
    if (replaysOnIntent(definition) && intentStoreKey) return store.get(intentStoreKey);
    return store.get(this.approvalReplayKey(definition.name, workspaceId, approvalId));
  }

  private replayed(
    stored: ToolInvocationResult,
    secrets: readonly string[],
    exposedArgs: Record<string, unknown>,
    startedAt: number,
    definition: ToolDefinition<any>,
    runContext: RunContext,
    callId: string,
  ): ToolInvocationResult {
    // The stored result's id names the execution that produced it; this
    // invocation has its own, and points at that one rather than taking it.
    // Only successes are stored, so a stored result never names a replay of its own.
    const original = (stored as { callId?: unknown }).callId;
    return {
      // Scrubbed again on the way out (value, error, reason --- the whole
      // record): one written before this tool declared its contract must
      // not replay a secret either.
      ...scrubSensitiveValue(stored, secrets),
      callId,
      ...(typeof original === 'string' && original.length > 0 ? { replayOf: original } : {}),
      outcome: 'replayed',
      args: exposedArgs,
      latencyMs: Date.now() - startedAt,
      riskClass: definition.riskClass,
      workspaceId: runContext.workspaceId,
      idempotencyKey: runContext.idempotencyKey,
      toolName: definition.name,
    } as ToolInvocationResult;
  }

  private idempotencyStoreKey(toolName: string, workspaceId: string, intentKey: string): string {
    return `${workspaceId}\u0000${toolName}\u0000${intentKey}`;
  }

  private approvalReplayKey(toolName: string, workspaceId: string, approvalId: string): string {
    return this.idempotencyStoreKey(toolName, workspaceId, `approval:${approvalId}`);
  }

  private scopeArgs<TArgs extends Record<string, unknown>>(args: TArgs, runContext: RunContext): Record<string, unknown> {
    const scopedArgs = { ...args } as Record<string, unknown>;
    delete scopedArgs.workspace_id;
    delete scopedArgs.workspaceId;
    scopedArgs.workspaceId = runContext.workspaceId;
    scopedArgs.workspace_id = runContext.workspaceId;
    return scopedArgs;
  }

  private enforceRateLimit(definition: ToolDefinition<any>, workspaceId: string): void {
    const limit = definition.rateLimit;
    if (!limit) {
      return;
    }
    const key = `${workspaceId}:${definition.name}`;
    const now = Date.now();
    const windowStart = now - limit.windowMs;
    const active = (this.rateLimitBuckets.get(key) ?? []).filter((timestamp) => timestamp > windowStart);
    if (active.length >= limit.maxRequests) {
      throw new ToolValidationError(`Rate limit exceeded for ${definition.name}`);
    }
    active.push(now);
    this.rateLimitBuckets.set(key, active);
  }

  private async executeWithRetry<TArgs extends Record<string, unknown>>(
    definition: ToolDefinition<TArgs>,
    parsedArgs: TArgs,
    runContext: RunContext,
    resolvedCredential: string | undefined,
    personWait: { ms: number },
    /** This call is one the gateway settles (switch on, tool in scope); only then does the text say Scarloop holds a repeat. */
    gatewaySettles = false,
    /** Counts the handler's runs (a "not sent" mark counts only when the handler ran once). */
    handlerRuns: { n: number } = { n: 0 },
  ): Promise<unknown> {
    const retryConfig = definition.retry;
    const attempts = retryConfig?.maxAttempts ?? 1;
    const isWrite = definition.riskClass !== 'read';
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const controller = new AbortController();
      handlerRuns.n += 1;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const handlerPromise = Promise.resolve().then(() => definition.handler({
        args: parsedArgs,
        credentials: resolvedCredential,
        context: runContext,
        signal: controller.signal,
        // Only a declared waiting tool gets the meter; any other handler has no way to report a wait.
        ...(definition.waitsForPerson === true
          ? { reportPersonWait: (ms: number) => { if (Number.isFinite(ms) && ms > 0) personWait.ms += ms; } }
          : {}),
      }));
      // A handler that ignores the AbortSignal may settle after the timeout
      // has already won the race; swallow that late settlement so it never
      // surfaces as an unhandled rejection.
      handlerPromise.catch(() => undefined);
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            controller.abort();
            reject(new ToolTimeoutError(definition.name, definition.timeoutMs));
          }, definition.timeoutMs);
        });
        return await Promise.race([handlerPromise, timeoutPromise]);
      } catch (error) {
        lastError = error;
        if (timeoutId) clearTimeout(timeoutId);
        if (definition.transactionalCancellation && error instanceof ToolTimeoutError) {
          const settled = await settleWithin(handlerPromise, this.settleGraceMs(definition));
          if (settled.state === 'rejected' && settled.reason instanceof ToolCommitFailedError) throw settled.reason;
          throw new ToolCommitFailedError();
        }
        const ambiguous = this.isTransientError(error);
        if (isWrite && ambiguous) {
          // The write may have landed. A check made while the first attempt is
          // still running cannot see a late commit (arXiv 2609.29095), so let
          // it settle, within a bound, before deciding anything.
          const settled = await settleWithin(handlerPromise, this.settleGraceMs(definition));
          if (settled.state === 'fulfilled') return settled.value;
          if (settled.state === 'pending') throw outcomeUnknown(definition.name, 'it was still running when the gateway stopped waiting', gatewaySettles);
        }
        const canRetry = retryConfig !== undefined && attempt < retryConfig.maxAttempts - 1 && ambiguous;
        if (!canRetry) {
          if (isWrite && ambiguous) throw outcomeUnknown(definition.name, error instanceof Error ? error.message : String(error), gatewaySettles);
          throw error;
        }
        if (isWrite) {
          // Verify before retrying: never repeat an effect that already happened.
          // `register` guarantees a retrying write declares a postcondition.
          const check = await definition.postcondition!({
            args: parsedArgs, credentials: resolvedCredential, context: runContext, signal: new AbortController().signal,
          });
          if (check.done) return check.value;
        }
        await this.delay(retryConfig.backoffMs);
      } finally {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      }
    }
    throw lastError ?? new ToolExecutionError(`Execution failed for ${definition.name}`);
  }

  /** How long a timed-out write may keep running before its outcome is declared unknown. */
  private settleGraceMs(definition: ToolDefinition<any>): number {
    return definition.settleGraceMs ?? Math.min(Math.max(definition.timeoutMs, 1_000), 10_000);
  }

  private isTransientError(error: unknown): boolean {
    if (error instanceof ToolTimeoutError) {
      return true;
    }
    if (error instanceof Error && error.name === 'AbortError') {
      return true;
    }
    return error instanceof TypeError || (error instanceof Error && /fetch/i.test(error.message));
  }

  private delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
}

/**
 * A run an automation started must name its tools, and can never create or change an automation, whatever its cap
 * says; any run with a cap calls only the tools it names (exact names: the agent puts the names the model saw, a
 * recipe run its allowlist).
 */
/**
 * The facts the policy tables may read about taint. Supplied by the gateway from the run's own state; they are laid
 * over a tool's own `policyFacts`, so a source cannot claim a run is clean. Ids and classes, no content.
 */
function taintPolicyFacts(facts: RunTaintFacts): Record<string, unknown> {
  return {
    runTainted: facts.runTainted,
    taintSources: facts.sources.map((s) => s.id),
    taintTrust: facts.sources.map((s) => s.trust),
    egressClass: facts.egress,
    targetOwnerNamed: facts.targetOwnerNamed,
    // The result screen flagged instruction-like content in this run (a fact; the rules decide what it does).
    injectionSuspected: facts.injectionSuspected === true,
  };
}

/**
 * `personInitiated` is honoured only for a tool that opted in, on a plain operator run: a signed-in person, no agent,
 * crew grant, automation, test, mission or outside-client identity. Anything else throws before any check or effect,
 * for every risk class, so the flag cannot widen an agent's reach.
 */
function assertPersonInitiated(definition: ToolDefinition<any>, ctx: RunContext): void {
  if (ctx.personInitiated !== true) return;
  const plain = ctx.surface === 'operator' && typeof ctx.userId === 'string' && ctx.userId !== ''
    && ctx.agentId == null && ctx.crewGrant == null && ctx.automationRun == null && ctx.automationLease == null
    && ctx.automationTest == null && ctx.missionLease == null && ctx.actorClient == null && ctx.aiIdentity == null
    && ctx.approvalId == null;
  if (definition.personInitiable !== true || !plain || definition.riskClass === 'high_risk' || definition.riskClass === 'escalate') {
    throw new ToolValidationError(`${definition.name}: a person-initiated call is not allowed here`);
  }
}

/**
 * A call made with a workspace API key (actorClient kind 'api_key', server-set by the work-items API) on a plain
 * operator run: a member's userId, no agent, crew grant, automation, test, mission, AI identity or approval, a tool
 * that opted in to a person's own call, never high_risk or escalate. Such a call is limited like a click (the policy
 * table, idempotency, guards, read-back and the signed row all apply; the agent ladder does not). Anything else with
 * a key is an ordinary non-person call: every limit applies.
 */
function standingKeyGrant(definition: ToolDefinition<any>, ctx: RunContext): boolean {
  return ctx.actorClient?.kind === 'api_key' && ctx.personInitiated !== true
    && ctx.surface === 'operator' && typeof ctx.userId === 'string' && ctx.userId !== ''
    && ctx.agentId == null && ctx.crewGrant == null && ctx.automationRun == null && ctx.automationLease == null
    && ctx.automationTest == null && ctx.missionLease == null && ctx.aiIdentity == null && ctx.approvalId == null
    && definition.personInitiable === true && definition.riskClass !== 'high_risk' && definition.riskClass !== 'escalate';
}

function assertWithinCap(definition: ToolDefinition<any>, runContext: RunContext): void {
  // RET4-READONLY-1: inside the retrieval sub-loop only a read tool may run, whatever else the run's caps allow.
  if (runContext.readOnly === true && definition.riskClass !== 'read') throw new ToolCapError(definition.name, 'READ_ONLY_RUN');
  if (runContext.automationRun) {
    if (runContext.toolCap === undefined) throw new ToolCapError(definition.name, 'AUTOMATION_RUN_UNCAPPED');
    if (definition.createsAutomation === true) throw new ToolCapError(definition.name, 'AUTOMATION_CANNOT_SCHEDULE');
  }
  if (runContext.toolCap !== undefined && !runContext.toolCap.includes(definition.name)) {
    throw new ToolCapError(definition.name, 'TOOL_NOT_IN_CAP');
  }
}

/**
 * 3 row 3b: the handler's revision guard refused the write. Native handlers report it as an HTTP-style 409 on the
 * error (`WorkItemError(409, ...)`); nothing else counts.
 */
export function isGuardConflict(error: unknown): boolean {
  const e = error as { status?: unknown; statusCode?: unknown } | null;
  return !!e && typeof e === 'object' && (e.status === 409 || e.statusCode === 409);
}

/**
 * The run-context fields that say on whose authority a call ran; absent fields
 * are omitted. `usedApprovalId` is the approval the call actually ran or
 * replayed under, which outranks an id merely presented on the context.
 */
export function authorityOf(ctx: RunContext, usedApprovalId?: string): NonNullable<AuditRecord['authority']> {
  const out: NonNullable<AuditRecord['authority']> = {};
  if (ctx.userId !== undefined) out.userId = ctx.userId;
  if (ctx.clerkUserId !== undefined) out.clerkUserId = ctx.clerkUserId;
  if (ctx.subjectId !== undefined) out.subjectId = ctx.subjectId;
  if (ctx.sessionId !== undefined) out.sessionId = ctx.sessionId;
  if (ctx.auditCorrelationId !== undefined) out.auditCorrelationId = ctx.auditCorrelationId;
  const approvalId = usedApprovalId ?? ctx.approvalId;
  if (approvalId !== undefined) out.approvalId = approvalId;
  if (ctx.runId !== undefined) out.runId = ctx.runId;
  if (ctx.rootRunId !== undefined) out.rootRunId = ctx.rootRunId;
  if (ctx.personInitiated === true) out.initiatedBy = 'person';
  if (ctx.executionMode !== undefined) out.executionMode = ctx.executionMode;
  if (ctx.playbookId !== undefined) out.playbookId = ctx.playbookId;
  if (ctx.playbookVersion !== undefined) out.playbookVersion = ctx.playbookVersion;
  if (ctx.surface !== undefined) out.surface = ctx.surface;
  // Exactly the two numbers, so the call's place in its step is signed with the rest.
  if (ctx.toolCallIndex !== undefined) out.callIndex = { step: ctx.toolCallIndex.step, index: ctx.toolCallIndex.index };
  // F3 NH-1: exactly the identity's four fields, so nothing else on the context rides into the signed record.
  if (ctx.aiIdentity !== undefined) {
    const { identityId, role, provider, model } = ctx.aiIdentity;
    out.aiIdentity = { identityId, role, provider, model };
  }
  if (ctx.crewGrant !== undefined) {
    out.crew = {
      memberId: ctx.crewGrant.memberId,
      depth: ctx.crewGrant.depth,
      ...(ctx.crewGrant.crewRunId !== undefined ? { runId: ctx.crewGrant.crewRunId } : {}),
    };
  }
  if (ctx.actorClient !== undefined) {
    out.client = {
      kind: ctx.actorClient.kind,
      credentialId: ctx.actorClient.credentialId,
      ...(ctx.actorClient.clientName !== undefined ? { clientName: ctx.actorClient.clientName } : {}),
      ...(ctx.actorClient.memberName !== undefined ? { memberName: ctx.actorClient.memberName } : {}),
    };
  }
  return out;
}

/** Which of the two names (MB-4) an outside tool's run lacks. Blank counts as missing. */
function unnamedActor(client: NonNullable<RunContext['actorClient']>): ('member' | 'tool')[] {
  const missing: ('member' | 'tool')[] = [];
  if (typeof client.memberName !== 'string' || client.memberName.trim() === '') missing.push('member');
  if (typeof client.clientName !== 'string' || client.clientName.trim() === '') missing.push('tool');
  return missing;
}

/**
 * The per-intent idempotency key: the run key plus a hash of the tool name and
 * its EXPOSED arguments (sensitive values are already placeholders, so no
 * secret is ever hashed into a key that is stored). Deterministic across
 * restarts; insensitive to argument order; the scoped workspace fields are
 * excluded because the workspace is already part of every store key.
 */
export function intentKeyFor(runKey: string, toolName: string, exposedArgs: Record<string, unknown>): string {
  const { workspaceId: _w, workspace_id: _w2, ...args } = exposedArgs;
  const digest = createHash('sha256').update(`${toolName}\u0000${canonicalJson(args)}`).digest('hex').slice(0, 16);
  return `${runKey}:${digest}`;
}

/**
 * The gateway's canonical form of tool arguments (key order ignored), for a
 * caller that compares calls (the run quality tally). Named apart from
 * task-spec's `canonicalJson`, which drops lifecycle fields.
 */
export const canonicalToolArgsJson = (value: unknown): string => canonicalJson(value);

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<{ state: 'fulfilled'; value: T } | { state: 'rejected'; reason: unknown } | { state: 'pending' }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<{ state: 'pending' }>((resolve) => { timer = setTimeout(() => resolve({ state: 'pending' }), ms); });
  try {
    return await Promise.race([
      promise.then((value) => ({ state: 'fulfilled' as const, value }), (reason) => ({ state: 'rejected' as const, reason })),
      pending,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The owner's setting as a resolved autonomy, clamped by reversibility (terminal always asks). */
/**
 * The effective level of a Crew run is min(level as resolved, grant ceiling). An unconfigured ladder (no store: test
 * harnesses) counts as 3, so a ceiling below 3 still applies and marks the ladder configured. Exported for the
 * authority census.
 */
export function crewCeilingOf<T extends { level: AutonomyLevel; configured: boolean; reason?: string }>(autonomy: T, ctx: RunContext): T {
  const grant = ctx.crewGrant;
  if (!grant) return autonomy;
  const base = autonomy.configured ? autonomy.level : 3;
  const ceiling = grant.autonomyCeiling;
  if (base <= ceiling) return autonomy;
  return { ...autonomy, level: ceiling as AutonomyLevel, configured: true, reason: `lowered to the crew grant's ceiling ${ceiling}` };
}

function ownerAutonomyFor(level: 2 | 3, reversibility: ToolDefinition['reversibility']) {
  const clamped = clampAutonomy(level, reversibility);
  return {
    level: clamped.level,
    configured: true,
    clamped: clamped.clamped,
    caps: undefined as AutonomyCaps | undefined,
    reason: clamped.clamped ? 'the owner chose automatic, but this action cannot be undone: it asks every time' : undefined,
  };
}

const READBACK_STATUSES: ReadonlySet<unknown> = new Set(['confirmed', 'not_found', 'differs', 'unreadable']);

/** The gateway's verdict as the value's `verification`, replacing whatever the handler put there. A non-object value is returned as is. */
function withGatewayVerification(value: unknown, verdict: { status: string; proof: string }): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return { ...(value as Record<string, unknown>), verification: { status: verdict.status, proof: verdict.proof, rule: READBACK_RULE } };
}

/** The digest a tool found when its own read-back did not match what it wrote, as `sha256:<hex>`; otherwise nothing. */
export function landedDigest(value: unknown): string | undefined {
  const v = value as { match?: unknown; readbackDigest?: unknown } | null;
  if (v && v.match === false && typeof v.readbackDigest === 'string' && /^[0-9a-f]{64}$/.test(v.readbackDigest)) return 'sha256:' + v.readbackDigest;
  return undefined;
}

/** A handler's `verification` when it is a confirmed read-back with a proof; otherwise nothing. */
export function confirmedVerification(value: unknown): { status: 'confirmed'; proof: string } | undefined {
  const v = (value as { verification?: { status?: unknown; proof?: unknown } } | null)?.verification;
  if (v && v.status === 'confirmed' && typeof v.proof === 'string' && v.proof) {
    return { status: 'confirmed', proof: v.proof.slice(0, 500) };
  }
  return undefined;
}

/**
 * A write whose outcome cannot be known. Stated as such, with a stable prefix
 * the agent and the ledger can recognise, rather than as a plain failure the
 * model would "fix" by calling the tool again.
 */
function outcomeUnknown(toolName: string, detail: string, settled = false): ToolExecutionError {
  // For a write the gateway settles, the gateway itself holds a repeat, so the text says so instead of asking the
  // model to check (section 3.3 Texts). Out of scope the old text stays.
  return new ToolExecutionError(settled
    ? `OUTCOME_UNKNOWN: ${toolName} may or may not have taken effect (${detail}). Scarloop will not send it again until it knows.`
    : `OUTCOME_UNKNOWN: ${toolName} may or may not have taken effect (${detail}). Check whether it happened before trying again.`);
}

/**
 * An explicit opt-out of the workspace-context assertion, for unit tests that
 * construct a gateway with no backend behind it.
 *
 * Named rather than an inline `() => {}` so that every place the guard is
 * disabled is greppable, and so nobody can disable it by accident.
 */
export const UNCHECKED_WORKSPACE_CONTEXT = (_workspaceId: string): void => undefined;
