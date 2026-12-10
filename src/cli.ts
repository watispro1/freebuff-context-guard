/**
 * `fcg` command line interface.
 *
 * Reads a conversation log or agent trace (JSON or JSONL), applies a strategy
 * and a token budget, and prints the trimmed context as JSON or as a plain
 * prompt-ready text block.
 *
 * Options can come from flags, from a `.fcgrc` / `.fcgrc.json` /
 * `fcg.config.json` file, or both. Flags win over the file.
 */
import { constants } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ContextGuardOptions, ModelFamily } from "./types.js";
import { CliConfigError, CliUsageError, ContextGuardError } from "./errors.js";
import { ContextGuard } from "./buffer.js";
import { MODEL_FAMILIES } from "./tokens.js";
import { detectFormat, parseTranscriptDetailed, type IngestFormat } from "./ingest.js";
import { parseDeviceStream } from "./device.js";
import { normalizePath } from "./scoring/utils.js";
import { formatPromptText } from "./format.js";
import { CONFIG_FILE_NAMES, parseConfig, type GuardConfig } from "./config.js";

/** CLI version, matched to `package.json`. */
export const CLI_VERSION = "0.4.0";

/** Parsed command line options. */
export interface CliOptions {
  /** Input file, `undefined` means stdin and `-` means stdin. */
  input?: string;
  /** Input format. */
  format: IngestFormat;
  /** Strategy name. */
  strategy?: string;
  /** Token budget. */
  tokens?: number;
  /** Item limit. */
  maxItems?: number;
  /** File paths to pin. */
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
  replaceFiles: boolean;
  /** Goal string for the semantic strategy. */
  goal?: string;
  /** Model family. */
  model?: ModelFamily;
  /** Output format. */
  out: "json" | "text";
  /** Save guard state to this file. */
  save?: string;
  /** Load guard state from this file. */
  load?: string;
  /** Explicit config file. */
  config?: string;
  /** Skip config file discovery. */
  noConfig: boolean;
  /** Print a token accounting summary to stderr. */
  explain: boolean;
  /** Indent JSON output. */
  pretty: boolean;
  /** Print help. */
  help: boolean;
  /** Print version. */
  version: boolean;
}

const HELP = `fcg ${CLI_VERSION} - budget-bounded context for AI coding agents

Usage
  fcg [options] [file]
  cat trace.jsonl | fcg --strategy composite --tokens 4000 --out text
  fcg --config .fcgrc trace.json

Input
  JSON array, or an object with "items", "messages", "events" or "trace".
  JSONL: one entry per line. Blank lines and // comments are skipped.
  Entries may be { role, content }, { type: "tool_result", tool, content },
  { type: "file", path, content }, { type: "image", url, caption },
  { type: "plan", content } or normalized items with "kind". Meta/start/end
  lines are skipped. OpenAI tool_calls and Anthropic tool_use/tool_result
  content blocks are flattened to text.
  Use - as the file name to read stdin explicitly.
  A device stream (-f device) is JSON or JSONL of { text, at, source, intent }.
  Use it for short events from a phone, a watch or a brain-computer interface.

Options
  -i, --input <file>       Read the transcript from a file (default: stdin)
  -f, --format <fmt>       json | jsonl | auto | device  (default: auto)
  -s, --strategy <name>    recency-role | importance | semantic | composite
      --tokens <n>         Token budget               (default: 4000)
      --max-items <n>      Maximum exported items     (default: unlimited)
      --max-item-tokens <n>  Cut file and tool content to n tokens
      --offload <n>        Keep the last n dropped items for recall
      --replace-files      Keep only the newest excerpt per file path
      --pin <path>         Pin items that match a path (repeatable)
      --pin-symbol <name>  Pin items that match a symbol (repeatable)
      --term <word>        Pin items that match a term (repeatable)
      --pin-priority <n>   Priority to set on pinned items
      --goal <text>        Goal string for semantic scoring
      --model <family>     gpt | claude | deepseek | llama | gemini |
                           mistral | qwen | generic
  -o, --out <fmt>          json | text                (default: text)
      --json               Same as --out json
      --pretty             Indent JSON output
      --explain            Print token accounting to stderr
      --save <file>        Save state JSON after export
      --load <file>        Load state JSON before ingesting
  -c, --config <file>      Use this config file
      --no-config          Do not search for a config file
  -h, --help               Show this help
  -v, --version            Show the version

Config file
  Without flags, fcg searches the current directory and its parents for
  ${CONFIG_FILE_NAMES.join(", ")}.
  JSON with optional // and /* */ comments. Keys: tokens, maxItems, strategy,
  model, goal, format, out, pretty, explain, pin, pinSymbols, terms,
  pinPriority, maxItemTokens, offload, replaceFiles. Flags override config
  values.

Exit codes
  0  success
  1  runtime error (bad state file, unreadable input)
  2  usage error, invalid config or invalid transcript
`;

function needValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new CliUsageError(`Flag ${flag} needs a value.`);
  }
  return value;
}

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new CliUsageError(`Flag ${flag} needs a positive integer, got "${value}".`);
  }
  return parsed;
}

function parseInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new CliUsageError(`Flag ${flag} needs an integer, got "${value}".`);
  }
  return parsed;
}

/**
 * Parse CLI arguments.
 *
 * @param argv - Arguments without `node` and the script path.
 * @param base - Values from a config file. Flags override them. Pin arrays
 * from the config are kept; `--pin` and friends append to them.
 * @throws {@link CliUsageError} for unknown flags or missing values.
 */
export function parseArgs(argv: readonly string[], base: Partial<CliOptions> = {}): CliOptions {
  const options: CliOptions = {
    format: "auto",
    out: "text",
    pins: [],
    pinSymbols: [],
    terms: [],
    replaceFiles: false,
    noConfig: false,
    explain: false,
    pretty: false,
    help: false,
    version: false,
    ...base,
  };
  options.pins = [...(base.pins ?? [])];
  options.pinSymbols = [...(base.pinSymbols ?? [])];
  options.terms = [...(base.terms ?? [])];

  let endOfFlags = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (endOfFlags) {
      if (options.input !== undefined) throw new CliUsageError("Only one input file is accepted.");
      options.input = arg;
      continue;
    }
    switch (arg) {
      case "--":
        endOfFlags = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "-v":
      case "--version":
        options.version = true;
        break;
      case "--pretty":
        options.pretty = true;
        break;
      case "--json":
        options.out = "json";
        break;
      case "--explain":
        options.explain = true;
        break;
      case "--no-config":
        options.noConfig = true;
        break;
      case "-i":
      case "--input":
        options.input = needValue(argv, i, arg);
        i += 1;
        break;
      case "-c":
      case "--config":
        options.config = needValue(argv, i, arg);
        i += 1;
        break;
      case "-f":
      case "--format": {
        const value = needValue(argv, i, arg);
        if (value !== "json" && value !== "jsonl" && value !== "auto" && value !== "device") {
          throw new CliUsageError(`Unknown format "${value}". Use json, jsonl, auto or device.`);
        }
        options.format = value;
        i += 1;
        break;
      }
      case "-s":
      case "--strategy":
        options.strategy = needValue(argv, i, arg);
        i += 1;
        break;
      case "--tokens":
        options.tokens = parsePositiveInt(needValue(argv, i, arg), arg);
        i += 1;
        break;
      case "--max-items":
        options.maxItems = parsePositiveInt(needValue(argv, i, arg), arg);
        i += 1;
        break;
      case "--max-item-tokens":
        options.maxItemTokens = parsePositiveInt(needValue(argv, i, arg), arg);
        i += 1;
        break;
      case "--offload": {
        const value = needValue(argv, i, arg);
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new CliUsageError(`Flag ${arg} needs a non-negative integer, got "${value}".`);
        }
        options.offload = parsed;
        i += 1;
        break;
      }
      case "--replace-files":
        options.replaceFiles = true;
        break;
      case "--pin":
        options.pins.push(needValue(argv, i, arg));
        i += 1;
        break;
      case "--pin-symbol":
        options.pinSymbols.push(needValue(argv, i, arg));
        i += 1;
        break;
      case "--term":
        options.terms.push(needValue(argv, i, arg));
        i += 1;
        break;
      case "--pin-priority":
        options.pinPriority = parseInteger(needValue(argv, i, arg), arg);
        i += 1;
        break;
      case "--goal":
        options.goal = needValue(argv, i, arg);
        i += 1;
        break;
      case "--model": {
        const value = needValue(argv, i, arg);
        if (!MODEL_FAMILIES.includes(value as ModelFamily)) {
          throw new CliUsageError(`Unknown model family "${value}". Use ${MODEL_FAMILIES.join(", ")}.`);
        }
        options.model = value as ModelFamily;
        i += 1;
        break;
      }
      case "-o":
      case "--out": {
        const value = needValue(argv, i, arg);
        if (value !== "json" && value !== "text") {
          throw new CliUsageError(`Unknown output format "${value}". Use json or text.`);
        }
        options.out = value;
        i += 1;
        break;
      }
      case "--save":
        options.save = needValue(argv, i, arg);
        i += 1;
        break;
      case "--load":
        options.load = needValue(argv, i, arg);
        i += 1;
        break;
      default:
        if (arg === "-") {
          if (options.input !== undefined) throw new CliUsageError("Only one input file is accepted.");
          options.input = "-";
          break;
        }
        if (arg.startsWith("-")) throw new CliUsageError(`Unknown flag "${arg}". Use --help.`);
        if (options.input !== undefined) throw new CliUsageError("Only one input file is accepted.");
        options.input = arg;
        break;
    }
  }
  return options;
}

