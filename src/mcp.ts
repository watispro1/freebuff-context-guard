/**
 * Model Context Protocol (MCP) server over stdio.
 *
 * The server lets an MCP client such as Claude Desktop or Cursor use this
 * package with no user code. It exposes two tools:
 *
 * - `guard_trim`: ingest a transcript, apply a token budget, return the
 *   trimmed prompt text.
 * - `guard_plan`: ingest the same transcript and return the keep/drop plan.
 *
 * The transport is newline-delimited JSON (one JSON-RPC 2.0 object per line),
 * which is the MCP stdio framing. There is no dependency and no network call.
 *
 * This module is a separate entry point (`freebuff-context-guard/mcp`), so the
 * core library stays free of Node built-ins.
 *
 * ```ts
 * import { runMcpServer } from "freebuff-context-guard/mcp";
 * await runMcpServer();
 * ```
 */
import type { Readable, Writable } from "node:stream";
import { ContextGuard } from "./buffer.js";
import { ContextGuardError } from "./errors.js";
import { formatPromptText } from "./format.js";
import { parseTranscriptDetailed } from "./ingest.js";
import { MODEL_FAMILIES } from "./tokens.js";
import { PACKAGE_VERSION } from "./version.js";
import type { BudgetPlan, ExportReport, ModelFamily } from "./types.js";

/** MCP protocol version this server speaks. */
export const MCP_PROTOCOL_VERSION = "2024-11-05";

/** Name and version reported in the `initialize` result. */
export const MCP_SERVER_INFO: Readonly<{ name: string; version: string }> = Object.freeze({
  name: "freebuff-context-guard",
  version: PACKAGE_VERSION,
});

/** One text block in a tool result. */
export interface McpTextContent {
  /** Content type. Always `text`. */
  type: "text";
  /** Text payload. */
  text: string;
}

/** Result of a `tools/call` request. */
export interface McpToolResult {
  /** Text blocks returned to the client. */
  content: McpTextContent[];
  /** True when the tool failed but the request itself was valid. */
  isError?: boolean;
}



/** One tool advertised by `tools/list`. */
export interface McpToolDescriptor {
  /** Tool name used in `tools/call`. */
  name: string;
  /** Human-readable description. */
  description: string;
  /** JSON Schema for the `arguments` object. */
  inputSchema: Record<string, unknown>;
}

/** Budget and transcript arguments shared by both tools. */
interface TrimArguments {
  /** Raw transcript text: JSON or JSONL. */
  transcript: string;
  /** Input token budget. */
  tokens: number;
  /** Strategy name, when the client chose one. */
  strategy?: string;
  /** Model family used by the token estimator. */
  model?: ModelFamily;
  /** Goal string for semantic scoring. */
  goal?: string;
  /** File paths to pin. */
  pins: string[];
  /** Maximum exported item count. */
  maxItems?: number;
}

/** Summarized counts used by the one-line summary. */
interface SummaryCounts {
  /** Items kept. */
  included: number;
  /** Items dropped, including manual drops. */
  dropped: number;
  /** Tokens kept. */
  used: number;
  /** Token budget. */
  budget: number;
}

/** Arguments for one tool call are invalid. Reported as JSON-RPC `-32602`. */
export class McpInvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpInvalidParamsError";
  }
}

const STRATEGY_NAMES: readonly string[] = Object.freeze([
  "recency-role",
  "importance",
  "semantic",
  "composite",
]);

const TRIM_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    transcript: {
      type: "string",
      description: "Agent transcript as JSON or JSONL (OpenAI, Anthropic, normalized items or agent events).",
    },
    tokens: {
      type: "integer",
      minimum: 1,
      default: 4000,
      description: "Hard input token budget.",
    },
    strategy: {
      type: "string",
      enum: [...STRATEGY_NAMES],
      description: "Eviction strategy. Default recency-role.",
    },
    model: {
      type: "string",
      enum: [...MODEL_FAMILIES],
      description: "Model family for token estimation. Default generic.",
    },
    goal: {
      type: "string",
      description: "Goal string used by the semantic and composite strategies.",
    },
    pins: {
      type: "array",
      items: { type: "string" },
      description: "File paths to pin before trimming.",
    },
    maxItems: {
      type: "integer",
      minimum: 1,
      description: "Maximum number of exported items.",
    },
  },
  required: ["transcript"],
  additionalProperties: false,
};

