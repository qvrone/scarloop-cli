/**
 * Token and cost arithmetic for RLM admission. Mirrors `model-routing/usage-limits.ts` exactly, so the tree
 * reservation equals the workspace reservation the limiter makes for the same call. Those lines are lane-owned and
 * imported read-only; `cost.spec.ts` pins the two together.
 */
import type { ChatMessage, ChatUsage } from '../providers/types.js';
import { costMicros, type ModelPrice } from '../model-routing/prices.js';

/** Conservative input-token bound, identical to the limiter's `inputBound` (usage-limits.ts:41-42). */
export function inputBoundTokens(messages: readonly ChatMessage[]): number {
  return Buffer.byteLength(JSON.stringify({ messages, tools: [] }), 'utf8') + 1024 + 256 * messages.length;
}

/**
 * The `contextTokens` the limiter must be built with for one call: it requires `inputBound + maxTokens <= contextTokens`
 * (usage-limits.ts:43) and reserves `contextTokens + maxTokens`. Every RLM reservation is sized from this value.
 */
export function limiterContextTokens(messages: readonly ChatMessage[], maxOutputTokens: number): number {
  return inputBoundTokens(messages) + maxOutputTokens;
}

/** Anthropic cache writes cost 1.25x input (usage-limits.ts:48). */
export function inputPriceFor(providerName: string, price: ModelPrice): number {
  return providerName === 'anthropic' ? Math.ceil(price.inputMicrosPerMTok * 1.25) : price.inputMicrosPerMTok;
}

/** Reservation for one call with `inputTokens` prompt and `maxOutputTokens` output (usage-limits.ts:52). */
export function reservationMicros(inputTokens: number, maxOutputTokens: number, providerName: string, price: ModelPrice): number {
  return costMicros(
    { promptTokens: inputTokens, completionTokens: maxOutputTokens, totalTokens: 0 },
    { ...price, inputMicrosPerMTok: inputPriceFor(providerName, price) },
  );
}

/** Charge for a verified response (usage-limits.ts:74). */
export function chargedMicros(usage: ChatUsage, providerName: string, price: ModelPrice): number {
  const inputPrice = inputPriceFor(providerName, price);
  return costMicros(usage, price) + Math.ceil((usage.cacheCreationInputTokens ?? 0) * (inputPrice - price.inputMicrosPerMTok) / 1_000_000);
}
