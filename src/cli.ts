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
import { constants, realpathSync } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContextGuardOptions, ExportReport, ItemKind, ModelFamily } from "./types.js";
import { CliConfigError, CliUsageError, ContextGuardError } from "./errors.js";
import { ContextGuard } from "./buffer.js";
import { MODEL_FAMILIES, createHeuristicEstimator } from "./tokens.js";
import { detectFormat, parseTranscriptDetailed, type IngestFormat } from "./ingest.js";
import { parseDeviceStream } from "./device.js";
import { normalizePath } from "./scoring/utils.js";
import { formatPromptText } from "./format.js";
import { CONFIG_FILE_NAMES, parseConfig, type GuardConfig } from "./config.js";
import { MODEL_PRESETS, BUDGET_PRESETS, parseTokenCount, resolveModelPreset } from "./models.js";
import { fitMessages, type ChatFormat } from "./messages.js";

/** CLI version, matched to `package.json`. */
export const CLI_VERSION = "0.6.0";

/** CLI commands. `trim` is the default. */
export type CliCommand = "trim" | "inspect" | "fit" | "count" | "bench" | "models" | "completion" | "doctor" | "help";

/** Commands accepted as the first positional argument. */
export const CLI_COMMANDS: readonly CliCommand[] = Object.freeze([
  "trim", "inspect", "fit", "count", "bench", "models", "completion", "doctor", "help",
]);

/** Exit codes used by the CLI. */
export const EXIT_CODES = Object.freeze({
  /** Success. */
  ok: 0,
  /** Runtime error: unreadable file, bad state file, failed doctor check. */
  runtime: 1,
  /** Usage error, invalid config or invalid transcript. */
  usage: 2,
  /** `--strict` and protected items exceed the budget. */
  overflow: 3,
});