/** Tools advertised by `tools/list`, in order. */
export const MCP_TOOLS: readonly McpToolDescriptor[] = Object.freeze([
  Object.freeze({
    name: "guard_trim",
    description:
      "Fit an agent transcript into a token budget and return the trimmed, prompt-ready text plus a one-line accounting summary.",
    inputSchema: TRIM_SCHEMA,
  }),
  Object.freeze({
    name: "guard_plan",
    description:
      "Dry-run a token budget: show each item as keep or drop with its token cost, score and priority, without changing anything.",
    inputSchema: TRIM_SCHEMA,
  }),
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** JSON-RPC success envelope. */
function success(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

/** JSON-RPC error envelope. */
function failure(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

/** Read and validate the shared tool arguments. */
function readTrimArguments(value: unknown): TrimArguments {
  if (value === undefined) {
    throw new McpInvalidParamsError("This tool needs an arguments object with a transcript.");
  }
  if (!isRecord(value)) throw new McpInvalidParamsError("Tool arguments must be an object.");

  const transcript = value.transcript;
  if (typeof transcript !== "string" || transcript.trim().length === 0) {
    throw new McpInvalidParamsError("transcript must be a non-empty string.");
  }

  const rawTokens = value.tokens;
  const tokens = rawTokens === undefined ? 4000 : rawTokens;
  if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens <= 0) {
    throw new McpInvalidParamsError("tokens must be a positive integer.");
  }

  const rawStrategy = value.strategy;
  if (rawStrategy !== undefined) {
    if (typeof rawStrategy !== "string" || !STRATEGY_NAMES.includes(rawStrategy)) {
      throw new McpInvalidParamsError(`strategy must be one of ${STRATEGY_NAMES.join(", ")}.`);
    }
  }

  const rawModel = value.model;
  if (rawModel !== undefined) {
    if (typeof rawModel !== "string" || !MODEL_FAMILIES.includes(rawModel as ModelFamily)) {
      throw new McpInvalidParamsError(`model must be one of ${MODEL_FAMILIES.join(", ")}.`);
    }
  }

  const rawGoal = value.goal;
  if (rawGoal !== undefined && typeof rawGoal !== "string") {
    throw new McpInvalidParamsError("goal must be a string.");
  }

  const pins: string[] = [];
  const rawPins = value.pins;
  if (rawPins !== undefined) {
    if (!Array.isArray(rawPins)) throw new McpInvalidParamsError("pins must be an array of strings.");
    for (const entry of rawPins as unknown[]) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        throw new McpInvalidParamsError("pins must be an array of non-empty strings.");
      }
      pins.push(entry);
    }
  }

  const rawMaxItems = value.maxItems;
  if (rawMaxItems !== undefined) {
    if (typeof rawMaxItems !== "number" || !Number.isInteger(rawMaxItems) || rawMaxItems < 1) {
      throw new McpInvalidParamsError("maxItems must be a positive integer.");
    }
  }

  return {
    transcript,
    tokens,
    ...(typeof rawStrategy === "string" ? { strategy: rawStrategy } : {}),
    ...(typeof rawModel === "string" ? { model: rawModel as ModelFamily } : {}),
    ...(typeof rawGoal === "string" ? { goal: rawGoal } : {}),
    pins,
    ...(typeof rawMaxItems === "number" ? { maxItems: rawMaxItems } : {}),
  };
}

/**
 * Build a guard from the tool arguments and ingest the transcript.
 *
 * Trimming is deferred so that `pins` can match every ingested item.
 */
function buildGuard(args: TrimArguments): ContextGuard {
  const guard = new ContextGuard({
    maxTokens: args.tokens,
    deferTrim: true,
    ...(args.strategy !== undefined ? { strategy: args.strategy } : {}),
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.goal !== undefined ? { goal: args.goal } : {}),
    ...(args.maxItems !== undefined ? { maxItems: args.maxItems } : {}),
  });
  const parsed = parseTranscriptDetailed(args.transcript, { format: "auto" });
  for (const entry of parsed.entries) guard.add(entry);
  for (const path of args.pins) guard.pinMatching({ path });
  return guard;
}

/** One summary line shared by both tools. */
function formatSummary(counts: SummaryCounts): string {
  const total = counts.included + counts.dropped;
  return `kept ${counts.included}/${total} items, ${counts.used}/${counts.budget} tokens, ${counts.dropped} dropped`;
}

/** Summary counts from a full export report. */
function reportCounts(report: ExportReport): SummaryCounts {
  return {
    included: report.itemCount.included,
    dropped: report.itemCount.dropped,
    used: report.tokens.used,
    budget: report.tokens.budget,
  };
}

/** Summary counts from a dry-run budget plan. */
function planCounts(plan: BudgetPlan): SummaryCounts {
  return {
    included: plan.itemCount.included,
    dropped: plan.itemCount.dropped,
    used: plan.tokens.used,
    budget: plan.tokens.budget,
  };
}

/** Run `guard_trim` and build the tool result. */
function runTrim(args: TrimArguments): McpToolResult {
  const guard = buildGuard(args);
  const report = guard.exportWithReport({ consumeEvictions: true });
  const text = formatPromptText(report.items);
  const warningLines = report.warnings.map((warning) => `warning: ${warning}`);
  return {
    content: [
      {
        type: "text",
        text: [text, ...warningLines, formatSummary(reportCounts(report))].filter((line) => line.length > 0).join("\n"),
      },
    ],
  };
}

