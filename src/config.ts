/**
 * CLI configuration file support.
 *
 * `fcg` reads an optional JSON file named `.fcgrc`, `.fcgrc.json` or
 * `fcg.config.json`, searched from the current directory upwards. The file may
 * contain `//` and `/* *\/` comments. Command line flags win over the file.
 *
 * This module has no Node imports, so it can be used from Deno and the
 * browser. File discovery and reading live in the CLI.
 *
 * ```json
 * {
 *   "tokens": 4000,
 *   "strategy": "composite",
 *   "model": "gpt",
 *   "goal": "fix the auth test",
 *   "pin": ["src/auth.ts"],
 *   "pinSymbols": ["parseToken"],
 *   "out": "json"
 * }
 * ```
 */
import type { ItemKind, ModelFamily } from "./types.js";
import type { IngestFormat } from "./ingest.js";
import { CliConfigError } from "./errors.js";
import { MODEL_FAMILIES } from "./tokens.js";

/** File names searched by the CLI, in order. */
export const CONFIG_FILE_NAMES: readonly string[] = Object.freeze([
  ".fcgrc",
  ".fcgrc.json",
  "fcg.config.json",
]);

/** Parsed configuration file. */
export interface GuardConfig {
  /** Token budget. */
  tokens?: number;
  /** Item limit. */
  maxItems?: number;
  /** Strategy name. */
  strategy?: string;
  /** Model family for token estimation. */
  model?: ModelFamily;
  /** Goal string for semantic scoring. */
  goal?: string;
  /** Input format. */
  format?: IngestFormat;
  /** Output format. */
  out?: "json" | "text";
  /** Indent JSON output. */
  pretty?: boolean;
  /** Print a token accounting summary to stderr. */
  explain?: boolean;
  /** Paths to pin. */
  pins: string[];
  /** Symbols to pin. */
  pinSymbols: string[];
  /** Terms to pin. */
  terms: string[];
  /** Priority applied to pinned items. */
  pinPriority?: number;
  /** Content token limit for file excerpts and tool results. */
  maxItemTokens?: number;
  /** Number of dropped items kept for recall. */
  offload?: number;
  /** Keep only the newest excerpt per file path. */
  replaceFiles?: boolean;
  /** Merge exact and near duplicates. */
  dedupe?: boolean;
  /** Never evict system messages. */
  protectSystem?: boolean;
  /** Per-kind token sub-budgets. */
  kindBudgets?: Partial<Record<ItemKind, number>>;
  /** Exit with code 3 when protected items exceed the budget. */
  strict?: boolean;
}

/** Item kinds accepted as `kindBudgets` keys. */
const CONFIG_KINDS: readonly ItemKind[] = ["message", "file", "tool-result", "plan-step", "image"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Remove `//` and `/* *\/` comments from JSON text.
 *
 * The scanner respects string literals, so `http://` inside a value survives.
 */
export function stripJsonComments(text: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i] ?? "";
    const next = text[i + 1] ?? "";
    if (inString) {
      output += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      output += character;
      continue;
    }
    if (character === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      output += "\n";
      continue;
    }
    if (character === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    output += character;
  }
  return output;
}

function readStringArray(value: unknown, key: string, source: string): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.length > 0)) {
    return [...value] as string[];
  }
  throw new CliConfigError(`"${key}" must be a string or an array of strings.`, source);
}

function readPositiveInteger(value: unknown, key: string, source: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new CliConfigError(`"${key}" must be a positive integer.`, source);
  }
  return value;
}

function readNonNegativeInteger(value: unknown, key: string, source: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new CliConfigError(`"${key}" must be a non-negative integer.`, source);
  }
  return value;
}

function readInteger(value: unknown, key: string, source: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new CliConfigError(`"${key}" must be an integer.`, source);
  }
  return value;
}

function readBoolean(value: unknown, key: string, source: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new CliConfigError(`"${key}" must be true or false.`, source);
  }
  return value;
}

function readString(value: unknown, key: string, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new CliConfigError(`"${key}" must be a string.`, source);
  return value;
}

const KNOWN_KEYS: ReadonlySet<string> = new Set([
  "$schema",
  "tokens", "maxTokens", "max-tokens", "budget",
  "maxItems", "max-items",
  "strategy",
  "model",
  "goal",
  "format",
  "out", "output",
  "pretty",
  "explain",
  "pin", "pins", "paths",
  "pinSymbols", "pin-symbols", "symbols",
  "terms", "term",
  "pinPriority", "pin-priority",
  "maxItemTokens", "max-item-tokens",
  "offload",
  "replaceFiles", "replace-files",
  "dedupe",
  "protectSystem", "protect-system",
  "kindBudgets", "kind-budgets",
  "strict",
]);

/**
 * Parse and validate a configuration file.
 *
 * Key aliases: `maxTokens`/`max-tokens`/`budget` for `tokens`;
 * `max-items` for `maxItems`; `pin`/`pins`/`paths` for paths;
 * `pin-symbols`/`symbols` for symbols; `pin-priority` for `pinPriority`;
 * `output` for `out`.
 *
 * @param text - File content. JSON with optional comments.
 * @param source - File name, used in error messages.
 * @throws {@link CliConfigError} for invalid JSON, unknown keys or bad values.
 */
