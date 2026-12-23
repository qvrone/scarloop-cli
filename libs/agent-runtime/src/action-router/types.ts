/**
 * P4 — Hybrid Action Router.
 *
 * Purpose (master build program): select the SAFEST execution form for each
 * compiled step. This module is the deterministic decision layer between a
 * P3 `CompiledStep` (planning/) and P1's `ToolGateway` (gateway.ts) --- it
 * decides WHERE a step's tool call is allowed to run; it never runs one
 * itself. See `router.ts`'s module docstring for the routing rules, and
 * `import-boundary.spec.ts` for what "decides, never runs" means in code
 * terms (no gateway, no policy store, no io, anywhere under this directory).
 *
 * NAMING NOTE: `libs/agent-runtime/src/router/` already exists and is the
 * unrelated CHAT SKILL router (booking / question / message classification).
 * This directory is deliberately a sibling with a different name, not a
 * change to that one.
 */

/**
 * The three execution forms named in the P4 spec: a governed API/MCP tool
 * call, isolated/generated code (sandbox --- P5), or a guarded
 * computer-use (GUI) action. There is no fourth "run it on the application
 * server" form: that is precisely the thing this router exists to prevent
 * for repository commands and generated code.
 */
export type ExecutionForm = 'api_tool' | 'isolated_code' | 'computer_use';

/** Whether the tool, in the common case, reads or writes. Informational/audit-facing; not itself a routing gate in this phase. */
export type WriteClass = 'read' | 'write';

/**
 * Provider health, server-observed. `degraded` and `unavailable` are BOTH
 * refused --- neither ever falls back to a different execution form, because
 * a fallback silently changes the risk class the registry declared for a
 * *different* tool. They get distinct codes on purpose: "impaired" and
 * "down" are different facts a caller may want to react to differently
 * (retry-with-backoff vs. surface immediately), even though this router
 * treats both as "do not route now."
 */
export type ProviderHealth = 'available' | 'degraded' | 'unavailable';

/** Observed by the server for the current call; never copied from the proposed step. */
export type IsolatedExecutionStatus = 'not_configured' | ProviderHealth;

/**
 * One row of the server-side capability registry: tool name -> everything
 * permission-relevant about running it. EVERY field here is server-owned.
 * `routeStep` never reads an equivalent claim off the step being routed --- a
 * step's content originates from a model proposal, and a model proposing a
 * safer class than the registry allows must never win (P4 spec item 2).
 */
export interface CapabilityEntry {
  /** Canonical, exact-match tool name. No case-folding or trimming happens anywhere in this module --- see `router.ts` on why a lookup miss is a routing decision (`UNKNOWN_TOOL`), not a normalization opportunity. */
  readonly tool: string;
  readonly executionForm: ExecutionForm;
  readonly writeClass: WriteClass;
  /**
   * True when this tool's effect lands outside our own system of record ---
   * a third-party API, a customer-visible channel, a payment, a filesystem
   * or repository outside our control. The load-bearing use of this flag is
   * negative: an external-write tool must never be classified/routed as
   * `isolated_code` (generated code), regardless of provider health.
   */
  readonly externalWrite: boolean;
  /**
   * True when invoking this tool runs a repository / VCS / shell-style
   * command. Such a tool NEVER routes to anything that runs on the
   * application server, in any execution form the registry might otherwise
   * claim for it. It uses `sandbox.exec` only with an available provider.
   */
  readonly repositoryCommand: boolean;
  /** True when this tool acts on a live GUI via computer-use. Must agree with `executionForm === 'computer_use'`; a mismatch is a registry defect and fails closed (`REGISTRY_INCONSISTENT`), never resolved by trusting one field over the other. */
  readonly uiAction: boolean;
  readonly providerHealth: ProviderHealth;
}

