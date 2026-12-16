/**
 * Runtime strategy registry. Callers can register their own strategies and
 * select any strategy by name at runtime.
 */
import type { CompositeWeights, EmbeddingProvider, ScoringStrategy } from "../types.js";
import { StrategyConfigurationError, UnknownStrategyError } from "../errors.js";
import { createRecencyRoleStrategy, type RecencyRoleOptions } from "./recency-role.js";
import { createImportanceStrategy } from "./importance.js";
import { createSemanticStrategy } from "./semantic.js";
import { createCompositeStrategy } from "./composite.js";
import { createPriorityStrategy, createTtlStrategy } from "./priority-ttl.js";
import { createRelevanceStrategy } from "./relevance.js";
import { createBm25Strategy, type Bm25Options } from "./bm25.js";

/** Name of the strategy used when none is configured. */
export const DEFAULT_STRATEGY_NAME = "recency-role";

/** Options used to build the built-in strategies. */
export interface BuiltInStrategyOptions {
  /** Weights for the `composite` strategy. */
  weights?: CompositeWeights;
  /** Optional embedding provider for the `semantic` strategy. */
  embedder?: EmbeddingProvider;
  /** Options for the `recency-role` strategy. */
  recencyRole?: RecencyRoleOptions;
  /** Hashed vector size for the `semantic` strategy. */
  semanticDimensions?: number;
  /** Options for the `bm25` strategy. */
  bm25?: Bm25Options;
}

/**
 * Build the built-in strategies: `recency-role`, `importance`, `semantic`,
 * `composite`, `priority`, `ttl`, `relevance` and `bm25`.
 *
 * @param options - Optional weights and embedding provider.
 * @returns One strategy per built-in name.
 */
export function createBuiltInStrategies(options: BuiltInStrategyOptions = {}): ScoringStrategy[] {
  const semantic = createSemanticStrategy({
    embedder: options.embedder,
    dimensions: options.semanticDimensions,
  });
  return [
    createRecencyRoleStrategy(options.recencyRole),
    createImportanceStrategy(),
    semantic,
    createCompositeStrategy({
      weights: options.weights,
      semantic,
      recencyRoleOptions: options.recencyRole,
    }),
    createPriorityStrategy(),
    createTtlStrategy(),
    createRelevanceStrategy(),
    createBm25Strategy(options.bm25),
  ];
}

/**
 * A name-to-strategy map. Selection by name or by instance is supported.
 */
export class StrategyRegistry {
  readonly #strategies = new Map<string, ScoringStrategy>();

  /**
   * @param strategies - Initial strategies. Later entries replace earlier ones
   * with the same name.
   */
  constructor(strategies: readonly ScoringStrategy[] = []) {
    for (const strategy of strategies) this.register(strategy);
  }

  /**
   * Add or replace a strategy.
   *
   * @param strategy - Strategy with a non-empty unique name.
   * @returns This registry, for chaining.
   */
  register(strategy: ScoringStrategy): this {
    if (!strategy || typeof strategy.name !== "string" || strategy.name.trim().length === 0) {
      throw new StrategyConfigurationError("A strategy needs a non-empty `name`.");
    }
    if (typeof strategy.score !== "function") {
      throw new StrategyConfigurationError(`Strategy "${strategy.name}" needs a score() function.`);
    }
    this.#strategies.set(strategy.name, strategy);
    return this;
  }

  /** True when the name is registered. */
  has(name: string): boolean {
    return this.#strategies.has(name);
  }

  /** Get a strategy by name, or `undefined`. */
  get(name: string): ScoringStrategy | undefined {
    return this.#strategies.get(name);
  }

  /** Registered strategy names, in insertion order. */
  names(): string[] {
    return [...this.#strategies.keys()];
  }

  /**
   * Resolve a name or an instance.
   *
   * Instance strategies are registered under their own name so that
   * serialization can refer to them later in the same session.
   *
   * @throws {@link UnknownStrategyError} when a name is not registered.
   */
  resolve(nameOrInstance: string | ScoringStrategy): ScoringStrategy {
    if (typeof nameOrInstance !== "string") {
      this.register(nameOrInstance);
      return nameOrInstance;
    }
    const strategy = this.#strategies.get(nameOrInstance);
    if (!strategy) throw new UnknownStrategyError(nameOrInstance, this.names());
    return strategy;
  }
}
