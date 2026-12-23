import { ProviderContinuationError } from '../providers/errors.js';
import type { ChatRequest, ChatResponse, ChatUsage, LLMProvider } from '../providers/types.js';
import { ModelRouteUnavailableError, executeModelRoute, isGuardRefusal, isHarnessFault, type ModelAttemptFailure, type ModelCapability, type ModelRoutePolicy } from './model-routing.js';
import { UsageLimitError } from './usage-limits.js';

/**
 * R1 — subtask-level model routing (after RSI-Router, arXiv 2609.34712, adapted
 * to a governed harness).
 *
 * Each model call inside a run is one step. Its kind is read from the run's
 * own state, not from an extra model call:
 *
 *   decide       the first call of a turn, or one that follows no tool result
 *   after_tool   the call that reads tool results and continues
 *
 * A versioned rule table maps a step to a tier (small | large). The existing
 * policy gate (`executeModelRoute`) picks the eligible model for the tier and
 * falls back down its candidate list.
 *
 * One rule this harness adds to the paper, and the reason routing cannot
 * weaken it: THE SMALL MODEL MAY ANSWER; ONLY THE LARGE MODEL MAY ACT. If a
 * small-tier step proposes a tool call that is not read-only, that answer is
 * discarded and the large model decides the step (an escalation, recorded).
 * Whatever model proposes, the gate still decides, and every write is still
 * verified.
 */

export type ModelTier = 'small' | 'large';
/** What served a step: a model tier, or the orchestrator's zero-token rule and cache paths. */
export type RoutedTier = ModelTier | 'rule' | 'cache';
export type StepKind = 'decide' | 'after_tool';

export interface StepFacts {
  workspaceId: string;
  surface?: string;
  /** 1-based model call index within the run. */
  stepIndex: number;
  kind: StepKind;
  /** Tools whose results the step is reading (empty for `decide`). */
  lastToolNames: readonly string[];
  /** Whether every tool in `lastToolNames` is read-only. */
  lastToolsReadOnly: boolean;
  /** Risk class of a tool offered in this step, by name ('read' for read-only). Unknown names are treated as effectful. */
  riskOf(toolName: string): string | undefined;
  /**
   * The agent's own tools offered in this step (`tool_search`, `read_spill`; tool-surface.ts): their calls are answered
   * by the agent itself, never the gateway. Absent: none (a step is then never a free meta step in the orchestrator).
   */
  ownTools?: readonly string[];
}

export interface RoutingRule {
  id: string;
  when: { kind?: StepKind; lastToolsReadOnly?: boolean; surface?: string; minStepIndex?: number };
  tier: ModelTier;
}

/** A versioned table. Rules are tried in order; the first match wins; `fallbackTier` otherwise. */
export interface RoutingTable {
  name: string;
  version: number;
  rules: readonly RoutingRule[];
  fallbackTier: ModelTier;
}

export interface RoutedCall {
  response: ChatResponse;
  modelId: string;
  providerId: string;
  tier: RoutedTier;
  /** The rule that chose the tier, or null when the table's fallback did. */
  ruleId: string | null;
  tableVersion: number | null;
  /** True when a small-tier answer proposed an effect and the large model decided instead. */
  escalated: boolean;
  /** Every response's usage, summed: an escalated step pays for both calls. */
  usage: ChatResponse['usage'];
  attemptedModelIds: readonly string[];
  /** Candidates that threw or timed out before one answered (fallback). */
  failures?: readonly ModelAttemptFailure[];
}

export interface StepRouter {
  chat(facts: StepFacts, request: ChatRequest): Promise<RoutedCall>;
}

/**
 * A conversation that carries a provider continuation (signed thinking) may only continue on the model that signed
 * it. A pinned step goes to that model and no other, whatever tier the table gave it.
 */
export interface StepPin {
  modelId: string;
}

/** Today's behaviour, unchanged: one provider for every step. */
export class SingleModelRouter implements StepRouter {
  constructor(private readonly provider: LLMProvider, private readonly modelId: string = provider.name) {}

  async chat(_facts: StepFacts, request: ChatRequest): Promise<RoutedCall> {
    const response = await this.provider.chat(request);
    return {
      response, modelId: this.modelId, providerId: this.provider.name, tier: 'large', ruleId: null, tableVersion: null,
      escalated: false, usage: response.usage, attemptedModelIds: [this.modelId],
    };
  }
}

/** The conservative default: reading a tool's result may use the small model; deciding stays large. */
export const DEFAULT_ROUTING_TABLE: RoutingTable = Object.freeze({
  name: 'model_routing',
  version: 1,
  rules: Object.freeze([
    { id: 'R-READ-RESULT', when: { kind: 'after_tool' as const, lastToolsReadOnly: true }, tier: 'small' as const },
  ]),
  fallbackTier: 'large' as const,
});

export function routeModelStep(table: RoutingTable, facts: StepFacts): { tier: ModelTier; ruleId: string | null } {
  for (const rule of table.rules) {
    const w = rule.when;
    if (w.kind !== undefined && w.kind !== facts.kind) continue;
    if (w.lastToolsReadOnly !== undefined && w.lastToolsReadOnly !== facts.lastToolsReadOnly) continue;
    if (w.surface !== undefined && w.surface !== facts.surface) continue;
    if (w.minStepIndex !== undefined && facts.stepIndex < w.minStepIndex) continue;
    return { tier: rule.tier, ruleId: rule.id };
  }
  return { tier: table.fallbackTier, ruleId: null };
}

/** True when any proposed call is not a known read-only tool. */
function proposesEffect(response: ChatResponse, facts: StepFacts): boolean {
  return response.toolCalls.some((call) => facts.riskOf(call.name) !== 'read');
}

