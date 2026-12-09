/**
 * `fcg` command line interface.
 *
 * Reads a conversation log or agent trace (JSON or JSONL), applies a strategy
 * and a token budget, and prints the trimmed context as JSON or as a plain
 * prompt-ready text block.
 */
import { readFile, writeFile } from "node:fs/promises";
import type { ContextGuardOptions, ModelFamily } from "./types.js";
import { CliUsageError, ContextGuardError } from "./errors.js";
import { ContextGuard } from "./buffer.js";
import { MODEL_FAMILIES } from "./tokens.js";
import { detectFormat, parseTranscript, type IngestFormat } from "./ingest.js";
import { formatPromptText } from "./format.js";

/** CLI version, matched to `package.json`. */
export const CLI_VERSION = "0.1.0";

/** Parsed command line options. */
export interface CliOptions {
  /** Input file, `undefined` means stdin. */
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

Input
  JSON array, or an object with "items", "messages", "events" or "trace".
  JSONL: one entry per line.
  Entries may be { role, content }, { type: "tool_result", tool, content },
  { type: "file", path, content }, { type: "plan", content } or normalized
  items with "kind". Meta/start/end lines are skipped.

Options
  -i, --input <file>       Read the transcript from a file (default: stdin)
  -f, --format <fmt>       json | jsonl | auto        (default: auto)
  -s, --strategy <name>    recency-role | importance | semantic | composite
      --tokens <n>         Token budget               (default: 4000)
      --max-items <n>      Maximum exported items     (default: unlimited)
      --pin <path>         Pin items that match a path (repeatable)
      --pin-symbol <name>  Pin items that match a symbol (repeatable)
      --term <word>        Pin items that match a term (repeatable)
      --goal <text>        Goal string for semantic scoring
      --model <family>     gpt | claude | deepseek | llama | generic
  -o, --out <fmt>          json | text                (default: text)
      --save <file>        Save state JSON after export
      --load <file>        Load state JSON before ingesting
      --pretty             Indent JSON output
  -h, --help               Show this help
  -v, --version            Show the version

Exit codes
  0  success
  1  runtime error (bad state file, unreadable input)
  2  usage error or invalid transcript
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

/**
 * Parse CLI arguments.
 *
 * @param argv - Arguments without `node` and the script path.
 * @throws {@link CliUsageError} for unknown flags or missing values.
 */
export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    format: "auto",
    pins: [],
    pinSymbols: [],
    terms: [],
    out: "text",
    pretty: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    switch (arg) {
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
      case "-i":
      case "--input":
        options.input = needValue(argv, i, arg);
        i += 1;
        break;
      case "-f":
      case "--format": {
        const value = needValue(argv, i, arg);
        if (value !== "json" && value !== "jsonl" && value !== "auto") {
          throw new CliUsageError(`Unknown format "${value}". Use json, jsonl or auto.`);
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
        if (arg.startsWith("-")) throw new CliUsageError(`Unknown flag "${arg}". Use --help.`);
        if (options.input !== undefined) throw new CliUsageError("Only one input file is accepted.");
        options.input = arg;
        break;
    }
  }
  return options;
}

async function readStdin(): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of process.stdin) chunks.push(String(chunk));
  return chunks.join("");
}

/**
 * Run the CLI.
 *
 * @param argv - Arguments without `node` and the script path.
 * @returns Exit code.
 */
export async function run(argv: readonly string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`fcg: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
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
    let text = "";
    if (options.input) {
      text = await readFile(options.input, "utf8");
    } else {
      text = await readStdin();
    }

    const overrides: Partial<ContextGuardOptions> = {};
    if (options.strategy) overrides.strategy = options.strategy;
    if (options.tokens !== undefined) overrides.maxTokens = options.tokens;
    if (options.maxItems !== undefined) overrides.maxItems = options.maxItems;
    if (options.goal !== undefined) overrides.goal = options.goal;
    if (options.model) overrides.model = options.model;
    if (options.pins.length + options.pinSymbols.length + options.terms.length > 0) {
      overrides.importance = { paths: options.pins, symbols: options.pinSymbols, terms: options.terms };
    }

    const guard = options.load
      ? ContextGuard.fromJSON(await readFile(options.load, "utf8"), overrides)
      : new ContextGuard({
          maxTokens: options.tokens ?? 4000,
          ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}),
          ...(options.strategy ? { strategy: options.strategy } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.goal !== undefined ? { goal: options.goal } : {}),
          ...(overrides.importance ? { importance: overrides.importance } : {}),
        });

    if (text.trim().length > 0) {
      const format = options.format === "auto" ? detectFormat(text) : options.format;
      const entries = parseTranscript(text, { format });
      for (const entry of entries) guard.add(entry);
    }

    for (const path of options.pins) guard.pinMatching({ path });
    for (const symbol of options.pinSymbols) guard.pinMatching({ symbol });
    for (const term of options.terms) guard.pinMatching({ term });

    const report = await guard.exportWithReportAsync();

    if (options.out === "json") {
      const payload = { format: "json", ...report };
      process.stdout.write(`${JSON.stringify(payload, null, options.pretty ? 2 : 0)}\n`);
    } else {
      process.stdout.write(`${formatPromptText(report.items)}\n`);
    }
    for (const warning of report.warnings) process.stderr.write(`fcg: warning: ${warning}\n`);

    if (options.save) await writeFile(options.save, guard.serialize(true), "utf8");
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`fcg: ${message}\n`);
    if (error instanceof ContextGuardError) {
      return error.code === "ERR_INGEST" || error.code === "ERR_CLI_USAGE" ? 2 : 1;
    }
    return 1;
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
