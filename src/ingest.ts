/**
 * Transcript ingestion used by the CLI and available to library users.
 *
 * Accepted shapes are documented in the README and repeated here:
 *
 * - A JSON array of entries.
 * - A JSON object with one of `items`, `messages`, `events` or `trace`.
 * - JSONL: one entry per line.
 * - Each entry may be a normalized item (`{ kind: "file", path, content }`),
 *   a chat message (`{ role, content }` or Anthropic/OpenAI style), an agent
 *   event (`{ type: "tool_result", tool, content }`), or a plan step.
 */
import type { AddItemInput, MessageRole, PlanStepStatus } from "./types.js";
import { IngestError } from "./errors.js";

/** Input format for {@link parseTranscript}. */
export type IngestFormat = "json" | "jsonl" | "auto";

/** One normalized entry produced by the parser. */
export type IngestEntry = AddItemInput;

/** Options for {@link parseTranscript}. */
export interface IngestOptions {
  /** Input format. Default `auto`. */
  format?: IngestFormat;
  /** Role used for entries that have only text. Default `user`. */
  defaultRole?: MessageRole;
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

function flattenContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    return value
      .map((block) => {
        if (typeof block === "string") return block;
        if (isRecord(block)) {
          if (typeof block.text === "string") return block.text;
          if (typeof block.content === "string") return block.content;
        }
        return JSON.stringify(block);
      })
      .join("\n");
  }
  if (isRecord(value)) {
    if (typeof value.text === "string") return value.text;
    if (typeof value.content === "string") return value.content;
  }
  return JSON.stringify(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readRole(value: unknown, fallback: MessageRole): MessageRole {
  return typeof value === "string" && ROLES.has(value) ? (value as MessageRole) : fallback;
}

/**
 * Normalize one raw entry. Returns `undefined` for entries that should be
 * skipped (for example `{ type: "meta" }` or empty content).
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
        content,
        ...(entry.isError === true || entry.error === true ? { isError: true } : {}),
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
      const role = kindRaw === "message" || kindRaw === "developer"
        ? readRole(entry.role, defaultRole)
        : readRole(kindRaw, defaultRole);
      const name = readString(entry.name) ?? readString(entry.tool);
      return {
        kind: "message",
        role,
        content,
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
        content,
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
 * Parse a transcript into normalized entries.
 *
 * @param text - Raw transcript text.
 * @param options - Format and default role.
 * @throws {@link IngestError} when the input cannot be parsed.
 */
export function parseTranscript(text: string, options: IngestOptions = {}): IngestEntry[] {
  const format = options.format && options.format !== "auto" ? options.format : detectFormat(text);
  const defaultRole = options.defaultRole ?? "user";
  const entries: IngestEntry[] = [];
  const warnings: string[] = [];
  const push = (raw: unknown, index: number) => {
    const selected = normalizeEntry(raw, index, defaultRole);
    if (selected) {
      if (selected.content.trim().length === 0 && selected.kind !== "plan-step") {
        warnings.push(`Entry ${index + 1} has empty content and was skipped.`);
        return;
      }
      entries.push(selected);
    }
  };

  if (format === "jsonl") {
    const lines = text.split(/\r?\n/);
    let entryIndex = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim() ?? "";
      if (line.length === 0 || line.startsWith("//")) continue;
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
    return entries;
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
  return entries;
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
