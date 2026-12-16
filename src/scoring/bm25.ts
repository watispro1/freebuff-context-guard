/**
 * `bm25` strategy: zero-dependency Okapi BM25 / IDF-weighted relevance scoring
 * over the documents currently held in the buffer.
 *
 * Rare terms (`parseJwtExpiry`, a stack-frame symbol) get a high inverse
 * document frequency, while boilerplate terms that occur in many items get a
 * low one. Unlike raw term-frequency cosine (`relevance`), a long item full of
 * common words no longer outranks a short item with the one rare identifier
 * the goal asks for.
 *
 * Documents come from `ScoreContext.items`, which the guard fills with its
 * held items. When absent or empty, relevance is `0`, and the score falls back
 * to recency like the `relevance` strategy.
 */
import type { ContextItem, ScoreContext, ScoreExplanation, ScoringStrategy } from "../types.js";
import { StrategyConfigurationError } from "../errors.js";
import { clamp01, itemText } from "./utils.js";
import { semanticTokens } from "./semantic.js";

/** Options for {@link createBm25Strategy}. */
export interface Bm25Options {
  /** Term-frequency saturation, must be > 0. Default `1.2`. */
  k1?: number;
  /** Document-length normalization in `[0, 1]`. Default `0.75`. */
  b?: number;
  /** Fixed query. Default: the guard's goal at scoring time. */
  query?: string;
  /** Weight of the BM25 relevance score. Default `0.8`. */
  relevanceWeight?: number;
  /** Weight of recency. Default `0.2`. */
  recencyWeight?: number;
  /** Recency half-life in items, must be > 0. Default `20`. */
  halfLife?: number;
  /** Strategy name. Default `bm25`. */
  name?: string;
}

interface DocTerms {
  readonly counts: ReadonlyMap<string, number>;
  readonly length: number;
}

interface CorpusStats {
  readonly items: readonly ContextItem[];
  readonly count: number;
  readonly totalTokens: number;
  readonly docCount: number;
  readonly avgdl: number;
  readonly df: ReadonlyMap<string, number>;
}

const EMPTY_CORPUS: CorpusStats = Object.freeze({
  items: Object.freeze([]),
  count: 0,
  totalTokens: 0,
  docCount: 0,
  avgdl: 0,
  df: new Map<string, number>(),
});

/**
 * Create the `bm25` strategy.
 *
 * `score = (w_r * bm25(query, item) + w_c * recency) / (w_r + w_c)`, clamped
 * to `[0, 1]`. The BM25 value is normalized by the query's saturation bound
 * `Σ idf(t) * (k1 + 1)`, so it is comparable across goals and in `[0, 1]`.
 *
 * @param options - BM25 parameters, query and recency blend.
 * @throws {@link StrategyConfigurationError} for invalid parameters.
 */
