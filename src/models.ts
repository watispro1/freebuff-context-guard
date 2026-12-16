/**
 * Static model presets: context window, output limit and heuristic token
 * family for common models, plus budget shorthands such as `128k`.
 *
 * The table is static (no network) and approximate: providers change limits,
 * so treat it as a convenient default and pass `maxTokens` /
 * `maxOutputTokens` yourself when you need exact numbers.
 */
import type { ModelFamily } from "./types.js";
import { InvalidBudgetError } from "./errors.js";

/** Limits of one model. */
export interface ModelPreset {
  /** Total context window in tokens (input + output). */
  readonly contextWindow: number;
  /** Default output token limit; reserved for the response. */
  readonly maxOutputTokens: number;
  /** Heuristic token profile used for estimates. */
  readonly family: ModelFamily;
}

/** A preset together with the name it was found under. */
export interface ResolvedModelPreset extends ModelPreset {
  /** Canonical preset name, for example `claude-sonnet-4`. */
  readonly name: string;
}

const preset = (contextWindow: number, maxOutputTokens: number, family: ModelFamily): ModelPreset =>
  Object.freeze({ contextWindow, maxOutputTokens, family });

/**
 * Built-in model presets, keyed by a lowercase model name prefix. Lookups
 * with {@link resolveModelPreset} match the longest prefix, so dated or
 * suffixed ids (`gpt-4o-2024-08-06`, `claude-sonnet-4-20250514`) resolve too.
 */
export const MODEL_PRESETS: Readonly<Record<string, ModelPreset>> = Object.freeze({
  "gpt-4o": preset(128_000, 16_384, "gpt"),
  "gpt-4o-mini": preset(128_000, 16_384, "gpt"),
  "gpt-4.1": preset(1_047_576, 32_768, "gpt"),
  "gpt-4.1-mini": preset(1_047_576, 32_768, "gpt"),
  "gpt-4.1-nano": preset(1_047_576, 32_768, "gpt"),
  "gpt-5": preset(400_000, 128_000, "gpt"),
  "gpt-5-mini": preset(400_000, 128_000, "gpt"),
  "gpt-5-nano": preset(400_000, 128_000, "gpt"),
  "gpt-5-pro": preset(400_000, 128_000, "gpt"),
  "gpt-5.1": preset(400_000, 128_000, "gpt"),
  "gpt-5.2": preset(400_000, 128_000, "gpt"),
  o3: preset(200_000, 100_000, "gpt"),
  "o3-mini": preset(200_000, 100_000, "gpt"),
  "o4-mini": preset(200_000, 100_000, "gpt"),
  "claude-opus-4-6": preset(1_000_000, 128_000, "claude"),
  "claude-sonnet-4-6": preset(1_000_000, 64_000, "claude"),
  "claude-opus-4-5": preset(200_000, 64_000, "claude"),
  "claude-sonnet-4-5": preset(200_000, 64_000, "claude"),
  "claude-haiku-4-5": preset(200_000, 64_000, "claude"),
  "claude-opus-4-1": preset(200_000, 32_000, "claude"),
  "claude-opus-4": preset(200_000, 32_000, "claude"),
  "claude-sonnet-4": preset(200_000, 64_000, "claude"),
  "claude-haiku-4": preset(200_000, 64_000, "claude"),
  "claude-3-7-sonnet": preset(200_000, 64_000, "claude"),
  "claude-3-5-sonnet": preset(200_000, 8_192, "claude"),
  "claude-3-5-haiku": preset(200_000, 8_192, "claude"),
  "gemini-3-pro": preset(1_048_576, 65_536, "gemini"),
  "gemini-3-flash": preset(1_048_576, 65_536, "gemini"),
  "gemini-2.5-pro": preset(1_048_576, 65_536, "gemini"),
  "gemini-2.5-flash": preset(1_048_576, 65_536, "gemini"),
  "gemini-2.5-flash-lite": preset(1_048_576, 65_536, "gemini"),
  "gemini-2.0-flash": preset(1_048_576, 8_192, "gemini"),
  "gemini-1.5-pro": preset(2_097_152, 8_192, "gemini"),
  "deepseek-chat": preset(128_000, 8_192, "deepseek"),
  "deepseek-reasoner": preset(128_000, 32_768, "deepseek"),
  "deepseek-v3": preset(128_000, 8_192, "deepseek"),
  "deepseek-r1": preset(128_000, 64_000, "deepseek"),
  "llama-4-scout": preset(10_000_000, 16_384, "llama"),
  "llama-4-maverick": preset(1_048_576, 16_384, "llama"),
  "llama-3.1": preset(131_072, 4_096, "llama"),
  "llama-3.3": preset(131_072, 4_096, "llama"),
  "mistral-large": preset(131_072, 4_096, "mistral"),
  "mistral-medium": preset(131_072, 8_192, "mistral"),
  codestral: preset(256_000, 4_096, "mistral"),
  devstral: preset(131_072, 8_192, "mistral"),
  "qwen3-coder": preset(262_144, 65_536, "qwen"),
  qwen3: preset(131_072, 32_768, "qwen"),
  "qwen2.5-coder": preset(32_768, 8_192, "qwen"),
});

