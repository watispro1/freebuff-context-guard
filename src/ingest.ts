/**
 * Transcript ingestion used by the CLI and available to library users.
 *
 * Accepted shapes are documented in the README:
 *
 * - A JSON array of entries.
 * - A JSON object with one of `items`, `messages`, `events` or `trace`.
 * - JSONL: one entry per line. Blank lines and `//` comments are skipped.
 * - Each entry may be a normalized item (`{ kind: "file", path, content }`),
 *   a chat message (`{ role, content }`, OpenAI or Anthropic style), an agent
 *   event (`{ type: "tool_result", tool, content }`), an image, or a plan step.
 *
 * Provider content blocks are flattened to text:
 * `tool_use`, `tool_result`, `thinking` and `image` all become readable text.
 */
import type { AddItemInput, MessageRole, PlanStepStatus } from "./types.js";
import { IngestError } from "./errors.js";

/** Input format for {@link parseTranscript}. */
export type IngestFormat = "json" | "jsonl" | "auto" | "device";

/** One normalized entry produced by the parser. */
export type IngestEntry = AddItemInput;

/** Options for {@link parseTranscript}. */
export interface IngestOptions {
  /** Input format. Default `auto`. */
  format?: IngestFormat;
  /** Role used for entries that have only text. Default `user`. */
  defaultRole?: MessageRole;
}

/** Full result of {@link parseTranscriptDetailed}. */
export interface ParsedTranscript {
  /** Usable entries, in input order. */
  entries: IngestEntry[];
  /** Non-fatal problems, for example entries with empty content. */
  warnings: string[];
  /** Detected or requested format. */
  format: "json" | "jsonl";
}

/** Result of ingesting a transcript into a guard. */
export interface IngestResult {
  /** Entries added to the guard. */
  added: number;
  /** Entries skipped (meta lines, empty content, unknown kinds). */
  skipped: number;
  /** Non-fatal warnings. */
  warnings: string[];
}