/** Parsed command line options. */
export interface CliOptions {
  /** Command to run. Default `trim`. */
  command: CliCommand;
  /** Command named by `help <command>`. */
  helpTopic?: CliCommand;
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
  /** Merge exact and near duplicates. */
  dedupe: boolean;
  /** Never evict system messages. */
  protectSystem: boolean;
  /** Per-kind token sub-budgets. */
  kindBudgets: Partial<Record<ItemKind, number>>;
  /** Exit with code 3 when protected items exceed the budget. */
  strict: boolean;
  /** Goal string for the semantic strategy. */
  goal?: string;
  /** Model family. */
  model?: ModelFamily;
  /** Model preset id given with `--model` (for example `gpt-4o`). */
  modelPreset?: string;
  /** Tokens reserved for the response. */
  maxOutputTokens?: number;
  /** `fit`: message format. */
  chat?: ChatFormat | "auto";
  /** `fit`: protect the last N message groups. */
  keepLast?: number;
  /** `fit`: protect the first user message. */
  keepFirstUser?: boolean;
  /** `fit`: truncate individual tool results to at most this many tokens. */
  maxToolResultTokens?: number;
  /** `fit`: print the full result instead of the fitted messages. */
  report?: boolean;
  /** `bench`: items per run. */
  benchItems?: number;
  /** `completion`: shell. */
  shell?: string;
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

const USAGE = `fcg ${CLI_VERSION} - budget-bounded context for AI coding agents

Usage
  fcg [trim] [options] [file]     Trim a transcript to a budget (default)
  fcg inspect [options] [file]    Show what a trim would keep and drop, and why
  fcg fit [options] [file]        Fit an OpenAI/Anthropic/Gemini message array (JSON in, JSON out)
  fcg count [options] [file]      Count tokens in a file or stdin
  fcg bench [--items n]           Measure add/export/fit speed on this machine
  fcg models                      List model presets and budget shorthands
  fcg completion <bash|zsh|fish>  Print a shell completion script
  fcg doctor [options]            Check Node.js, the config file and the estimator
  fcg help [command]              Show help for a command

  cat trace.jsonl | fcg --strategy composite --budget 8k
  cat messages.json | fcg fit --model gpt-4o --max-output 4000 > fitted.json
  fcg inspect --budget 2000 --json trace.jsonl
  fcg --config .fcgrc trace.json
`;

const COMMON_OPTIONS = `Input
  JSON array, or an object with "items", "messages", "events" or "trace".
  JSONL: one entry per line. Blank lines and // comments are skipped.
  Entries may be { role, content }, { type: "tool_result", tool, content },
  { type: "file", path, content }, { type: "image", url, caption },
  { type: "plan", content } or normalized items with "kind". Meta/start/end
  lines are skipped. OpenAI tool_calls and Anthropic tool_use/tool_result
  content blocks are flattened to text.
  Without a file, fcg reads stdin. Use - as the file name to read stdin
  explicitly. A file literally named like a command needs ./ or --input.
  A device stream (-f device) is JSON or JSONL of { text, at, source, intent }.

Options
  -i, --input <file>       Read the transcript from a file (default: stdin)
  -f, --format <fmt>       json | jsonl | auto | device  (default: auto)
  -s, --strategy <name>    recency-role | importance | semantic | composite |
                           priority | ttl | relevance
      --tokens <n>         Token budget               (default: 4000)
      --budget <n>         Same as --tokens; accepts 8000, 128k, 1m or a
                           preset name (4k 8k 16k 32k 64k 128k 200k 1m)
      --max-output <n>     Reserve n tokens for the response (input budget
                           = budget - n); alias --reserve
      --max-items <n>      Maximum exported items     (default: unlimited)
      --max-item-tokens <n>  Cut file and tool content to n tokens
      --kind-budget <k=n>  Token sub-budget per kind, e.g. tool-result=1500
                           (repeatable; kinds: message, file, tool-result,
                           plan-step, image)
      --offload <n>        Keep the last n dropped items for recall
      --replace-files      Keep only the newest excerpt per file path
      --dedupe             Merge exact and near-duplicate items
      --protect-system     Never evict system messages
      --pin <path>         Pin items that match a path (repeatable)
      --pin-symbol <name>  Pin items that match a symbol (repeatable)
      --term <word>        Pin items that match a term (repeatable)
      --pin-priority <n>   Priority to set on pinned items
      --goal <text>        Goal string for semantic scoring
      --model <name>       A model id with a preset (gpt-4o, claude-sonnet-4,
                           gemini-2.5-pro, ... see fcg models): sets the
                           budget to its context window, reserves its output
                           limit and picks its token family. Or a family:
                           gpt | claude | deepseek | llama | gemini |
                           mistral | qwen | generic
  -o, --out <fmt>          json | text                (default: text)
      --json               Same as --out json; errors are JSON on stderr too
      --pretty             Indent JSON output
      --explain            Print token accounting to stderr
      --strict             Exit 3 when pinned items exceed the budget
      --save <file>        Save state JSON after export
      --load <file>        Load state JSON before ingesting
  -c, --config <file>      Use this config file
      --no-config          Do not search for a config file
  -h, --help               Show this help
  -v, --version            Show the version
  Flags also accept --flag=value.

Config file
  Without flags, fcg searches the current directory and its parents for
  ${CONFIG_FILE_NAMES.join(", ")}.
  JSON with optional // and /* */ comments. Keys: tokens, maxItems, strategy,
  model, goal, format, out, pretty, explain, pin, pinSymbols, terms,
  pinPriority, maxItemTokens, offload, replaceFiles, dedupe, protectSystem,
  kindBudgets, strict. Flags override config values.

Exit codes
  0  success
  1  runtime error (unreadable input, bad state file, failed doctor check)
  2  usage error, invalid config or invalid transcript
  3  --strict and pinned items exceed the budget
`;

const COMMAND_HELP: Readonly<Record<CliCommand, string>> = Object.freeze({
  trim: `fcg trim - trim a transcript to a token budget (the default command)

Usage
  fcg [trim] [options] [file]

Prints the kept items as prompt-ready text, or the full export report with
--json. Dropped items, per-reason counts and warnings are in the report.

${COMMON_OPTIONS}`,
  inspect: `fcg inspect - show what a trim would keep and drop, and why

Usage
  fcg inspect [options] [file]

Prints one line per item: keep or drop, the reason, tokens, priority and
score, then the buffer statistics. Nothing is trimmed and --save is ignored.
With --json, prints { stats, plan, explain }.

${COMMON_OPTIONS}`,
  fit: `fcg fit - fit a chat message array into a budget

Usage
  fcg fit [options] [file]

Reads a JSON array of OpenAI Chat Completions, Anthropic Messages, or Gemini
contents (or a request object with "messages"/"system", or "contents"/
"systemInstruction" for Gemini) and prints the same JSON with the messages
that do not fit removed. A tool call and its results stay or go together.
System messages and the last message group are always kept.

Options
      --budget <n>, --tokens <n>   Context window (default: the --model preset, else 4000)
      --model <name>               Preset (gpt-4o, claude-sonnet-4, gemini-2.5-pro, ...) or family
      --max-output <n>             Tokens reserved for the response
      --chat <fmt>                 openai | anthropic | gemini | auto  (default: auto)
      --keep-last <n>              Always keep the last n groups (default: 1)
      --keep-first-user            Always keep the first user message
      --max-tool-tokens <n>        Truncate oversized tool results to n tokens
  -s, --strategy <name>            Scoring strategy (default: recency-role)
      --goal <text>                Goal for relevance/importance strategies
      --report                     Print { messages, dropped, tokens, ... }
      --explain                    Token accounting on stderr
      --strict                     Exit 3 when kept messages exceed the budget
      --pretty                     Indent JSON
`,
  count: `fcg count - count estimated tokens in a file or stdin

Usage
  fcg count [options] [file]

Estimates tokens for raw text, source files, or transcripts using the built-in
lexical estimator. When --budget or a --model preset is given, also reports
budget utilization and exits 3 with --strict on overflow.

Options
      --model <name>               Preset (gpt-4o, claude-sonnet-4, ...) or family
      --budget <n>, --tokens <n>   Optional token budget for utilization check
      --max-output <n>             Reserve n tokens for the response
      --json                       Print JSON metrics
      --pretty                     Indent JSON
      --strict                     Exit 3 when the token count exceeds the budget
`,
  bench: `fcg bench - measure speed on this machine

Usage
  fcg bench [--items n] [--json]

Times add (with eviction), export and fit on synthetic data at n items
(default 10000). No dependencies; numbers are indicative.
`,
  models: `fcg models - list model presets

Usage
  fcg models [--json]

Prints the static preset table (context window, output limit, token family)
and the budget shorthands accepted by --budget.
`,
  completion: `fcg completion - print a shell completion script

Usage
  fcg completion bash >> ~/.bashrc
  fcg completion zsh  > "\${fpath[1]}/_fcg"
  fcg completion fish > ~/.config/fish/completions/fcg.fish
`,
  doctor: `fcg doctor - check the environment

Usage
  fcg doctor [--json] [-c <file> | --no-config]

Checks the Node.js version, finds and validates the config file, and runs a
token estimator self-test. Exits 1 when a check fails.
`,
  help: `fcg help - show help

Usage
  fcg help [trim | inspect | fit | count | bench | models | completion | doctor]
`,
});

const HELP = `${USAGE}
${COMMON_OPTIONS}`;

/** Help text for a command, or the general help. */
export function helpText(command?: CliCommand): string {
  return command ? COMMAND_HELP[command] : HELP;
}

const KINDS: readonly ItemKind[] = ["message", "file", "tool-result", "plan-step", "image"];

/** Flags that take a value. Used to split `--flag=value`. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-i", "--input", "-c", "--config", "-f", "--format", "-s", "--strategy", "--tokens", "--max-items",
  "--max-item-tokens", "--kind-budget", "--offload", "--pin", "--pin-symbol", "--term", "--pin-priority",
  "--goal", "--model", "-o", "--out", "--save", "--load", "--budget", "--max-output", "--reserve", "--chat",
  "--keep-last", "--max-tool-tokens", "--items",
]);

/** Split `--flag=value` into two arguments for flags that take a value. */
function expandEquals(argv: readonly string[]): string[] {
  const result: string[] = [];
  let endOfFlags = false;
  for (const arg of argv) {
    if (endOfFlags) {
      result.push(arg);
      continue;
    }
    if (arg === "--") endOfFlags = true;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eq > 2) {
      const flag = arg.slice(0, eq);
      if (!VALUE_FLAGS.has(flag)) throw new CliUsageError(`Flag ${flag} does not take a value.`);
      result.push(flag, arg.slice(eq + 1));
      continue;
    }
    result.push(arg);
  }
  return result;
}

function needValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || (value.startsWith("--") && value.length > 2)) {
    throw new CliUsageError(`Flag ${flag} needs a value.`);
  }
  return value;
}

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isInteger(parsed) || parsed <= 0) {
    throw new CliUsageError(`Flag ${flag} needs a positive integer, got "${value}".`);
  }
  return parsed;
}

function parseInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isInteger(parsed)) {
    throw new CliUsageError(`Flag ${flag} needs an integer, got "${value}".`);
  }
  return parsed;
}

function parseBudget(value: string, flag: string): number {
  try {
    return parseTokenCount(value);
  } catch {
    throw new CliUsageError(`Flag ${flag} needs a positive integer token count such as 8000, 128k or 1m, got "${value}".`);
  }
}

function parseKindBudget(value: string, flag: string): [ItemKind, number] {
  const match = /^([a-z-]+)=(\d+)$/.exec(value.trim());
  if (!match || !KINDS.includes(match[1] as ItemKind)) {
    throw new CliUsageError(`Flag ${flag} needs kind=tokens with kind one of ${KINDS.join(", ")}, got "${value}".`);
  }
  return [match[1] as ItemKind, Number(match[2])];
}

/**
 * Parse CLI arguments.
 *
 * The first positional argument may be a command (`trim`, `inspect`,
 * `doctor`, `help`). Flags accept `--flag value` and `--flag=value`.
 *
 * @param argv - Arguments without `node` and the script path.
 * @param base - Values from a config file. Flags override them. Pin arrays
 * from the config are kept; `--pin` and friends append to them.
 * @throws `CliUsageError` (exported from the main entry) for unknown flags or
 *   missing values.
 */
