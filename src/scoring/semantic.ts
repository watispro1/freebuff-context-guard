/**
 * `semantic` strategy: lightweight similarity against a goal string.
 *
 * Two paths exist:
 *
 * 1. **Approximate (default, zero dependencies):** hashed bag-of-words cosine
 *    similarity. Words are lowercased, identifiers are split on `_` and
 *    camelCase, stop words are removed, and each word is hashed into a small
 *    signed vector. This captures shared vocabulary, not meaning. Synonyms and
 *    paraphrases score low. It is a heuristic, not a model.
 * 2. **Embedding provider (optional, async):** inject an
 *    {@link EmbeddingProvider}. The guard calls it from `exportAsync()` /
 *    `compactAsync()` and caches cosine similarities per goal. This is the
 *    accurate path.
 */
import type { ContextItem, EmbeddingProvider, ScoreContext, ScoreExplanation, ScoringStrategy } from "../types.js";
import { StrategyConfigurationError } from "../errors.js";
import { clamp01, itemText } from "./utils.js";

/** Default size of the hashed vector. */
export const DEFAULT_EMBEDDING_DIMENSIONS = 512;

/** English words that carry little signal for similarity. */
const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "is", "it", "for", "on", "with", "this", "that",
  "be", "as", "at", "by", "from", "are", "was", "were", "if", "then", "else", "we", "you", "i",
  "not", "do", "does", "but", "so", "can", "will", "should", "would", "could", "please", "need",
  "needs", "use", "using", "used", "into", "about", "when", "how", "what", "which", "there", "here",
]);

/**
 * Split text into semantic tokens.
 *
 * Identifiers are split on `_`, `-` and camelCase, then lowercased. Stop words
 * and one-character tokens are removed.
 *
 * @param text - Text to tokenize.
 */
export function semanticTokens(text: string): string[] {
  const raw = text.match(/[A-Za-z0-9_]+/g) ?? [];
  const tokens: string[] = [];
  for (const word of raw) {
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[_\s]+/);
    for (const part of parts) {
      const token = part.toLowerCase();
      if (token.length >= 2 && !STOPWORDS.has(token)) tokens.push(token);
    }
  }
  return tokens;
}

/** FNV-1a 32-bit hash. */
function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Build a signed hashed term-frequency vector for a text.
 *
 * @param text - Source text.
 * @param dimensions - Vector size. Default {@link DEFAULT_EMBEDDING_DIMENSIONS}.
 * @returns L2-normalized vector.
 */
export function hashedVector(text: string, dimensions: number = DEFAULT_EMBEDDING_DIMENSIONS): Float64Array {
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new StrategyConfigurationError("semantic: dimensions must be a positive integer.");
  }
  const counts = new Map<string, number>();
  for (const token of semanticTokens(text)) counts.set(token, (counts.get(token) ?? 0) + 1);
  const vector = new Float64Array(dimensions);
  for (const [token, count] of counts) {
    const hash = fnv1a(token);
    const index = hash % dimensions;
    const sign = (hash & 0x100) === 0 ? 1 : -1;
    // Sublinear term frequency.
    vector[index] = (vector[index] ?? 0) + sign * (1 + Math.log(count));
  }
  let norm = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i] ?? 0;
    norm += value * value;
  }
  if (norm > 0) {
    const scale = 1 / Math.sqrt(norm);
    for (let i = 0; i < vector.length; i += 1) vector[i] = (vector[i] ?? 0) * scale;
  }
  return vector;
}

/** Cosine similarity of two equal-length vectors, clamped to `[0, 1]`. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return clamp01(dot / (Math.sqrt(normA) * Math.sqrt(normB)));
}

/**
 * Similarity with the built-in hashed fallback. No model, no async.
 *
 * @param a - First text.
 * @param b - Second text.
 * @param dimensions - Vector size.
 */
export function hashedSimilarity(a: string, b: string, dimensions: number = DEFAULT_EMBEDDING_DIMENSIONS): number {
  if (a.trim().length === 0 || b.trim().length === 0) return 0.5;
  return cosineSimilarity(hashedVector(a, dimensions), hashedVector(b, dimensions));
}

/** Options for {@link createSemanticStrategy}. */
export interface SemanticOptions {
  /** Optional embedding provider. When set, `prepare` embeds items. */
  embedder?: EmbeddingProvider;
  /** Hashed vector size. Default `512`. */
  dimensions?: number;
  /** Score returned when no goal is configured. Default `0.5` (neutral). */
  neutralScore?: number;
}

/** Semantic strategy, with a flag that says which path produced the scores. */
export interface SemanticStrategy extends ScoringStrategy {
  /** True while the built-in approximate similarity is used. */
  readonly approximate: boolean;
  /** Similarity for a text against the current goal without async work. */
  similarity(text: string, goal: string): number;
}

/**
 * Create the `semantic` strategy.
 *
 * Without an embedder all scores come from the hashed fallback and are
 * approximate. With an embedder, call `prepare` (or the guard's async export
 * methods) before scoring.
 *
 * @param options - Embedding provider and vector options.
 */
export function createSemanticStrategy(options: SemanticOptions = {}): SemanticStrategy {
  const dimensions = options.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const neutral = options.neutralScore ?? 0.5;
  const embedder = options.embedder;
  let preparedGoal = "";
  let preparedScores = new Map<string, number>();

  function scoreItem(item: ContextItem, ctx: ScoreContext): number {
    if (ctx.goal.trim().length === 0) return clamp01(neutral);
    if (preparedGoal === ctx.goal) {
      const cached = preparedScores.get(item.id);
      if (cached !== undefined) return clamp01(cached);
    }
    return clamp01(hashedSimilarity(itemText(item), ctx.goal, dimensions));
  }

  return {
    name: "semantic",
    approximate: !embedder,

    similarity(text, goal) {
      return hashedSimilarity(text, goal, dimensions);
    },

    score: scoreItem,

    explain(item, ctx): ScoreExplanation {
      const usingProvider = embedder !== undefined && preparedGoal === ctx.goal && preparedScores.has(item.id);
      const total = scoreItem(item, ctx);
      return {
        total,
        parts: { similarity: total },
        notes: [
          usingProvider ? `embedder:${embedder?.name ?? "custom"}` : "approximate: hashed bag-of-words",
          ctx.goal ? "compared with goal" : "no goal, neutral score",
        ],
      };
    },

    async prepare(items: readonly ContextItem[], ctx: ScoreContext): Promise<ReadonlyMap<string, number>> {
      if (!embedder || ctx.goal.trim().length === 0) {
        preparedGoal = ctx.goal;
        preparedScores = new Map();
        return preparedScores;
      }
      const texts = [ctx.goal, ...items.map((item) => itemText(item))];
      const vectors = await embedder.embed(texts);
      if (!Array.isArray(vectors) || vectors.length !== texts.length) {
        throw new StrategyConfigurationError(
          `semantic: embedder returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${texts.length} texts.`,
        );
      }
      const goalVector = vectors[0];
      if (!goalVector || goalVector.length === 0) {
        throw new StrategyConfigurationError("semantic: embedder returned an empty goal vector.");
      }
      preparedScores = new Map();
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const vector = vectors[i + 1];
        if (!item || !vector) continue;
        preparedScores.set(item.id, clamp01(cosineSimilarity(goalVector, vector)));
      }
      preparedGoal = ctx.goal;
      return new Map(preparedScores);
    },
  };
}