const ROLES: ReadonlySet<string> = new Set(["system", "user", "assistant", "tool"]);
const STATUSES: ReadonlySet<string> = new Set(["pending", "active", "done"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Flatten a content value to text.
 *
 * Strings pass through. Arrays of provider content blocks are joined with
 * newlines: `text` and `thinking` blocks contribute their text, `tool_use`
 * and `tool_result` blocks become bracketed lines, and images become a
 * placeholder or a link. Unknown blocks are JSON-encoded.
 */
function flattenContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    return value
      .map((block) => {
        if (typeof block === "string") return block;
        if (isRecord(block)) {
          if (typeof block.text === "string") return block.text;
          if (block.type === "tool_result") {
            const id = typeof block.tool_use_id === "string" ? ` ${block.tool_use_id}` : "";
            return `[tool-result${id}]\n${flattenContent(block.content)}`;
          }
          if (block.type === "tool_use") {
            const name = typeof block.name === "string" ? block.name : "tool";
            let input: string;
            try {
              input = JSON.stringify(block.input ?? {});
            } catch {
              input = String(block.input);
            }
            return `[tool-use ${name}] ${input}`;
          }
          if (block.type === "thinking" && typeof block.thinking === "string") return block.thinking;
          if (block.type === "image" || block.type === "image_url") {
            const source = isRecord(block.source) && typeof block.source.url === "string" ? block.source.url : undefined;
            const direct = isRecord(block.image_url) && typeof block.image_url.url === "string"
              ? block.image_url.url
              : undefined;
            const url = source ?? direct;
            return url ? `[image ${url}]` : "[image omitted]";
          }
          if (typeof block.content === "string") return block.content;
        }
        try {
          return JSON.stringify(block);
        } catch {
          return "";
        }
      })
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (isRecord(value)) {
    if (typeof value.text === "string") return value.text;
    if (typeof value.content === "string") return value.content;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

/** Render OpenAI assistant `tool_calls` as readable text. */
function renderToolCalls(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const lines: string[] = [];
  for (const call of value) {
    if (!isRecord(call)) continue;
    const fn = isRecord(call.function) ? call.function : undefined;
    const name = typeof fn?.name === "string" ? fn.name : typeof call.name === "string" ? call.name : "tool";
    const args = fn?.arguments ?? call.input ?? call.arguments ?? {};
    let rendered: string;
    try {
      rendered = typeof args === "string" ? args : JSON.stringify(args);
    } catch {
      rendered = String(args);
    }
    lines.push(`[tool-call ${name}] ${rendered}`);
  }
  return lines.join("\n");
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readRole(value: unknown, fallback: MessageRole): MessageRole {
  if (value === "developer") return "system";
  return typeof value === "string" && ROLES.has(value) ? (value as MessageRole) : fallback;
}

/**
 * Normalize one raw entry. Returns `undefined` for entries that should be
 * skipped (for example `{ type: "meta" }` or unknown event kinds).
 *
 * @param raw - One parsed entry.
 * @param index - Position, used in error messages.
 * @param defaultRole - Role for text-only entries.
 * @throws {@link IngestError} when the entry is not usable at all.
 */
export function normalizeEntry(
  raw: unknown,
  index: number,
  defaultRole: MessageRole = "user",
): IngestEntry | undefined {
  if (!isRecord(raw)) {
    throw new IngestError(`Entry ${index + 1} is not an object.`);
  }
  // Unwrap common agent-trace envelopes.
  const entry = isRecord(raw.message) ? { ...raw, ...raw.message, kind: raw.kind ?? raw.type ?? "message" } : raw;
  const kindRaw = typeof entry.kind === "string" ? entry.kind : typeof entry.type === "string" ? entry.type : undefined;
  const pinned = entry.pinned === true ? true : undefined;
  const meta = isRecord(entry.meta) ? entry.meta : undefined;
  const content = flattenContent(entry.content ?? entry.text ?? entry.output ?? entry.result ?? entry.delta);
  const calls = renderToolCalls(entry.tool_calls);
  const withCalls = calls.length > 0 ? (content.length > 0 ? `${content}\n${calls}` : calls) : content;

  switch (kindRaw) {
    case "meta":
    case "start":
    case "end":
    case "done":
    case "usage":
      return undefined;
    case "file":
    case "file_chunk":
    case "file-chunk":
    case "fileChunk": {
      const path = readString(entry.path) ?? readString(entry.file);
      if (!path) throw new IngestError(`File entry ${index + 1} has no path.`);
      return {
        kind: "file",
        path,
        content,
        ...(readNumber(entry.startLine) !== undefined ? { startLine: readNumber(entry.startLine) } : {}),
        ...(readNumber(entry.endLine) !== undefined ? { endLine: readNumber(entry.endLine) } : {}),
        ...(readString(entry.symbol) !== undefined ? { symbol: readString(entry.symbol) } : {}),
        ...(pinned ? { pinned } : {}),
        ...(meta ? { meta } : {}),
      };
    }
    case "tool":
    case "tool_result":
    case "tool-result":
    case "toolResult": {
      const tool = readString(entry.tool) ?? readString(entry.name) ?? "tool";
      return {
        kind: "tool-result",
        tool,
        content: withCalls,
        ...(entry.isError === true || entry.error === true ? { isError: true } : {}),
        ...(pinned ? { pinned } : {}),
        ...(meta ? { meta } : {}),
      };
    }
    case "image":
    case "image_ref":
    case "image-ref": {
      const url = readString(entry.url) ?? readString(entry.image) ?? readString(entry.path);
      if (!url) throw new IngestError(`Image entry ${index + 1} has no url.`);
      const detail = entry.detail === "low" || entry.detail === "high" || entry.detail === "auto"
        ? entry.detail
        : undefined;
      return {
        kind: "image",
        url,
        ...(readString(entry.mediaType) !== undefined ? { mediaType: readString(entry.mediaType) } : {}),
        content,
        ...(detail !== undefined ? { detail } : {}),
        ...(pinned ? { pinned } : {}),
        ...(meta ? { meta } : {}),
      };
    }
    case "plan":
    case "plan_step":
    case "plan-step":
    case "planStep": {
      const status = typeof entry.status === "string" && STATUSES.has(entry.status)
        ? (entry.status as PlanStepStatus)
        : undefined;
      return {
        kind: "plan-step",
        content,
        ...(readNumber(entry.step) !== undefined ? { step: readNumber(entry.step) } : {}),
        ...(status ? { status } : {}),
        ...(pinned ? { pinned } : {}),
        ...(meta ? { meta } : {}),
      };
    }
    case "message":
    case "system":
    case "user":
    case "assistant":
    case "developer": {
      const role = kindRaw === "developer"
        ? "system"
        : kindRaw === "message"
          ? readRole(entry.role, defaultRole)
          : readRole(kindRaw, defaultRole);
      const name = readString(entry.name) ?? readString(entry.tool);
      return {
        kind: "message",
        role,
        content: withCalls,
        ...(name ? { name } : {}),
        ...(pinned ? { pinned } : {}),
        ...(meta ? { meta } : {}),
      };
    }
    default: {
      if (kindRaw && !ROLES.has(kindRaw) && kindRaw !== "message") {
        return undefined;
      }
      const role = readRole(entry.role ?? kindRaw, defaultRole);
      const name = readString(entry.name);
      return {
        kind: "message",
        role,
        content: withCalls,
        ...(name ? { name } : {}),
        ...(pinned ? { pinned } : {}),
        ...(meta ? { meta } : {}),
      };
    }
  }
}

/**
 * Detect `json` versus `jsonl` input.
 *
 * @param text - Raw transcript text.
 */
export function detectFormat(text: string): "json" | "jsonl" {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "json";
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      return "jsonl";
    }
  }
  return "jsonl";
}

/**
 * Parse a transcript and keep its warnings.
 *
 * @param text - Raw transcript text.
 * @param options - Format and default role.
 * @throws {@link IngestError} when the input cannot be parsed.
 */
export function parseTranscriptDetailed(text: string, options: IngestOptions = {}): ParsedTranscript {
  if (options.format === "device") {
    throw new IngestError("Use parseDeviceStream for device streams.");
  }
  const format = options.format && options.format !== "auto" ? options.format : detectFormat(text);
  const defaultRole = options.defaultRole ?? "user";
  const entries: IngestEntry[] = [];
  const warnings: string[] = [];
  const push = (raw: unknown, index: number) => {
    const selected = normalizeEntry(raw, index, defaultRole);
    if (!selected) return;
    if ((selected.content ?? "").trim().length === 0 && selected.kind !== "plan-step") {
      warnings.push(`Entry ${index + 1} has empty content and was skipped.`);
      return;
    }
    entries.push(selected);
  };

  if (format === "jsonl") {
    const lines = text.split(/\r?\n/);
    let entryIndex = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim() ?? "";
      if (line.length === 0 || line.startsWith("//") || line.startsWith("#")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw new IngestError("Invalid JSON line.", i + 1, { cause: error });
      }
      if (isRecord(parsed) && Array.isArray(parsed.items)) {
        for (const item of parsed.items) push(item, entryIndex++);
      } else {
        push(parsed, entryIndex++);
      }
    }
    return { entries, warnings, format };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new IngestError("Transcript is not valid JSON.", 0, { cause: error });
  }
  const rawEntries = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed)
      ? (Array.isArray(parsed.items)
          ? parsed.items
          : Array.isArray(parsed.messages)
            ? parsed.messages
            : Array.isArray(parsed.events)
              ? parsed.events
              : Array.isArray(parsed.trace)
                ? parsed.trace
                : [parsed])
      : [parsed];
  rawEntries.forEach((raw, index) => push(raw, index));
  if (entries.length === 0) warnings.push("No usable entries found.");
  return { entries, warnings, format };
}

/**
 * Parse a transcript into normalized entries.
 *
 * Use {@link parseTranscriptDetailed} when you also need the skip warnings.
 *
 * @param text - Raw transcript text.
 * @param options - Format and default role.
 * @throws {@link IngestError} when the input cannot be parsed.
 */
export function parseTranscript(text: string, options: IngestOptions = {}): IngestEntry[] {
  return parseTranscriptDetailed(text, options).entries;
}

/**
 * Ingest transcript entries into a guard.
 *
 * The guard type is structural so that this module does not import the buffer
 * class (this keeps the module graph acyclic).
 *
 * @param target - Sink with `add`.
 * @param entries - Entries from {@link parseTranscript}.
 */
export function ingestEntries(
  target: { add(input: IngestEntry): unknown },
  entries: readonly IngestEntry[],
): IngestResult {
  let added = 0;
  for (const entry of entries) {
    target.add(entry);
    added += 1;
  }
  return { added, skipped: 0, warnings: [] };
}