export function parseArgs(argv: readonly string[], base: Partial<CliOptions> = {}): CliOptions {
  const options: CliOptions = {
    command: "trim",
    format: "auto",
    out: "text",
    pins: [],
    pinSymbols: [],
    terms: [],
    replaceFiles: false,
    dedupe: false,
    protectSystem: false,
    kindBudgets: {},
    strict: false,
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
  options.kindBudgets = { ...(base.kindBudgets ?? {}) };

  const args = expandEquals(argv);
  let endOfFlags = false;
  let sawPositional = false;
  const setInput = (value: string): void => {
    if (options.input !== undefined) throw new CliUsageError("Only one input file is accepted.");
    options.input = value;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (endOfFlags) {
      setInput(arg);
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
      case "--strict":
        options.strict = true;
        break;
      case "--dedupe":
        options.dedupe = true;
        break;
      case "--protect-system":
        options.protectSystem = true;
        break;
      case "--no-config":
        options.noConfig = true;
        break;
      case "-i":
      case "--input":
        options.input = needValue(args, i, arg);
        i += 1;
        break;
      case "-c":
      case "--config":
        options.config = needValue(args, i, arg);
        i += 1;
        break;
      case "-f":
      case "--format": {
        const value = needValue(args, i, arg);
        if (value !== "json" && value !== "jsonl" && value !== "auto" && value !== "device") {
          throw new CliUsageError(`Unknown format "${value}". Use json, jsonl, auto or device.`);
        }
        options.format = value;
        i += 1;
        break;
      }
      case "-s":
      case "--strategy":
        options.strategy = needValue(args, i, arg);
        i += 1;
        break;
      case "--tokens":
      case "--budget":
        options.tokens = parseBudget(needValue(args, i, arg), arg);
        i += 1;
        break;
      case "--max-items":
        options.maxItems = parsePositiveInt(needValue(args, i, arg), arg);
        i += 1;
        break;
      case "--max-item-tokens":
        options.maxItemTokens = parsePositiveInt(needValue(args, i, arg), arg);
        i += 1;
        break;
      case "--kind-budget": {
        const [kind, tokens] = parseKindBudget(needValue(args, i, arg), arg);
        options.kindBudgets[kind] = tokens;
        i += 1;
        break;
      }
      case "--offload": {
        const value = needValue(args, i, arg);
        const parsed = Number(value);
        if (value.trim() === "" || !Number.isInteger(parsed) || parsed < 0) {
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
        options.pins.push(needValue(args, i, arg));
        i += 1;
        break;
      case "--pin-symbol":
        options.pinSymbols.push(needValue(args, i, arg));
        i += 1;
        break;
      case "--term":
        options.terms.push(needValue(args, i, arg));
        i += 1;
        break;
      case "--pin-priority":
        options.pinPriority = parseInteger(needValue(args, i, arg), arg);
        i += 1;
        break;
      case "--goal":
        options.goal = needValue(args, i, arg);
        i += 1;
        break;
      case "--model": {
        const value = needValue(args, i, arg);
        if (MODEL_FAMILIES.includes(value as ModelFamily)) {
          options.model = value as ModelFamily;
          options.modelPreset = undefined;
        } else {
          const preset = resolveModelPreset(value);
          if (!preset) {
            throw new CliUsageError(
              `Unknown model "${value}". Use a preset (fcg models) or a family: ${MODEL_FAMILIES.join(", ")}.`,
            );
          }
          options.model = preset.family;
          options.modelPreset = preset.name;
        }
        i += 1;
        break;
      }
      case "--max-output":
      case "--reserve": {
        const value = needValue(args, i, arg);
        options.maxOutputTokens = value.trim() === "0" ? 0 : parseBudget(value, arg);
        i += 1;
        break;
      }
      case "--chat": {
        const value = needValue(args, i, arg);
        if (value !== "openai" && value !== "anthropic" && value !== "gemini" && value !== "auto") {
          throw new CliUsageError(`Unknown chat format "${value}". Use openai, anthropic, gemini or auto.`);
        }
        options.chat = value;
        i += 1;
        break;
      }
      case "--keep-last": {
        const value = needValue(args, i, arg);
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0) throw new CliUsageError(`Flag ${arg} needs a non-negative integer, got "${value}".`);
        options.keepLast = parsed;
        i += 1;
        break;
      }
      case "--keep-first-user":
        options.keepFirstUser = true;
        break;
      case "--max-tool-tokens":
        options.maxToolResultTokens = parseBudget(needValue(args, i, arg), arg);
        i += 1;
        break;
      case "--report":
        options.report = true;
        break;
      case "--items":
        options.benchItems = parsePositiveInt(needValue(args, i, arg), arg);
        i += 1;
        break;
      case "-o":
      case "--out": {
        const value = needValue(args, i, arg);
        if (value !== "json" && value !== "text") {
          throw new CliUsageError(`Unknown output format "${value}". Use json or text.`);
        }
        options.out = value;
        i += 1;
        break;
      }
      case "--save":
        options.save = needValue(args, i, arg);
        i += 1;
        break;
      case "--load":
        options.load = needValue(args, i, arg);
        i += 1;
        break;
      default:
        if (arg === "-") {
          setInput("-");
          break;
        }
        if (arg.startsWith("-")) throw new CliUsageError(`Unknown flag "${arg}". Use --help.`);
        if (!sawPositional && CLI_COMMANDS.includes(arg as CliCommand)) {
          sawPositional = true;
          options.command = arg as CliCommand;
          break;
        }
        if (options.command === "completion" && options.shell === undefined) {
          if (!["bash", "zsh", "fish"].includes(arg)) throw new CliUsageError(`Unknown shell "${arg}". Use bash, zsh or fish.`);
          options.shell = arg;
          break;
        }
        if (options.command === "help" && options.helpTopic === undefined) {
          if (!CLI_COMMANDS.includes(arg as CliCommand)) {
            throw new CliUsageError(`Unknown command "${arg}". Commands: ${CLI_COMMANDS.join(", ")}.`);
          }
          options.helpTopic = arg as CliCommand;
          break;
        }
        sawPositional = true;
        setInput(arg);
        break;
    }
  }
  if (options.command === "help") options.help = true;
  return options;
}

/** Find `--config` / `--no-config` before the full parse. */
function scanConfigFlags(argv: readonly string[]): { path?: string; disabled: boolean } {
  let path: string | undefined;
  let disabled = false;
  const args = expandEquals(argv);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--no-config") disabled = true;
    else if (arg === "-c" || arg === "--config") {
      path = needValue(args, i, arg);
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
    ...(config.dedupe !== undefined ? { dedupe: config.dedupe } : {}),
    ...(config.protectSystem !== undefined ? { protectSystem: config.protectSystem } : {}),
    ...(config.kindBudgets !== undefined ? { kindBudgets: config.kindBudgets } : {}),
    ...(config.strict !== undefined ? { strict: config.strict } : {}),
    pins: config.pins,
    pinSymbols: config.pinSymbols,
    terms: config.terms,
  };
}

/** Errors the user can fix by changing the command line, config or input: exit 2. */
const USAGE_ERROR_CODES: ReadonlySet<string> = new Set([
  "ERR_INGEST",
  "ERR_CLI_USAGE",
  "ERR_CLI_CONFIG",
  "ERR_UNKNOWN_STRATEGY",
  "ERR_INVALID_BUDGET",
  "ERR_STRATEGY_CONFIG",
]);

/** Exit code for an error: 2 for usage, config and input errors, otherwise 1. */
export function exitCodeFor(error: unknown): number {
  if (error instanceof ContextGuardError && USAGE_ERROR_CODES.has(error.code)) return EXIT_CODES.usage;
  return EXIT_CODES.runtime;
}

function writeError(error: unknown, json: boolean): void {
  const message = error instanceof Error ? error.message : String(error);
  if (json) {
    const code = error instanceof ContextGuardError ? error.code : (error as { code?: unknown })?.code;
    process.stderr.write(`${JSON.stringify({ error: { code: typeof code === "string" ? code : "ERR_RUNTIME", message } })}\n`);
  } else {
    process.stderr.write(`fcg: ${message}\n`);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  // Decode once, so multi-byte characters split across chunks stay intact.
  return Buffer.concat(chunks).toString("utf8");
}

/** Print a short accounting summary to stderr. */
function writeAccounting(report: ExportReport, configPath?: string): void {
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

/** Load the config file named by flags, or the nearest one. */
async function loadConfig(argv: readonly string[]): Promise<{ base: Partial<CliOptions>; path?: string }> {
  const pre = scanConfigFlags(argv);
  if (pre.disabled) return { base: {} };
  const explicit = pre.path !== undefined ? resolve(pre.path) : undefined;
  const discovered = explicit ?? (await findConfigFile(process.cwd()));
  if (!discovered) return { base: {} };
  let text: string;
  try {
    text = await readFile(discovered, "utf8");
  } catch {
    throw new CliConfigError("Cannot read config file.", discovered);
  }
  return { base: configToOptions(parseConfig(text, discovered)), path: discovered };
}

/** Read the transcript from the input file or stdin. */
async function readInput(options: CliOptions): Promise<string> {
  if (options.input !== undefined && options.input !== "-") return readFile(options.input, "utf8");
  if (options.input === "-" || !process.stdin.isTTY) return readStdin();
  throw new CliUsageError("No input. Pass a file, pipe JSON to stdin, or use --help.");
}

/**
 * Budget and response reserve from --tokens/--budget, --model and
 * --max-output. A model preset supplies the window and the reserve unless
 * a budget is given explicitly.
 */
function budgetSettings(options: CliOptions): { maxTokens?: number; maxOutputTokens?: number } {
  const preset = options.modelPreset !== undefined ? MODEL_PRESETS[options.modelPreset] : undefined;
  const maxTokens = options.tokens ?? preset?.contextWindow;
  const maxOutputTokens = options.maxOutputTokens ?? (options.tokens === undefined ? preset?.maxOutputTokens : undefined);
  return {
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxOutputTokens !== undefined && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
  };
}

/** Build a guard from the options and ingest the transcript. */
async function buildGuard(options: CliOptions, text: string): Promise<ContextGuard> {
  // Ingest first, pin second, trim at export: pins must not be lost to
  // add-time pruning when the budget is tight.
  const settings: Partial<ContextGuardOptions> = { deferTrim: true };
  if (options.strategy) settings.strategy = options.strategy;
  Object.assign(settings, budgetSettings(options));
  if (options.maxItems !== undefined) settings.maxItems = options.maxItems;
  if (options.goal !== undefined) settings.goal = options.goal;
  if (options.model) settings.model = options.model;
  if (options.maxItemTokens !== undefined) settings.maxItemTokens = options.maxItemTokens;
  if (options.offload !== undefined) settings.offload = options.offload;
  if (options.dedupe) settings.dedupe = true;
  if (options.protectSystem) settings.protectSystem = true;
  if (Object.keys(options.kindBudgets).length > 0) settings.kindBudgets = options.kindBudgets;
  if (options.pins.length + options.pinSymbols.length + options.terms.length > 0) {
    settings.importance = { paths: options.pins, symbols: options.pinSymbols, terms: options.terms };
  }

  const guard = options.load
    ? ContextGuard.fromJSON(await readFile(options.load, "utf8"), settings)
    : new ContextGuard({ maxTokens: 4000, ...settings });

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
  return guard;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function bar(fraction: number, width = 24): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  const filled = Math.round(clamped * width);
  return `[${"#".repeat(filled)}${".".repeat(width - filled)}]`;
}

function truncate(value: string, width: number): string {
  return value.length <= width ? value : `${value.slice(0, Math.max(0, width - 1))}…`;
}

/** `fcg inspect`: the plan and the stats, nothing trimmed. */
function runInspect(guard: ContextGuard, options: CliOptions): number {
  const plan = guard.explainBudget();
  const stats = guard.stats();
  const overflow = plan.tokens.overflow > 0;
  if (options.out === "json") {
    const payload = { format: "inspect", stats, plan, explain: guard.explain() };
    process.stdout.write(`${JSON.stringify(payload, (_, value) => (value === Infinity ? null : value), options.pretty ? 2 : 0)}\n`);
  } else {
    const width = Math.max(60, Math.min(160, process.stdout.columns ?? 100));
    const lines = plan.items.map((decision) => {
      const why = decision.decision === "drop" ? decision.reason : decision.protected ? "protected" : "fits";
      const row = [
        pad(decision.decision === "drop" ? "DROP" : "keep", 5),
        pad(why, 15),
        pad(String(decision.tokens), 7),
        pad(String(decision.priority), 5),
        pad(decision.score.toFixed(3), 7),
        decision.label,
        decision.detail ? ` (${decision.detail})` : "",
      ].join("");
      return truncate(row, width);
    });
    const header = `${pad("", 5)}${pad("reason", 15)}${pad("tokens", 7)}${pad("prio", 5)}${pad("score", 7)}item`;
    const table = (entries: [string, { items: number; tokens: number }][]): string =>
      entries
        .filter(([, value]) => value.items > 0)
        .map(([name, value]) => `  ${pad(name, 14)}${pad(String(value.items), 6)}${value.tokens}t`)
        .join("\n");
    const reasons = new Map<string, { count: number; tokens: number }>();
    for (const decision of plan.items) {
      if (decision.decision !== "drop") continue;
      const entry = reasons.get(decision.reason) ?? { count: 0, tokens: 0 };
      entry.count += 1;
      entry.tokens += decision.tokens;
      reasons.set(decision.reason, entry);
    }
    const utilization = plan.tokens.budget > 0 ? plan.tokens.used / plan.tokens.budget : 0;
    const summary = [
      `budget   ${bar(utilization)} ${plan.tokens.used}/${plan.tokens.budget} tokens (${(utilization * 100).toFixed(0)}%)` +
        (stats.reserved > 0 ? `, ${stats.reserved} reserved for output` : ""),
      `would keep ${plan.keep.length}/${plan.items.length} items, ${plan.tokens.used}/${plan.tokens.budget} tokens ` +
        `(${plan.tokens.pinned} pinned), drop ${plan.drop.length}` +
        (reasons.size > 0
          ? ` (${[...reasons].map(([reason, value]) => `${reason} ${value.count}/${value.tokens}t`).join(", ")})`
          : ""),
      `held ${stats.items} items, ${stats.tokens} tokens; estimator ${stats.estimator}, strategy ${stats.strategy}`,
      `by kind\n${table(Object.entries(stats.byKind)) || "  (empty)"}`,
      ...(Object.keys(stats.bySection).length > 0 ? [`by section\n${table(Object.entries(stats.bySection))}`] : []),
    ];
    process.stdout.write(`${[header, ...lines].join("\n")}\n\n${summary.join("\n")}\n`);
  }
  if (overflow) process.stderr.write(`fcg: warning: pinned or protected items exceed the budget by ${plan.tokens.overflow} tokens\n`);
  return overflow && options.strict ? EXIT_CODES.overflow : EXIT_CODES.ok;
}

/** `fcg fit`: fit a chat message array, JSON in and JSON out. */
function runFit(text: string, options: CliOptions): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CliUsageError(`fit expects JSON input (${error instanceof Error ? error.message : String(error)}).`);
  }
  const request = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  const isGeminiRequest = Boolean(request && Array.isArray(request.contents));
  const messages = Array.isArray(parsed)
    ? parsed
    : request && Array.isArray(request.messages)
      ? request.messages
      : isGeminiRequest
        ? (request!.contents as unknown[])
        : undefined;
  if (!messages) throw new CliUsageError('fit expects a JSON array of messages or an object with "messages" or "contents".');
  const budget = budgetSettings(options);
  const systemValue = request
    ? (isGeminiRequest ? request.systemInstruction : request.system)
    : undefined;
  const result = fitMessages(messages as unknown[], {
    maxTokens: budget.maxTokens ?? 4000,
    ...(budget.maxOutputTokens !== undefined ? { maxOutputTokens: budget.maxOutputTokens } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.chat ? { format: options.chat } : isGeminiRequest ? { format: "gemini" } : {}),
    ...(systemValue !== undefined ? { system: systemValue } : {}),
    ...(options.keepLast !== undefined ? { keepLast: options.keepLast } : {}),
    ...(options.keepFirstUser ? { keepFirstUser: true } : {}),
    ...(options.maxToolResultTokens !== undefined ? { maxToolResultTokens: options.maxToolResultTokens } : {}),
    ...(options.strategy ? { strategy: options.strategy } : {}),
    ...(options.goal !== undefined ? { goal: options.goal } : {}),
    ...(options.pins.length + options.pinSymbols.length + options.terms.length > 0
      ? { importance: { paths: options.pins, symbols: options.pinSymbols, terms: options.terms } }
      : {}),
  });
  const output = options.report
    ? result
    : request
      ? (isGeminiRequest ? { ...request, contents: result.messages } : { ...request, messages: result.messages })
      : result.messages;
  process.stdout.write(`${JSON.stringify(output, null, options.pretty ? 2 : 0)}\n`);
  for (const warning of result.warnings) process.stderr.write(`fcg: warning: ${warning}\n`);
  if (options.explain) {
    const { tokens } = result;
    process.stderr.write(
      `fcg: kept ${result.messages.length}/${messages.length} messages (${result.groups} groups, ${result.format}), ` +
        `${tokens.used}/${tokens.budget} tokens` +
        (tokens.reserved > 0 ? ` (+${tokens.reserved} reserved for output)` : "") +
        `, dropped ${result.dropped.length} (${tokens.dropped} tokens)\n`,
    );
  }
  return result.tokens.overflow > 0 && options.strict ? EXIT_CODES.overflow : EXIT_CODES.ok;
}

/** `fcg count`: estimate tokens for a file or stdin. */
function runCount(text: string, options: CliOptions): number {
  const family = options.model ?? "generic";
  const estimator = createHeuristicEstimator({ model: family });
  const tokens = estimator.count(text);
  const chars = text.length;
  const bytes = Buffer.byteLength(text, "utf8");
  const lines = text.length === 0 ? 0 : text.split(/\r?\n/).length;
  const budgetInfo = budgetSettings(options);
  const inputBudget = budgetInfo.maxTokens !== undefined
    ? budgetInfo.maxTokens - (budgetInfo.maxOutputTokens ?? 0)
    : undefined;
  const overflow = inputBudget !== undefined ? Math.max(0, tokens - inputBudget) : 0;
  const utilization = inputBudget !== undefined && inputBudget > 0 ? tokens / inputBudget : undefined;

  if (options.out === "json") {
    const payload = {
      format: "count",
      tokens,
      chars,
      lines,
      bytes,
      model: options.modelPreset ?? family,
      estimator: estimator.name,
      ...(inputBudget !== undefined
        ? {
            budget: inputBudget,
            reserved: budgetInfo.maxOutputTokens ?? 0,
            remaining: Math.max(0, inputBudget - tokens),
            utilization,
            overflow,
          }
        : {}),
    };
    process.stdout.write(`${JSON.stringify(payload, null, options.pretty ? 2 : 0)}\n`);
  } else {
    let summary = `${tokens} tokens (${lines} lines, ${chars} chars, ${estimator.name})`;
    if (inputBudget !== undefined && utilization !== undefined) {
      summary += ` — ${(utilization * 100).toFixed(1)}% of ${inputBudget} budget`;
    }
    process.stdout.write(`${summary}\n`);
  }
  if (overflow > 0 && options.strict) {
    process.stderr.write(`fcg: input exceeds the budget by ${overflow} tokens (--strict)\n`);
    return EXIT_CODES.overflow;
  }
  return EXIT_CODES.ok;
}

/** `fcg bench`: quick, dependency-free timings on synthetic data. */
function runBench(options: CliOptions): number {
  const n = options.benchItems ?? 10_000;
  const words = ["auth", "token", "login", "button", "layout", "session", "retry", "cache"];
  const line = (i: number): string => `${words[i % 8]} ${words[(i * 5) % 8]} step ${i}: value=${i * 13}`;
  const time = (fn: () => void, minMs = 200): { ms: number; runs: number } => {
    let runs = 0;
    const start = performance.now();
    let elapsed: number;
    do {
      fn();
      runs += 1;
      elapsed = performance.now() - start;
    } while (elapsed < minMs && runs < 1_000_000);
    return { ms: elapsed / runs, runs };
  };
  const filler = new ContextGuard({ maxTokens: 1e12, deferTrim: true });
  const fillStart = performance.now();
  for (let i = 0; i < n; i += 1) filler.addToolResult({ tool: "shell", content: line(i) });
  const fillMs = performance.now() - fillStart;
  const full = ContextGuard.fromState(filler.snapshot(), { maxTokens: filler.tokens, deferTrim: false });
  let k = n;
  const add = time(() => {
    full.addToolResult({ tool: "shell", content: line(k++) });
  });
  const half = ContextGuard.fromState(filler.snapshot(), { maxTokens: Math.floor(filler.tokens / 2), deferTrim: true });
  const exp = time(() => {
    half.exportWithReport({ consumeEvictions: false });
  });
  const messages = Array.from({ length: Math.min(n, 5_000) }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: line(i) }));
  const fit = time(() => {
    fitMessages(messages, { maxTokens: 20_000 });
  });
  const rows = [
    { task: `fill ${n} items (deferred)`, meanMs: fillMs / n, total: fillMs },
    { task: `add with eviction at ${n} items`, meanMs: add.ms },
    { task: `export plan at ${n} items`, meanMs: exp.ms },
    { task: `fitMessages ${messages.length} messages`, meanMs: fit.ms },
  ];
  if (options.out === "json") {
    process.stdout.write(`${JSON.stringify({ format: "bench", node: process.versions.node, items: n, rows }, null, options.pretty ? 2 : 0)}\n`);
  } else {
    process.stdout.write(`fcg bench (Node.js ${process.versions.node}, ${n} items)\n`);
    for (const row of rows) {
      const ops = row.meanMs > 0 ? Math.round(1000 / row.meanMs) : Infinity;
      process.stdout.write(`  ${pad(row.task, 38)}${pad(`${row.meanMs.toFixed(4)} ms`, 14)}${ops} ops/s\n`);
    }
  }
  return EXIT_CODES.ok;
}

