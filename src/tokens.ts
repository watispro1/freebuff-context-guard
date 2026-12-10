/**
 * Token estimation.
 *
 * The built-in estimators are heuristics: they count characters, split code
 * from prose, and charge full price for non-ASCII characters. They need no
 * dependency and no model. In exchange they are approximate, so they round up.
 *
 * Inject a real tokenizer by implementing {@link TokenEstimator} and passing it
 * as `tokenizer` to the guard or to {@link createHeuristicEstimator}.
 */
import type { ContextItem, ImageDetail, ModelFamily, TokenEstimator } from "./types.js";
import { InvalidItemError } from "./errors.js";

/** Character-per-token profile for one model family. */
export interface TokenProfile {
  /** Human-readable profile name. */
  readonly label: string;
  /** Average characters per token for prose. */
  readonly proseCharsPerToken: number;
  /** Average characters per token for source code. */
  readonly codeCharsPerToken: number;
  /** Extra tokens charged per message or item. */
  readonly itemOverhead: number;
}

/** Built-in profiles. Lower characters-per-token means more tokens, so these
 * values intentionally sit below measured averages: the estimate is
 * conservative instead of optimistic. */
export const MODEL_PROFILES: Readonly<Record<ModelFamily, TokenProfile>> = Object.freeze({
  gpt: { label: "OpenAI GPT family", proseCharsPerToken: 4.5, codeCharsPerToken: 3.6, itemOverhead: 4 },
  claude: { label: "Anthropic Claude family", proseCharsPerToken: 4.2, codeCharsPerToken: 3.4, itemOverhead: 4 },
  deepseek: { label: "DeepSeek family", proseCharsPerToken: 4.3, codeCharsPerToken: 3.45, itemOverhead: 4 },
  llama: { label: "Meta Llama family", proseCharsPerToken: 4.0, codeCharsPerToken: 3.2, itemOverhead: 4 },
  gemini: { label: "Google Gemini family", proseCharsPerToken: 4.1, codeCharsPerToken: 3.4, itemOverhead: 4 },
  mistral: { label: "Mistral family", proseCharsPerToken: 4.3, codeCharsPerToken: 3.5, itemOverhead: 4 },
  qwen: { label: "Alibaba Qwen family", proseCharsPerToken: 4.2, codeCharsPerToken: 3.4, itemOverhead: 4 },
  generic: { label: "Generic / mixed", proseCharsPerToken: 4.4, codeCharsPerToken: 3.5, itemOverhead: 4 },
});

/** Every model family that has a built-in profile. */
export const MODEL_FAMILIES: readonly ModelFamily[] = Object.freeze([
  "gpt",
  "claude",
  "deepseek",
  "llama",
  "gemini",
  "mistral",
  "qwen",
  "generic",
]);

/** Options for {@link createHeuristicEstimator}. */
export interface HeuristicEstimatorOptions {
  /** Model family to use. Defaults to `generic`. */
  model?: ModelFamily;
  /** Override the prose ratio. */
  proseCharsPerToken?: number;
  /** Override the code ratio. */
  codeCharsPerToken?: number;
  /** Override the per-item overhead. */
  itemOverhead?: number;
  /** Optional custom name for the estimator. */
  name?: string;
}

/**
 * Heuristic check for source code. Used only to pick a character ratio.
 * Deterministic and cheap: no parsing.
 */
