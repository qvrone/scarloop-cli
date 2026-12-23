import type { RunBudgetLease } from './crew/budget-lease.js';
import type { SensitiveArgsContract } from './sensitive-args.js';
import type { SessionMode, SessionModeAudit } from './session-mode.js';
import type { PreDispatchGuard } from './gateway.js';
import type { CrewGrant } from './crew/crew-grant.js';
import type { ZodTypeAny } from 'zod';
import type { DecisionRecord } from './decision/record.js';
import type { RunTaint } from './decision/taint.js';
import type { DeclaredToolSurface } from './tool-surface.js';
import type { StateCheckClassBy, StateCheckDecl } from './state-check.js';
import type { CommitViewWithPlan } from './connectors/commit-view.js';

export type RiskClass = 'read' | 'reversible_write' | 'committing_write' | 'high_risk' | 'escalate';

/**
 * How much of a run happens without a human in the loop.
 *
 * `bypass` is fully autonomous — nobody reviews the action before it lands,
 * which is what makes the Phase 4b safety controls (caps, circuit breaker,
 * audit) load-bearing rather than nice-to-have.
 */
export type ExecutionMode = 'assisted' | 'supervised' | 'bypass';

/**
 * Whether an action can be taken back.
 *
 * Terminal actions are never bypass-eligible: once an email is sent or a
 * payment issued there is no undo, so an autonomous mistake is permanent.
 * Enforced in code (Phase 4b), not left to per-playbook configuration.
 *
 * NEVER INFER THIS FROM `riskClass`. They measure different things:
 *
 *   riskClass      — what the call does to OUR system (read / write / commit)
 *   reversibility  — what the call does to the WORLD, and whether it can be undone
 *
 * They diverge most dangerously on reads. A tool that returns a customer's
 * address to an unverified caller has `riskClass: 'read'` — it writes nothing —
 * but the disclosure is `terminal`, because data cannot be un-disclosed. A
 * blanket "read ⇒ reversible" mapping would make exactly that tool eligible for
 * autonomous execution.
 *
 * Each tool's class is a deliberate judgement about consequence. That is why
 * this field is required with no default: an unlabelled tool must fail to
 * compile rather than inherit a guess.
 */
export type ReversibilityClass = 'reversible' | 'compensatable' | 'terminal';

