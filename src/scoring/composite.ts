/**
 * `composite` strategy: normalize and weight the three built-in scores.
 */
import type { CompositeWeights, ContextItem, ScoreContext, ScoreExplanation, ScoringStrategy } from "../types.js";
import { StrategyConfigurationError } from "../errors.js";
import { clamp01 } from "./utils.js";
import { createRecencyRoleStrategy, type RecencyRoleOptions } from "./recency-role.js";
import { createImportanceStrategy } from "./importance.js";
import { createSemanticStrategy, type SemanticOptions } from "./semantic.js";
import { createPriorityStrategy, createTtlStrategy } from "./priority-ttl.js";

/** Default weights for the three parts. They are normalized at runtime. */
export const DEFAULT_COMPOSITE_WEIGHTS: Readonly<Required<CompositeWeights>> = Object.freeze({
  recencyRole: 0.45,
  importance: 0.3,
  semantic: 0.25,
  priority: 0,
  ttl: 0,
});

/** Options for {@link createCompositeStrategy}. */
export interface CompositeOptions {
  /** Weights. Values do not need to sum to 1. */
  weights?: CompositeWeights;
  /** Override the recency-role sub-strategy. */
  recencyRole?: ScoringStrategy;
  /** Override the importance sub-strategy. */
  importance?: ScoringStrategy;
  /** Override the semantic sub-strategy. */
  semantic?: ScoringStrategy;
  /** Override the priority sub-strategy. */
  priority?: ScoringStrategy;
  /** Override the ttl sub-strategy. */
  ttl?: ScoringStrategy;
  /** Options forwarded to the built-in recency-role strategy. */
  recencyRoleOptions?: RecencyRoleOptions;
  /** Options forwarded to the built-in semantic strategy. */
  semanticOptions?: SemanticOptions;
}

interface Part {
  readonly key: keyof Required<CompositeWeights>;
  readonly strategy: ScoringStrategy;
  readonly weight: number;
}

/**
 * Create the `composite` strategy.
 *
 * `score = Σ wᵢ · partᵢ / Σ wᵢ` over `recencyRole`, `importance`, `semantic`,
 * `priority` and `ttl`. The last two default to weight `0`.
 *
 * Every sub-strategy returns a value in `[0, 1]`, so no extra normalization is
 * needed. Normal weights are exposed in the score explanation.
 *
 * @param options - Sub-strategies and weights.
 */
export function createCompositeStrategy(options: CompositeOptions = {}): ScoringStrategy {
  const weights = { ...DEFAULT_COMPOSITE_WEIGHTS, ...options.weights };
  for (const [key, value] of Object.entries(weights)) {
    if (!Number.isFinite(value) || value < 0) {
      throw new StrategyConfigurationError(`composite: weight "${key}" must be a non-negative number.`);
    }
  }
  const sum = weights.recencyRole + weights.importance + weights.semantic + weights.priority + weights.ttl;
  if (sum <= 0) throw new StrategyConfigurationError("composite: at least one weight must be > 0.");

  const allParts: readonly Part[] = [
    {
      key: "recencyRole",
      strategy: options.recencyRole ?? createRecencyRoleStrategy(options.recencyRoleOptions),
      weight: weights.recencyRole / sum,
    },
    {
      key: "importance",
      strategy: options.importance ?? createImportanceStrategy(),
      weight: weights.importance / sum,
    },
    {
      key: "semantic",
      strategy: options.semantic ?? createSemanticStrategy(options.semanticOptions),
      weight: weights.semantic / sum,
    },
    {
      key: "priority",
      strategy: options.priority ?? createPriorityStrategy(),
      weight: weights.priority / sum,
    },
    {
      key: "ttl",
      strategy: options.ttl ?? createTtlStrategy(),
      weight: weights.ttl / sum,
    },
  ];
  // The three original parts always appear in explanations; priority and ttl only
  // when they carry weight, so existing reports keep their shape.
  const parts = allParts.filter(
    (part) => part.key === "recencyRole" || part.key === "importance" || part.key === "semantic" || part.weight > 0,
  );

  function evaluate(item: ContextItem, ctx: ScoreContext): { total: number; parts: Record<string, number>; notes: string[] } {
    const partScores: Record<string, number> = {};
    const notes: string[] = [];
    let total = 0;
    for (const part of parts) {
      const value = clamp01(part.strategy.score(item, ctx));
      partScores[part.key] = value;
      total += part.weight * value;
    }
    notes.push(
      ...parts.map((part) => `${part.key}: ${(part.weight * 100).toFixed(0)}% weight`),
    );
    return { total: clamp01(total), parts: partScores, notes };
  }

  // Hot path: the score alone, with no part record and no note strings.
  function total(item: ContextItem, ctx: ScoreContext): number {
    let sum = 0;
    for (const part of parts) sum += part.weight * clamp01(part.strategy.score(item, ctx));
    return clamp01(sum);
  }

  return {
    name: "composite",
    score(item, ctx) {
      return total(item, ctx);
    },
    explain(item, ctx): ScoreExplanation {
      const result = evaluate(item, ctx);
      // Sub-explanations are useful but only the first line is kept per part
      // to keep reports small.
      const subNotes: string[] = [];
      for (const part of parts) {
        if (part.strategy.explain) subNotes.push(...(part.strategy.explain(item, ctx).notes ?? []).slice(0, 1));
      }
      return { total: result.total, parts: result.parts, notes: [...result.notes, ...subNotes] };
    },
    async prepare(items: readonly ContextItem[], ctx: ScoreContext): Promise<ReadonlyMap<string, number>> {
      const merged = new Map<string, number>();
      for (const part of parts) {
        if (!part.strategy.prepare) continue;
        const scores = await part.strategy.prepare(items, ctx);
        for (const [id, value] of scores) merged.set(id, value);
      }
      return merged;
    },
  };
}
