/**
 * Token estimation.
 *
 * The built-in estimators are heuristics. They need no dependency and no
 * model. In exchange they are approximate, so they lean towards over-counting.
 *
 * - The default `lexical` algorithm splits text into runs (words, camelCase
 *   parts, digit groups, punctuation, whitespace, scripts, CJK, emoji) and
 *   charges each run roughly what a byte-pair tokenizer would. It is monotonic
 *   by construction: inserting any character never lowers the count.
 * - The older `char-ratio` algorithm divides the character count by a prose or
 *   code ratio. It is kept for callers who tuned those ratios.
 *
 * For exact counts, wrap a real tokenizer with
 * {@link createTokenizerEstimator}, or pass any {@link TokenEstimator} as
 * `tokenizer` to the guard.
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
  /**
   * Multiplier applied to the `lexical` estimate. `1` is tuned against the
   * OpenAI `o200k_base` vocabulary; larger values model tokenizers that need
   * more tokens for the same text. Default `1.15`.
   */
  readonly lexicalScale?: number;
}

/** Built-in profiles. Lower characters-per-token means more tokens, so these
 * values intentionally sit below measured averages: the estimate is
 * conservative instead of optimistic. */
export const MODEL_PROFILES: Readonly<Record<ModelFamily, TokenProfile>> = Object.freeze({
  gpt: { label: "OpenAI GPT family", proseCharsPerToken: 4.5, codeCharsPerToken: 3.6, itemOverhead: 4, lexicalScale: 1 },
  claude: { label: "Anthropic Claude family", proseCharsPerToken: 4.2, codeCharsPerToken: 3.4, itemOverhead: 4, lexicalScale: 1.2 },
  deepseek: { label: "DeepSeek family", proseCharsPerToken: 4.3, codeCharsPerToken: 3.45, itemOverhead: 4, lexicalScale: 1.1 },
  llama: { label: "Meta Llama family", proseCharsPerToken: 4.0, codeCharsPerToken: 3.2, itemOverhead: 4, lexicalScale: 1.1 },
  gemini: { label: "Google Gemini family", proseCharsPerToken: 4.1, codeCharsPerToken: 3.4, itemOverhead: 4, lexicalScale: 1.1 },
  mistral: { label: "Mistral family", proseCharsPerToken: 4.3, codeCharsPerToken: 3.5, itemOverhead: 4, lexicalScale: 1.15 },
  qwen: { label: "Alibaba Qwen family", proseCharsPerToken: 4.2, codeCharsPerToken: 3.4, itemOverhead: 4, lexicalScale: 1.1 },
  generic: { label: "Generic / mixed", proseCharsPerToken: 4.4, codeCharsPerToken: 3.5, itemOverhead: 4, lexicalScale: 1.2 },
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
  /**
   * Counting algorithm. Default `lexical`, unless `proseCharsPerToken` or
   * `codeCharsPerToken` is given, in which case `char-ratio` is used so that
   * tuned ratios keep their meaning.
   */
  algorithm?: "lexical" | "char-ratio";
  /** Override the `lexical` multiplier of the profile. */
  lexicalScale?: number;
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
    else if (code >= 0xd800 && code <= 0xdbff && isLowSurrogate(text.charCodeAt(i + 1))) {
      // Surrogate pair: one wide character, skip the low surrogate. A lone
      // high surrogate is counted on its own and never swallows the next
      // character.
      wide += 1;
      i += 1;
    } else wide += 1;
  }
  const estimate = Math.ceil(ascii / ratio) + wide;
  return Math.max(1, estimate);
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Tuning constants of the `lexical` algorithm, fitted with `npm run calibrate`. */
export const LEXICAL_TUNING = Object.freeze({
  /** Letters per token inside one word or camelCase part. */
  lettersPerToken: 9,
  /** Weight of an accented Latin letter compared with an ASCII letter. */
  accentedLetterWeight: 3,
  /** Digits per token (byte-pair vocabularies group 1 to 3 digits). */
  digitsPerToken: 2,
  /** Punctuation characters per token inside one punctuation run. */
  punctuationPerToken: 4,
  /** Extra spaces per token inside one whitespace run (indentation). */
  spacesPerToken: 8,
  /** Cost of a whitespace run that contains a line break. */
  lineBreakCost: 1,
  /** Letters per token for alphabetic scripts other than Latin (Cyrillic, Greek, Arabic, Hebrew, Indic, Thai). */
  scriptLettersPerToken: 2,
  /** Tokens per CJK ideograph, kana or Hangul syllable. */
  cjkTokensPerChar: 1,
  /** Tokens per emoji or other astral-plane symbol. */
  emojiTokens: 2,
});

type LexClass = "letter" | "accented" | "digit" | "space" | "newline" | "punct" | "script" | "cjk" | "emoji" | "other";

function lexClass(cp: number): LexClass {
  if (cp < 128) {
    if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)) return "letter";
    if (cp >= 48 && cp <= 57) return "digit";
    if (cp === 32 || cp === 9) return "space";
    if (cp === 10 || cp === 13) return "newline";
    return "punct";
  }
  if (cp >= 0xc0 && cp <= 0x24f && cp !== 0xd7 && cp !== 0xf7) return "accented";
  if (
    (cp >= 0x370 && cp <= 0x52f) // Greek, Cyrillic
    || (cp >= 0x530 && cp <= 0x6ff) // Armenian, Hebrew, Arabic
    || (cp >= 0x900 && cp <= 0xe7f) // Indic scripts, Thai
    || (cp >= 0x10a0 && cp <= 0x10ff) // Georgian
  ) return "script";
  if (
    (cp >= 0x3000 && cp <= 0x30ff) // CJK punctuation, kana
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0xac00 && cp <= 0xd7af) // Hangul
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xff00 && cp <= 0xffef) // full-width forms
    || (cp >= 0x20000 && cp <= 0x3ffff)
  ) return "cjk";
  if (cp > 0xffff) return "emoji";
  return "other";
}