export interface RunContext {
  workspaceId: string;
  /**
   * Which call of which agent step this is (`step` from 1, `index` in the model's call list from 0). Set by the agent
   * on every dispatched call, sequential or parallel, and signed into the audit as `authority.callIndex`, so the
   * order the model asked for is reconstructable when calls overlapped.
   */
  toolCallIndex?: { step: number; index: number };
  /**
   * Set by the gateway on a HANDLER's context only, for a call whose `started` audit line carries the `once` key K
   * (`policy.onceKey`): K and this call's id, so the handler's look-up of earlier lines with K skips the call's own
   * started line. The gateway removes any value it did not set itself.
   */
  onceStarted?: { key: string; callId: string };
  /**
   * Set on a call dispatched in a parallel batch: the parent's remaining spend at the batch's start divided by the
   * batch size. A crew child of the call is sized to at most this, so siblings share the parent's budget.
   */
  parallelSpendShare?: number;
  /** Signed-in operator. Internal user UUID from the JWT — never an email. */
  userId?: string;
  /** Clerk `sub` when the session came from Clerk (audit / traces). */
  clerkUserId?: string;
  sessionId?: string;
  /**
   * The persistent Bubble this run acts as (`bubble_profiles.id`), resolved and
   * owner-checked by the server — never taken from a model or a browser.
   *
   * Setting it switches memory to Bubble visibility: reads and the episodic
   * write carry this exact agent, and agentless memory is not read (see
   * `MemoryScope.agentVisibility`). Absent on every legacy run, which keeps the
   * old shared-memory semantics.
   */
  agentId?: string;
  /** End customer (caller / WhatsApp), not the operator. */
  subjectId?: string;
  /**
   * How the server established that the person on this run IS `subjectId` (a caller-id match, an OTP, or the signed
   * visitor token the subject was resolved from). Set only by server code that did the check, never from a model or a
   * browser claim. The gate reads it to produce the `identityVerified` fact (`policy/identity.ts`); absent means
   * unverified.
   */
  verifiedSubject?: { subjectId: string; method: 'caller_id' | 'otp' | 'visitor_token' };
  /**
   * The grant a Crew member runs under (`crew/crew-grant.ts`), resolved by the server from the stored member at run
   * start, never from a model or a browser. It only narrows: the tools and connectors it names are the only ones
   * `CrewScopeGuard` lets through, and the gateway lowers every tool's autonomy level to `autonomyCeiling`. Absent on
   * every non-crew run.
   */
  crewGrant?: CrewGrant;
  /**
   * The session's mode (`session-mode.ts`), read by the server from `agent_session_modes` at run start, never from a
   * model or a browser body. A ceiling only: the gateway lowers every acting tool to it. Absent = the default mode
   * (`auto`), which equals the workspace levels.
   */
  sessionMode?: SessionMode;
  /**
   * The caller's own run, server-set by the route that started it (the client's `runId` the active-run registry
   * knows, and Main or Code), so a delegation can name its parent and stop when the parent stops, also when the run
   * ledger is off. Authorises nothing; never copied into the audit.
   */
  delegationParent?: { runId: string; surface: 'main' | 'code' };
  /**
   * The run's remaining budget and deadline, set by `Agent.run` on the context its tool calls see. `crew.delegate`
   * sizes a child from it and charges the child's spend back. Server-set; authorises nothing.
   */
  budgetLease?: RunBudgetLease;
  /**
   * The apps (connector ids) the operator switched off for this chat, server-set from the run request. The run's own
   * cap is its `allowedTools` (or its crew grant); this copy is read only by `crew.delegate`, so a delegation made in
   * the run cannot hand a switched-off app to a child. Authorises nothing.
   */
  disabledConnectors?: readonly string[];
  /**
   * Server-set, never from a model or a browser. Presenting it authorises
   * nothing by itself: the gateway spends it only for the exact invocation it
   * was approved for (`invocation-approval.ts`).
   */
  approvalId?: string;
  /**
   * L0: a signed-in person made this call themselves (a click or a typed edit
   * in the app), not an agent. Server-set by an HTTP route after `authenticate`,
   * never from a model or a browser. It lets the gateway skip the agent
   * autonomy ladder and the ask/act boundary for a tool that opts in with
   * `personInitiable`; policy, idempotency, the pre-dispatch guards, read-back
   * and the signed audit row all still apply, and the row says `initiatedBy:
   * 'person'`. The gateway refuses it on any run that is also an agent, crew,
   * automation or outside-client run.
   */
  personInitiated?: true;
  /**
   * The ledger run this tool call belongs to, copied onto the signed audit
   * record so a run's tool calls can be joined to it. Set by `Agent.run()` only
   * once the run ledger has accepted the run as this process's own (recorder
   * live), so an id the ledger refused never reaches the audit. Never from a
   * model or a browser.
   */
  runId?: string;
  /**
   * The family a crew child run belongs to: the parent's run id, set by `crewChildRunOptions` from server fields,
   * never from a model. Every member of one family shares one single-writer map (`crew/family-writers.ts`), and it is
   * copied onto the signed audit so a child row joins to its parent. Absent on a run that is not a crew child (its
   * family key is its `runId`).
   */
  rootRunId?: string;
  idempotencyKey?: string;
  /**
   * TB-2c attempt 4: one id per governed call, written to the audit row's `authority`. It proves a
   * call left its own row. The caller's `idempotencyKey` is never replaced by it.
   */
  auditCorrelationId?: string;
  /** Today's date in the workspace timezone (YYYY-MM-DD), for the run preamble. */
  today?: string;
  /** The workspace's IANA timezone, for the run preamble. */
  timezone?: string;
  /** Defaults to 'assisted' when absent — the safe reading, not bypass. */
  executionMode?: ExecutionMode;
  /** Playbook driving this run, when one is. */
  playbookId?: string;
  playbookVersion?: number;
  /**
   * Who is on the other side of this run. `public`: an anonymous member of the
   * public (website widget, phone line) — the run must name its tools
   * (`allowedTools`), and acting on a record requires it to be the caller's.
   * `operator`: a signed-in member of the workspace. Absent is read as public
   * wherever that is the safer choice.
   */
  surface?: RunSurface;
  /**
   * Set by the agent loop on the context of its own harness call (a handoff after a denial limit or a defer). Never
   * from a request or a model: it is what lets a `harnessOnly` tool through the gateway.
   */
  harnessCall?: true;
  /**
   * The mission lease this run acts under, when a mission worker drives it
   * (P8.3). A mission executor copies `{ missionId, milestoneId, workerId,
   * token }` from its `MissionLease` onto the run context; the tool gateway's
   * mission-fencing pre-dispatch guard then refuses a stale token before any
   * handler runs, so a worker whose lease was reclaimed cannot keep writing.
   * Absent on every non-mission run, which the guard passes through untouched.
   */
  missionLease?: {
    missionId: string;
    milestoneId: string;
    workerId: string;
    token: number;
  };
  /**
   * The run's taint state (decision/taint.ts), created by `Agent.run` and shared by every call of the run (a
   * delegated child run joins it). Server-set, never from a model or a browser. The gateway reads it to give the
   * ask/act rules and the policy tables `runTainted`; absent means the entry point keeps no run state.
   */
  taint?: RunTaint;
  /** Server-set: the client program this member is acting through (see ActorClient). Copied into the signed audit record. */
  actorClient?: ActorClient;
  /**
   * F3 NH-1: the builder or reviewer AI identity this run acts as
   * (`software_ai_identities`), resolved by the server from the identity
   * record, never from a model, a browser or a client's claim. `userId` is
   * then the identity's principal. The gateway copies it into the signed
   * audit authority; it authorises nothing by itself (the database's
   * identity rules decide what the principal may do).
   */
  aiIdentity?: AiIdentityRef;
  /**
   * The CX-4 automation run this call is made for, when an unattended run drives it (GAP 2 B1-1). Named
   * `automationLease` since AT-0, so it is not confused with lane S's `automationRun` below. The executor copies
   * `runId` and its claim's `leaseToken`; before a non-read tool it also names the `effectKey` it just recorded with
   * `ctx.beginEffect`. The gateway's automation-run fence guard re-reads the run and refuses unless that lease is
   * still the current one, so a worker whose run was already reclaimed is not dispatched. That narrows the
   * zombie-write window; it does not close it (a lease can move on after the check). The fences that close it are
   * where the write lands: the lease token in the store's own writes, and the vendor's idempotency key. It can only
   * add refusals: absent (every chat, widget or voice run) is passed through.
   */
  automationLease?: {
    runId: string;
    leaseToken: number;
    effectKey?: string;
  };
  /**
   * This run was started by an automation's trigger, not by a person. Server-set, only through `recipeRunContext`.
   * Such a run must carry a `toolCap`, and can never call a tool that creates automations
   * (`ToolDefinition.createsAutomation`): a scheduled run cannot schedule.
   */
  automationRun?: { recipeId: string; trigger: 'schedule' | 'event' | 'condition' | 'manual' };
  /**
   * This call is one step of an automation draft's test, under the claim `claimToken` the test runner took for it.
   * Server-set. The gateway's automation-test fence must admit the claim immediately before any effect; a gateway
   * without the fence refuses the call.
   */
  automationTest?: {
    draftId: string;
    revision: number;
    runId: string;
    step: number;
    claimToken: string;
    /**
     * This step is tested as a DECLARED dry run, not as a write. The tool must declare one (`ToolDefinition.testRun`)
     * and its source then validates without performing; the gateway refuses the call if the tool declares none.
     * Absent: a write in a test is admitted only on a connection in test mode.
     */
    dryRun?: true;
  };
  /**
   * The connector accounts this run may use, by app (connectorId to the connection's id and the generation it was
   * signed in at). Server-set. With it, a run sees and calls exactly these sign-ins and no other account of the same
   * app, nor the same connection after it was connected again; absent, every usable account.
   */
  connectionPins?: Readonly<Record<string, ConnectionPin>>;
  /**
   * The only tools this run may call, by exact name. Server-set (the agent copies its permitted set here for every
   * tool call; an automation run carries its recipe's allowlist). The gateway refuses any other tool before any check
   * or effect, and a tool's handler may read it: `propose_automation` resolves a plan only against these, so an
   * automation is never wider than the run that made it. Absent: no limit beyond the caller's own.
   */
  toolCap?: readonly string[];
  /**
   * This call is made inside the bounded retrieval sub-loop, which reads and never writes. Server-set by the loop,
   * never from a model or a browser. The gateway refuses any tool whose risk class is not `read` before any check or
   * effect, for every other class, so a write tool handed to the sub-loop by mistake still cannot run.
   */
  readOnly?: true;
  /**
   * What each capped connector tool of this run is, as the run resolved its tools (connection, sign-in generation,
   * operation, definition). Set only by `Agent.run`, from the listing the run calls, and frozen; a caller's value is
   * replaced. A plan made in this run may bind a step only to one of these: a later listing names accounts by
   * position and never decides. Absent with a `toolCap`: no connector step at all.
   */
  toolBindings?: readonly ToolBinding[];
  /**
   * The model this run's own model calls use. Server-set by the run route (never from a request body or a model).
   * `crew.delegate` reads it so a member with no model of its own runs on the caller's model, unless that model is
   * dearer than the workspace default (rule CREW-MODEL-1).
   */
  runModel?: string;
  /**
   * The opt-in, set only by the server, that lets a run an automation, an automation lease or a mission lease drives
   * delegate to a crew member. Without it such a run is refused with a named code. With it the child inherits the
   * parent's tool cap, leases and sign-in pins, so it can never reach further than the parent.
   */
  crewInherit?: boolean;
}

