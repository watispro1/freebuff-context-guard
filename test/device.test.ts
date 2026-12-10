import { describe, expect, it } from "vitest";
import { ContextGuard, IngestError, deviceEventsToInputs, parseDeviceStream } from "../src/index.js";
import { CharEstimator } from "./helpers.js";

describe("device streams", () => {
  it("maps commands and notes to user messages with metadata", () => {
    const { entries, warnings } = deviceEventsToInputs([
      { text: "Open the failing test", intent: "command", source: "n1", at: 10 },
      { text: "the login button is small" },
    ]);
    expect(warnings).toEqual([]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: "message", role: "user", content: "Open the failing test" });
    expect(entries[0]?.meta).toMatchObject({ deviceEvent: true, intent: "command", device: "n1", at: 10 });
    expect(entries[1]?.meta).toMatchObject({ intent: "note" });
  });

  it("maps errors to tool results", () => {
    const { entries } = deviceEventsToInputs([{ text: "signal lost", intent: "error", source: "n1" }]);
    expect(entries[0]).toMatchObject({ kind: "tool-result", tool: "n1", content: "signal lost", isError: true });
  });

  it("defaults an unknown intent to note", () => {
    const { entries } = deviceEventsToInputs([{ text: "hello", intent: "shout" as never }]);
    expect(entries[0]?.meta).toMatchObject({ intent: "note" });
  });

  it("skips events with empty text and warns", () => {
    const { entries, warnings } = deviceEventsToInputs([{ text: "   " }, { text: "ok" }]);
    expect(entries).toHaveLength(1);
    expect(warnings[0]).toContain("Event 1");
  });

  it("parses JSON, wrapped JSON and JSONL streams", () => {
    expect(parseDeviceStream('[{"text":"a"},{"text":"b"}]').entries).toHaveLength(2);
    expect(parseDeviceStream('{"events":[{"text":"a"}]}').entries).toHaveLength(1);
    const jsonl = [
      '{"text":"one","intent":"command"}',
      "// free text",
      "# also free",
      '{"text":"two","intent":"error"}',
    ].join("\n");
    const parsed = parseDeviceStream(jsonl);
    expect(parsed.entries.map((entry) => entry.kind)).toEqual(["message", "tool-result"]);
  });

  it("rejects invalid JSON with a line number", () => {
    expect(() => parseDeviceStream('{"text":"ok"}\nnot json')).toThrowError(IngestError);
    try {
      parseDeviceStream('{"text":"ok"}\nnot json');
    } catch (error) {
      expect((error as IngestError).line).toBe(2);
    }
  });

  it("warns about an empty stream and skipped events", () => {
    expect(parseDeviceStream("").warnings[0]).toContain("empty");
    const parsed = parseDeviceStream('[{"at":1}, 42]');
    expect(parsed.entries).toHaveLength(0);
    expect(parsed.warnings.join(" ")).toContain("no text");
    expect(parsed.warnings.join(" ")).toContain("not an object");
  });

  it("sorts by time and drops repeated events when asked", () => {
    const sorted = deviceEventsToInputs(
      [
        { text: "second", at: 2 },
        { text: "first", at: 1 },
        { text: "first", at: 1 },
      ],
      { sortByTime: true, dropRepeats: true },
    );
    expect(sorted.entries.map((entry) => entry.content)).toEqual(["first", "second"]);
    expect(sorted.warnings).toHaveLength(1);
    const parsed = parseDeviceStream('[{"text":"a","at":2},{"text":"a","at":2}]', { dropRepeats: true });
    expect(parsed.entries).toHaveLength(1);
    expect(parseDeviceStream('[{"text":"a"},{"text":"a"}]').entries).toHaveLength(2);
  });

  it("adds device entries to a guard", () => {
    const guard = new ContextGuard({ maxTokens: 1000, tokenizer: new CharEstimator() });
    for (const entry of deviceEventsToInputs([{ text: "hello" }]).entries) guard.add(entry);
    const items = guard.export();
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe("message");
  });
});
