import { describe, expect, it } from "vitest";
import { ContextGuard, createExtractiveSummarizer } from "../src/index.js";
import type { SummarizeRequest } from "../src/index.js";
import { CharEstimator } from "./helpers.js";

const estimator = new CharEstimator();

function fill(guard: ContextGuard, count = 6): void {
  for (let i = 0; i < count; i += 1) guard.addMessage({ role: "user", content: `message ${i} ${"z".repeat(120)}` });
}

describe("summarization", () => {
  it("rejects a summary that does not shrink and drops instead of evicting extra items (regression)", async () => {
    const guard = new ContextGuard({
      maxTokens: 120,
      tokenizer: estimator,
      summarizer: async (request) => "w".repeat(request.tokens * 8),
    });
    fill(guard);
    const before = guard.items.map((item) => item.id);
    const report = await guard.compactAsync();
    expect(report.summary).toBeUndefined();
    expect(report.warnings.join(" ")).toMatch(/a summary must be smaller/);
    // Exactly the planned items went; nothing extra was pushed out.
    expect(report.items.map((item) => item.id)).toEqual(before.slice(before.length - report.items.length));
    expect(report.tokens.used).toBeLessThanOrEqual(120);
  });

  it("uses the fallback summarizer when the main one fails", async () => {
    const guard = new ContextGuard({
      maxTokens: 120,
      tokenizer: estimator,
      summarizer: async () => {
        throw new Error("model offline");
      },
      fallbackSummarizer: createExtractiveSummarizer({ maxCharsPerItem: 12 }),
    });
    fill(guard);
    const report = await guard.compactAsync();
    expect(report.warnings.join(" ")).toMatch(/model offline.*trying the fallback/);
    expect(report.summary).toBeDefined();
    const summary = guard.get(report.summary?.id ?? "");
    expect(summary?.content).toContain("Earlier context (extractive summary):");
    expect(summary?.meta.fallback).toBe(true);
    expect(report.tokens.used).toBeLessThanOrEqual(120);
  });

  it("times out a slow summarizer", async () => {
    const guard = new ContextGuard({
      maxTokens: 120,
      tokenizer: estimator,
      summarizerTimeoutMs: 20,
      summarizer: () => new Promise((resolve) => setTimeout(() => resolve("late"), 500)),
    });
    fill(guard);
    const report = await guard.compactAsync();
    expect(report.warnings.join(" ")).toMatch(/timed out after 20ms/);
    expect(report.summary).toBeUndefined();
    expect(report.tokens.used).toBeLessThanOrEqual(120);
  });

  it("accepts a synchronous summarizer", async () => {
    const guard = new ContextGuard({ maxTokens: 120, tokenizer: estimator, summarizer: () => "short summary" });
    fill(guard);
    const report = await guard.compactAsync();
    expect(report.summary?.replaced).toBeGreaterThan(0);
  });

  it("serializes overlapping compactAsync calls so tokens are not subtracted twice (regression)", async () => {
    let calls = 0;
    const guard = new ContextGuard({
      maxTokens: 120,
      tokenizer: estimator,
      summarizer: async (request: SummarizeRequest) => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return `summary of ${request.items.length}`;
      },
    });
    fill(guard, 8);
    const [first, second] = await Promise.all([guard.compactAsync(), guard.compactAsync()]);
    const real = guard.items.reduce((sum, item) => sum + item.tokens, 0);
    expect(guard.tokens).toBe(real);
    expect(guard.tokens).toBeLessThanOrEqual(120);
    expect(calls).toBe(1);
    expect(first.summary).toBeDefined();
    expect(second.summary).toBeUndefined();
  });

  it("keeps the token total exact when items are removed while a summarizer runs", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const guard = new ContextGuard({
      maxTokens: 120,
      tokenizer: estimator,
      summarizer: async () => {
        await gate;
        return "s";
      },
    });
    fill(guard);
    const victim = guard.items[0]?.id ?? "";
    const pending = guard.compactAsync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    guard.remove(victim);
    release();
    await pending;
    expect(guard.tokens).toBe(guard.items.reduce((sum, item) => sum + item.tokens, 0));
  });

  it("never summarizes expired items", async () => {
    let now = 0;
    const seen: string[] = [];
    const guard = new ContextGuard({
      maxTokens: 10_000,
      tokenizer: estimator,
      clock: () => now,
      summarizer: async (request) => {
        seen.push(...request.items.map((item) => item.id));
        return "s";
      },
    });
    guard.addMessage({ role: "user", content: "stale", ttlMs: 5, id: "stale" });
    now = 10;
    const report = await guard.compactAsync();
    expect(seen).toEqual([]);
    expect(report.droppedByReason.expired).toBe(1);
  });

  it("builds a bounded extractive summary", () => {
    const summarize = createExtractiveSummarizer({ maxItems: 1, maxCharsPerItem: 10 });
    const result = summarize({
      items: [
        { kind: "message", id: "a", seq: 1, tokens: 1, pinned: false, meta: {}, role: "user", content: "\nfirst line is long\nsecond" },
        { kind: "file", id: "b", seq: 2, tokens: 1, pinned: false, meta: {}, path: "src/a.ts", content: "x" },
      ],
      tokens: 2,
      budget: 10,
      goal: "",
    });
    const content = typeof result === "object" && "content" in result ? result.content : String(result);
    expect(content).toContain("- user: first lin…");
    expect(content).toContain("… and 1 more item");
  });
});