/**
 * One capped connector tool as the run holding the cap listed it. `name` is its name in that run (positional:
 * `mcp__gmail_2__send` is the second account then); `operation` is its name in a run pinned to this one account;
 * `fingerprint` is `toolFingerprint` of the definition under `operation` (description, which names the account,
 * schema and risk).
 */
export interface ToolBinding {
  name: string;
  app: string;
  operation: string;
  connection: Readonly<ConnectionPin>;
  fingerprint: string;
}

/**
 * One exact sign-in of a connection: the row's id and its `connection_generation`, which moves when the connection is
 * connected again (possibly as another account) and not when its token is refreshed.
 */
export interface ConnectionPin {
  id: string;
  generation: number;
}

/** Which AI identity acted (F3 NH-1). Exactly these four fields reach the signed audit. */
export interface AiIdentityRef {
  identityId: string;
  role: 'builder' | 'reviewer';
  provider: string;
  model: string;
}

export type RunSurface = 'public' | 'operator';

/**
 * The outside program a member drove this run through, when it was not
 * Scarloop's own UI or agent: today only an MCP client (GAP 1, B0) holding a
 * Scarloop MCP key. `credentialId` is the key's id, set by the server from the
 * verified key. `clientName` is what the client SAID it is (MCP clientInfo):
 * recorded and shown, never trusted for any decision.
 *
 * `hired_agent` (AN-10): an outside agent Scarloop hired, whose proposed actions
 * run through this gate. `credentialId` is the hire's id, `clientName` the
 * agent's name as its card gives it.
 *
 * `memberName` (MB-4) is the
 * member's name as Scarloop's own `users` row has it, set by the server (MB-4).
 * An action (any non-read tool) needs both names: the gateway refuses one
 * without them (`ActorUnnamedError`), so the signed audit always says
 * "Asha via Cursor".
 */
export interface ActorClient {
  /** `api_key` (LN-6b): a workspace API key on the work-items API; `credentialId` is the key's id, never the secret. */
  kind: 'mcp' | 'hired_agent' | 'api_key';
  credentialId: string;
  clientName?: string;
  memberName?: string;
}

export interface UndoDescriptor {
  toolName: string;
  argsTemplate?: Record<string, unknown>;
}

export interface ToolFallback {
  toolName: string;
  args?: Record<string, unknown>;
}