export function looksLikeCode(text: string): boolean {
  const sample = text.length > 4000 ? text.slice(0, 4000) : text;
  if (sample.trim().length === 0) return false;
  let signals = 0;
  if (/(^|\n)\s{2,}\S/.test(sample)) signals += 1;
  if (/[{};]\s*$/m.test(sample)) signals += 1;
  if (/\b(function|class|interface|const|let|import|export|return|def|fn|struct|impl)\b/.test(sample)) {
    signals += 1;
  }
  if (/(=>|::|;\n|\{\n)/.test(sample)) signals += 1;
  const nonSpace = sample.replace(/\s/g, "").length;
  const symbols = (sample.match(/[{}()[\];:=<>+\-*/&|!.,"'`#]/g) ?? []).length;
  if (nonSpace > 0 && symbols / nonSpace > 0.12) signals += 1;
  return signals >= 3;
}

/**
 * Count tokens for one text with a character heuristic.
 *
 * Rules:
 * - ASCII characters are divided by the profile ratio (code or prose).
 * - Non-ASCII characters cost one token each, which over-counts CJK and emoji
 *   instead of under-counting them.
 * - The result is rounded up and is never below `1` for non-empty text.
 * - The function is monotonic: adding characters never lowers the result.
 *
 * @param text - Text to measure.
 * @param profile - Character ratios to apply.
 */
export function heuristicCount(text: string, profile: TokenProfile): number {
  if (text.length === 0) return 0;
  const ratio = looksLikeCode(text) ? profile.codeCharsPerToken : profile.proseCharsPerToken;
  let ascii = 0;
  let wide = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 128) ascii += 1;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // Surrogate pair: one wide character, skip the low surrogate.
      wide += 1;
      i += 1;
    } else wide += 1;
  }
  const estimate = Math.ceil(ascii / ratio) + wide;
  return Math.max(1, estimate);
}

/**
 * Create a heuristic token estimator for one model family.
 *
 * @param options - Model family and optional ratio overrides.
 * @returns A synchronous {@link TokenEstimator}.
 */
export function createHeuristicEstimator(options: HeuristicEstimatorOptions = {}): TokenEstimator {
  const family = options.model ?? "generic";
  const base = MODEL_PROFILES[family] ?? MODEL_PROFILES.generic;
  const profile: TokenProfile = {
    label: base.label,
    proseCharsPerToken: options.proseCharsPerToken ?? base.proseCharsPerToken,
    codeCharsPerToken: options.codeCharsPerToken ?? base.codeCharsPerToken,
    itemOverhead: options.itemOverhead ?? base.itemOverhead,
  };
  if (!(profile.proseCharsPerToken > 0) || !(profile.codeCharsPerToken > 0)) {
    throw new InvalidItemError("Token ratios must be positive numbers.");
  }
  return {
    name: options.name ?? `heuristic:${family}`,
    count(text: string): number {
      if (typeof text !== "string") throw new InvalidItemError("Text to count must be a string.");
      return heuristicCount(text, profile);
    },
  };
}

/** Extra structural tokens per item kind (labels, delimiters, role markers). */
const ITEM_LABEL_OVERHEAD: Readonly<Record<ContextItem["kind"], number>> = Object.freeze({
  message: 4,
  file: 8,
  "tool-result": 6,
  "plan-step": 3,
  image: 4,
});

/**
 * Fixed token cost per image, by detail hint.
 *
 * Images cost a fixed price in most APIs, not a price per byte. These values
 * follow the published OpenAI ballpark: 85 tokens for `low`, 765 for `high`,
 * and a middle value for `auto`.
 */
export const IMAGE_TOKEN_COST: Readonly<Record<ImageDetail, number>> = Object.freeze({
  low: 85,
  auto: 340,
  high: 765,
});

/**
 * Fixed link cost for a `data:` URL. The base64 payload can be hundreds of
 * kilobytes, but the provider charges for the image, not for the carrier
 * string, so counting it per character would be badly wrong.
 */
export const DATA_URL_LINK_TOKENS = 8;

/**
 * Estimate the token cost of one already-built item.
 *
 * The content is counted with the estimator, then a small fixed overhead is
 * added for the structural fields (`role`, `path`, `tool` and so on).
 *
 * @param estimator - Tokenizer to use.
 * @param item - Item with content and structural fields.
 * @returns Non-negative token estimate.
 */
export function estimateItemTokens(estimator: TokenEstimator, item: ContextItem): number {
  const overhead = ITEM_LABEL_OVERHEAD[item.kind] ?? 4;
  if (item.kind === "image") {
    const fixed = IMAGE_TOKEN_COST[item.detail ?? "auto"] ?? IMAGE_TOKEN_COST.auto;
    const caption = item.content ? estimator.count(item.content) : 0;
    const link = item.url.startsWith("data:") ? DATA_URL_LINK_TOKENS : estimator.count(item.url);
    return Math.max(1, fixed + caption + link + overhead);
  }
  let structural = 0;
  switch (item.kind) {
    case "message":
      structural = item.role.length + (item.name?.length ?? 0);
      break;
    case "file":
      structural = item.path.length + (item.symbol?.length ?? 0);
      break;
    case "tool-result":
      structural = item.tool.length;
      break;
    case "plan-step":
      structural = 6;
      break;
  }
  const content = estimator.count(item.content);
  const prefix = estimator.count(`${'x'.repeat(Math.min(structural, 200))}`);
  return Math.max(1, content + overhead + prefix);
}

/** Marker inserted where content was cut. */
export const TRUNCATION_MARKER = "\n… [truncated] …\n";

/** Result of {@link truncateContent}. */
export interface TruncateResult {
  /** Content after truncation, unchanged when it fits. */
  readonly content: string;
  /** Tokens before truncation. */
  readonly originalTokens: number;
  /** True when content was cut. */
  readonly truncated: boolean;
}

/**
 * Cut content down to a token limit, keeping the head and the tail.
 *
 * The middle is replaced with {@link TRUNCATION_MARKER}. The function uses a
 * binary search over the kept character count, so it stays cheap for large
 * tool outputs. When the limit is smaller than the marker, only the head is
 * kept and no marker is added.
 *
 * The search is binary because the token estimate is monotonic: more kept
 * characters never mean fewer tokens.
 *
 * @param content - Text to cut.
 * @param estimator - Token counter.
 * @param maxTokens - Maximum content tokens. `Infinity` disables the cut.
 */
export function truncateContent(
  content: string,
  estimator: TokenEstimator,
  maxTokens: number,
): TruncateResult {
  const originalTokens = estimator.count(content);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0 || originalTokens <= maxTokens) {
    return { content, originalTokens, truncated: false };
  }

  // Without room for the marker, the head alone is kept.
  const useMarker = estimator.count(TRUNCATION_MARKER) < maxTokens;
  const candidateFor = (keep: number): string => {
    if (!useMarker) return content.slice(0, keep);
    const head = Math.ceil(keep / 2);
    const tail = keep - head;
    return `${content.slice(0, head)}${TRUNCATION_MARKER}${content.slice(content.length - tail)}`;
  };

  let best = "";
  let low = 0;
  let high = content.length;
  while (low <= high) {
    const keep = Math.floor((low + high) / 2);
    const candidate = candidateFor(keep);
    if (estimator.count(candidate) <= maxTokens) {
      best = candidate;
      low = keep + 1;
    } else {
      high = keep - 1;
    }
  }
  return { content: best, originalTokens, truncated: true };
}