/** Find `--config` / `--no-config` before the full parse. */
function scanConfigFlags(argv: readonly string[]): { path?: string; disabled: boolean } {
  let path: string | undefined;
  let disabled = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--no-config") disabled = true;
    else if (arg === "-c" || arg === "--config") {
      path = needValue(argv, i, arg);
      i += 1;
    }
  }
  return { path, disabled };
}

/** Search the current directory and its parents for a config file. */
async function findConfigFile(startDir: string): Promise<string | undefined> {
  let current = resolve(startDir);
  for (let depth = 0; depth < 12; depth += 1) {
    for (const name of CONFIG_FILE_NAMES) {
      const candidate = join(current, name);
      try {
        await access(candidate, constants.F_OK);
        return candidate;
      } catch {
        // Not here; keep walking up.
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/** Map a parsed config file to CLI defaults. */
function configToOptions(config: GuardConfig): Partial<CliOptions> {
  return {
    ...(config.tokens !== undefined ? { tokens: config.tokens } : {}),
    ...(config.maxItems !== undefined ? { maxItems: config.maxItems } : {}),
    ...(config.strategy !== undefined ? { strategy: config.strategy } : {}),
    ...(config.model !== undefined ? { model: config.model } : {}),
    ...(config.goal !== undefined ? { goal: config.goal } : {}),
    ...(config.format !== undefined ? { format: config.format } : {}),
    ...(config.out !== undefined ? { out: config.out } : {}),
    ...(config.pretty !== undefined ? { pretty: config.pretty } : {}),
    ...(config.explain !== undefined ? { explain: config.explain } : {}),
    ...(config.pinPriority !== undefined ? { pinPriority: config.pinPriority } : {}),
    ...(config.maxItemTokens !== undefined ? { maxItemTokens: config.maxItemTokens } : {}),
    ...(config.offload !== undefined ? { offload: config.offload } : {}),
    ...(config.replaceFiles !== undefined ? { replaceFiles: config.replaceFiles } : {}),
    pins: config.pins,
    pinSymbols: config.pinSymbols,
    terms: config.terms,
  };
}

function exitCodeFor(error: unknown): number {
  if (error instanceof ContextGuardError) {
    return error.code === "ERR_INGEST" || error.code === "ERR_CLI_USAGE" || error.code === "ERR_CLI_CONFIG" ? 2 : 1;
  }
  return 1;
}

async function readStdin(): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of process.stdin) chunks.push(String(chunk));
  return chunks.join("");
}

/** Print a short accounting summary to stderr. */
function writeAccounting(report: Awaited<ReturnType<ContextGuard["exportWithReportAsync"]>>, configPath?: string): void {
  const { tokens, itemCount, droppedByReason } = report;
  const reasons = Object.entries(droppedByReason)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(", ");
  process.stderr.write(
    `fcg: kept ${itemCount.included}/${itemCount.included + itemCount.dropped} items, ` +
      `${tokens.used}/${tokens.budget} tokens (${tokens.pinned} pinned), ` +
      `${itemCount.dropped} dropped${reasons ? ` (${reasons})` : ""}\n`,
  );
  if (tokens.overflow > 0) {
    process.stderr.write(`fcg: warning: pinned items exceed the budget by ${tokens.overflow} tokens\n`);
  }
  if (configPath) process.stderr.write(`fcg: config ${configPath}\n`);
}

/**
 * Run the CLI.
 *
 * @param argv - Arguments without `node` and the script path.
 * @returns Exit code.
 */
export async function run(argv: readonly string[]): Promise<number> {
  let options: CliOptions;
  let configPath: string | undefined;
  try {
    const pre = scanConfigFlags(argv);
    let base: Partial<CliOptions> = {};
    if (!pre.disabled) {
      const explicit = pre.path !== undefined ? resolve(pre.path) : undefined;
      const discovered = explicit ?? (await findConfigFile(process.cwd()));
      if (discovered) {
        let text: string;
        try {
          text = await readFile(discovered, "utf8");
        } catch {
          throw new CliConfigError("Cannot read config file.", discovered);
        }
        base = configToOptions(parseConfig(text, discovered));
        configPath = discovered;
      }
    }
    options = parseArgs(argv, base);
  } catch (error) {
    process.stderr.write(`fcg: ${error instanceof Error ? error.message : String(error)}\n`);
    return exitCodeFor(error);
  }
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (options.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }

  try {
    let text: string;
    if (options.input !== undefined && options.input !== "-") {
      text = await readFile(options.input, "utf8");
    } else {
      if (!process.stdin.isTTY && options.input !== "-") {
        text = await readStdin();
      } else if (options.input === "-") {
        text = await readStdin();
      } else {
        throw new CliUsageError("No input. Pass a file, pipe JSON to stdin, or use --help.");
      }
    }

    // Ingest first, pin second, trim at export: pins must not be lost to
    // add-time pruning when the budget is tight.
    const overrides: Partial<ContextGuardOptions> = { deferTrim: true };
    if (options.strategy) overrides.strategy = options.strategy;
    if (options.tokens !== undefined) overrides.maxTokens = options.tokens;
    if (options.maxItems !== undefined) overrides.maxItems = options.maxItems;
    if (options.goal !== undefined) overrides.goal = options.goal;
    if (options.model) overrides.model = options.model;
    if (options.maxItemTokens !== undefined) overrides.maxItemTokens = options.maxItemTokens;
    if (options.offload !== undefined) overrides.offload = options.offload;
    if (options.pins.length + options.pinSymbols.length + options.terms.length > 0) {
      overrides.importance = { paths: options.pins, symbols: options.pinSymbols, terms: options.terms };
    }

    const guard = options.load
      ? ContextGuard.fromJSON(await readFile(options.load, "utf8"), overrides)
      : new ContextGuard({
          maxTokens: options.tokens ?? 4000,
          deferTrim: true,
          ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}),
          ...(options.strategy ? { strategy: options.strategy } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.goal !== undefined ? { goal: options.goal } : {}),
          ...(options.maxItemTokens !== undefined ? { maxItemTokens: options.maxItemTokens } : {}),
          ...(options.offload !== undefined ? { offload: options.offload } : {}),
          ...(overrides.importance ? { importance: overrides.importance } : {}),
        });

    if (text.trim().length > 0) {
      if (options.format === "device") {
        const stream = parseDeviceStream(text);
        for (const entry of stream.entries) guard.add(entry);
        for (const warning of stream.warnings) process.stderr.write(`fcg: warning: ${warning}\n`);
      } else {
        const format = options.format === "auto" ? detectFormat(text) : options.format;
        const parsed = parseTranscriptDetailed(text, { format });
        for (const entry of parsed.entries) guard.add(entry);
        for (const warning of parsed.warnings) process.stderr.write(`fcg: warning: ${warning}\n`);
      }
    }

    // Keep one excerpt per file path: the newest one wins.
    if (options.replaceFiles) {
      const seen = new Set<string>();
      for (const item of [...guard.items].reverse()) {
        if (item.kind !== "file") continue;
        const key = normalizePath(item.path).toLowerCase();
        if (seen.has(key)) guard.remove(item.id);
        else seen.add(key);
      }
    }

    const pinOptions = options.pinPriority !== undefined ? { priority: options.pinPriority } : {};
    for (const path of options.pins) guard.pinMatching({ path }, pinOptions);
    for (const symbol of options.pinSymbols) guard.pinMatching({ symbol }, pinOptions);
    for (const term of options.terms) guard.pinMatching({ term }, pinOptions);

    const report = await guard.exportWithReportAsync({ consumeEvictions: true });

    if (options.out === "json") {
      const payload = { format: "json", ...report };
      process.stdout.write(`${JSON.stringify(payload, null, options.pretty ? 2 : 0)}\n`);
    } else {
      process.stdout.write(`${formatPromptText(report.items)}\n`);
    }
    for (const warning of report.warnings) process.stderr.write(`fcg: warning: ${warning}\n`);
    if (options.explain) writeAccounting(report, configPath);

    if (options.save) await writeFile(options.save, guard.serialize(true), "utf8");
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`fcg: ${message}\n`);
    return exitCodeFor(error);
  }
}

const entry = process.argv[1] ?? "";
// Covers `node dist/cli.js`, the `fcg` bin symlink and the Windows shims.
const invokedDirectly = /(?:^|[/\\])(?:cli|fcg)(?:\.(?:js|cjs|mjs|ts|cmd|ps1))?$/.test(entry);
if (invokedDirectly) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`fcg: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
