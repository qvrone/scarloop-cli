/**
 * What one Crew member may do in one run.
 *
 * The grant is resolved by the server from the stored member at run start. It
 * only narrows: a caller (a request body, or a parent run's own grant) can take
 * tools, connectors and autonomy away, never add them. The function is pure so
 * every combination is tested without I/O.
 */

export const CREW_DELEGATE_TOOL = 'crew.delegate';
/** The plan tool (`decision/delegate-plan.ts` DELEGATE_PLAN_TOOL); a crew child may not call it either. */
export const CREW_DELEGATE_PLAN_TOOL = 'crew.delegate_plan';
/** Tools that start crew child runs: never granted to a child, operator runs only, refused in plan mode. */
export const CREW_RUN_SPAWNING_TOOLS: ReadonlySet<string> = new Set([CREW_DELEGATE_TOOL, CREW_DELEGATE_PLAN_TOOL]);
/** The id of the rule that bounds a child by its parent (cap, leases, automation runs); named in every refusal record. */
export const CREW_DELEGATE_RULE = 'CREW-DELEGATE-1';
export const MAX_CREW_DEPTH = 1;
export const MAX_PARALLEL_CHILDREN_PER_RUN = 3;
export const MAX_CONCURRENT_CREW_RUNS_PER_WORKSPACE = 8;
export const CHILD_TIMEOUT_MS = 120_000;
export const CHILD_MAX_ITERATIONS = 8;
export const TASK_MAX_CHARS = 4_000;
export const RESULT_MAX_CHARS = 8_000;
export const MAX_TOOLS_PER_MEMBER = 64;
export const MAX_CONNECTORS_PER_MEMBER = 32;

export type CrewAutonomyLevel = 0 | 1 | 2 | 3;

export interface CrewGrant {
  memberId: string;
  /** 0 for a `/agent` chat with the member, 1 for a delegated child. */
  depth: 0 | 1;
  /** The crew run (`crew_runs.id`) of a delegated child; absent on a `/agent` chat. */
  crewRunId?: string;
  /** Explicit, never undefined. `crew.delegate` is never here at depth 1. */
  tools: string[];
  /** Connector ids (`mcp:<id>` vendors); custom connectors included. */
  connectors: string[];
  model: string;
  /**
   * A run that must never reach any other model (an agent working a work item). The usage scope of every model call
   * the run makes carries it, so the reservation of a call to another model is refused (`MODEL_PIN_VIOLATION`),
   * whatever run id the call is recorded under (the crew run, a resume, a goal round).
   */
  pinnedModel?: string;
  autonomyCeiling: CrewAutonomyLevel;
  /** Stored tool names dropped because they are no longer registered. */
  dropped?: string[];
  /** Why `model` is what it is, kept in `crew_runs.grant_snapshot`. */
  modelChoice?: CrewModelChoice;
  /** The caller's tool cap the tools were intersected with, when it had one. */
  cappedBy?: string[];
  /** Tools taken off a background child's grant because a resume could not replay their writes. */
  backgroundRefused?: string[];
}

/**
 * Rule CREW-MODEL-1: which model a crew member with no model of its own runs on. Decided from server state (the run's
 * own model, the workspace default and the price table), never by the model.
 */
export const CREW_MODEL_RULE = 'CREW-MODEL-1';
export type CrewModelReason =
  | 'member_own'
  | 'inherited_caller'
  | 'default_caller_dearer'
  | 'default_caller_price_unknown'
  | 'default_no_caller_model';
export interface CrewModelChoice {
  rule: typeof CREW_MODEL_RULE;
  reason: CrewModelReason;
  /** The model the calling run used, when the server recorded one. */
  callerModel: string | null;
  defaultModel: string;
  chosen: string;
}

/**
 * The caller's model if its price is no more than the workspace default's,
 * else the default. So the child is never dearer than the default, and (when
 * the default is what the parent would be upgraded to) never dearer than the
 * caller either. A model whose price is unknown to the table is never
 * inherited: the default is used and the reason says so.
 */
export function chooseInheritedModel(input: {
  runModel: string | undefined;
  defaultModel: string;
  /** Micro-currency per million tokens, input plus output; undefined when the table has no row. */
  priceOf(model: string): number | undefined;
}): CrewModelChoice {
  const { runModel, defaultModel } = input;
  const base = { rule: CREW_MODEL_RULE, callerModel: runModel ?? null, defaultModel } as const;
  if (!runModel) return { ...base, reason: 'default_no_caller_model', chosen: defaultModel };
  if (runModel === defaultModel) return { ...base, reason: 'inherited_caller', chosen: runModel };
  const caller = input.priceOf(runModel);
  const fallback = input.priceOf(defaultModel);
  if (caller === undefined || fallback === undefined || !Number.isFinite(caller) || !Number.isFinite(fallback)) {
    return { ...base, reason: 'default_caller_price_unknown', chosen: defaultModel };
  }
  return caller <= fallback
    ? { ...base, reason: 'inherited_caller', chosen: runModel }
    : { ...base, reason: 'default_caller_dearer', chosen: defaultModel };
}