export function createBm25Strategy(options: Bm25Options = {}): ScoringStrategy {
  const k1 = options.k1 ?? 1.2;
  const b = options.b ?? 0.75;
  const relevanceWeight = options.relevanceWeight ?? 0.8;
  const recencyWeight = options.recencyWeight ?? 0.2;
  const halfLife = options.halfLife ?? 20;
  if (!Number.isFinite(k1) || k1 <= 0) throw new StrategyConfigurationError("bm25: k1 must be > 0.");
  if (!Number.isFinite(b) || b < 0 || b > 1) throw new StrategyConfigurationError("bm25: b must be in [0, 1].");
  if (!(halfLife > 0) || !Number.isFinite(halfLife)) throw new StrategyConfigurationError("bm25: halfLife must be > 0.");
  if (!(relevanceWeight >= 0) || !(recencyWeight >= 0) || relevanceWeight + recencyWeight === 0) {
    throw new StrategyConfigurationError("bm25: weights must be non-negative and not both zero.");
  }
  const totalWeight = relevanceWeight + recencyWeight;

  // Per-item term counts survive item copies that keep their identity and are
  // collected with the item; `appendText` replaces the object, so a stale
  // count is never reused for a changed text.
  const docCache = new WeakMap<ContextItem, DocTerms>();
  const statsCache = new WeakMap<ScoreContext, CorpusStats>();
  let cachedQuery = "";
  let cachedTerms: readonly string[] = [];

  function docTerms(item: ContextItem): DocTerms {
    let cached = docCache.get(item);
    if (!cached) {
      const counts = new Map<string, number>();
      let length = 0;
      for (const token of semanticTokens(itemText(item))) {
        counts.set(token, (counts.get(token) ?? 0) + 1);
        length += 1;
      }
      cached = { counts, length };
      docCache.set(item, cached);
    }
    return cached;
  }

  function corpusStats(ctx: ScoreContext): CorpusStats {
    const items = ctx.items;
    if (!items || items.length === 0) return EMPTY_CORPUS;
    const cached = statsCache.get(ctx);
    if (cached && cached.items === items && cached.count === items.length && cached.totalTokens === ctx.totalTokens) {
      return cached;
    }
    const df = new Map<string, number>();
    let totalLength = 0;
    for (const item of items) {
      const doc = docTerms(item);
      totalLength += doc.length;
      for (const term of doc.counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    }
    const docCount = items.length;
    const stats: CorpusStats = {
      items,
      count: items.length,
      totalTokens: ctx.totalTokens,
      docCount,
      avgdl: docCount > 0 ? totalLength / docCount : 0,
      df,
    };
    statsCache.set(ctx, stats);
    return stats;
  }

  function queryTerms(query: string): readonly string[] {
    if (query !== cachedQuery) {
      cachedQuery = query;
      cachedTerms = [...new Set(semanticTokens(query))];
    }
    return cachedTerms;
  }

  function idf(term: string, stats: CorpusStats): number {
    const df = stats.df.get(term) ?? 0;
    if (stats.docCount === 0 || df === 0) return 0;
    return Math.log(1 + (stats.docCount - df + 0.5) / (df + 0.5));
  }

  function bm25Relevance(item: ContextItem, query: string, stats: CorpusStats): number {
    if (stats.docCount === 0 || stats.avgdl <= 0) return 0;
    const terms = queryTerms(query);
    if (terms.length === 0) return 0;
    const doc = docTerms(item);
    let raw = 0;
    let maxRaw = 0;
    for (const term of terms) {
      const weight = idf(term, stats);
      if (weight === 0) continue;
      maxRaw += weight * (k1 + 1);
      const tf = doc.counts.get(term) ?? 0;
      if (tf === 0) continue;
      const denominator = tf + k1 * (1 - b + b * (doc.length / stats.avgdl));
      raw += weight * ((tf * (k1 + 1)) / denominator);
    }
    return maxRaw > 0 ? clamp01(raw / maxRaw) : 0;
  }

  const parts = (item: ContextItem, ctx: ScoreContext): { bm25: number; recency: number; stats: CorpusStats } => {
    const query = options.query ?? ctx.goal;
    const stats = corpusStats(ctx);
    let relevance = 0;
    if (query.trim().length > 0) {
      try {
        relevance = bm25Relevance(item, query, stats);
      } catch {
        relevance = 0;
      }
    }
    const recency = clamp01(Math.pow(2, -Math.max(0, ctx.now - item.seq) / halfLife));
    return { bm25: relevance, recency, stats };
  };

  const combine = (value: { bm25: number; recency: number }): number =>
    clamp01((relevanceWeight * value.bm25 + recencyWeight * value.recency) / totalWeight);

  return {
    name: options.name ?? "bm25",
    score(item, ctx) {
      const value = parts(item, ctx);
      return combine(value);
    },
    explain(item, ctx): ScoreExplanation {
      const value = parts(item, ctx);
      return {
        total: combine(value),
        parts: { bm25: value.bm25, recency: value.recency },
        notes: [
          `bm25 k1=${k1} b=${b} over ${value.stats.docCount} docs`,
          `relevance ${((relevanceWeight / totalWeight) * 100).toFixed(0)}% / recency ${((recencyWeight / totalWeight) * 100).toFixed(0)}%`,
        ],
      };
    },
  };
}