/**
 * Count tokens with the `lexical` algorithm, before the family multiplier.
 *
 * Every run of one character class is charged on its own: a word costs
 * `ceil(letters / 9)` per camelCase part, a digit run `ceil(digits / 2)`, a
 * punctuation run `ceil(chars / 4)`, a whitespace run `1` per line break run
 * plus `ceil((spaces - 1) / 8)`, CJK and other symbols a fixed price per
 * character. Single spaces are free because byte-pair vocabularies glue them
 * to the next word.
 *
 * Every run cost is non-decreasing in its length and sub-additive, so
 * inserting a character anywhere never lowers the total. Lone surrogates are
 * counted as one token each.
 *
 * @param text - Text to measure.
 * @param scale - Multiplier applied before rounding up. Default `1`.
 */
export function lexicalCount(text: string, scale = 1): number {
  if (text.length === 0) return 0;
  const t = LEXICAL_TUNING;
  let total = 0;
  let run: "word" | "digit" | "punct" | "script" | "ws" | undefined;
  let length = 0;
  let spaces = 0;
  let breaks = 0;
  let prevLower = false;

  const flush = (): void => {
    switch (run) {
      case "word":
        total += Math.ceil(length / t.lettersPerToken);
        break;
      case "digit":
        total += Math.ceil(length / t.digitsPerToken);
        break;
      case "punct":
        total += Math.ceil(length / t.punctuationPerToken);
        break;
      case "script":
        total += Math.ceil(length / t.scriptLettersPerToken);
        break;
      case "ws":
        total += (breaks > 0 ? t.lineBreakCost : 0) + Math.ceil(Math.max(0, spaces - 1) / t.spacesPerToken);
        break;
      default:
        break;
    }
    run = undefined;
    length = 0;
    spaces = 0;
    breaks = 0;
  };

  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && isLowSurrogate(text.charCodeAt(i + 1))) {
      cp = (cp - 0xd800) * 0x400 + (text.charCodeAt(i + 1) - 0xdc00) + 0x10000;
      i += 1;
    }
    const kind = lexClass(cp);
    switch (kind) {
      case "letter":
      case "accented": {
        const upper = cp >= 65 && cp <= 90;
        if (run === "word" && prevLower && upper) {
          // camelCase boundary: a new sub-word starts here.
          total += Math.ceil(length / t.lettersPerToken);
          length = 0;
        } else if (run !== "word") {
          flush();
          run = "word";
        }
        length += kind === "accented" ? t.accentedLetterWeight : 1;
        prevLower = !upper;
        continue;
      }
      case "digit":
      case "punct":
      case "script": {
        const next = kind;
        if (run !== next) {
          flush();
          run = next;
        }
        length += 1;
        break;
      }
      case "space":
      case "newline":
        if (run !== "ws") {
          flush();
          run = "ws";
        }
        if (kind === "newline") breaks += 1;
        else spaces += 1;
        break;
      case "cjk":
        flush();
        total += t.cjkTokensPerChar;
        break;
      case "emoji":
        flush();
        total += t.emojiTokens;
        break;
      default:
        flush();
        total += 1;
        break;
    }
    prevLower = false;
  }
  flush();
  return Math.max(1, Math.ceil(total * scale));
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
  const tunedRatios = options.proseCharsPerToken !== undefined || options.codeCharsPerToken !== undefined;
  const algorithm = options.algorithm ?? (tunedRatios ? "char-ratio" : "lexical");
  if (algorithm !== "lexical" && algorithm !== "char-ratio") {
    throw new InvalidItemError(`Unknown token algorithm "${String(algorithm)}". Use lexical or char-ratio.`);
  }
  const scale = options.lexicalScale ?? base.lexicalScale ?? 1.15;
  if (!(scale > 0) || !Number.isFinite(scale)) {
    throw new InvalidItemError("lexicalScale must be a positive finite number.");
  }
  return {
    name: options.name ?? (algorithm === "lexical" ? `heuristic:${family}` : `heuristic:${family}:char-ratio`),
    count(text: string): number {
      if (typeof text !== "string") throw new InvalidItemError("Text to count must be a string.");
      return algorithm === "lexical" ? lexicalCount(text, scale) : heuristicCount(text, profile);
    },
  };
}