export interface ToolExecutionInput<TArgs extends Record<string, unknown>> {
  args: TArgs;
  credentials?: string;
  context: RunContext;
  signal: AbortSignal;
  /**
   * Only for a tool that declares `waitsForPerson`: report how long this call
   * waited for the person (measured by the handler). The gateway adds the
   * reports up and hands the sum to the caller, which keeps that time off the
   * run's wall clock. Absent for every other tool.
   */
  reportPersonWait?: (personWaitMs: number) => void;
}

export type ToolHandler<TArgs extends Record<string, unknown>> = (
  input: ToolExecutionInput<TArgs>,
) => Promise<unknown>;

/**
 * rule 'writes_require_readback': what an exact read of the thing a write touched said. `confirmed` only when the
 * stored row matches what the call claimed; `not_found` / `differs` mean the write did not land as claimed;
 * `unreadable` means the read itself failed (a harness fault, never scored as the model failing). `lines` is optional
 * display text for an approval reply.
 */
export type ReadBackStatus = 'confirmed' | 'not_found' | 'differs' | 'unreadable';
export interface ReadBackVerdict {
  status: ReadBackStatus;
  /** Why, in one line. For `confirmed` this is the proof recorded in the signed audit row. */
  proof: string;
  lines?: string[];
}

/** The id of the registration-time rule and of the audit record's read-back verdict. */
export const READBACK_RULE = 'writes_require_readback';

/**
 * A declared dry run of one write (the tool contract's `testRun`). `validate`: call `tool` (a read of the same app:
 * its validate or preview endpoint) with `args(callArgs)` instead of the write. `noop_arg`: call the write itself
 * with the extra argument `arg: value` that the app defines to validate without performing.
 */
export type ToolTestRun =
  | { kind: 'validate'; tool: string; args: (args: Record<string, unknown>) => Record<string, unknown> }
  | { kind: 'noop_arg'; arg: string; value: string | number | boolean };

