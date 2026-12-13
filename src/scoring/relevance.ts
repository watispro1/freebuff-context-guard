/**
 * Recency + relevance scoring with a pluggable, synchronous similarity hook.
 * No network and no dependencies: the default similarity is lexical (term
 * frequency cosine over word tokens), and callers can plug in anything that
 * maps (query, text) to [0, 1], such as cached embeddings or BM25.
 */
import type { ContextItem, ScoreContext, ScoreExplanation, ScoringStrategy } from "../types.js";
import { StrategyConfigurationError } from "../errors.js";
import { clamp01 } from "./utils.js";

/** Similarity of a query and an item's text, in `[0, 1]`. */
export type SimilarityFn = (query: string, text: string, item: ContextItem) => number;

/** Options for {@link createRelevanceStrategy}. */
export interface RelevanceStrategyOptions {
  /** Similarity hook. Default {@link lexicalSimilarity}. */
  similarity?: SimilarityFn;
  /** Fixed query. Default: the guard's goal at scoring time. */
  query?: string;
  /** Weight of relevance. Default `0.7`. */
  relevanceWeight?: number;
  /** Weight of recency. Default `0.3`. */
  recencyWeight?: number;
  /** Recency half-life in items. Default `20`. */
  halfLife?: number;
  /** Strategy name. Default `relevance`. */
  name?: string;
}

const WORD = /[\p{L}\p{N}_]+/gu;

function termCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of text.toLowerCase().matchAll(WORD)) {
    const term = match[0];
    if (term.length < 2 && !/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(term)) continue;
    counts.set(term, (counts.get(term) ?? 0) + 1);
  }
  return counts;
}

/**
 * Lexical similarity: cosine of term-frequency vectors over Unicode word
 * tokens (case-insensitive). Deterministic, allocation-light, `[0, 1]`.
 */
export function lexicalSimilarity(query: string, text: string): number {
  if (!query || !text) return 0;
  const a = termCounts(query);
  if (a.size === 0) return 0;
  const b = termCounts(text);
  if (b.size === 0) return 0;
  let dot = 0;
  for (const [term, count] of a) dot += count * (b.get(term) ?? 0);
  if (dot === 0) return 0;
  let normA = 0;
  for (const count of a.values()) normA += count * count;
  let normB = 0;
  for (const count of b.values()) normB += count * count;
  return clamp01(dot / Math.sqrt(normA * normB));
}

function itemText(item: ContextItem): string {
  switch (item.kind) {
    case "file":
      return `${item.path} ${item.symbol ?? ""} ${item.content}`;
    case "tool-result":
      return `${item.tool} ${item.content}`;
    case "image":
      return `${item.url} ${item.content}`;
    default:
      return item.content;
  }
}

/**
 * Score = `relevanceWeight * similarity(query, text) + recencyWeight * recency`,
 * normalized to `[0, 1]`. With no query (no goal), relevance is `0` and the
 * order falls back to recency.
 *
 * @example
 * ```ts
 * const strategy = createRelevanceStrategy({ similarity: (q, t) => cosine(embed(q), cachedEmbedding(t)) });
 * const guard = new ContextGuard({ maxTokens: 8000, strategies: [strategy], strategy: "relevance", goal: "fix auth" });
 * ```
 */
export function createRelevanceStrategy(options: RelevanceStrategyOptions = {}): ScoringStrategy {
  const similarity = options.similarity ?? lexicalSimilarity;
  if (typeof similarity !== "function") throw new StrategyConfigurationError("relevance: similarity must be a function.");
  const relevanceWeight = options.relevanceWeight ?? 0.7;
  const recencyWeight = options.recencyWeight ?? 0.3;
  const halfLife = options.halfLife ?? 20;
  if (!(halfLife > 0)) throw new StrategyConfigurationError("relevance: halfLife must be > 0.");
  if (!(relevanceWeight >= 0) || !(recencyWeight >= 0) || relevanceWeight + recencyWeight === 0) {
    throw new StrategyConfigurationError("relevance: weights must be non-negative and not both zero.");
  }
  const total = relevanceWeight + recencyWeight;
  const parts = (item: ContextItem, ctx: ScoreContext): { relevance: number; recency: number } => {
    const query = options.query ?? ctx.goal;
    let relevance = 0;
    if (query) {
      try {
        const value = similarity(query, itemText(item), item);
        relevance = Number.isFinite(value) ? clamp01(value) : 0;
      } catch {
        relevance = 0;
      }
    }
    const recency = clamp01(Math.pow(2, -Math.max(0, ctx.now - item.seq) / halfLife));
    return { relevance, recency };
  };
  const combine = (value: { relevance: number; recency: number }): number =>
    clamp01((relevanceWeight * value.relevance + recencyWeight * value.recency) / total);
  return {
    name: options.name ?? "relevance",
    score(item, ctx) {
      return combine(parts(item, ctx));
    },
    explain(item, ctx): ScoreExplanation {
      const value = parts(item, ctx);
      return {
        total: combine(value),
        parts: { ...value },
        notes: [`relevance ${(relevanceWeight / total * 100).toFixed(0)}% / recency ${(recencyWeight / total * 100).toFixed(0)}%`],
      };
    },
  };
}