/** `fcg models`: the preset table. */
function runModels(options: CliOptions): number {
  if (options.out === "json") {
    process.stdout.write(`${JSON.stringify({ format: "models", models: MODEL_PRESETS, budgets: BUDGET_PRESETS }, null, options.pretty ? 2 : 0)}\n`);
    return EXIT_CODES.ok;
  }
  process.stdout.write(`${pad("model", 20)}${pad("context", 11)}${pad("output", 9)}family\n`);
  for (const [name, preset] of Object.entries(MODEL_PRESETS)) {
    process.stdout.write(`${pad(name, 20)}${pad(String(preset.contextWindow), 11)}${pad(String(preset.maxOutputTokens), 9)}${preset.family}\n`);
  }
  process.stdout.write(`\nbudgets: ${Object.entries(BUDGET_PRESETS).map(([name, value]) => `${name}=${value}`).join(" ")}\n`);
  process.stdout.write("Limits are static and approximate; pass --budget/--max-output for exact numbers.\n");
  return EXIT_CODES.ok;
}

const FLAG_NAMES = [
  "--input", "--format", "--strategy", "--tokens", "--budget", "--max-output", "--reserve", "--max-items", "--max-item-tokens",
  "--kind-budget", "--offload", "--replace-files", "--dedupe", "--protect-system", "--pin", "--pin-symbol", "--term",
  "--pin-priority", "--goal", "--model", "--out", "--json", "--pretty", "--explain", "--strict", "--save", "--load",
  "--config", "--no-config", "--chat", "--keep-last", "--keep-first-user", "--max-tool-tokens", "--report", "--items", "--help", "--version",
];
const STRATEGY_NAMES = ["recency-role", "importance", "semantic", "composite", "priority", "ttl", "relevance"];

