import type { LLMProvider, ChatRequest, ChatResponse } from '../providers/types.js';
import type { ModelPrice } from './prices.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { costMicros, isValidPrice } from './prices.js';
import { ProviderError } from '../providers/errors.js';
/**
 * `pinnedModel`: every call made inside this scope must be to this model. The scope is carried by the async context,
 * so it covers the run's own id and every id derived from it; a call to another model is refused at the reservation,
 * before any cost is held and before the provider is called.
 */
export interface ModelUsageScope { workspaceId: string; treeId?: string; pinnedModel?: string; }
export interface UsageReservation extends ModelUsageScope { id: string; providerId: string; modelId: string; tokens: number; costMicros: number; }
export interface ModelUsageStore {
  reserve(reservation: UsageReservation): Promise<void>;
  settle(workspaceId: string, id: string, used: { tokens: number; costMicros: number }): Promise<void>;
  uncertain(workspaceId: string, id: string): Promise<void>;
}
const scopes = new AsyncLocalStorage<ModelUsageScope>();
interface ScopeHooks { fns: Array<() => void>; keys: Set<string>; settled: boolean }
const settlers = new WeakMap<ModelUsageScope, ScopeHooks>();
export function withModelUsageScope<T>(scope: ModelUsageScope, call: () => T): T {
  if (!scope.workspaceId) throw new UsageLimitError('BUDGET_UNAVAILABLE');
  // Own copy: the hooks belong to this call, never to a scope object a caller reuses for another.
  const own: ModelUsageScope = { ...scope };
  const settle = () => {
    const hooks = settlers.get(own) ?? { fns: [], keys: new Set<string>(), settled: false };
    hooks.settled = true;
    settlers.set(own, hooks);
    for (const fn of hooks.fns.splice(0)) { try { fn(); } catch { /* a cleanup hook never changes the run's result */ } }
  };
  let result: T;
  try {
    result = scopes.run(own, call);
  } catch (error) {
    settle();
    throw error;
  }
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    return (result as unknown as Promise<unknown>).then((value) => { settle(); return value; }, (error) => { settle(); throw error; }) as unknown as T;
  }
  settle();
  return result;
}
/**
 * Runs `fn` once when the innermost `withModelUsageScope` around the caller has settled (returned, thrown, or its
 * promise resolved or rejected: success, error, timeout and cancel alike). False when there is no scope, or the scope
 * has already settled: the caller must then not keep anything alive for the run. With `onceKey`, only the first call
 * per scope and key registers a hook (a run that calls this every round does not pile up closures). Used to release a
 * run's ACP session.
 */
export function onModelUsageScopeSettled(fn: () => void, onceKey?: string): boolean {
  const scope = scopes.getStore();
  if (!scope) return false;
  const hooks = settlers.get(scope) ?? { fns: [], keys: new Set<string>(), settled: false };
  settlers.set(scope, hooks);
  if (hooks.settled) return false;
  if (onceKey !== undefined) {
    if (hooks.keys.has(onceKey)) return true;
    hooks.keys.add(onceKey);
  }
  hooks.fns.push(fn);
  return true;
}
/** The scope `withModelUsageScope` set for this call, if any. Read by wrappers that need the run's tree id. */
export function currentModelUsageScope(): ModelUsageScope | undefined {
  return scopes.getStore();
}
/**
 * What a failed call is charged. A vendor that answered with an HTTP error did no
 * billable work: 0, one request counted (the BAR 17 rule of the non-agent meter).
 * Anything else (connection, timeout, abort, untyped) is charged the full
 * reservation, never refunded. That costs the budget exactly what an `uncertain`
 * row did, but it stops counting as an active call: `reserve_model_usage` counts
 * every unsettled row as in flight, with no day filter, so two `uncertain` rows
 * used to hold a 2-call workspace's slots for ever.
 */
