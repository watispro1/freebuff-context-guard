/**
 * `priority` and `ttl` strategies. Both are cheap and synchronous, and both
 * are meant to be mixed into `composite` or {@link createWeightedStrategy}
 * rather than used alone.
 */
import type { ContextItem, ScoreContext, ScoreExplanation, ScoringStrategy } from "../types.js";
import { StrategyConfigurationError } from "../errors.js";
import { clamp01 } from "./utils.js";

/** Options for {@link createPriorityStrategy}. */
export interface PriorityStrategyOptions {
  /**
   * Priority distance that moves the score from neutral (`0.5`) to `0` or
   * `1`. Priority `0` scores `0.5`, `+range` scores `1`, `-range` scores `0`.
   * Default `10`.
   */
  range?: number;
}

/**
 * Create the `priority` strategy: maps an item's `priority` to `[0, 1]`.
 *
 * The guard already sorts by priority before score, so this strategy only
 * matters when it is blended into a composite score, for example to let a
 * high-priority item outrank a slightly more recent one inside the same
 * priority band of another guard.
 *
 * @param options - Priority range.
 */
export function createPriorityStrategy(options: PriorityStrategyOptions = {}): ScoringStrategy {
  const range = options.range ?? 10;
  if (!(range > 0) || !Number.isFinite(range)) {
    throw new StrategyConfigurationError("priority: range must be a positive finite number.");
  }
  const score = (item: ContextItem): number => clamp01(0.5 + (item.priority ?? 0) / (2 * range));
  return {
    name: "priority",
    score,
    explain(item): ScoreExplanation {
      const total = score(item);
      return { total, parts: { priority: total }, notes: [`priority=${item.priority ?? 0}, range=${range}`] };
    },
  };
}

/** Options for {@link createTtlStrategy}. */
export interface TtlStrategyOptions {
  /** Score for items without an expiry. Default `1` (always fresh). */
  noExpiryScore?: number;
}

/**
 * Create the `ttl` strategy: freshness of items that carry an expiry.
 *
 * An item with `expiresAt` scores the fraction of its lifetime that is left,
 * from `1` when it was just added to `0` when it expires. Items without an
 * expiry score `noExpiryScore`. The wall clock comes from the guard's `clock`
 * option through {@link ScoreContext.wallClock}.
 *
 * @param options - Score for items without an expiry.
 */
export function createTtlStrategy(options: TtlStrategyOptions = {}): ScoringStrategy {
  const noExpiry = clamp01(options.noExpiryScore ?? 1);
  const evaluate = (item: ContextItem, ctx: ScoreContext): { total: number; note: string } => {
    if (item.expiresAt === undefined) return { total: noExpiry, note: "no expiry" };
    const now = ctx.wallClock ?? Date.now();
    const left = item.expiresAt - now;
    if (left <= 0) return { total: 0, note: "expired" };
    const lifetime = item.addedAt !== undefined ? item.expiresAt - item.addedAt : left;
    const total = lifetime > 0 ? clamp01(left / lifetime) : 0;
    return { total, note: `${Math.round(left)}ms left` };
  };
  return {
    name: "ttl",
    score(item, ctx) {
      return evaluate(item, ctx).total;
    },
    explain(item, ctx): ScoreExplanation {
      const result = evaluate(item, ctx);
      return { total: result.total, parts: { freshness: result.total }, notes: [result.note] };
    },
  };
}
