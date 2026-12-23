import { AcpHarnessError } from '../providers/acp-error.js';
import { ProviderContinuationError, ProviderError, type ProviderErrorKind } from '../providers/errors.js';
import { GuardBlockedError, GuardScopeError } from '../providers/guarded.js';
import type { ChatRequest, ChatResponse, ChatUsage, LLMProvider } from '../providers/types.js';
import { UsageLimitError } from './usage-limits.js';

/** A request the shield refused (or could not scope). Never retried on another candidate or tier. */
export function isGuardRefusal(error: unknown): boolean {
  return error instanceof GuardBlockedError || error instanceof GuardScopeError;
}

/**
 * ACP model: the harness could not complete the call (the person's own agent through ACP did not start, timed out, or
 * ran a tool). That is a harness error, never a model that failed: it is not absorbed by another candidate or tier
 * (which would hide it, and could spend a model the person did not pick); it reaches the caller as it is.
 */
export function isHarnessFault(error: unknown): boolean {
  return error instanceof AcpHarnessError;
}

export type ModelDataClass = 'public' | 'internal' | 'restricted';
export type ModelHealth = 'healthy' | 'degraded' | 'offline';

/** A versioned, administrator supplied capability snapshot. No credentials live here. */
export interface ModelCapability {
  id: string;
  providerId: string;
  modelId: string;
  version: number;
  taskClasses: readonly string[];
  dataClasses: readonly ModelDataClass[];
  regions: readonly string[];
  supportsTools: boolean;
  contextTokens: number;
  health: ModelHealth;
  /** Lower numbers are preferred. Ties are broken by stable model ID. */
  priority: number;
  provider: LLMProvider;
}

export interface ModelRoutePolicy {
  workspaceId: string;
  taskClass: string;
  dataClass: ModelDataClass;
  region: string;
  allowedProviderIds: readonly string[];
  requiresTools: boolean;
  minimumContextTokens: number;
}

/** One candidate that did not answer: it threw, or it hung past its attempt timeout. */
export interface ModelAttemptFailure {
  modelId: string;
  providerId: string;
  reason: 'timeout' | 'error';
  /** At most MAX_FAILURE_MESSAGE_CHARS. */
  message: string;
  /**
   * The typed provider kind, when the candidate threw a ProviderError (or hit its attempt timeout). Absent for any
   * other error, so a caller deciding a failover can tell a provider outage from everything else.
   */
  kind?: ProviderErrorKind;
}

export const MAX_FAILURE_MESSAGE_CHARS = 200;

/**
 * How long a candidate that HAS a successor may run before the next one is
 * tried. 20 s leaves 40 s of the loop's 60 s wall clock for the fallback. The
 * last candidate is never timed out: with one provider, behaviour is unchanged.
 */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 20_000;

export interface ModelRouteOptions {
  attemptTimeoutMs?: number;
}

/**
 * A response that answered after the caller cancelled. Its answer is not used,
 * but it was paid for, so its usage travels with the `cancelled` error. Null
 * when no response landed (cancelled before the call, or the provider rejected).
 */
export interface ReceivedResponse {
  modelId: string;
  providerId: string;
  usage: ChatUsage;
}

export class ModelRouteUnavailableError extends Error {
  readonly code = 'MODEL_ROUTE_UNAVAILABLE';
  constructor(
    readonly attemptedModelIds: readonly string[],
    readonly reason: 'no_eligible_model' | 'providers_failed' | 'cancelled',
    readonly failures: readonly ModelAttemptFailure[] = [],
    readonly received: ReceivedResponse | null = null,
  ) {
    super(`Model route unavailable: ${reason}`);
    this.name = 'ModelRouteUnavailableError';
  }
}

function validPolicy(policy: ModelRoutePolicy): boolean {
  return Boolean(policy.workspaceId?.trim() && policy.taskClass?.trim() && policy.region?.trim()
    && ['public', 'internal', 'restricted'].includes(policy.dataClass)
    && Array.isArray(policy.allowedProviderIds)
    && Number.isSafeInteger(policy.minimumContextTokens) && policy.minimumContextTokens > 0);
}