/**
 * Built by `buildCapabilityRegistry`. `conflicts` holds any tool name that
 * appeared more than once in the raw input --- looked up FIRST by `routeStep`,
 * so a duplicated registration is refused deterministically rather than
 * silently resolved by insertion order (which would make routing depend on
 * registry ordering, the exact thing the P4 determinism rule forbids).
 */
export interface CapabilityRegistry {
  readonly entries: ReadonlyMap<string, CapabilityEntry>;
  readonly conflicts: ReadonlySet<string>;
}

/**
 * Model-proposed claims about a step's OWN safety class. Deliberately never
 * read by `routeStep` for any routing decision --- the field exists only so a
 * test can prove a step cannot talk its way to a safer route than the
 * registry allows (P4 spec item 2's own example: "a step that claims a safer
 * class than the registry says must not win"). Kept under a distinct
 * `claimed` namespace, with field names that do not collide with
 * `CapabilityEntry`'s, so a future edit cannot accidentally start reading
 * these by re-using the trusted names.
 */
export interface ClaimedStepAttributes {
  executionForm?: ExecutionForm;
  externalWrite?: boolean;
  repositoryCommand?: boolean;
  writeClass?: WriteClass;
}

/**
 * The router's own input shape. Deliberately NOT `planning/`'s `CompiledStep`
 * --- this module has no import dependency on `planning/` (avoiding a coupling
 * neither side needs), but any object with this shape works, including one
 * built from a real `CompiledStep`'s `requiredTools[0]` /
 * `verification.expectedEffect` by the caller that sits between the compiler
 * and this router.
 */
export interface RoutableStep {
  id: string;
  /** The ONE tool this step proposes to invoke. A step naming zero or more than one tool is malformed input, not a routing choice --- see `router.ts`. */
  tool: string;
  /** Required, and validated, only when the registry classifies `tool` as `computer_use`. Ignored otherwise. */
  expectedEffect?: unknown;
  /** See `ClaimedStepAttributes`. Optional; absent is the common case for a well-behaved caller. */
  claimed?: ClaimedStepAttributes;
}

/** Stable diagnostic codes for `{ kind: 'sandbox_unavailable' }`; no fallback to a different execution form. */
export type SandboxUnavailableCode =
  | 'SANDBOX_NOT_IMPLEMENTED'
  | 'SANDBOX_PROVIDER_UNAVAILABLE'
  | 'REPOSITORY_COMMAND_SANDBOX_ONLY'
  | 'EXTERNAL_WRITE_FORBIDDEN_IN_SANDBOX';

/** Stable diagnostic codes for `{ kind: 'refused' }`. */
export type RefusalCode =
  | 'STEP_TOOL_MISSING'
  | 'UNKNOWN_TOOL'
  | 'REGISTRY_CONFLICT'
  | 'REGISTRY_FIELD_MISSING'
  | 'REGISTRY_INCONSISTENT'
  | 'UNKNOWN_EXECUTION_FORM'
  | 'UNKNOWN_WRITE_CLASS'
  /** Any `providerHealth` outside the `ProviderHealth` union. Distinct from `PROVIDER_UNAVAILABLE`/`PROVIDER_DEGRADED`: those are observed health; this is a registry defect. */
  | 'UNKNOWN_PROVIDER_HEALTH'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_DEGRADED'
  | 'UI_EXPECTED_EFFECT_REQUIRED';

/**
 * The routing decision. Discriminated on the STRING tag `kind` --- never a boolean `ok`/`allowed` --- because
 * apps/backend-api compiles this library under `strict:false`, where truthiness does not narrow a union and a boolean
 * discriminant silently stops narrowing there.
 */
export type ActionRouteDecision =
  | { kind: 'tool'; tool: string }
  | { kind: 'computer_use'; tool: string; expectedEffect: unknown; postVerify: true }
  | { kind: 'sandbox'; tool: 'sandbox.exec' }
  | { kind: 'sandbox_unavailable'; code: SandboxUnavailableCode }
  | { kind: 'refused'; code: RefusalCode; message: string };
