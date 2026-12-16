import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ContextGuard,
  MODEL_PRESETS,
  createExtractiveSummarizer,
  createHeuristicEstimator,
  detectChatFormat,
  fitMessages,
  fitMessagesAsync,
  groupToolExchanges,
  planTrim,
  resolveModelPreset,
  toAnthropicVisionPayload,
  truncateContent,
  type BudgetWarningEvent,
  type ContextItem,
} from "../src/index.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fcg = (args: string[], input = "") =>
  spawnSync(process.execPath, [cli, ...args], { input, encoding: "utf8" });

describe("atomic item groups", () => {
  it("evicts all members of a group together under budget pressure", () => {
    const guard = new ContextGuard({ maxTokens: 120, deferTrim: true });
    guard.addMessage({ id: "call1", role: "assistant", content: "Calling shell tool to run tests", group: "tx-1" });
    guard.addToolResult({ id: "res1", tool: "shell", content: "FAIL auth.test.ts\n".repeat(12), group: "tx-1" });
    guard.addMessage({ id: "recent", role: "user", content: "Now explain the fix concisely.", pinned: true });

    const report = guard.exportWithReport();
    const keptIds = new Set(report.items.map((item) => item.id));
    expect(keptIds.has("call1")).toBe(keptIds.has("res1"));
    expect(keptIds.has("call1")).toBe(false);
    expect(keptIds.has("recent")).toBe(true);
  });

  it("protects the entire group when any member is pinned", () => {
    const guard = new ContextGuard({ maxTokens: 80, deferTrim: true });
    guard.addMessage({ id: "call1", role: "assistant", content: "Calling read_file", group: "tx-pinned", pinned: true });
    guard.addToolResult({ id: "res1", tool: "read_file", content: "export const x = 1;\n".repeat(10), group: "tx-pinned" });
    guard.addMessage({ id: "other", role: "user", content: "Unrelated chatter ".repeat(10) });

    const kept = guard.export();
    const keptIds = new Set(kept.map((item) => item.id));
    expect(keptIds.has("call1")).toBe(true);
    expect(keptIds.has("res1")).toBe(true);
    expect(keptIds.has("other")).toBe(false);
  });

  it("supports group(), clearGroup(), and serialization round-trip", () => {
    const guard = new ContextGuard({ maxTokens: 2000 });
    guard.addMessage({ id: "a", role: "assistant", content: "call", group: "g1" });
    guard.addToolResult({ id: "b", tool: "shell", content: "ok", group: "g1" });
    guard.addMessage({ id: "c", role: "user", content: "solo" });

    expect(guard.group("g1").map((item) => item.id)).toEqual(["a", "b"]);

    const restored = ContextGuard.fromJSON(guard.serialize());
    expect(restored.group("g1").map((item) => item.id)).toEqual(["a", "b"]);
    expect(restored.clearGroup("g1")).toBe(2);
    expect(restored.size).toBe(1);
    expect(restored.get("c")).toBeDefined();
  });

  it("never splits an atomic group in planTrim (property)", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            tokens: fc.integer({ min: 5, max: 60 }),
            group: fc.option(fc.constantFrom("g1", "g2", "g3"), { nil: undefined }),
            pinned: fc.boolean(),
            priority: fc.integer({ min: -2, max: 3 }),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        fc.integer({ min: 20, max: 300 }),
        (specs, budget) => {
          const items: ContextItem[] = specs.map((spec, index) => ({
            kind: "message",
            id: `item-${index}`,
            seq: index + 1,
            tokens: spec.tokens,
            pinned: spec.pinned,
            priority: spec.priority,
            meta: {},
            role: "user",
            content: `msg ${index}`,
            ...(spec.group !== undefined ? { group: spec.group } : {}),
          }));
          const plan = planTrim({
            items,
            totalTokens: items.reduce((s, i) => s + i.tokens, 0),
            maxTokens: budget,
            maxItems: Number.POSITIVE_INFINITY,
            kindBudgets: {},
            isProtected: (item) => item.pinned,
            now: 0,
            explain: (item) => ({ total: item.seq / (items.length + 1), parts: {} }),
            origin: "export",
          });
          const byGroup = new Map<string, boolean[]>();
          for (const item of items) {
            if (!item.group) continue;
            const list = byGroup.get(item.group) ?? [];
            list.push(plan.keptIds.has(item.id));
            byGroup.set(item.group, list);
          }
          for (const states of byGroup.values()) {
            expect(new Set(states).size).toBe(1);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("budget headroom and watermark helpers", () => {
  it("supports shouldCompact(), canFit(), and budget-warning hysteresis", () => {
    const events: BudgetWarningEvent[] = [];
    const guard = new ContextGuard({
      maxTokens: 100,
      deferTrim: true,
      utilizationWarningThreshold: 0.7,
      kindBudgets: { "tool-result": 30 },
    });
    guard.on("budget-warning", (event) => events.push(event));

    expect(guard.shouldCompact(0.7)).toBe(false);
    expect(guard.canFit(50)).toBe(true);
    expect(guard.canFit(101)).toBe(false);
    expect(guard.canFit("short text")).toBe(true);
    expect(guard.canFit({ kind: "tool-result", tool: "shell", content: "word ".repeat(80) })).toBe(false);

    const first = guard.addMessage({ role: "user", content: "alpha beta gamma ".repeat(25) });
    expect(guard.shouldCompact(0.7)).toBe(true);
    expect(events.length).toBe(1);
    expect(events[0]!.threshold).toBe(0.7);
    expect(events[0]!.utilization).toBeGreaterThanOrEqual(0.7);

    // Adding more while still above threshold does not re-fire.
    guard.addMessage({ role: "assistant", content: "more text" });
    expect(events.length).toBe(1);

    // Dropping below threshold resets hysteresis so the next crossing fires again.
    guard.remove(first.id);
    expect(guard.shouldCompact(0.7)).toBe(false);
    guard.addMessage({ role: "user", content: "alpha beta gamma ".repeat(26) });
    expect(events.length).toBe(2);

    // Persists through serialization.
    const restored = ContextGuard.fromJSON(guard.serialize());
    expect(restored.options.utilizationWarningThreshold).toBe(0.7);
  });
});

describe("smart truncateContent", () => {
  const est = createHeuristicEstimator({ model: "gpt" });

  it("supports head, tail, and head-tail modes with snapToLine", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line-${String(i + 1).padStart(2, "0")}: payload data here`).join("\n");
    const head = truncateContent(lines, est, 40, { mode: "head", snapToLine: true });
    expect(head.truncated).toBe(true);
    expect(head.content.startsWith("line-01:")).toBe(true);
    expect(est.count(head.content)).toBeLessThanOrEqual(40);

    const tail = truncateContent(lines, est, 40, { mode: "tail", snapToLine: true });
    expect(tail.truncated).toBe(true);
    expect(tail.content.endsWith("line-40: payload data here")).toBe(true);
    expect(est.count(tail.content)).toBeLessThanOrEqual(40);
  });

  it("never splits UTF-16 surrogate pairs (emoji)", () => {
    const text = "🚀🎉🔥✨".repeat(60);
    for (const mode of ["head-tail", "head", "tail"] as const) {
      for (const limit of [10, 25, 50, 75]) {
        const res = truncateContent(text, est, limit, { mode });
        expect(res.truncated).toBe(true);
        // No lone high or low surrogates anywhere in the truncated output.
        for (let i = 0; i < res.content.length; i += 1) {
          const code = res.content.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = res.content.charCodeAt(i + 1);
            expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
            i += 1;
          } else {
            expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
          }
        }
      }
    }
  });
});

describe("expanded model presets and custom presets", () => {
  it("resolves modern Claude, Gemini, GPT-5, DeepSeek, Llama-4, Mistral and Qwen presets", () => {
    expect(resolveModelPreset("claude-sonnet-4-6")?.contextWindow).toBe(1_000_000);
    expect(resolveModelPreset("claude-opus-4.6")?.name).toBe("claude-opus-4-6");
    expect(resolveModelPreset("gemini-3-pro")?.family).toBe("gemini");
    expect(resolveModelPreset("gpt-5.2")?.family).toBe("gpt");
    expect(resolveModelPreset("deepseek-r1")?.family).toBe("deepseek");
    expect(resolveModelPreset("llama-4-scout")?.contextWindow).toBe(10_000_000);
    expect(resolveModelPreset("qwen3-coder")?.family).toBe("qwen");
    expect(MODEL_PRESETS["devstral"]?.family).toBe("mistral");
  });

  it("supports caller-supplied custom presets without mutating globals", () => {
    const custom = { "my-internal-llm": { contextWindow: 64_000, maxOutputTokens: 4_096, family: "generic" as const } };
    expect(resolveModelPreset("my-internal-llm-v2", custom)).toMatchObject({
      name: "my-internal-llm",
      contextWindow: 64_000,
      maxOutputTokens: 4_096,
    });
    expect(resolveModelPreset("my-internal-llm-v2")).toBeUndefined();
  });
});

describe("Gemini fitMessages and maxToolResultTokens", () => {
  it("auto-detects Gemini contents, keeps functionCall/functionResponse atomic, and drops leading model turn", () => {
    const contents = [
      { role: "user", parts: [{ text: "Start investigating auth bug" }] },
      { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "src/auth.ts" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "read_file", response: { content: "code ".repeat(80) } } }] },
      { role: "model", parts: [{ text: "I see the issue in parseToken. ".repeat(20) }] },
      { role: "user", parts: [{ text: "Apply the patch now." }] },
    ];

    expect(detectChatFormat(contents)).toBe("gemini");
    expect(groupToolExchanges(contents, "gemini")).toEqual([[0], [1, 2], [3], [4]]);

    const fitted = fitMessages(contents, {
      maxTokens: 120,
      system: { parts: [{ text: "You are a coding agent." }] },
    });
    expect(fitted.format).toBe("gemini");
    expect(fitted.messages[0]?.role).toBe("user");
    expect(fitted.messages.at(-1)?.parts[0]).toEqual({ text: "Apply the patch now." });
    // Tool call (1) and response (2) must be kept or dropped together.
    expect(fitted.keptIndices.includes(1)).toBe(fitted.keptIndices.includes(2));
  });

  it("inserts a Gemini-shaped summary in fitMessagesAsync", async () => {
    const contents = [
      { role: "user", parts: [{ text: "Turn 1: ".repeat(30) }] },
      { role: "model", parts: [{ text: "Reply 1: ".repeat(30) }] },
      { role: "user", parts: [{ text: "Turn 2: ".repeat(30) }] },
      { role: "model", parts: [{ text: "Reply 2: ".repeat(30) }] },
      { role: "user", parts: [{ text: "Final question" }] },
    ];
    const fitted = await fitMessagesAsync(contents, {
      maxTokens: 140,
      summarizer: createExtractiveSummarizer(),
    });
    expect(fitted.format).toBe("gemini");
    expect(fitted.summary).toBeDefined();
    expect(Array.isArray((fitted.summary as { parts?: unknown[] }).parts)).toBe(true);
  });

  it("truncates oversized tool outputs on shallow clones when maxToolResultTokens is set", () => {
    const huge = "error line in build output\n".repeat(200);
    const messages = [
      { role: "system", content: "You are an agent." },
      { role: "user", content: "Run tests." },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: huge },
      { role: "user", content: "Fix it." },
    ];

    const fitted = fitMessages(messages, { maxTokens: 250, maxToolResultTokens: 40 });
    expect(fitted.messages.length).toBe(5);
    expect(fitted.dropped.length).toBe(0);
    // Caller's original object was not mutated.
    expect(messages[3]!.content).toBe(huge);
    expect((fitted.messages[3]!.content as string).length).toBeLessThan(huge.length);
  });
});

describe("toAnthropicVisionPayload", () => {
  it("converts URL and base64 data-URI images into Anthropic image blocks", () => {
    const guard = new ContextGuard({ maxTokens: 4000 });
    guard.addMessage({ role: "system", content: "Inspect screenshots." });
    guard.addImage({ url: "https://example.com/ui.png", content: "Login screen" });
    guard.addImage({ url: "data:image/jpeg;base64,/9j/4AAQ", content: "Error dialog" });
    guard.addMessage({ role: "assistant", content: "I see the button overlap." });

    const payload = toAnthropicVisionPayload(guard.export());
    expect(payload.system).toBe("Inspect screenshots.");
    expect(payload.messages.length).toBe(2);
    expect(payload.messages[0]!.role).toBe("user");
    expect(payload.messages[0]!.content).toEqual([
      { type: "image", source: { type: "url", url: "https://example.com/ui.png" } },
      { type: "text", text: "Login screen" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" } },
      { type: "text", text: "Error dialog" },
    ]);
    expect(payload.messages[1]!.role).toBe("assistant");
  });
});

describe("CLI count and Gemini fit", () => {
  it("counts tokens from stdin with --json and enforces --strict budget", () => {
    const sample = "export function hello(name: string) {\n  return `Hello, ${name}!`;\n}\n";
    const ok = fcg(["count", "--model", "gpt-4o", "--json", "--no-config"], sample);
    expect(ok.status).toBe(0);
    const data = JSON.parse(ok.stdout) as { format: string; tokens: number; lines: number; budget: number };
    expect(data.format).toBe("count");
    expect(data.tokens).toBeGreaterThan(0);
    expect(data.lines).toBe(4);
    expect(data.budget).toBe(128_000 - 16_384);

    const overflow = fcg(["count", "--budget", "2", "--strict", "--no-config"], sample);
    expect(overflow.status).toBe(3);
  });

  it("fits a Gemini request payload and supports --max-tool-tokens", () => {
    const geminiPayload = JSON.stringify({
      systemInstruction: { parts: [{ text: "Be brief." }] },
      contents: [
        { role: "user", parts: [{ text: "Old message ".repeat(40) }] },
        { role: "model", parts: [{ text: "Old reply ".repeat(40) }] },
        { role: "user", parts: [{ text: "Current question" }] },
      ],
    });
    const res = fcg(["fit", "--budget", "80", "--no-config"], geminiPayload);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout) as { contents: { role: string }[]; systemInstruction: unknown };
    expect(out.systemInstruction).toBeDefined();
    expect(out.contents.length).toBe(1);
    expect(out.contents[0]!.role).toBe("user");
  });
});