/** Pure policy gate; health affects availability but cannot widen policy. */
export function selectModelRoute(registry: readonly ModelCapability[], policy: ModelRoutePolicy): ModelCapability[] {
  if (!validPolicy(policy)) return [];
  const allowed = new Set(policy.allowedProviderIds);
  return registry.filter((entry) =>
    Boolean(entry.id && entry.providerId && entry.modelId && entry.provider?.chat)
    && Number.isSafeInteger(entry.version) && entry.version > 0
    && Number.isFinite(entry.priority)
    && Number.isSafeInteger(entry.contextTokens)
    && entry.contextTokens >= policy.minimumContextTokens
    && entry.health === 'healthy'
    && allowed.has(entry.providerId)
    && entry.taskClasses.includes(policy.taskClass)
    && entry.dataClasses.includes(policy.dataClass)
    && entry.regions.includes(policy.region)
    && (!policy.requiresTools || entry.supportsTools === true),
  ).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

export interface ModelRouteResult {
  response: ChatResponse;
  modelId: string;
  providerId: string;
  capabilityVersion: number;
  attemptedModelIds: readonly string[];
  /** Every candidate tried before the one that answered, and why it did not. */
  failures: readonly ModelAttemptFailure[];
}

class AttemptTimeoutError extends Error {
  constructor(readonly ms: number) {
    super(`no answer within ${ms} ms`);
  }
}

/**
 * One candidate's call. With a successor it is raced against the attempt
 * timeout, and its own signal is aborted when the timeout wins, so a provider
 * that honours the signal stops; one that does not is left to settle unheard.
 */
async function attempt(provider: LLMProvider, request: ChatRequest, timeoutMs: number | null): Promise<ChatResponse> {
  if (timeoutMs === null) return provider.chat(request);
  const controller = new AbortController();
  const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const call = Promise.resolve().then(() => provider.chat({ ...request, signal }));
  call.catch(() => undefined);
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new AttemptTimeoutError(timeoutMs)); }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Invokes only candidates selected by the policy gate, in deterministic order. */
export async function executeModelRoute(
  registry: readonly ModelCapability[],
  policy: ModelRoutePolicy,
  request: ChatRequest,
  options: ModelRouteOptions = {},
): Promise<ModelRouteResult> {
  const attemptedModelIds: string[] = [];
  const failures: ModelAttemptFailure[] = [];
  const timeoutMs = options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  if (request.signal?.aborted) throw new ModelRouteUnavailableError(attemptedModelIds, 'cancelled', failures);
  const eligible = selectModelRoute(registry, policy);
  if (eligible.length === 0) throw new ModelRouteUnavailableError(attemptedModelIds, 'no_eligible_model', failures);
  for (const [index, capability] of eligible.entries()) {
    if (request.signal?.aborted) throw new ModelRouteUnavailableError(attemptedModelIds, 'cancelled', failures);
    attemptedModelIds.push(capability.modelId);
    const hasSuccessor = index < eligible.length - 1;
    try {
      const response = await attempt(capability.provider, request, hasSuccessor && timeoutMs > 0 ? timeoutMs : null);
      if (request.signal?.aborted) {
        throw new ModelRouteUnavailableError(attemptedModelIds, 'cancelled', failures,
          { modelId: capability.modelId, providerId: capability.providerId, usage: response.usage });
      }
      return { response, modelId: capability.modelId, providerId: capability.providerId,
        capabilityVersion: capability.version, attemptedModelIds, failures };
    } catch (error) {
      // A refused request is a refusal, not a candidate that failed. The next candidate would be refused for the same
      // reason, and "route unavailable" would hide why nothing was sent.
      if (error instanceof UsageLimitError || error instanceof ProviderContinuationError || isGuardRefusal(error) || isHarnessFault(error)) throw error;
      if (error instanceof ModelRouteUnavailableError || request.signal?.aborted) {
        throw new ModelRouteUnavailableError(attemptedModelIds, 'cancelled', failures,
          error instanceof ModelRouteUnavailableError ? error.received : null);
      }
      failures.push({
        modelId: capability.modelId,
        providerId: capability.providerId,
        reason: error instanceof AttemptTimeoutError ? 'timeout' : 'error',
        message: (error instanceof Error ? error.message : String(error)).slice(0, MAX_FAILURE_MESSAGE_CHARS),
        ...(error instanceof ProviderError ? { kind: error.kind } : error instanceof AttemptTimeoutError ? { kind: 'timeout' as const } : {}),
      });
    }
  }
  throw new ModelRouteUnavailableError(attemptedModelIds, 'providers_failed', failures);
}
