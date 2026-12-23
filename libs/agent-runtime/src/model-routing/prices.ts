import type { ChatUsage } from '../providers/types.js';

/**
 * Model prices, shared by the .5 per-run budget (orchestrator.ts), the per-workspace budget (workspace-budget.ts) and
 * the cost report.
 *
 * Moved here from orchestrator.ts unchanged, so the workspace budget does not
 * have to import the orchestrator (and through it `Agent`) to price a call.
 */

export interface ModelPrice {
  inputMicrosPerMTok: number;
  outputMicrosPerMTok: number;
  /**
   * The price of input tokens the provider served from its prompt cache (M1,
   * ceb3d995b9). Absent: cached input is billed at `inputMicrosPerMTok`, an
   * over-estimate, never an under-bill. Never above the input price.
   */
  cachedInputMicrosPerMTok?: number;
  /** A prompt-cache write. Absent → charged at the input price. */
  cacheWriteMicrosPerMTok?: number;
}

/** Versioned, because providers change prices (BUILD-GUIDE day 16). Micro-USD per million tokens. */
export interface ModelPriceTable {
  version: string;
  currency: 'USD';
  prices: Readonly<Record<string, ModelPrice>>;
  /** Rupees per US dollar, versioned with the prices. Absent → rupee costs are null, never 0. */
  inrPerUsd?: number;
}

/**
 * Cached input tokens (`usage.cacheReadInputTokens`, part of `promptTokens`)
 * are billed at the cached rate only when the price has one and the count is a
 * whole number within the prompt. Anything else is billed as plain input.
 */
export function costMicros(usage: ChatUsage, price: ModelPrice): number {
  const reported = usage.cacheReadInputTokens;
  const cached = price.cachedInputMicrosPerMTok !== undefined && Number.isSafeInteger(reported)
    && reported! >= 0 && reported! <= usage.promptTokens ? reported! : 0;
  const cachedRate = price.cachedInputMicrosPerMTok ?? price.inputMicrosPerMTok;
  return Math.ceil(((usage.promptTokens - cached) * price.inputMicrosPerMTok + cached * cachedRate + usage.completionTokens * price.outputMicrosPerMTok) / 1_000_000);
}

export function isValidPrice(price: ModelPrice | undefined): price is ModelPrice {
  if (!price || ![price.inputMicrosPerMTok, price.outputMicrosPerMTok].every((n) => Number.isSafeInteger(n) && n >= 0)) return false;
  const cached = price.cachedInputMicrosPerMTok;
  return cached === undefined || (Number.isSafeInteger(cached) && cached >= 0 && cached <= price.inputMicrosPerMTok);
}

/**
 * The price to charge a call that touched `modelIds`: the highest input and
 * output price among them, so an escalated or fallback step is charged
 * conservatively. An id the table does not know is charged the table's
 * highest price — an over-estimate that trips a cap early, never late — and is
 * returned in `unknown` so the caller can report it. The merged price carries
 * no cached rate: a step that may have touched several models gets no discount.
 */
export function priceForModels(table: ModelPriceTable, modelIds: readonly string[]): { price: ModelPrice; unknown: string[] } {
  const all = Object.values(table.prices).filter(isValidPrice);
  const unknown = [...new Set(modelIds)].filter((id) => !isValidPrice(table.prices[id]));
  const charged = unknown.length > 0 ? all : modelIds.map((id) => table.prices[id]).filter(isValidPrice);
  return {
    price: {
      inputMicrosPerMTok: Math.max(0, ...charged.map((p) => p.inputMicrosPerMTok)),
      outputMicrosPerMTok: Math.max(0, ...charged.map((p) => p.outputMicrosPerMTok)),
    },
    unknown,
  };
}