export function parseConfig(text: string, source = ".fcgrc"): GuardConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(text));
  } catch (error) {
    throw new CliConfigError(
      `Invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
      source,
    );
  }
  if (!isRecord(parsed)) throw new CliConfigError("Config must be a JSON object.", source);
  const unknown = Object.keys(parsed).filter((key) => !KNOWN_KEYS.has(key));
  if (unknown.length > 0) {
    throw new CliConfigError(
      `Unknown key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Allowed: ${[...KNOWN_KEYS].join(", ")}.`,
      source,
    );
  }

  const tokens = readPositiveInteger(parsed.tokens ?? parsed.maxTokens ?? parsed["max-tokens"] ?? parsed.budget, "tokens", source);
  const maxItems = readPositiveInteger(parsed.maxItems ?? parsed["max-items"], "maxItems", source);
  const strategy = readString(parsed.strategy, "strategy", source);
  const goal = readString(parsed.goal, "goal", source);
  const pretty = readBoolean(parsed.pretty, "pretty", source);
  const explain = readBoolean(parsed.explain, "explain", source);
  const pinPriority = readInteger(parsed.pinPriority ?? parsed["pin-priority"], "pinPriority", source);
  const maxItemTokens = readPositiveInteger(
    parsed.maxItemTokens ?? parsed["max-item-tokens"],
    "maxItemTokens",
    source,
  );
  const offload = readNonNegativeInteger(parsed.offload, "offload", source);
  const replaceFiles = readBoolean(parsed.replaceFiles ?? parsed["replace-files"], "replaceFiles", source);
  const dedupe = readBoolean(parsed.dedupe, "dedupe", source);
  const protectSystem = readBoolean(parsed.protectSystem ?? parsed["protect-system"], "protectSystem", source);
  const strict = readBoolean(parsed.strict, "strict", source);
  let kindBudgets: Partial<Record<ItemKind, number>> | undefined;
  const kindValue = parsed.kindBudgets ?? parsed["kind-budgets"];
  if (kindValue !== undefined) {
    if (!isRecord(kindValue)) throw new CliConfigError(`"kindBudgets" must be an object of kind: tokens.`, source);
    kindBudgets = {};
    for (const [kind, value] of Object.entries(kindValue)) {
      if (!CONFIG_KINDS.includes(kind as ItemKind)) {
        throw new CliConfigError(`"kindBudgets" has an unknown kind "${kind}". Use ${CONFIG_KINDS.join(", ")}.`, source);
      }
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new CliConfigError(`"kindBudgets.${kind}" must be a non-negative integer.`, source);
      }
      kindBudgets[kind as ItemKind] = value;
    }
  }

  let model: ModelFamily | undefined;
  const modelValue = readString(parsed.model, "model", source);
  if (modelValue !== undefined) {
    if (!MODEL_FAMILIES.includes(modelValue as ModelFamily)) {
      throw new CliConfigError(`"model" must be one of ${MODEL_FAMILIES.join(", ")}.`, source);
    }
    model = modelValue as ModelFamily;
  }

  let format: IngestFormat | undefined;
  const formatValue = readString(parsed.format, "format", source);
  if (formatValue !== undefined) {
    if (formatValue !== "auto" && formatValue !== "json" && formatValue !== "jsonl" && formatValue !== "device") {
      throw new CliConfigError(`"format" must be auto, json, jsonl or device.`, source);
    }
    format = formatValue;
  }

  let out: "json" | "text" | undefined;
  const outValue = readString(parsed.out ?? parsed.output, "out", source);
  if (outValue !== undefined) {
    if (outValue !== "json" && outValue !== "text") {
      throw new CliConfigError(`"out" must be json or text.`, source);
    }
    out = outValue;
  }

  return {
    ...(tokens !== undefined ? { tokens } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(out !== undefined ? { out } : {}),
    ...(pretty !== undefined ? { pretty } : {}),
    ...(explain !== undefined ? { explain } : {}),
    ...(pinPriority !== undefined ? { pinPriority } : {}),
    ...(maxItemTokens !== undefined ? { maxItemTokens } : {}),
    ...(offload !== undefined ? { offload } : {}),
    ...(replaceFiles !== undefined ? { replaceFiles } : {}),
    ...(dedupe !== undefined ? { dedupe } : {}),
    ...(protectSystem !== undefined ? { protectSystem } : {}),
    ...(kindBudgets !== undefined ? { kindBudgets } : {}),
    ...(strict !== undefined ? { strict } : {}),
    pins: readStringArray(parsed.pin ?? parsed.pins ?? parsed.paths, "pin", source),
    pinSymbols: readStringArray(parsed.pinSymbols ?? parsed["pin-symbols"] ?? parsed.symbols, "pinSymbols", source),
    terms: readStringArray(parsed.terms ?? parsed.term, "terms", source),
  };
}
