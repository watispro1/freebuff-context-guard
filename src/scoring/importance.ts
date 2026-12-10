/**
 * `importance` strategy: keyword, path and symbol matching.
 *
 * Exact path or symbol matches score much higher than loose term matches.
 * Matching is case-insensitive and word-boundary aware.
 */
import type { ContextItem, ScoreContext, ScoreExplanation, ScoringStrategy } from "../types.js";
import { basename, clamp01, createWordMatcher, normalizePath } from "./utils.js";

/** Options for {@link createImportanceStrategy}. */
export interface ImportanceOptions {
  /** Score added when an exact path matches. Default `1`. */
  exactPathScore?: number;
  /** Score for a path-suffix match. Default `0.9`. */
  pathSuffixScore?: number;
  /** Score for a file-name match. Default `0.75`. */
  fileNameScore?: number;
  /** Score for a symbol match. Default `0.7`. */
  symbolScore?: number;
  /** Score for a term match. Default `0.3`. */
  termScore?: number;
  /** Score added per extra distinct match, capped. Default `0.5`. */
  bonusPerExtraMatch?: number;
}

/** Tuned defaults for {@link ImportanceOptions}. */
export const DEFAULT_IMPORTANCE: Readonly<Required<ImportanceOptions>> = Object.freeze({
  exactPathScore: 1,
  pathSuffixScore: 0.9,
  fileNameScore: 0.75,
  symbolScore: 0.7,
  termScore: 0.3,
  bonusPerExtraMatch: 0.5,
});

/** Prepared matchers for one score call. Cheap to build, so it is cached per spec. */
interface PreparedImportance {
  readonly specKey: string;
  readonly paths: readonly { value: string; normal: string; base: string; matcher: (text: string) => boolean }[];
  readonly symbols: readonly { value: string; matcher: (text: string) => boolean }[];
  readonly terms: readonly { value: string; matcher: (text: string) => boolean }[];
}

function specKey(ctx: ScoreContext): string {
  const importance = ctx.importance;
  return JSON.stringify([importance.paths ?? [], importance.symbols ?? [], importance.terms ?? []]);
}

function prepareImportance(ctx: ScoreContext): PreparedImportance {
  const importance = ctx.importance;
  return {
    specKey: specKey(ctx),
    paths: (importance.paths ?? []).map((value) => ({
      value,
      normal: normalizePath(value),
      base: basename(value),
      matcher: createWordMatcher(value),
    })),
    symbols: (importance.symbols ?? []).map((value) => ({ value, matcher: createWordMatcher(value) })),
    terms: (importance.terms ?? []).map((value) => ({ value, matcher: createWordMatcher(value) })),
  };
}

/**
 * Create the `importance` strategy.
 *
 * Scores combine the best match with a capped bonus for additional distinct
 * matches, so an item that contains both an important path and an important
 * symbol outranks an item with only one of them.
 *
 * @param options - Match scores.
 */
export function createImportanceStrategy(options: ImportanceOptions = {}): ScoringStrategy {
  const config: Required<ImportanceOptions> = { ...DEFAULT_IMPORTANCE, ...options };
  let cached: PreparedImportance | undefined;

  function prepared(ctx: ScoreContext): PreparedImportance {
    const key = specKey(ctx);
    if (!cached || cached.specKey !== key) cached = prepareImportance(ctx);
    return cached;
  }

  function evaluate(item: ContextItem, ctx: ScoreContext): { total: number; parts: Record<string, number>; notes: string[] } {
    const spec = prepared(ctx);
    let pathScore = 0;
    let symbolScore = 0;
    let termScore = 0;
    const notes: string[] = [];
    const itemPath = item.kind === "file" ? normalizePath(item.path) : "";
    const text = item.kind === "file"
      ? `${item.path}\n${item.content}`
      : item.kind === "image"
        ? `${item.url}\n${item.content}`
        : item.content;

    // Paths.
    for (const path of spec.paths) {
      let score = 0;
      if (itemPath && itemPath === path.normal) score = config.exactPathScore;
      else if (itemPath && (itemPath.endsWith(`/${path.normal}`) || path.normal.endsWith(`/${itemPath}`))) {
        score = config.pathSuffixScore;
      } else if (path.base.length > 0 && (itemPath === path.base || basename(itemPath) === path.base)) {
        score = config.fileNameScore;
      } else if (path.matcher(text)) {
        score = config.pathSuffixScore * 0.8;
      }
      if (score > pathScore) {
        pathScore = score;
        notes.push(`path match: ${path.value}`);
      }
    }

    // Symbols.
    const symbolHits = new Set<string>();
    for (const symbol of spec.symbols) {
      if (item.kind === "file" && item.symbol && item.symbol.toLowerCase() === symbol.value.toLowerCase()) {
        symbolHits.add(symbol.value);
      } else if (symbol.matcher(text)) {
        symbolHits.add(symbol.value);
      }
    }
    if (symbolHits.size > 0) {
      symbolScore = config.symbolScore;
      notes.push(`symbol match: ${[...symbolHits].join(", ")}`);
    }

    // Terms.
    const termHits = spec.terms.filter((term) => term.matcher(text));
    if (termHits.length > 0) {
      termScore = config.termScore;
      notes.push(`term match: ${termHits.map((term) => term.value).join(", ")}`);
    }

    const ranked = [pathScore, symbolScore, termScore].sort((a, b) => b - a);
    const best = ranked[0] ?? 0;
    const extras = ranked.slice(1).filter((value) => value > 0).length;
    const total = clamp01(best + (extras > 0 ? Math.min(config.bonusPerExtraMatch, best * 0.5) : 0));
    return { total, parts: { path: pathScore, symbol: symbolScore, term: termScore }, notes };
  }

  return {
    name: "importance",
    score(item, ctx) {
      return evaluate(item, ctx).total;
    },
    explain(item, ctx): ScoreExplanation {
      const result = evaluate(item, ctx);
      return { total: result.total, parts: result.parts, notes: result.notes };
    },
  };
}