/** The grant fields stored on a member (migration 413). */
export interface CrewMemberGrantSpec {
  id: string;
  model: string | null;
  allowedTools: readonly string[];
  allowedConnectors: readonly string[];
  autonomyCap: CrewAutonomyLevel;
}

export interface CrewCaller {
  /** The caller's model, used when the member has none. */
  model: string;
  /** A narrowing list (a request body, or the parent's run). Absent = no narrowing. */
  allowedTools?: readonly string[];
  /** Present when the caller is itself a crew run. */
  crewGrant?: CrewGrant;
  /** Apps the caller's chat switched off; never in the grant's connectors. */
  disabledConnectors?: readonly string[];
  /** How `model` was chosen, recorded in the grant. */
  modelChoice?: CrewModelChoice;
}

export type CrewGrantErrorCode = 'CREW_MODEL_UNAVAILABLE' | 'CREW_DEPTH_EXCEEDED';

export class CrewGrantError extends Error {
  constructor(readonly code: CrewGrantErrorCode, message: string) {
    super(message);
    this.name = 'CrewGrantError';
  }
}

export interface ResolveCrewGrantInput {
  member: CrewMemberGrantSpec;
  caller: CrewCaller;
  depth: 0 | 1;
  registeredTools: readonly string[];
  /** Model ids that are configured (have a key and a price). */
  availableModels: readonly string[];
  crewRunId?: string;
}

export function resolveCrewGrant(input: ResolveCrewGrantInput): CrewGrant {
  const { member, caller, depth } = input;
  if (caller.crewGrant && caller.crewGrant.depth + depth > MAX_CREW_DEPTH) {
    throw new CrewGrantError('CREW_DEPTH_EXCEEDED', 'A crew member cannot delegate to another crew member.');
  }
  const registered = new Set(input.registeredTools);
  const narrowing = caller.allowedTools ? new Set(caller.allowedTools) : null;
  const parentTools = caller.crewGrant ? new Set(caller.crewGrant.tools) : null;
  const tools: string[] = [];
  const dropped: string[] = [];
  for (const name of new Set(member.allowedTools)) {
    if (!registered.has(name)) { dropped.push(name); continue; }
    if (narrowing && !narrowing.has(name)) continue;
    if (parentTools && !parentTools.has(name)) continue;
    if (depth >= MAX_CREW_DEPTH && CREW_RUN_SPAWNING_TOOLS.has(name)) continue;
    tools.push(name);
  }
  const parentConnectors = caller.crewGrant ? new Set(caller.crewGrant.connectors) : null;
  const switchedOff = new Set(caller.disabledConnectors ?? []);
  const connectors = [...new Set(member.allowedConnectors)].filter((id) => (!parentConnectors || parentConnectors.has(id)) && !switchedOff.has(id));
  const model = member.model ?? caller.model;
  const modelChoice: CrewModelChoice | undefined = member.model !== null
    ? { rule: CREW_MODEL_RULE, reason: 'member_own', callerModel: caller.modelChoice?.callerModel ?? null, defaultModel: caller.modelChoice?.defaultModel ?? caller.model, chosen: member.model }
    : caller.modelChoice;
  // The member's OWN model must be configured, never silently replaced (G16).
  // An inherited model is the caller's, used exactly as the caller would use it.
  if (member.model !== null && !input.availableModels.includes(member.model)) {
    throw new CrewGrantError('CREW_MODEL_UNAVAILABLE', 'This crew member’s model is not configured.');
  }
  const callerCeiling = caller.crewGrant?.autonomyCeiling ?? 3;
  const autonomyCeiling = Math.min(member.autonomyCap, callerCeiling) as CrewAutonomyLevel;
  return {
    memberId: member.id,
    depth,
    ...(input.crewRunId ? { crewRunId: input.crewRunId } : {}),
    tools,
    connectors,
    model,
    autonomyCeiling,
    ...(dropped.length ? { dropped } : {}),
    ...(modelChoice ? { modelChoice } : {}),
    ...(caller.allowedTools ? { cappedBy: [...caller.allowedTools] } : {}),
  };
}

/** The connector id of a tool's vendor (`mcp:<id>`), or null for a tool that is not a connector's. */
export function connectorIdOfVendor(vendor: string | undefined): string | null {
  if (!vendor || !vendor.startsWith('mcp:')) return null;
  const id = vendor.slice(4);
  return id.length > 0 ? id : null;
}

/**
 * Whether a grant lets a tool through: a connector's tool by its connector id,
 * any other tool by name. The same predicate decides what a crew run is shown
 * (Agent) and what it may call (CrewScopeGuard).
 */
export function grantAllowsTool(grant: CrewGrant, toolName: string, vendor: string | undefined): boolean {
  const connector = connectorIdOfVendor(vendor);
  if (connector !== null) return grant.connectors.includes(connector);
  return grant.tools.includes(toolName);
}
