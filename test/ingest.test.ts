import { describe, expect, it } from "vitest";
import { IngestError, detectFormat, parseTranscript, parseTranscriptDetailed } from "../src/index.js";

describe("transcript ingestion", () => {
  it("normalizes roles, tool results and file excerpts", () => {
    const entries = parseTranscript(
      JSON.stringify([
        { role: "system", content: "sys" },
        { type: "tool_result", tool: "shell", content: "boom", isError: true },
        { type: "file", path: "src/a.ts", content: "const a = 1;", startLine: 4 },
        { type: "plan", content: "Patch a", status: "active" },
      ]),
    );
    expect(entries.map((entry) => entry.kind)).toEqual(["message", "tool-result", "file", "plan-step"]);
    expect(entries[1]).toMatchObject({ tool: "shell", isError: true });
    expect(entries[2]).toMatchObject({ path: "src/a.ts", startLine: 4 });
    expect(entries[3]).toMatchObject({ status: "active" });
  });

  it("maps the developer role to system", () => {
    const entries = parseTranscript(JSON.stringify([{ role: "developer", content: "be nice" }]));
    expect(entries[0]).toMatchObject({ kind: "message", role: "system", content: "be nice" });
  });

  it("unwraps agent-trace envelopes", () => {
    const entries = parseTranscript(JSON.stringify([{ message: { role: "user", content: "inner" }, ts: 1 }]));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ role: "user", content: "inner" });
  });

  it("skips meta lines and warns about empty content", () => {
    const parsed = parseTranscriptDetailed(
      JSON.stringify([
        { role: "user", content: "keep me" },
        { role: "user", content: "" },
        { type: "meta", elapsed: 3 },
        { type: "unknown-event" },
      ]),
    );
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.warnings.join(" ")).toContain("Entry 2");
    expect(parsed.warnings.join(" ")).toContain("empty content");
    expect(parsed.format).toBe("json");
  });

  it("reads JSONL with comments and blank lines", () => {
    const text = [
      '{"role":"user","content":"one"}',
      "// a comment",
      "",
      "# another comment",
      '{"role":"assistant","content":"two"}',
    ].join("\n");
    const parsed = parseTranscriptDetailed(text);
    expect(parsed.format).toBe("jsonl");
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.warnings).toEqual([]);
  });

  it("reads a JSONL file of item batches", () => {
    const text = `${JSON.stringify({ items: [{ role: "user", content: "a" }, { role: "user", content: "b" }] })}\n`;
    expect(parseTranscript(text)).toHaveLength(2);
  });

  it("reports the line number of invalid JSONL", () => {
    expect(() => parseTranscript('{"role":"user","content":"ok"}\nnot json\n', { format: "jsonl" })).toThrowError(
      IngestError,
    );
    try {
      parseTranscript('{"role":"user","content":"ok"}\nnot json\n', { format: "jsonl" });
    } catch (error) {
      expect((error as IngestError).line).toBe(2);
      expect((error as Error).message).toContain("Line 2");
    }
  });

  it("uses the default role for text-only entries", () => {
    const entries = parseTranscript(JSON.stringify([{ content: "text only" }]), { defaultRole: "assistant" });
    expect(entries[0]).toMatchObject({ role: "assistant", content: "text only" });
  });

  it("detects json and jsonl input", () => {
    expect(detectFormat('{"items":[]}')).toBe("json");
    expect(detectFormat("not json")).toBe("jsonl");
    expect(detectFormat("   ")).toBe("json");
    expect(detectFormat('{"broken": ')).toBe("jsonl");
  });
});