export interface ToolDefinition<TArgs extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  /**
   * Declared contract version, when the tool's meaning changes without its
   * schema changing. An approval binds it together with a hash of the tool's
   * contract (`toolVersionOf`), so an approval given for one version never
   * runs another.
   */
  version?: string;
  description: string;
  argsSchema: ZodTypeAny;
  vendor: string;
  riskClass: RiskClass;
  /**
   * 1/3.5 (PROPOSED; S3 declares it per tool, with its run-twice spec): the table and column where this native write
   * stores its idempotency key under a unique (workspace_id, column) index. With a reader wired (`keyFloorReader`),
   * the gateway reads an in-doubt attempt's effect by that attempt's own key, never by content, and the tool is
   * `vendor_key` for `write_settle@1`. Without it the tool is `manual`. The declaration counts only when it equals
   * the tool's entry in the pinned `KEY_FLOOR_ALLOW_LIST` (key-floor.ts), which only a passing section 3.5 spec may
   * add to; declaring the field alone changes nothing.
   */
  keyFloor?: Readonly<{ table: string; column: string }>;
  /**
   * Amendment 1 (SC0, `state-check.ts`): what the target row looks like once this update landed. Counts only when it
   * equals the tool's action entry in the pinned `STATE_CHECK_ALLOW_LIST`, which only a passing `proveStateCheck` run
   * may add to; declaring it alone changes nothing. A connector tool may not declare it (E1).
   */
  stateCheck?: StateCheckDecl;
  /** E7: one `stateCheck` per value or presence of one discriminant argument; unmapped values are `manual`. */
  stateCheckClassBy?: StateCheckClassBy;
  /**
   * HX-5 through the shared claim. Set by `McpToolSource` on a contracted connector write, the writes HX-5 guards.
   * Given the exposed arguments, it returns null for a call HX-5 does not guard (a dry-run plan, which only reads),
   * else the call's own connector reference (`ref`, `{ <idempotencyArg>: value }`), or no `ref` when the contract
   * declares none. The gateway then settles the call with the same claim as a native write: the in-doubt read also
   * matches by `args @> ref`, and a connector tool is `manual` with no window, so an in-doubt attempt holds it for
   * good (B2). Read only for a connector vendor; a connector tool without it stays outside the claim.
   */
  settleMatch?: (args: Record<string, unknown>) => { ref?: Record<string, unknown> } | null;
  /**
   * Whether this action can be taken back. Required, with no default: an
   * unlabelled tool must fail to compile rather than be silently treated as
   * reversible and become bypass-eligible.
   *
   * `terminal` tools are never eligible for autonomous execution — enforced at
   * playbook-write validation, not at runtime.
   */
  reversibility: ReversibilityClass;
  /**
   * The JSON Schema the model is shown, when the tool arrived with one (an MCP
   * server's `inputSchema`). Absent, the model sees `argsSchema` converted.
   * Validation always runs through `argsSchema`.
   */
  parametersJsonSchema?: Record<string, unknown>;
  /**
   * DM-6 /: this write is accepted only in two calls, `dry_run: 'plan'` and then `dry_run: <plan id>` (a plan is
   * single-use). Set by the connector source exactly when it gates the tool; a caller with no model (a recipe replay,
   * an automation step) plans before it executes. Never set by a model or a stored row.
   */
  dryRunGated?: true;
  /**
   * 'tenant' (the default): the gateway overwrites `workspaceId` and
   * `workspace_id` in the arguments with the run's workspace, so an internal
   * tool can never be pointed at another tenant. 'external': the arguments go
   * to an outside system unchanged (an MCP server may have its own
   * `workspace_id`, e.g. Asana), and the handler takes the workspace only from
   * the run context. Only per-run source tools may use 'external';
   * `ToolGateway.register` refuses it.
   */
  argsScoping?: 'tenant' | 'external';
  /**
   * core-2: the generative-UI surface this tool's result may produce, the `producer` input of `surface_admit`
   * (`tool-surface.ts` `surfaceProducerOf`). Absent: `none`. No tool declares one yet; V1c's automation tools will
   * (`draft`, `connect_needed`), and addendum 3's options and find steps (`options`, `missing`). Never a model
   * argument: the tool's schema carries no `present`.
   */
  surface?: DeclaredToolSurface;
  timeoutMs: number;
  /** Restrict durable intent receipts to the authenticated caller. */
  receiptScope?: 'actor';
  /**
   * F5 (wave B): a `reversible_write` that sets this replays its stored result for the same intent (the run's
   * `idempotencyKey` plus the tool and arguments) instead of running again, exactly as a `committing_write` does: the
   * same lookup point, the same `replayed` outcome and signed row, and a result stored only after a success. Without
   * an `idempotencyKey` on the run nothing replays. Opt-in: a reversible write without it runs every time. Ignored
   * for every other risk class. `false` opts OUT for any class, a committing write included: a tool whose every call
   * is a fresh observation of the world (a test run on a throwaway database) runs every time, never replayed. Absent:
   * the class decides, as before.
   */
  replayOnIntentKey?: boolean;
  /** Timeout must abort the owning transaction rather than return to the model. */
  transactionalCancellation?: boolean;
  /**
   * The handler may block while the person acts (a sign-in, an MFA code). It
   * reports the time it waited through `ToolExecutionInput.reportPersonWait`,
   * and the run's wall clock does not count that time (loop.ts). A tool that
   * does not declare this can report nothing.
   */
  waitsForPerson?: boolean;
  retry?: {
    maxAttempts: number;
    backoffMs: number;
  };
  rateLimit?: {
    maxRequests: number;
    windowMs: number;
  };
  undo?: UndoDescriptor;
  /**
   * For write tools: has THIS call's effect already happened? Consulted before
   * any retry of a write, so a write that committed but reported an error (a
   * timeout after the server applied it, a dropped response) is not performed
   * a second time. Required when a write tool declares `retry`: a write retried
   * blind duplicates its effect (arXiv 2609.29095: 28% of timed-out writes).
   * `context.idempotencyKey` is the per-intent key the handler also received.
   */
  postcondition?: (input: ToolExecutionInput<TArgs>) => Promise<{ done: boolean; value?: unknown }>;
  /**
   * How long a write that timed out may keep running before the gateway gives
   * up on learning its outcome. Default: the timeout, clamped to 1-10 s. A
   * write that finishes in this window is adopted rather than retried.
   */
  settleGraceMs?: number;
  fallback?: ToolFallback;
  costUnits?: number;
  /**
   * Argument paths only the handler may see (`sensitive-args.ts`). The gateway
   * replaces them with a placeholder in every args copy it hands out or records
   * --- result, audit, idempotency/replay, policy, caps, approval requests,
   * credential resolution --- and scrubs their values out of every returned
   * value, reason and error. Validated at `register()`.
   */
  /**
   * Lines shown on this tool's approval card, computed from the EXPOSED arguments (sensitive values already
   * replaced) and the run. Bounded and scrubbed by the gateway (`APPROVAL_DETAIL_MAX_LINES`,
   * `APPROVAL_DETAIL_MAX_CHARS`). Async when the lines need a read (a stored budget, a price). A hook that
   * throws does not run the call and does not remove the approval: the card says the details could not be read.
   */
  approvalDetails?: (args: Record<string, unknown>, context: RunContext) => string[] | Promise<string[]>;
  /**
   * A deterministic check that must pass before a person is asked. Awaited on every approval-gated call, right before
   * the approval gate: on the call that would create the card (a throw means no approvals row and no card) and again
   * on the approved run (a throw means the approval is not spent and the handler does not run). Given the VALIDATED
   * arguments. Throw `ToolValidationError` to refuse with a reason the model can read.
   */
  beforeApproval?: (args: Record<string, unknown>, context: RunContext) => Promise<void>;
  sensitiveArgs?: SensitiveArgsContract;
  /**
   * The result fields the model is shown, as dotted paths (`decision/context-diet.ts`). Absent, the model sees the
   * whole value. The model's view only: the ledger, audit, read-back and UI event keep the full value, and the agent
   * keeps the full payload readable for the run.
   */
  modelFields?: readonly string[];
  /**
   * Rule RESULT-BUDGET-1: the characters of this tool's result the model is shown whole before a spill (`agent.ts`
   * passes it to `spillIfLarge`). A declared number, derived by the tool from its own token allowance and
   * bytesPerToken (`contextResultBudgetChars`), never chosen by a model. A tool that declares nothing keeps
   * `DEFAULT_SPILL_CHARS` (4,000). A caller's `spillAfterChars` can only lower it.
   */
  resultBudgetChars?: number;
  /**
   * The decision table that must be active in the run's workspace for this
   * tool to run (connector contracts, plan C1-RZP). For a tool with an effect
   * the gate checks it first: no active table means POLICY_TABLE_MISSING, the
   * call is denied and no approval is requested. The name is also handed to
   * the policy step as the fact `governedBy`, so a table can match it without
   * knowing the run's tool name (which differs for a second account).
   */
  governedBy?: string;
  /**
   * Only the harness calls this tool (the denial breaker's and the defer consumer's handoff). It is never in a
   * model's tool list, and the gateway refuses it (`tool_not_allowed`) unless the run context says `harnessCall`.
   */
  harnessOnly?: boolean;
  /**
   * This tool can return a person's records (the policy fact `disclosesSensitive`, judged by `sensitive_disclosure`).
   * `own_subject`: only the run subject's own records, by construction (e.g. recall's scope comes from the run);
   * `any_subject`: any record the arguments find (a customer search), which only a signed-in operator is verified
   * for.
   */
  disclosesSensitive?: 'own_subject' | 'any_subject';
  /**
   * R1 argument provenance (connectors/arg-provenance.ts): argument path →
   * role. Before a non-read call is dispatched, the agent checks that every
   * `ref` value appeared in something the run saw. Not part of `toolVersionOf`.
   */
  argRoles?: Readonly<Record<string, 'ref' | 'recipient' | 'url' | 'channel' | 'amount' | 'free'>>;
  /**
   * outbound-target paths whose target this tool's contract fixes (own workspace, the record's own owner), path →
   * why. The taint rule does not judge these paths. Reviewed per tool.
   */
  taintExempt?: Readonly<Record<string, string>>;
  /**
   * This first-party tool returns open-world content (a web page), so its results are third-party text. Tools of any
   * non-first-party vendor are untrusted without it; it can only make a tool stricter.
   */
  openWorld?: boolean;
  /**
   * The class of what this READ tool returns (decision/taint.ts): `owner_authored` (words the owner wrote),
   * `customer_authored`, or `third_party`. A run that took in anything but owner-authored content is tainted for the
   * rest of the run. Absent: built-in tools take `BUILT_IN_TRUST` by name; a read reviewed by name as carrying no
   * outside text (`NO_OUTSIDE_TEXT`, own-vendor only) taints nothing; EVERY other read, built-in or outside, is
   * `third_party`.
   */
  trust?: 'owner_authored' | 'customer_authored' | 'third_party';
  /**
   * How far this tool's effect leaves our own system: send, post, http, external_write, irreversible (or none).
   * Absent: an outside non-read is `external_write`, everything else `none`. Reads are always none.
   */
  egressClass?: 'none' | 'send' | 'post' | 'http' | 'external_write' | 'irreversible';
  /**
   * Argument paths (`a`, `a.b`, `a[]`) that name where the effect lands (a repository, a channel, a payee), beyond
   * what `argRoles` marks as `recipient`. AA-TAINT compares them with what the owner named.
   */
  egressTargets?: readonly string[];
  /**
   * World facts this tool's action depends on (GAP 4 WS-3a): each names a
   * registered predicate and the argument that holds the entity's id. The
   * gate reads each one through the governing table's facts reader and
   * refuses unless every one is verified and fresh for THAT entity
   * (WORLD_FACT_<REASON>); only then does the table decide on the values.
   * Requires `governedBy` and a facts reader for that table.
   */
  decidesOn?: readonly DecidesOn[];
  /**
   * This tool creates or changes something that runs later on its own (an automation, a schedule, a trigger). A run
   * started by an automation (`RunContext.automationRun`) can never call it, and no automation step may be one, so a
   * scheduled run cannot create schedules.
   */
  createsAutomation?: true;
  /**
   * The business owner's own setting for this tool (connector controls, C1-RZP): 2 = ask every time, 3 = automatic
   * within the owner's limits. Recorded on every call's audit. Per-run source tools only: `register` refuses it.
   */
  ownerAutonomy?: 2 | 3;
  /**
   * L0: the tool may be called by a signed-in person's own action
   * (`RunContext.personInitiated`). Never set on a `high_risk` or `escalate`
   * tool: the gateway refuses the pair.
   */
  personInitiable?: true;
  /**
   * Facts the policy step needs that only the tool's source can supply, e.g.
   * how many links this customer had in the window, read from the signed
   * audit. They sit under the gate's own facts (which win on a name clash).
   * A throw denies the call (POLICY_FACTS_UNAVAILABLE). Per-run source tools
   * only: `register` refuses it.
   */
  policyFacts?: (input: { args: Record<string, unknown>; context: RunContext }) => Promise<Record<string, unknown>>;
  /**
   * The view of this call at the decision point (server arguments, digest D, effect, plan id, targets, `frozen`,
   * `target_read`), set by the connector source on each contracted write as `policyFacts` is. It gets the VALIDATED,
   * UNREDACTED arguments the handler will get; it reads no target (a plan peek at most). The gateway calls it only
   * when a commit-view sink is wired (`commitViewSink`), which nothing does before S3. Per-run source tools only:
   * `register` refuses it.
   */
  commitView?: (input: { args: Record<string, unknown>; context: RunContext; sensitivePaths: readonly string[] }) => Promise<CommitViewWithPlan>;
  /**
   * The sign-in a per-run connector tool acts on, as the listing that made it saw it: the connection id, and its
   * sign-in generation when that listing read it (a pinned run, or a capped run that names a connector tool), else
   * null. Set by the connector source (`PinnedConnectorSource`); absent when it cannot tell. binds a capped tool to
   * this, never to its name.
   */
  connection?: Readonly<{ id: string; generation: number | null }>;
  /**
   * The mode (test or live) of the connection this tool acts on, as the listing read it. Set by the connector source;
   * absent means unknown, which a test treats as live. A write in an automation test runs only when this is `test`
   * (rule ANY1-TEST-MODE-1), or as a declared dry run (`testRun`).
   */
  connectionMode?: 'test' | 'live';
  /**
   * How a write of this tool is tested on an app with no test account: the app's own validate/preview tool, or an
   * argument the app defines to validate without performing. Declared in the connector's tool contract, never
   * inferred.
   */
  testRun?: ToolTestRun;
  /**
   * This connector write is covered by a DECLARED contract a person confirmed (connectors/declared-contract.ts), not
   * a hand-written one. `idempotencyRef` is the argument that carries the caller's own reference and the format the
   * runtime fills it with (`run:<runId>:step:<n>`); `mayRunUnattended` is whether the contract's confirmed vendor-key
   * claim lets it run with no person present. The recipe executor reads both from the live tool, so it never needs a
   * hand-written scheme per connector.
   */
  declaredContract?: Readonly<{ idempotencyRef?: Readonly<{ arg: string; format: string }>; mayRunUnattended: boolean }>;
  /**
   * An exact read (SQL, never a model) of what this write stored, run by the gateway AFTER the handler returns.
   * Required of every registered `committing_write` / `high_risk` tool unless its name is on the dated grandfather
   * set (`readback-grandfather.ts`). `args` are the validated arguments, `result` the handler's value. The gateway
   * records its verdict in the signed audit row; it never throws out of the call (a throw is `unreadable`).
   */
  readBack?: (input: { args: TArgs; result: unknown; context: RunContext }) => Promise<ReadBackVerdict>;
  /**
   * RED: result paths (segments joined with '.', '*' for every element of a list, e.g. 'tickets.*.email') whose
   * values never leave the call's own run as plain text: a kept result row stores them redacted. Declared in the
   * connector's tool contract, never inferred.
   */
  sensitiveResultFields?: readonly string[];
  handler: ToolHandler<TArgs>;
  /**
   * For a `read` tool whose call can still cause writes (`crew.delegate`: its child may hold write tools). The agent
   * runs the call beside other reads only when this returns true; absent, a `read` tool is eligible. Decided
   * server-side from the raw arguments, never by the model; a throw is false.
   */
  parallelEligible?(args: Record<string, unknown>, context: RunContext): Promise<boolean> | boolean;
}

