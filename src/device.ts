/**
 * Device stream adapter.
 *
 * A device stream is a list of short text events from anything that can send
 * text: a phone, a watch, an accessibility keyboard, or a brain-computer
 * interface such as Neuralink. This adapter turns those events into guard
 * items. It needs no vendor API, no key and no network.
 *
 * Two entry points:
 *
 * - {@link deviceEventsToInputs}: you already have event objects.
 * - {@link parseDeviceStream}: you have JSON or JSONL text to parse first.
 *
 * ```ts
 * const guard = new ContextGuard({ maxTokens: 2000 });
 * for (const entry of deviceEventsToInputs(events).entries) guard.add(entry);
 * ```
 */
import type { AddItemInput } from "./types.js";
import { IngestError } from "./errors.js";

/** Meaning of one device event. */
export type DeviceIntent = "command" | "note" | "error";

/** One short event from a device or app. */
export interface DeviceEvent {
  /** Event text, for example a spoken command or a note. */
  readonly text: string;
  /** Timestamp from the device, in milliseconds or any monotonic unit. */
  readonly at?: number;
  /** Device or app name. Stored in `meta.device`. */
  readonly source?: string;
  /** What the event means. Default `note`. */
  readonly intent?: DeviceIntent;
}

/** Options for {@link deviceEventsToInputs} and {@link parseDeviceStream}. */
export interface DeviceStreamOptions {
  /**
   * Sort events by their `at` timestamp first. The sort is stable, so events
   * with the same or no timestamp keep their arrival order. Default `false`.
   */
  sortByTime?: boolean;
  /**
   * Skip an event that repeats the previous text and intent, for example a
   * stuck button that sends the same command twice. Default `false`.
   */
  dropRepeats?: boolean;
}

/** Result of {@link parseDeviceStream} and {@link deviceEventsToInputs}. */
export interface DeviceStream {
  /** Entries ready for `guard.add()`. */
  readonly entries: AddItemInput[];
  /** Non-fatal problems, for example an event with empty text. */
  readonly warnings: string[];
}

const INTENTS: ReadonlySet<DeviceIntent> = new Set(["command", "note", "error"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readIntent(value: unknown): DeviceIntent | undefined {
  return typeof value === "string" && INTENTS.has(value as DeviceIntent) ? (value as DeviceIntent) : undefined;
}

/**
 * Map one device event to an add input.
 *
 * - `command` and `note` become user messages.
 * - `error` becomes a tool result with `isError: true`, because a failed
 *   readout is closer to tool output than to a chat turn.
 * - Every item carries `meta.deviceEvent`, `meta.intent` and, when known,
 *   `meta.device` and `meta.at`.
 */
function toInput(event: DeviceEvent): AddItemInput | undefined {
  const text = event.text.trim();
  if (text.length === 0) return undefined;
  const intent = event.intent && INTENTS.has(event.intent) ? event.intent : "note";
  const meta: Record<string, unknown> = {
    deviceEvent: true,
    intent,
    ...(event.source ? { device: event.source } : {}),
    ...(event.at !== undefined ? { at: event.at } : {}),
  };
  if (intent === "error") {
    return { kind: "tool-result", tool: event.source ?? "device", content: text, isError: true, meta };
  }
  return { kind: "message", role: "user", content: text, meta };
}

/**
 * Convert device events into add inputs.
 *
 * @param events - Event objects in arrival order.
 * @returns Entries plus a warning for each event that was skipped.
 */
export function deviceEventsToInputs(
  events: readonly DeviceEvent[],
  options: DeviceStreamOptions = {},
): DeviceStream {
  const ordered = options.sortByTime === true
    ? [...events].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    : [...events];
  const entries: AddItemInput[] = [];
  const warnings: string[] = [];
  let previous: string | undefined;
  ordered.forEach((event, index) => {
    const input = toInput(event);
    if (!input) {
      warnings.push(`Event ${index + 1} has empty text and was skipped.`);
      return;
    }
    const intent = typeof input.meta === "object" && input.meta !== null ? input.meta.intent : undefined;
    const signature = `${String(intent)}|${event.text.trim()}`;
    if (options.dropRepeats === true && signature === previous) {
      warnings.push(`Event ${index + 1} repeats the previous event and was skipped.`);
      return;
    }
    previous = signature;
    entries.push(input);
  });
  return { entries, warnings };
}

/**
 * Parse a device stream from JSON or JSONL text.
 *
 * Accepted shapes:
 *
 * - a JSON array of events;
 * - an object with an `events` array;
 * - JSONL: one event per line, with `//` and `#` comments skipped.
 *
 * Each event needs a `text` field. `at`, `source` and `intent` are optional.
 *
 * @param text - Raw stream text.
 * @throws {@link IngestError} for invalid JSON or JSONL.
 */
export function parseDeviceStream(text: string, options: DeviceStreamOptions = {}): DeviceStream {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { entries: [], warnings: ["Device stream is empty."] };
  }

  // A whole JSON document wins over line-by-line parsing, so one array and one
  // JSONL stream both work without a format flag.
  let rawEvents: unknown[] = [];
  let wholeDocument = false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    wholeDocument = true;
    rawEvents = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.events)
        ? parsed.events
        : [parsed];
  } catch {
    wholeDocument = false;
  }
  if (!wholeDocument) {
    const lines = trimmed.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim() ?? "";
      if (line.length === 0 || line.startsWith("//") || line.startsWith("#")) continue;
      try {
        rawEvents.push(JSON.parse(line));
      } catch (error) {
        throw new IngestError("Invalid JSON line.", i + 1, { cause: error });
      }
    }
  }

  const warnings: string[] = [];
  const events: DeviceEvent[] = [];
  rawEvents.forEach((raw, index) => {
    if (!isRecord(raw)) {
      warnings.push(`Event ${index + 1} is not an object and was skipped.`);
      return;
    }
    if (typeof raw.text !== "string") {
      warnings.push(`Event ${index + 1} has no text and was skipped.`);
      return;
    }
    const intent = readIntent(raw.intent);
    events.push({
      text: raw.text,
      ...(typeof raw.at === "number" && Number.isFinite(raw.at) ? { at: raw.at } : {}),
      ...(typeof raw.source === "string" && raw.source.length > 0 ? { source: raw.source } : {}),
      ...(intent !== undefined ? { intent } : {}),
    });
  });
  const stream = deviceEventsToInputs(events, options);
  return { entries: stream.entries, warnings: [...warnings, ...stream.warnings] };
}