/** Render a budget plan as a fixed-width table. */
function renderPlanTable(plan: BudgetPlan): string {
  const headers = ["DECISION", "KIND", "TOKENS", "SCORE", "PRIORITY", "LABEL"];
  const rows = plan.items.map((decision) => [
    decision.decision,
    decision.kind,
    String(decision.tokens),
    decision.score.toFixed(2),
    String(decision.priority),
    decision.label,
  ]);
  const widths = headers.map((header, column) =>
    rows.reduce((width, row) => Math.max(width, (row[column] ?? "").length), header.length),
  );
  const renderRow = (row: readonly string[]): string =>
    row.map((cell, column) => cell.padEnd(widths[column] ?? cell.length)).join("  ").trimEnd();
  return [renderRow(headers), ...rows.map(renderRow)].join("\n");
}

/** Run `guard_plan` and build the tool result. */
function runPlan(args: TrimArguments): McpToolResult {
  const guard = buildGuard(args);
  const plan = guard.explainBudget();
  const text = `${renderPlanTable(plan)}\n\n${formatSummary(planCounts(plan))}`;
  return { content: [{ type: "text", text }] };
}

/** Read the JSON-RPC id from an untrusted value. */
function idOf(request: unknown): unknown {
  if (!isRecord(request)) return null;
  return Object.prototype.hasOwnProperty.call(request, "id") ? request.id : null;
}

/**
 * Handle one MCP request.
 *
 * Supported methods: `initialize`, `ping`, `tools/list` and `tools/call`.
 * A notification (a request without `id`) never produces a response and
 * resolves to `undefined`.
 *
 * Error codes: `-32600` invalid request, `-32601` unknown method, `-32602`
 * invalid params or unknown tool, `-32603` unexpected tool failure. A tool
 * failure caused by bad input data (for example an invalid transcript) is
 * returned as a normal result with `isError: true` instead.
 *
 * @param request - Parsed JSON-RPC request.
 * @returns A JSON-RPC response object, or `undefined` for a notification.
 */
export async function handleMcpRequest(request: unknown): Promise<unknown | undefined> {
  if (!isRecord(request)) return failure(null, -32600, "Invalid request.");
  const hasId = Object.prototype.hasOwnProperty.call(request, "id");
  if (!hasId) return undefined;
  const id = request.id;

  const method = request.method;
  if (typeof method !== "string" || method.length === 0) {
    return failure(id, -32600, "Invalid request: method must be a string.");
  }

  switch (method) {
    case "initialize":
      return success(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
        instructions:
          "Call guard_trim to fit an agent transcript into a token budget, or guard_plan to see what would be kept and dropped.",
      });
    case "ping":
      return success(id, {});
    case "tools/list":
      return success(id, { tools: MCP_TOOLS });
    case "tools/call": {
      const params = isRecord(request.params) ? request.params : undefined;
      const name = params?.name;
      if (typeof name !== "string" || name.length === 0) {
        return failure(id, -32602, "tools/call needs a non-empty tool name.");
      }
      try {
        const args = readTrimArguments(params?.arguments);
        if (name === "guard_trim") return success(id, runTrim(args));
        if (name === "guard_plan") return success(id, runPlan(args));
        return failure(id, -32602, `Unknown tool "${name}".`);
      } catch (error) {
        if (error instanceof McpInvalidParamsError) return failure(id, -32602, error.message);
        if (error instanceof ContextGuardError) {
          return success(id, { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true });
        }
        return failure(id, -32603, messageOf(error));
      }
    }
    default:
      return failure(id, -32601, `Unknown method "${method}".`);
  }
}

/** Options for {@link runMcpServer}. */
export interface McpServerOptions {
  /** Input stream. Default `process.stdin`. */
  input?: Readable;
  /** Output stream. Default `process.stdout`. */
  output?: Writable;
}

/**
 * Run the MCP server on newline-delimited JSON until the input ends.
 *
 * Blank lines are ignored. A line that is not valid JSON produces one
 * `-32700` parse error and the server keeps running. The promise resolves on
 * input end and never rejects because of a bad line.
 *
 * @param options - Streams. Defaults are the process streams.
 */
export async function runMcpServer(options: McpServerOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const write = (value: unknown): void => {
    if (value === undefined) return;
    output.write(`${JSON.stringify(value)}\n`);
  };

  const handleLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      write(failure(null, -32700, "Parse error."));
      return;
    }
    try {
      write(await handleMcpRequest(parsed));
    } catch (error) {
      write(failure(idOf(parsed), -32603, messageOf(error)));
    }
  };

  input.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of input) {
    buffer += chunk.toString();
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      await handleLine(line);
      index = buffer.indexOf("\n");
    }
  }
  if (buffer.trim().length > 0) await handleLine(buffer);
}

const entry = process.argv[1] ?? "";
// Covers `node dist/mcp.js`, the `fcg-mcp` bin symlink and the Windows shims.
const invokedDirectly = /(?:^|[/\\])mcp(?:\.(?:js|cjs|mjs|ts|cmd|ps1))?$/.test(entry);
if (invokedDirectly) {
  runMcpServer().catch((error: unknown) => {
    process.stderr.write(`fcg-mcp: ${messageOf(error)}\n`);
    process.exitCode = 1;
  });
}