export interface RuleStepRouterOptions {
  table: RoutingTable;
  /** Capabilities; a model serves a tier when its `taskClasses` include that tier. */
  registry: readonly ModelCapability[];
  /** The policy fields that do not depend on the step (data class, region, providers, context). */
  policy: (facts: StepFacts) => Omit<ModelRoutePolicy, 'taskClass' | 'workspaceId'>;
  /** Per-candidate timeout when a fallback exists (`executeModelRoute`). */
  attemptTimeoutMs?: number;
}

/** A response that answered inside a step, before the step makes another call. */
export interface StepResponse {
  modelId: string;
  attemptedModelIds: readonly string[];
  usage: ChatUsage;
  failures: readonly ModelAttemptFailure[];
}

export interface StepCallHooks {
  /**
   * Awaited after the small model answered with an effect and before the large
   * model is asked. Its usage is known now, so it can be paid for and checked
   * against a budget now. A throw ends the step here: the large model is not
   * called, and the error reaches the caller unchanged — never mistaken for a
   * provider failure that another route should absorb.
   */
  beforeEscalation?: (small: StepResponse) => void | Promise<void>;
}

/**
 * The large tier failed after the small tier had already been reached. The error names every model the step reached
 * and every failure, not only the large tier's, so a caller deciding a failover sees the whole step. Any other error
 * goes up unchanged.
 */
function withEarlier(largeError: unknown, attempted: readonly string[], failures: readonly ModelAttemptFailure[]): unknown {
  if (!(largeError instanceof ModelRouteUnavailableError) || largeError.reason !== 'providers_failed' || attempted.length === 0) return largeError;
  return new ModelRouteUnavailableError([...attempted, ...largeError.attemptedModelIds], 'providers_failed',
    [...failures, ...largeError.failures], largeError.received);
}

export class RuleStepRouter implements StepRouter {
  constructor(private readonly options: RuleStepRouterOptions) {}

  private route(facts: StepFacts, tier: ModelTier, request: ChatRequest, registry: readonly ModelCapability[] = this.options.registry) {
    return executeModelRoute(registry, { ...this.options.policy(facts), workspaceId: facts.workspaceId, taskClass: tier }, request,
      { attemptTimeoutMs: this.options.attemptTimeoutMs });
  }

  /**
   * `pin` (CS-4): the step is served by that model alone, as the large tier, with no small-tier pass and no escalation
   * (the pinned model is the one that may act: it signed the conversation). The record keeps the table's rule. A model
   * this router does not hold is a ProviderContinuationError, never a route to some other model. Every other policy
   * gate (provider, data class, region, health, context) still applies to the pinned model.
   */
  async chat(facts: StepFacts, request: ChatRequest, hooks?: StepCallHooks, pin?: StepPin): Promise<RoutedCall> {
    const { tier, ruleId } = routeModelStep(this.options.table, facts);
    const tableVersion = this.options.table.version;
    if (pin) {
      const pinned = this.options.registry.filter((entry) => entry.modelId === pin.modelId).map((entry) => ({ ...entry, taskClasses: ['large' as const] }));
      if (pinned.length === 0) throw new ProviderContinuationError();
      const routed = await this.route(facts, 'large', request, pinned);
      return { ...routed, tier: 'large', ruleId, tableVersion, escalated: false, usage: routed.response.usage };
    }
    if (tier === 'large') {
      const routed = await this.route(facts, 'large', request);
      return { ...routed, tier, ruleId, tableVersion, escalated: false, usage: routed.response.usage };
    }
    let small;
    try {
      small = await this.route(facts, 'small', request);
    } catch (error) {
      // ACP model: a harness fault is not a small model that failed; the large one is not asked.
      if (request.signal?.aborted || error instanceof UsageLimitError || error instanceof ProviderContinuationError || isGuardRefusal(error) || isHarnessFault(error)) throw error;
      // No small model available or it failed: the large model decides; recorded as an escalation.
      const smallFailures = error instanceof ModelRouteUnavailableError ? error.failures : [];
      const smallAttempted = error instanceof ModelRouteUnavailableError ? error.attemptedModelIds : [];
      const routed = await this.route(facts, 'large', request).catch((largeError: unknown) => { throw withEarlier(largeError, smallAttempted, smallFailures); });
      return { ...routed, tier: 'large', ruleId, tableVersion, escalated: true, usage: routed.response.usage,
        failures: [...smallFailures, ...routed.failures] };
    }
    if (!proposesEffect(small.response, facts)) {
      return { ...small, tier, ruleId, tableVersion, escalated: false, usage: small.response.usage };
    }
    // The small model may answer; only the large model may act.
    await hooks?.beforeEscalation?.({
      modelId: small.modelId, attemptedModelIds: small.attemptedModelIds, usage: small.response.usage, failures: small.failures,
    });
    const large = await this.route(facts, 'large', request).catch((largeError: unknown) => { throw withEarlier(largeError, small.attemptedModelIds, small.failures); });
    const usage = {
      promptTokens: small.response.usage.promptTokens + large.response.usage.promptTokens,
      completionTokens: small.response.usage.completionTokens + large.response.usage.completionTokens,
      totalTokens: small.response.usage.totalTokens + large.response.usage.totalTokens,
    };
    return {
      ...large, tier: 'large', ruleId, tableVersion, escalated: true, usage,
      attemptedModelIds: [...small.attemptedModelIds, ...large.attemptedModelIds],
      failures: [...small.failures, ...large.failures],
    };
  }
}

// Prices and per-workspace budget caps reach the package's public surface through this module, which `src/index.ts`
// (no lane owns it) already re-exports.
export * from './prices.js';
export * from './workspace-budget.js';