/** A world fact a tool's action depends on (see `ToolDefinition.decidesOn`). */
export interface DecidesOn {
  predicate: string;
  /** The argument holding the entity id, e.g. 'paymentId'. Never the model's claim about the fact itself. */
  entityArg: string;
}

/** What a receipt records about one fact a decision read. */
export interface DecidedOnReceipt {
  predicate: string;
  entity: { kind: string; id: string };
  verification: 'verified' | 'reported' | 'inferred' | 'disputed' | 'unknown';
  revision?: string;
  observedAt?: string;
  ageMs?: number;
  reason?: string;
}

/** How an in-doubt attempt was settled. */
/** `holds`: the row is already in the requested state; it never vouches that the earlier attempt landed. */
export type SettleVerdict = 'happened' | 'resent' | 'absent' | 'expired' | 'holds';

/**
 * The body of a `settled` audit row: which rule settled which earlier attempt, how the reader answered, and a copy of
 * the old call (name, intent key, args, call id) so the row stands alone.
 */
export interface SettleRow {
  rule: string;
  reader: string;
  verdict: SettleVerdict;
  /** The call id of the earlier attempt this row ends (its `started` row's `policy.callId`). */
  startedCallId: string;
  /** The key the new call is sent under, when the settle is a resend (S3/S4). */
  sentUnderKey?: string;
  oldToolName: string;
  oldIntentKey: string;
  oldArgs: Record<string, unknown>;
  oldCallId: string;
}

