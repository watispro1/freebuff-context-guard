/**
 * Compose any strategies with weights.
 */
import type { ContextItem, ScoreContext, ScoreExplanation, ScoringStrategy } from "../types.js";
import { StrategyConfigurationError } from "../errors.js";
import { clamp01 } from "./utils.js";

/** One weighted part of a {@link createWeightedStrategy} score. */
export interface WeightedPart {
  /** Strategy to call. */
  readonly strategy: ScoringStrategy;
  /** Non-negative weight. Weights are normalized. */
  readonly weight: number;
  /** Name of the part in explanations. Defaults to the strategy name. */
  readonly key?: string;
}

/** Options for {@link createWeightedStrategy}. */
export interface WeightedStrategyOptions {
  /** Strategy name used for selection and serialization. Default `weighted`. */
  readonly name?: string;
  /** Parts to blend. At least one part needs a weight above `0`. */
  readonly parts: readonly WeightedPart[];
}

/**
 * Blend any strategies into one weighted average.
 *
 * `score = Σ wᵢ · scoreᵢ / Σ wᵢ`. Parts with weight `0` are skipped. A part
 * that throws or returns a non-finite value scores `0`, so one broken part
 * does not hide the others. `prepare()` runs every part's `prepare()` in
 * order.
 *
 * ```ts
 * const strategy = createWeightedStrategy({
 *   name: "fresh-and-relevant",
 *   parts: [
 *     { strategy: createRecencyRoleStrategy(), weight: 2 },
 *     { strategy: createSemanticStrategy(), weight: 1 },
 *     { strategy: createTtlStrategy(), weight: 1 },
 *   ],
 * });
 * ```
 *
 * @param options - Name and weighted parts.
 * @throws {@link StrategyConfigurationError} for invalid weights or names.
 */
export function createWeightedStrategy(options: WeightedStrategyOptions): ScoringStrategy {
  if (!options || !Array.isArray(options.parts) || options.parts.length === 0) {
    throw new StrategyConfigurationError("weighted: at least one part is required.");
  }
  const seen = new Set<string>();
  let sum = 0;
  for (const part of options.parts) {
    if (!part?.strategy || typeof part.strategy.score !== "function") {
      throw new StrategyConfigurationError("weighted: every part needs a strategy with score().");
    }
    if (!Number.isFinite(part.weight) || part.weight < 0) {
      throw new StrategyConfigurationError(`weighted: weight of "${part.key ?? part.strategy.name}" must be a non-negative number.`);
    }
    const key = part.key ?? part.strategy.name;
    if (seen.has(key)) throw new StrategyConfigurationError(`weighted: duplicate part key "${key}".`);
    seen.add(key);
    sum += part.weight;
  }
  if (sum <= 0) throw new StrategyConfigurationError("weighted: at least one weight must be > 0.");
  const parts = options.parts
    .filter((part) => part.weight > 0)
    .map((part) => ({ key: part.key ?? part.strategy.name, strategy: part.strategy, weight: part.weight / sum }));

  const safeScore = (strategy: ScoringStrategy, item: ContextItem, ctx: ScoreContext): number => {
    try {
      return clamp01(strategy.score(item, ctx));
    } catch {
      return 0;
    }
  };

  return {
    name: options.name ?? "weighted",
    score(item, ctx) {
      let total = 0;
      for (const part of parts) total += part.weight * safeScore(part.strategy, item, ctx);
      return clamp01(total);
    },
    explain(item, ctx): ScoreExplanation {
      const scores: Record<string, number> = {};
      let total = 0;
      for (const part of parts) {
        const value = safeScore(part.strategy, item, ctx);
        scores[part.key] = value;
        total += part.weight * value;
      }
      return {
        total: clamp01(total),
        parts: scores,
        notes: parts.map((part) => `${part.key}: ${(part.weight * 100).toFixed(0)}% weight`),
      };
    },
    async prepare(items, ctx) {
      const merged = new Map<string, number>();
      for (const part of parts) {
        if (!part.strategy.prepare) continue;
        for (const [id, value] of await part.strategy.prepare(items, ctx)) merged.set(id, value);
      }
      return merged;
    },
  };
}