/** Options for {@link createTokenizerEstimator}. */
export interface TokenizerEstimatorOptions {
  /** Estimator name reported in exports, for example `tiktoken:o200k`. */
  name: string;
  /** Return the token count of a text. Provide `count` or `encode`. */
  count?: (text: string) => number;
  /** Return the tokens of a text; only the length is used. */
  encode?: (text: string) => ArrayLike<unknown>;
  /**
   * Cache this many distinct texts (least recently used first out).
   * Default `512`; `0` disables the cache.
   */
  cacheSize?: number;
  /**
   * Estimator used when the tokenizer throws or returns a value that is not a
   * non-negative finite number. Default: the `generic` heuristic.
   */
  fallback?: TokenEstimator;
  /** Called once per failure with the error, for logging. */
  onError?: (error: unknown, text: string) => void;
}

/** Estimator returned by {@link createTokenizerEstimator}, with cache counters. */
export interface TokenizerEstimator extends TokenEstimator {
  /** Cache and fallback counters, for diagnostics. */
  stats(): {
    /** Counts served from the cache. */
    readonly hits: number;
    /** Counts computed by the tokenizer. */
    readonly misses: number;
    /** Counts computed by the fallback estimator after a tokenizer failure. */
    readonly fallbacks: number;
    /** Texts currently cached. */
    readonly cached: number;
  };
  /** Forget every cached count. */
  clearCache(): void;
}

/**
 * Wrap an exact tokenizer (tiktoken, `gpt-tokenizer`, a provider's counter)
 * as a {@link TokenEstimator}.
 *
 * The wrapper caches counts, so a guard that recounts after `setTokenizer()`
 * or a restore does not tokenize the same text twice, and it never throws on
 * a tokenizer failure: it falls back to a heuristic and reports through
 * `onError`.
 *
 * ```ts
 * import { encode } from "gpt-tokenizer";
 * const tokenizer = createTokenizerEstimator({ name: "o200k", encode });
 * const guard = new ContextGuard({ maxTokens: 8000, tokenizer });
 * ```
 *
 * @param options - The tokenizer function and cache options.
 * @throws {@link InvalidItemError} when neither `count` nor `encode` is given.
 */