export function failedCallCharge(error: unknown, reserved: { tokens: number; costMicros: number }): { tokens: number; costMicros: number } {
  const answered = error instanceof ProviderError && Number.isInteger(error.status) && error.status! >= 400 && error.status! <= 599;
  return answered ? { tokens: 0, costMicros: 0 } : { tokens: reserved.tokens, costMicros: reserved.costMicros };
}
export class UsageLimitError extends Error {
  /** On a refused reservation, what it asked for, so the host can name the limit that refused it. */
  need?: { providerId: string; tokens: number; costMicros: number };
  constructor(readonly code: 'BUDGET_EXCEEDED' | 'BUDGET_UNAVAILABLE' | 'BUDGET_UNPRICED' | 'USAGE_INVALID' | 'USAGE_DUPLICATE' | 'MODEL_PIN_VIOLATION') {
    super(`${code}: model usage admission refused; no additional model call may start.`);
    this.name = 'UsageLimitError';
  }
}
export class UsageLimitedProvider implements LLMProvider {
  readonly name: string;
  get supportsDeferredTools(): boolean { return this.options.inner.supportsDeferredTools === true; }
  constructor(private readonly options: { inner: LLMProvider; store: ModelUsageStore; modelId: string; contextTokens: number; maxOutputTokens: number; price: ModelPrice | undefined }) {
    this.name = options.inner.name;
    if (!isValidPrice(options.price) || options.price.inputMicrosPerMTok <= 0 || options.price.outputMicrosPerMTok <= 0) throw new UsageLimitError('BUDGET_UNPRICED');
    if (![options.contextTokens, options.maxOutputTokens].every(n => Number.isSafeInteger(n) && n > 0)) throw new UsageLimitError('USAGE_INVALID');
  }
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const scope = scopes.getStore();
    if (!scope?.workspaceId) throw new UsageLimitError('BUDGET_UNAVAILABLE');
    // The egress pin. A run pinned to one model never reserves, and never calls, another.
    if (scope.pinnedModel !== undefined && scope.pinnedModel !== this.options.modelId) throw new UsageLimitError('MODEL_PIN_VIOLATION');
    request.signal?.throwIfAborted();
    const maxTokens = request.maxTokens ?? Math.min(4096, this.options.maxOutputTokens);
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > this.options.maxOutputTokens) throw new UsageLimitError('USAGE_INVALID');
    // Conservative byte admission before either token counting or generation.
    // Full wire text, schemas and arguments plus framing headroom are bounded;
    // native Anthropic additionally checks its exact count endpoint receipt.
    const inputBound = Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools ?? [] }), 'utf8')
      + 1024 + 256 * request.messages.length + 512 * (request.tools?.length ?? 0);
    if (inputBound + maxTokens > this.options.contextTokens) throw new UsageLimitError('USAGE_INVALID');
    const price = this.options.price!;
    // Full accepted context, rather than a tokenizer guess. A reservation is
    // not a charge: unused capacity is returned only on verified settlement.
    // 5-minute Anthropic cache writes cost 1.25x input; reads are <= full input.
    const inputPrice = this.name === 'anthropic' ? Math.ceil(price.inputMicrosPerMTok * 1.25) : price.inputMicrosPerMTok;
    const reserved = {
      ...scope, id: randomUUID(), providerId: this.name, modelId: this.options.modelId,
      tokens: this.options.contextTokens + maxTokens,
      costMicros: costMicros({ promptTokens: this.options.contextTokens, completionTokens: maxTokens, totalTokens: 0 }, { ...price, inputMicrosPerMTok: inputPrice }),
    };
    try {
      await this.options.store.reserve(reserved);
    } catch (error) {
      if (error instanceof UsageLimitError && error.code === 'BUDGET_EXCEEDED') {
        error.need = { providerId: reserved.providerId, tokens: reserved.tokens, costMicros: reserved.costMicros };
      }
      throw error;
    }
    let response: ChatResponse;
    try {
      request.signal?.throwIfAborted();
      response = await this.options.inner.chat({ ...request, maxTokens });
    } catch (error) {
      // Every exit settles, so no failed call holds a concurrency slot; only a
      // failed settlement falls back to `uncertain`.
      await this.closeFailed(scope.workspaceId, reserved, failedCallCharge(error, reserved));
      throw error;
    }
    const u = response.usage;
    if (u.promptTokens === 0 || u.totalTokens === 0 || ![u.promptTokens, u.completionTokens, u.totalTokens, u.cacheCreationInputTokens ?? 0, u.cacheReadInputTokens ?? 0].every(n => Number.isSafeInteger(n) && n >= 0)
      || u.totalTokens !== u.promptTokens + u.completionTokens
      || (u.cacheCreationInputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) > u.promptTokens) {
      await this.closeFailed(scope.workspaceId, reserved, { tokens: reserved.tokens, costMicros: reserved.costMicros });
      throw new UsageLimitError('USAGE_INVALID');
    }
    // Cache reads use the full input price conservatively; writes add the
    // documented 25% premium. No cached input is counted as free work.
    const cost = costMicros(u, price) + Math.ceil((u.cacheCreationInputTokens ?? 0) * (inputPrice - price.inputMicrosPerMTok) / 1_000_000);
    try {
      await this.options.store.settle(scope.workspaceId, reserved.id, { tokens: u.totalTokens, costMicros: cost });
    } catch {
      await this.options.store.uncertain(scope.workspaceId, reserved.id).catch(() => {});
      throw new UsageLimitError('BUDGET_UNAVAILABLE');
    }
    if (u.totalTokens > reserved.tokens || cost > reserved.costMicros) throw new UsageLimitError('BUDGET_EXCEEDED');
    return response;
  }
  private async closeFailed(workspaceId: string, reserved: UsageReservation, charge: { tokens: number; costMicros: number }): Promise<void> {
    try {
      await this.options.store.settle(workspaceId, reserved.id, charge);
    } catch {
      await this.options.store.uncertain(workspaceId, reserved.id).catch(() => {});
    }
  }
}