/** Shell completion script for `fcg`. */
export function completionScript(shell: string): string {
  const commands = CLI_COMMANDS.join(" ");
  const flags = FLAG_NAMES.join(" ");
  const strategies = STRATEGY_NAMES.join(" ");
  const models = [...Object.keys(MODEL_PRESETS), ...MODEL_FAMILIES].join(" ");
  const budgets = Object.keys(BUDGET_PRESETS).join(" ");
  if (shell === "bash") {
    return `# fcg bash completion
_fcg() {
  local cur prev
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  case "$prev" in
    -s|--strategy) COMPREPLY=( $(compgen -W "${strategies}" -- "$cur") ); return ;;
    --model) COMPREPLY=( $(compgen -W "${models}" -- "$cur") ); return ;;
    --budget|--tokens) COMPREPLY=( $(compgen -W "${budgets}" -- "$cur") ); return ;;
    --chat) COMPREPLY=( $(compgen -W "openai anthropic gemini auto" -- "$cur") ); return ;;
    -o|--out) COMPREPLY=( $(compgen -W "json text" -- "$cur") ); return ;;
    -f|--format) COMPREPLY=( $(compgen -W "json jsonl auto device" -- "$cur") ); return ;;
    completion) COMPREPLY=( $(compgen -W "bash zsh fish" -- "$cur") ); return ;;
  esac
  if [[ "$cur" == -* ]]; then COMPREPLY=( $(compgen -W "${flags}" -- "$cur") ); return; fi
  if [[ $COMP_CWORD -eq 1 ]]; then COMPREPLY=( $(compgen -W "${commands}" -- "$cur") $(compgen -f -- "$cur") ); return; fi
  COMPREPLY=( $(compgen -f -- "$cur") )
}
complete -F _fcg fcg
`;
  }
  if (shell === "zsh") {
    return `#compdef fcg
# fcg zsh completion
_fcg() {
  local -a commands flags
  commands=(${commands})
  flags=(${flags})
  case "$words[CURRENT-1]" in
    -s|--strategy) compadd ${strategies}; return ;;
    --model) compadd ${models}; return ;;
    --budget|--tokens) compadd ${budgets}; return ;;
    --chat) compadd openai anthropic gemini auto; return ;;
    -o|--out) compadd json text; return ;;
    completion) compadd bash zsh fish; return ;;
  esac
  if [[ "$PREFIX" == -* ]]; then compadd -- $flags; return; fi
  if (( CURRENT == 2 )); then compadd -- $commands; fi
  _files
}
compdef _fcg fcg
`;
  }
  const lines = [
    "# fcg fish completion",
    `complete -c fcg -f -n "__fish_use_subcommand" -a "${commands}"`,
    ...FLAG_NAMES.map((flag) => `complete -c fcg -l ${flag.slice(2)}`),
    `complete -c fcg -l strategy -s s -x -a "${strategies}"`,
    `complete -c fcg -l model -x -a "${models}"`,
    `complete -c fcg -l budget -x -a "${budgets}"`,
    `complete -c fcg -l chat -x -a "openai anthropic gemini auto"`,
    `complete -c fcg -n "__fish_seen_subcommand_from completion" -x -a "bash zsh fish"`,
  ];
  return `${lines.join("\n")}\n`;
}

interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** `fcg doctor`: environment checks. */
async function runDoctor(argv: readonly string[], options: CliOptions): Promise<number> {
  const checks: DoctorCheck[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  checks.push({ name: "node", ok: major >= 20, detail: `Node.js ${process.versions.node} (needs 20 or newer)` });
  checks.push({ name: "version", ok: true, detail: `freebuff-context-guard ${CLI_VERSION}` });
  try {
    const config = await loadConfig(argv);
    checks.push({
      name: "config",
      ok: true,
      detail: config.path ? `valid config at ${config.path}` : options.noConfig ? "config search disabled" : "no config file found (defaults apply)",
    });
  } catch (error) {
    checks.push({ name: "config", ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
  try {
    const estimator = createHeuristicEstimator({ model: options.model ?? "generic" });
    const samples = ["hello world", "const x = { a: 1 };", "漢字テスト", "🚀"];
    const counts = samples.map((sample) => estimator.count(sample));
    const ok = counts.every((count) => Number.isInteger(count) && count > 0);
    checks.push({ name: "estimator", ok, detail: `${estimator.name}: ${counts.join(", ")} tokens for 4 samples` });
  } catch (error) {
    checks.push({ name: "estimator", ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
  if (options.strategy) {
    try {
      new ContextGuard({ maxTokens: 100, strategy: options.strategy });
      checks.push({ name: "strategy", ok: true, detail: `strategy "${options.strategy}" is available` });
    } catch (error) {
      checks.push({ name: "strategy", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  checks.push({ name: "stdin", ok: true, detail: process.stdin.isTTY ? "terminal (pass a file or pipe input)" : "piped" });
  const ok = checks.every((check) => check.ok);
  if (options.out === "json") {
    process.stdout.write(`${JSON.stringify({ format: "doctor", ok, checks }, null, options.pretty ? 2 : 0)}\n`);
  } else {
    for (const check of checks) process.stdout.write(`${check.ok ? "ok  " : "FAIL"} ${pad(check.name, 10)} ${check.detail}\n`);
  }
  return ok ? EXIT_CODES.ok : EXIT_CODES.runtime;
}

/**
 * Run the CLI.
 *
 * @param argv - Arguments without `node` and the script path.
 * @returns Exit code: see {@link EXIT_CODES}.
 */
export async function run(argv: readonly string[]): Promise<number> {
  const wantsJson = argv.some((arg, index) =>
    arg === "--json" || arg === "--out=json" || ((arg === "--out" || arg === "-o") && argv[index + 1] === "json"));
  let options: CliOptions;
  let configPath: string | undefined;
  try {
    // A broken config must not stop `fcg doctor` from reporting it.
    const isDoctor = expandEquals(argv).find((arg) => !arg.startsWith("-")) === "doctor";
    const config = isDoctor ? { base: {} } : await loadConfig(argv);
    configPath = config.path;
    options = parseArgs(argv, config.base);
  } catch (error) {
    writeError(error, wantsJson);
    return exitCodeFor(error);
  }
  if (options.help) {
    const topic = options.helpTopic ?? (options.command !== "trim" && options.command !== "help" ? options.command : undefined);
    process.stdout.write(helpText(topic));
    return EXIT_CODES.ok;
  }
  if (options.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return EXIT_CODES.ok;
  }
  const json = options.out === "json";

  try {
    if (options.command === "doctor") return await runDoctor(argv, options);
    if (options.command === "models") return runModels(options);
    if (options.command === "bench") return runBench(options);
    if (options.command === "completion") {
      if (!options.shell) throw new CliUsageError("Usage: fcg completion <bash|zsh|fish>.");
      process.stdout.write(completionScript(options.shell));
      return EXIT_CODES.ok;
    }

    const text = await readInput(options);
    if (options.command === "count") return runCount(text, options);
    if (options.command === "fit") return runFit(text, options);
    const guard = await buildGuard(options, text);
    if (options.command === "inspect") return runInspect(guard, options);

    const report = await guard.exportWithReportAsync({ consumeEvictions: true });
    if (json) {
      const payload = { format: "json", ...report };
      process.stdout.write(`${JSON.stringify(payload, null, options.pretty ? 2 : 0)}\n`);
    } else {
      process.stdout.write(`${formatPromptText(report.items)}\n`);
    }
    for (const warning of report.warnings) process.stderr.write(`fcg: warning: ${warning}\n`);
    if (options.explain) writeAccounting(report, configPath);

    if (options.save) await writeFile(options.save, guard.serialize(true), "utf8");
    if (report.tokens.overflow > 0 && options.strict) {
      if (!options.explain) {
        process.stderr.write(`fcg: pinned or protected items exceed the budget by ${report.tokens.overflow} tokens (--strict)\n`);
      }
      return EXIT_CODES.overflow;
    }
    return EXIT_CODES.ok;
  } catch (error) {
    writeError(error, json);
    return exitCodeFor(error);
  }
}

/**
 * True when this module is the process entry point: `node dist/cli.js`, the
 * `fcg` bin symlink, or an npm shim. A user script that merely imports
 * `freebuff-context-guard/cli` (even one named `cli.js`) does not run it.
 */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const self = realpathSync(fileURLToPath(import.meta.url));
    const target = realpathSync(entry);
    return process.platform === "win32" ? target.toLowerCase() === self.toLowerCase() : target === self;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // `fcg ... | head` closes the pipe early: stop quietly instead of crashing
  // with an unhandled EPIPE.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(process.exitCode ?? EXIT_CODES.ok);
    throw error;
  });
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`fcg: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = EXIT_CODES.runtime;
    });
}