/** Budget shorthands accepted by {@link parseTokenCount} and the CLI. */
export const BUDGET_PRESETS: Readonly<Record<string, number>> = Object.freeze({
  "4k": 4_096,
  "8k": 8_192,
  "16k": 16_384,
  "32k": 32_768,
  "64k": 65_536,
  "128k": 128_000,
  "200k": 200_000,
  "1m": 1_000_000,
});

/**
 * Find the preset for a model id: exact match first, then the longest known
 * prefix. Case-insensitive; a provider prefix such as `openai/` or
 * `anthropic/` is ignored, and dots and dashes in Claude version numbers are
 * treated alike (`claude-sonnet-4.5` → `claude-sonnet-4-5`).
 *
 * @param model - Model id, for example `gpt-4o-2024-08-06`.
 * @param customPresets - Optional caller-supplied presets merged on top of {@link MODEL_PRESETS}.
 * @returns The preset, or `undefined` when no entry matches.
 */
export function resolveModelPreset(
  model: string,
  customPresets?: Readonly<Record<string, ModelPreset>>,
): ResolvedModelPreset | undefined {
  if (typeof model !== "string") return undefined;
  let id = model.trim().toLowerCase();
  const slash = id.lastIndexOf("/");
  if (slash !== -1) id = id.slice(slash + 1);
  if (id.length === 0) return undefined;
  const table: Readonly<Record<string, ModelPreset>> = customPresets ? { ...MODEL_PRESETS, ...customPresets } : MODEL_PRESETS;
  const candidates = [id, id.replace(/(claude-[a-z]+-\d)\.(\d)/, "$1-$2")];
  let best: string | undefined;
  for (const candidate of candidates) {
    for (const rawName of Object.keys(table)) {
      const name = rawName.toLowerCase();
      const matches = candidate === name || candidate.startsWith(`${name}-`) || candidate.startsWith(`${name}:`) || candidate.startsWith(`${name}@`);
      if (matches && (best === undefined || name.length > best.length)) best = rawName;
    }
  }
  if (best === undefined) return undefined;
  return { name: best, ...table[best]! };
}

/**
 * Parse a token count: a plain integer (`4096`, `200_000`, `200,000`), a
 * suffixed value (`128k`, `1.5m`, case-insensitive) or a budget preset name.
 *
 * @throws {@link InvalidBudgetError} when the value is not a positive count.
 */
export function parseTokenCount(value: string | number): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) throw new InvalidBudgetError(`Invalid token count ${String(value)}.`);
    return Math.floor(value);
  }
  const text = String(value).trim().toLowerCase().replace(/[_,]/g, "");
  const named = BUDGET_PRESETS[text];
  if (named !== undefined) return named;
  const match = /^(\d+(?:\.\d+)?)([km]?)$/.exec(text);
  if (!match) throw new InvalidBudgetError(`Invalid token count "${String(value)}"; use a number such as 8000, 128k or 1m.`);
  const scale = match[2] === "k" ? 1_000 : match[2] === "m" ? 1_000_000 : 1;
  const count = Math.floor(Number(match[1]) * scale);
  if (!(count > 0)) throw new InvalidBudgetError(`Invalid token count "${String(value)}".`);
  return count;
}
