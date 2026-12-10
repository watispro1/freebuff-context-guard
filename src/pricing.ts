/**
 * Token price estimates.
 *
 * A report that says "3810 tokens" is hard to act on. These helpers turn the
 * same numbers into US dollars at a published list price per million input
 * tokens. The table is approximate on purpose: vendors change prices, and a
 * cached or discounted request costs less. Pass your own `pricing` table when
 * the number must be exact.
 *
 * The estimate covers input tokens only. Output tokens and cache discounts are
 * not modelled.
 */
import type { CostEstimate, ModelFamily, PriceTable, TokenAccounting } from "./types.js";
import { InvalidPriceError } from "./errors.js";

/**
 * Approximate input prices in US dollars per million tokens, by model family.
 *
 * These are rounded public list prices, not a quote. Override them with the
 * `pricing` option or `--price` when the exact cost matters.
 */
export const DEFAULT_PRICE_TABLE: Readonly<Record<ModelFamily, number>> = Object.freeze({
  gpt: 1.25,
  claude: 3,
  deepseek: 0.28,
  llama: 0.2,
  gemini: 0.3,
  mistral: 0.2,
  qwen: 0.15,
  generic: 1,
});

/** Round to six decimals, so a report stays readable. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * Price of one model family per million input tokens.
 *
 * @param model - Model family.
 * @param table - Optional override table. Missing families fall back to the
 * default table, then to `generic`.
 * @throws {@link InvalidPriceError} when the table holds a negative or
 * non-finite price.
 */
export function pricePerMillion(model: ModelFamily, table?: PriceTable): number {
  if (table !== undefined) {
    for (const [key, value] of Object.entries(table)) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        throw new InvalidPriceError(`Price for "${key}" must be a non-negative finite number.`);
      }
    }
  }
  const override = table?.[model];
  if (override !== undefined) return override;
  const fallback = table?.generic;
  if (fallback !== undefined) return fallback;
  return DEFAULT_PRICE_TABLE[model] ?? DEFAULT_PRICE_TABLE.generic;
}

/**
 * Cost of a token count at a list price.
 *
 * @param tokens - Input tokens.
 * @param pricePerMillionTokens - US dollars per million tokens.
 * @returns US dollars, rounded to six decimals. Negative input gives `0`.
 */
export function tokenCost(tokens: number, pricePerMillionTokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  if (!Number.isFinite(pricePerMillionTokens) || pricePerMillionTokens <= 0) return 0;
  return round6((tokens / 1_000_000) * pricePerMillionTokens);
}

/**
 * Estimate the input cost of one report.
 *
 * `inputUsd` is the cost of the exported items. `savedUsd` is the cost of the
 * items that were dropped, so it is the money the trim avoided.
 *
 * @param usedTokens - Tokens of the exported items.
 * @param droppedTokens - Tokens of the dropped items.
 * @param model - Model family.
 * @param table - Optional price override.
 * @throws {@link InvalidPriceError} for an invalid override table.
 */
export function estimateCost(
  usedTokens: number,
  droppedTokens: number,
  model: ModelFamily,
  table?: PriceTable,
): CostEstimate {
  const price = pricePerMillion(model, table);
  return {
    currency: "USD",
    pricePerMillion: price,
    inputUsd: tokenCost(usedTokens, price),
    savedUsd: tokenCost(droppedTokens, price),
    custom: table !== undefined,
  };
}

/**
 * Estimate the cost of an existing token accounting block.
 *
 * @param accounting - Token numbers from a report, plan or `stats()`.
 * @param model - Model family.
 * @param table - Optional price override.
 * @throws {@link InvalidPriceError} for an invalid override table.
 */
export function costFromAccounting(
  accounting: Pick<TokenAccounting, "used" | "dropped">,
  model: ModelFamily,
  table?: PriceTable,
): CostEstimate {
  return estimateCost(accounting.used, accounting.dropped, model, table);
}