export interface AuditRecord {
  toolName: string;
  args: Record<string, unknown>;
  /**
   * `started` is the write-ahead record of an action, written before it runs (`AuditSink.recordStarted`); `settled`
   * is the signed record that an in-doubt earlier attempt was settled (`policy.settle`): it is NOT an outcome of a
   * call and never counts as success or as vouching for a write; every other value is the call's outcome.
   */
  outcome: 'success' | 'failure' | 'blocked' | 'replayed' | 'escalated' | 'started' | 'settled';
  latencyMs: number;
  workspaceId: string;
  riskClass: RiskClass;
  idempotencyKey?: string;
  error?: string;
  /**
   * On whose authority the call ran (arXiv 2605.12078: a decision can only be
   * reconstructed with what, on whose authority, against which policy, and
   * from what reasoning). Only fields present on the run context.
   */
  authority?: {
    userId?: string;
    clerkUserId?: string;
    /** TB-2c attempt 4: the call's own audit correlation (`RunContext.auditCorrelationId`). */
    auditCorrelationId?: string;
    subjectId?: string;
    sessionId?: string;
    approvalId?: string;
    /** L0: a signed-in person made this call themselves (`RunContext.personInitiated`). */
    initiatedBy?: 'person';
    /** The ledger run (`run_ledger_events.run_id`) the call ran in; absent outside a recorded run. */
    runId?: string;
    /** The crew family (the parent's run) a child call ran in (`RunContext.rootRunId`). */
    rootRunId?: string;
    executionMode?: ExecutionMode;
    playbookId?: string;
    playbookVersion?: number;
    surface?: RunSurface;
    /** F3 NH-1: the AI identity the run acted as, when it acted as one. */
    aiIdentity?: AiIdentityRef;
    /** The client program the member acted through (RunContext.actorClient). */
    client?: ActorClient;
    /** The Crew member and crew run (`crew_runs.id`) this call was made in. */
    crew?: { memberId: string; depth: number; runId?: string };
    /** RunContext.toolCallIndex of the call this record belongs to. */
    callIndex?: { step: number; index: number };
  };
  /** What the policy layer decided. `not_checked` when none ran, never implied approval. */
  policy?: {
    decision: 'allowed' | 'denied' | 'not_checked';
    code?: string;
    /** The explain trace: which row of which table allowed or denied the call. Part of the signed record. */
    rules?: { table: string; version: number; rule: string }[];
    /** Each open shadow candidate's verdict on this call (would it have changed?). Recorded, never enforced. */
    shadow?: { candidateId: string; table: string; allowed: boolean; rule: string; wouldChange: boolean }[];
    /**
     * For an allowed non-read call, the tool's own governing table, the row of THAT table that allowed it (never a
     * catch-all such as `allow_rest`), and how many catch-all rows of other tables also matched. `specificRule` is
     * `named` when such a row exists; `would_deny` when none did and the gate ran in shadow mode (the call ran);
     * `denied` when it refused for that.
     */
    governedBy?: string;
    governingRule?: { table: string; version: number; rule: string } | null;
    catchAllHits?: number;
    specificRule?: 'named' | 'would_deny' | 'denied';
    /** For a tool with an effect: the read-back that confirmed it (C1-RZP). Absent when it was not confirmed. */
    verification?: { status: 'confirmed'; proof: string };
    /** The gateway's own read-back verdict for a tool that declares one, whatever it said. Names the rule. */
    readBack?: { rule: 'writes_require_readback'; status: 'confirmed' | 'not_found' | 'differs' | 'unreadable'; proof: string };
    /** When the business owner's own setting decided ask-or-automatic for this call (C1-RZP). */
    autonomy?: { level: number; setBy: 'owner' };
    /** The world facts the decision read (GAP 4 WS-3a), allowed or refused. Ids and times only, never values. */
    facts?: DecidedOnReceipt[];
    /**
     * AT-0b Q2: findings GD-4's outbound gate allowed because the tool declares that exact argument path sensitive by
     * design. Kind, rule and position only, never the value.
     */
    sensitiveAllowed?: { path: string; rule: string; kind: string; form: string; start: number; end: number }[];
    /** The call's decision record (outcome, reversibility, blast radius, evidence, gate rule, ask/act verdict). */
    decisionRecord?: DecisionRecord;
    /**
     * The outbound-contact decision for a call to a person: the outcome, the `outbound_contact` row (or the other
     * table's) that decided it, where the recipient's zone came from ('fallback' = workspace zone), how many
     * recipients, and when a deferred call may be tried again.
     */
    contact?: { outcome: 'allowed' | 'deferred' | 'blocked'; rule: string; tzSource: string; recipients: number; resumeAt?: string };
    /** Set only on an `outcome: 'settled'` row; see `SettleRow`. */
    settle?: SettleRow;
    /**
     * The `once` key K of the effect (sha-256 hex; `connectors/once.ts`), on the `started` and outcome lines of a
     * call that has one. Absent when the call has no K: a plan call, a tool does not decide, content that is not
     * frozen, or no commit view made (none is made before S3 wires the sink).
     */
    onceKey?: string;
    /**
     * On the result line of a call with K whose one handler run threw an error the connector source marked as thrown
     * before the write was sent (`markNotSent`). Only this, or `outcome: 'blocked'`, frees K; the line's text never
     * does.
     */
    notSent?: true;
    /**
     * On the write-ahead and outcome rows of a call that settled an earlier in-doubt attempt: the rule that let it
     * run (`S3-KEYED`, `S4-BOUND-PASSED`, `S5-EXPIRED`), the old call it settles, and the key the handler got (the
     * old attempt's `k0` for a resend; this turn's key for an expiry). The row's own `intent_key` stays this turn's.
     */
    settles?: string;
    sentUnderKey?: string;
    settleRule?: string;
    /**
     * The taint rule's reading of an outbound target. `wouldAsk` is whether the target came only from third-party
     * text (shadow mode runs the call anyway; enforce asks a person). Paths and tool names, never values.
     */
    taint?: {
      mode: 'shadow' | 'enforce';
      wouldAsk: boolean;
      rule: string;
      argOrigin: string;
      targetRole: string;
      paths: string[];
      sources: { toolName: string; callId: string }[];
    };
  };
  /**
   * The session mode on this decision and the rule it applied. On every record the gateway writes; the signed sink
   * stores it inside `policy` as `mode`, so the chain covers it (as it does `callId`).
   */
  sessionMode?: SessionModeAudit;
  /** The per-intent idempotency key (see `intentKeyFor`), when the run had a key. */
  intentKey?: string;
  /**
   * The invocation this record belongs to: the same on its `started` and outcome records, and on the result the
   * gateway returned.
   */
  callId?: string;
}

/**
 * Tools that depend on the run: a workspace's connector tools. The gateway asks each source once per run. Every tool
 * a source returns must start with `prefix`, so a source can never shadow a built-in tool, and each one passes the
 * same checks as `ToolGateway.register`.
 */
export interface ToolSource {
  readonly name: string;
  readonly prefix: string;
  list(runContext: RunContext): Promise<ToolDefinition<any>[]>;
  /**
   * A check the gateway runs at call time for every tool, registered with the
   * source so it cannot be left unwired (CX-5: an app a workspace turned off
   * after the run's tools were resolved is refused here).
   */
  readonly guard?: PreDispatchGuard;
}