/** One calibration sample: a text and its measured token length. */
export interface CalibrationSample {
  /** Sample text. */
  readonly text: string;
  /** Measured token count from a reference tokenizer. */
  readonly tokens: number;
  /** Optional label for reporting. */
  readonly label?: string;
}

/** Error statistics from a calibration run. */
export interface CalibrationResult {
  /** Number of samples. */
  readonly samples: number;
  /** Mean signed error in percent. Positive means over-counting. */
  readonly meanErrorPct: number;
  /** Mean absolute error in percent. */
  readonly meanAbsoluteErrorPct: number;
  /** Worst under-count in percent (negative number, closest to zero is best). */
  readonly worstUnderCountPct: number;
  /** Worst over-count in percent. */
  readonly worstOverCountPct: number;
  /** Per-sample rows. */
  readonly rows: readonly {
    /** Sample label or index. */
    readonly label: string;
    readonly estimated: number;
    readonly measured: number;
    readonly errorPct: number;
  }[];
}

/**
 * Compare an estimator with measured token counts.
 *
 * @param estimator - Estimator under test.
 * @param samples - Texts with measured token counts.
 * @returns Aggregate and per-sample error statistics.
 */
export function calibrate(estimator: TokenEstimator, samples: readonly CalibrationSample[]): CalibrationResult {
  if (samples.length === 0) {
    return { samples: 0, meanErrorPct: 0, meanAbsoluteErrorPct: 0, worstUnderCountPct: 0, worstOverCountPct: 0, rows: [] };
  }
  const rows = samples.map((sample, index) => {
    const estimated = estimator.count(sample.text);
    const measured = Math.max(1, sample.tokens);
    const errorPct = ((estimated - measured) / measured) * 100;
    return { label: sample.label ?? `sample-${index + 1}`, estimated, measured, errorPct };
  });
  const meanErrorPct = rows.reduce((sum, row) => sum + row.errorPct, 0) / rows.length;
  const meanAbsoluteErrorPct = rows.reduce((sum, row) => sum + Math.abs(row.errorPct), 0) / rows.length;
  const errors = rows.map((row) => row.errorPct);
  return {
    samples: rows.length,
    meanErrorPct,
    meanAbsoluteErrorPct,
    worstUnderCountPct: Math.min(...errors),
    worstOverCountPct: Math.max(...errors),
    rows,
  };
}