export function createTokenizerEstimator(options: TokenizerEstimatorOptions): TokenizerEstimator {
  if (!options || typeof options !== "object") throw new InvalidItemError("Tokenizer options must be an object.");
  const { count, encode } = options;
  if (typeof count !== "function" && typeof encode !== "function") {
    throw new InvalidItemError("createTokenizerEstimator needs a count(text) or encode(text) function.");
  }
  if (typeof options.name !== "string" || options.name.trim().length === 0) {
    throw new InvalidItemError("createTokenizerEstimator needs a non-empty name.");
  }
  const cacheSize = options.cacheSize ?? 512;
  if (!Number.isInteger(cacheSize) || cacheSize < 0) {
    throw new InvalidItemError("cacheSize must be a non-negative integer.");
  }
  const fallback = options.fallback ?? createHeuristicEstimator({ model: "generic" });
  const cache = new Map<string, number>();
  let hits = 0;
  let misses = 0;
  let fallbacks = 0;

  const measure = (text: string): number => {
    try {
      const value = typeof count === "function" ? count(text) : (encode as (t: string) => ArrayLike<unknown>)(text).length;
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.ceil(value);
      throw new InvalidItemError(`Tokenizer returned ${String(value)}.`);
    } catch (error) {
      fallbacks += 1;
      options.onError?.(error, text);
      return fallback.count(text);
    }
  };

  return {
    name: options.name,
    count(text: string): number {
      if (typeof text !== "string") throw new InvalidItemError("Text to count must be a string.");
      if (text.length === 0) return 0;
      if (cacheSize === 0) {
        misses += 1;
        return measure(text);
      }
      const cached = cache.get(text);
      if (cached !== undefined) {
        hits += 1;
        cache.delete(text);
        cache.set(text, cached);
        return cached;
      }
      misses += 1;
      const value = measure(text);
      cache.set(text, value);
      if (cache.size > cacheSize) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      return value;
    },
    stats() {
      return { hits, misses, fallbacks, cached: cache.size };
    },
    clearCache() {
      cache.clear();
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
    const link = estimator.count(item.url);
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

/** Where {@link truncateContent} keeps text when cutting to a token limit. */
export type TruncateMode = "head-tail" | "head" | "tail";

/** Options for {@link truncateContent}. */
export interface TruncateOptions {
  /** Which part of the content to keep. Default `"head-tail"`. */
  mode?: TruncateMode;
  /** Snap cut points to newline boundaries when a line break is nearby. Default `false`. */
  snapToLine?: boolean;
  /** Custom marker inserted at the cut point. Default {@link TRUNCATION_MARKER}. */
  marker?: string;
}

/** Result of {@link truncateContent}. */
export interface TruncateResult {
  /** Content after truncation, unchanged when it fits. */
  readonly content: string;
  /** Tokens before truncation. */
  readonly originalTokens: number;
  /** True when content was cut. */
  readonly truncated: boolean;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Slice `[0, end)` without splitting a UTF-16 surrogate pair. */
function safeHead(text: string, end: number, snapToLine: boolean): string {
  let limit = Math.max(0, Math.min(end, text.length));
  if (limit > 0 && limit < text.length && isHighSurrogate(text.charCodeAt(limit - 1)) && isLowSurrogate(text.charCodeAt(limit))) {
    limit -= 1;
  }
  if (snapToLine && limit > 0 && limit < text.length) {
    const nl = text.lastIndexOf("\n", limit - 1);
    if (nl >= Math.floor(limit / 2)) limit = nl;
  }
  return text.slice(0, limit);
}

/** Slice `[text.length - count, text.length)` without splitting a UTF-16 surrogate pair. */
function safeTail(text: string, count: number, snapToLine: boolean): string {
  let start = Math.max(0, Math.min(text.length - count, text.length));
  if (start > 0 && start < text.length && isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  if (snapToLine && start > 0 && start < text.length) {
    const nl = text.indexOf("\n", start);
    if (nl !== -1 && nl <= start + Math.floor(count / 2)) start = nl + 1;
  }
  return text.slice(start);
}

/**
 * Cut content down to a token limit, keeping the head and tail (default),
 * head only, or tail only.
 *
 * Cuts never split UTF-16 surrogate pairs (emoji and astral characters). The
 * function uses a binary search over the kept character count, so it stays
 * cheap for large tool outputs. When the limit is smaller than the marker,
 * no marker is added.
 *
 * @param content - Text to cut.
 * @param estimator - Token counter.
 * @param maxTokens - Maximum content tokens. `Infinity` disables the cut.
 * @param options - Optional truncation mode, line-boundary snapping, and marker.
 */
export function truncateContent(
  content: string,
  estimator: TokenEstimator,
  maxTokens: number,
  options: TruncateOptions = {},
): TruncateResult {
  const originalTokens = estimator.count(content);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0 || originalTokens <= maxTokens) {
    return { content, originalTokens, truncated: false };
  }

  const mode = options.mode ?? "head-tail";
  if (mode !== "head-tail" && mode !== "head" && mode !== "tail") {
    throw new InvalidItemError(`Unknown truncate mode "${String(mode)}". Use head-tail, head or tail.`);
  }
  const snap = options.snapToLine === true;
  const marker = options.marker ?? TRUNCATION_MARKER;

  // Without room for the marker, omit it.
  const useMarker = marker.length > 0 && estimator.count(marker) < maxTokens;
  const candidateFor = (keep: number): string => {
    if (mode === "head") {
      const head = safeHead(content, keep, snap);
      return useMarker ? `${head}${marker}` : head;
    }
    if (mode === "tail") {
      const tail = safeTail(content, keep, snap);
      return useMarker ? `${marker}${tail}` : tail;
    }
    if (!useMarker) return safeHead(content, keep, snap);
    const headLen = Math.ceil(keep / 2);
    const tailLen = keep - headLen;
    return `${safeHead(content, headLen, snap)}${marker}${safeTail(content, tailLen, snap)}`;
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
    /** Tokens the estimator counted. */
    readonly estimated: number;
    /** Tokens the reference tokenizer counted. */
    readonly measured: number;
    /** `(estimated - measured) / measured`, in percent. */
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
