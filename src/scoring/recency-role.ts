/**
 * `recency-role` strategy: exponential recency decay plus per-role weights.
 */
import type { ContextItem, MessageRole, ScoreContext, ScoreExplanation, ScoringStrategy } from "../types.js";
import { StrategyConfigurationError } from "../errors.js";
import { clamp01 } from "./utils.js";

/** Weight per role, plus weights for file excerpts and plan steps. */
export interface RecencyRoleWeights {
  system?: number;
  user?: number;
  assistant?: number;
  tool?: number;
  file?: number;
  planStep?: number;
  image?: number;
}

/** Options for {@link createRecencyRoleStrategy}. */
export interface RecencyRoleOptions {
  /** Age in items at which the recency part halves. Default `20`. */
  halfLife?: number;
  /** Weight of the recency part. Default `0.6`. */
  recencyWeight?: number;
  /** Weight of the role part. Default `0.4`. */
  roleWeight?: number;
  /** Role weights in `[0, 1]`. Defaults follow the documented order. */
  weights?: RecencyRoleWeights;
}

/** Default role weights: system highest, then user, plan, file, tool, assistant. */
export const DEFAULT_ROLE_WEIGHTS: Readonly<Required<RecencyRoleWeights>> = Object.freeze({
  system: 1,
  user: 0.8,
  assistant: 0.4,
  tool: 0.5,
  file: 0.75,
  planStep: 0.65,
  image: 0.7,
});

/** Role weight for one item. */
function roleWeight(item: ContextItem, weights: Required<RecencyRoleWeights>): number {
  switch (item.kind) {
    case "message":
      return weights[item.role as MessageRole] ?? weights.assistant;
    case "file":
      return weights.file;
    case "tool-result":
      return weights.tool;
    case "plan-step":
      return weights.planStep;
    case "image":
      return weights.image;
  }
}

/**
 * Create the `recency-role` scoring strategy.
 *
 * `score = recencyWeight * 2^(-age / halfLife) + roleWeight * roleWeight(item)`
 *
 * `age` is measured in insertion steps between the item and the newest item.
 *
 * @param options - Decay and weighting options.
 */
export function createRecencyRoleStrategy(options: RecencyRoleOptions = {}): ScoringStrategy {
  const halfLife = options.halfLife ?? 20;
  const recencyWeight = options.recencyWeight ?? 0.6;
  const roleWeightValue = options.roleWeight ?? 0.4;
  if (!(halfLife > 0)) throw new StrategyConfigurationError("recency-role: halfLife must be > 0.");
  if (recencyWeight < 0 || roleWeightValue < 0 || recencyWeight + roleWeightValue === 0) {
    throw new StrategyConfigurationError("recency-role: weights must be non-negative and not both zero.");
  }
  const weights: Required<RecencyRoleWeights> = { ...DEFAULT_ROLE_WEIGHTS, ...options.weights };
  const totalWeight = recencyWeight + roleWeightValue;

  function parts(item: ContextItem, ctx: ScoreContext): { recency: number; role: number } {
    const age = Math.max(0, ctx.now - item.seq);
    const recency = Math.pow(2, -age / halfLife);
    return { recency: clamp01(recency), role: clamp01(roleWeight(item, weights)) };
  }

  return {
    name: "recency-role",
    score(item, ctx) {
      const value = parts(item, ctx);
      return clamp01((recencyWeight * value.recency + roleWeightValue * value.role) / totalWeight);
    },
    explain(item, ctx): ScoreExplanation {
      const value = parts(item, ctx);
      return {
        total: clamp01((recencyWeight * value.recency + roleWeightValue * value.role) / totalWeight),
        parts: { ...value },
        notes: [`age=${Math.max(0, ctx.now - item.seq)} items`, `halfLife=${halfLife}`],
      };
    },
  };
}
