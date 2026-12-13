import { describe, expect, it } from "vitest";
import { ContextGuard } from "../src/index.js";
import { CharEstimator, constantStrategy } from "./helpers.js";

const estimator = new CharEstimator();

function bigGuard(extra: Record<string, unknown> = {}): ContextGuard {
  return new ContextGuard({ maxTokens: 1_000_000, tokenizer: estimator, ...extra });
}

describe("bounded buffer", () => {
  it("enforces the item limit on add and keeps the highest-scoring items", () => {
    const guard = bigGuard({ maxItems: 2 });
    for (const content of ["one", "two", "three", "four"]) {
      guard.addMessage({ role: "user", content });
    }
    expect(guard.size).toBe(2);
    expect(guard.export().map((item) => item.content)).toEqual(["three", "four"]);
    const report = guard.exportWithReport();
    expect(report.dropped.map((record) => record.reason)).toEqual(["item-limit", "item-limit"]);
  });

  it("enforces the token budget and reports token accounting", () => {
    const guard = bigGuard();
    for (let i = 0; i < 5; i += 1) {
      guard.addMessage({ role: "user", content: "x".repeat(400) });
    }
    expect(guard.size).toBe(5);
    guard.setBudget({ maxTokens: 250 });
    expect(guard.tokens).toBeLessThanOrEqual(250);
    expect(guard.size).toBe(2);
    const report = guard.exportWithReport();
    expect(report.tokens.budget).toBe(250);
    expect(report.tokens.used).toBeLessThanOrEqual(250);
    expect(report.tokens.dropped).toBeGreaterThan(0);
  });

  it("evicts in a stable worst-first order with a custom strategy", () => {
    const guard = bigGuard({ maxItems: 3, strategy: constantStrategy(0.5) });
    for (const id of ["a", "b", "c", "d", "e"]) {
      guard.addMessage({ role: "user", content: id, id });
    }
    expect(guard.export().map((item) => item.content)).toEqual(["c", "d", "e"]);
    expect(guard.exportWithReport().dropped.map((record) => record.id)).toEqual(["a", "b"]);
  });

  it("keeps pinned items and always exports them in insertion order", () => {
    const guard = bigGuard();
    const system = guard.addMessage({ role: "system", content: "You are a coding agent.", pinned: true });
    const error = guard.addToolResult({
      tool: "shell",
      content: "Error: expected 200, got 500\n    at parseToken (src/auth.ts:10:5)",
      pinned: true,
    });
    for (let i = 0; i < 6; i += 1) {
      guard.addMessage({ role: "assistant", content: `working step ${i} ${"y".repeat(300)}` });
    }
    guard.setBudget({ maxTokens: 120 });
    const report = guard.exportWithReport();
    const ids = report.items.map((item) => item.id);
    expect(ids[0]).toBe(system.id);
    expect(ids[1]).toBe(error.id);
    expect(report.tokens.used).toBeLessThanOrEqual(120);
    expect(report.dropped.length).toBeGreaterThan(0);

    guard.setBudget({ maxTokens: 5 });
    const overflow = guard.exportWithReport();
    expect(overflow.items.map((item) => item.id)).toEqual([system.id, error.id]);
    expect(overflow.tokens.overflow).toBeGreaterThan(0);
  });

  it("does not throw when pinned items exceed the budget", () => {
    const guard = bigGuard({ maxTokens: 5 });
    guard.addMessage({ role: "system", content: "x".repeat(200), pinned: true });
    expect(() => guard.export()).not.toThrow();
    expect(guard.export()).toHaveLength(1);
  });

  it("supports pin, unpin, remove and clear", () => {
    const guard = bigGuard();
    const item = guard.addMessage({ role: "user", content: "hello" });
    expect(guard.pin(item.id)).toBe(true);
    expect(guard.unpin(item.id)).toBe(true);
    expect(guard.pin("missing")).toBe(false);
    expect(guard.remove(item.id)).toBe(true);
    expect(guard.remove(item.id)).toBe(false);
    expect(guard.size).toBe(0);
  });

  it("pins by path, symbol and term", () => {
    const guard = bigGuard();
    guard.addFileChunk({ path: "src/auth.ts", content: "export function parseToken() {}" });
    guard.addFileChunk({ path: "src/ui.ts", content: "export function render() {}" });
    expect(guard.pinMatching({ path: "src/auth.ts" })).toBe(1);
    expect(guard.pinMatching({ symbol: "parseToken" })).toBe(0);
    expect(guard.pinMatching({ term: "render" })).toBe(1);
    expect(guard.items.filter((item) => item.pinned)).toHaveLength(2);
  });

  it("summarizes instead of dropping when a summarizer is supplied", async () => {
    const guard = new ContextGuard({
      maxTokens: 60,
      tokenizer: estimator,
      summarizer: async ({ items }) => `summary of ${items.length} items`,
    });
    for (const content of ["alpha", "beta", "gamma", "delta"]) {
      guard.addMessage({ role: "user", content: `${content} ${"z".repeat(100)}` });
    }
    expect(guard.size).toBe(4);
    const report = await guard.compactAsync();
    expect(report.summary).toBeDefined();
    expect(report.summary?.replaced).toBeGreaterThan(0);
    const summary = report.items.find((item) => item.meta.summary === true);
    expect(summary?.content).toContain("Conversation summary");
    expect(report.items.length).toBeLessThan(4);
    expect(report.dropped.every((record) => record.reason === "replaced-by-summary")).toBe(true);
  });

  it("keeps a summarized compact inside the token budget", async () => {
    const guard = new ContextGuard({
      maxTokens: 60,
      tokenizer: estimator,
      summarizer: async () => "s".repeat(100),
    });
    for (const content of ["alpha", "beta", "gamma", "delta"]) {
      guard.addMessage({ role: "user", content: `${content} ${"z".repeat(100)}` });
    }
    const report = await guard.compactAsync();
    expect(report.summary).toBeDefined();
    expect(report.items.some((item) => item.meta.summary === true)).toBe(true);
    expect(report.tokens.used).toBeLessThanOrEqual(60);
    expect(report.tokens.overflow).toBe(0);
  });

  it("drops a summary that cannot fit and still stays under budget", async () => {
    const guard = new ContextGuard({
      maxTokens: 40,
      tokenizer: estimator,
      // Smaller than the two items it replaces, but larger than the budget.
      summarizer: async () => "s".repeat(300),
    });
    guard.addMessage({ role: "user", content: `a ${"y".repeat(200)}` });
    guard.addMessage({ role: "user", content: `b ${"y".repeat(200)}` });
    const report = await guard.compactAsync();
    expect(report.summary).toBeUndefined();
    expect(report.tokens.used).toBeLessThanOrEqual(40);
    expect(report.tokens.overflow).toBe(0);
    expect(report.warnings.join(" ")).toContain("did not fit");
  });

  it("falls back to dropping when the summarizer fails", async () => {
    const guard = new ContextGuard({
      maxTokens: 40,
      tokenizer: estimator,
      summarizer: async () => {
        throw new Error("model offline");
      },
    });
    guard.addMessage({ role: "user", content: "a".repeat(200) });
    guard.addMessage({ role: "user", content: "b".repeat(200) });
    const report = await guard.compactAsync();
    expect(report.warnings.join(" ")).toContain("model offline");
    expect(report.tokens.used).toBeLessThanOrEqual(40);
  });

  it("selects strategies at runtime by name and rejects unknown names", () => {
    const guard = bigGuard();
    guard.addMessage({ role: "user", content: "hello world" });
    guard.setStrategy("importance");
    expect(guard.strategy.name).toBe("importance");
    guard.setStrategy("composite");
    expect(guard.strategy.name).toBe("composite");
    expect(() => guard.setStrategy("nope")).toThrowError(/Unknown strategy/);
  });

  it("rejects invalid budgets", () => {
    expect(() => new ContextGuard({ maxTokens: 0 })).toThrowError(/maxTokens/);
    expect(() => new ContextGuard({ maxTokens: 100, maxItems: 0 })).toThrowError(/maxItems/);
    expect(() => bigGuard().setBudget({ maxTokens: -1 })).toThrowError(/maxTokens/);
  });
});

describe("priority and planning", () => {
  it("drops lower-priority items before higher-priority ones", () => {
    const guard = bigGuard({ maxItems: 2, strategy: constantStrategy(0.5) });
    guard.addMessage({ role: "user", content: "low", id: "low", priority: 0 });
    guard.addMessage({ role: "user", content: "high-old", id: "high-old", priority: 5 });
    guard.addMessage({ role: "user", content: "mid", id: "mid", priority: 2 });
    guard.addMessage({ role: "user", content: "high-new", id: "high-new", priority: 5 });
    expect(guard.export().map((item) => item.content)).toEqual(["high-old", "high-new"]);
    expect(guard.exportWithReport().droppedByReason["item-limit"]).toBe(2);
  });

  it("pins with a priority and updates priorities", () => {
    const guard = bigGuard();
    const item = guard.addMessage({ role: "user", content: "hello" });
    expect(guard.pin(item.id, { priority: 7 })).toBe(true);
    expect(guard.get(item.id)?.priority).toBe(7);
    expect(guard.setPriority(item.id, -2)).toBe(true);
    expect(guard.get(item.id)?.priority).toBe(-2);
    expect(guard.setPriority("missing", 1)).toBe(false);
    expect(() => guard.setPriority(item.id, Number.NaN)).toThrowError(/priority/);

    guard.addFileChunk({ path: "src/a.ts", content: "const a = 1;" });
    expect(guard.pinMatching({ path: "src/a.ts" }, { priority: 4 })).toBe(1);
    expect(guard.items.find((candidate) => candidate.kind === "file")?.priority).toBe(4);
  });

  it("rejects a non-numeric priority on add", () => {
    const guard = bigGuard();
    expect(() => guard.addMessage({ role: "user", content: "x", priority: Number.NaN })).toThrowError(/priority/);
  });

  it("appends streamed text and recounts tokens", () => {
    const guard = bigGuard();
    const item = guard.addMessage({ role: "assistant", content: "Hello" });
    const before = item.tokens;
    const updated = guard.appendText(item.id, " streaming world");
    expect(updated?.content).toBe("Hello streaming world");
    expect(updated?.tokens).toBeGreaterThan(before);
    expect(guard.appendText("missing", "x")).toBeUndefined();
    expect(() => guard.appendText(item.id, 5 as unknown as string)).toThrowError(/string/);

    const step = guard.addPlanStep({ content: "Patch it" });
    expect(() => guard.appendText(step.id, " more")).toThrowError(/Plan steps/);
  });

  it("explains the budget without changing the buffer", () => {
    const guard = new ContextGuard({
      maxTokens: 100_000,
      maxItems: 2,
      tokenizer: estimator,
      summarizer: async () => "summary",
    });
    guard.addMessage({ role: "user", content: "one" });
    guard.addMessage({ role: "user", content: "two" });
    guard.addMessage({ role: "user", content: "three" });
    const plan = guard.explainBudget();
    expect(guard.size).toBe(3);
    expect(plan.items).toHaveLength(3);
    expect(plan.keep).toHaveLength(2);
    expect(plan.drop).toHaveLength(1);
    expect(plan.tokens.used).toBeLessThanOrEqual(100_000);
    expect(plan.tokens.dropped).toBeGreaterThan(0);
    expect(plan.itemCount).toEqual({ limit: 2, included: 2, dropped: 1 });
    expect(plan.items.find((decision) => decision.decision === "drop")?.reason).toBe("item-limit");
    expect(plan.items.find((decision) => decision.decision === "keep")?.reason).toBe("fits");
  });

  it("defers trimming when deferTrim is set", () => {
    const guard = new ContextGuard({ maxTokens: 100, tokenizer: estimator, deferTrim: true });
    for (const content of ["a", "b", "c"]) {
      guard.addMessage({ role: "user", content: `${content} ${"z".repeat(200)}` });
    }
    expect(guard.size).toBe(3);
    expect(guard.options.deferTrim).toBe(true);
    expect(guard.export().length).toBeLessThan(3);
    expect(guard.size).toBe(3);
    guard.compact();
    expect(guard.size).toBeLessThan(3);
  });

  it("consumes the eviction log only when asked", () => {
    const guard = bigGuard({ maxItems: 1 });
    guard.addMessage({ role: "user", content: "a" });
    guard.addMessage({ role: "user", content: "b" });
    const first = guard.exportWithReport({ consumeEvictions: true });
    expect(first.dropped.length).toBeGreaterThan(0);
    const second = guard.exportWithReport();
    expect(second.dropped).toHaveLength(0);
    expect(second.droppedByReason["item-limit"]).toBe(0);
  });

  it("reports drops by reason, including manual removal", () => {
    const guard = bigGuard();
    const item = guard.addMessage({ role: "user", content: "remove me" });
    expect(guard.remove(item.id)).toBe(true);
    const report = guard.exportWithReport({ consumeEvictions: true });
    expect(report.droppedByReason).toEqual({
      "token-budget": 0,
      "item-limit": 0,
      "kind-budget": 0,
      "section-budget": 0,
      expired: 0,
      duplicate: 0,
      manual: 1,
      "replaced-by-summary": 0,
    });
    expect(report.itemCount.dropped).toBe(1);
  });

  it("matches pinned terms on word boundaries", () => {
    const guard = bigGuard();
    guard.addMessage({ role: "user", content: "render the page" });
    guard.addMessage({ role: "user", content: "prerendered assets" });
    expect(guard.pinMatching({ term: "render" })).toBe(1);
  });
});

describe("token-saving helpers", () => {
  it("replaces older excerpts of the same file", () => {
    const guard = bigGuard();
    guard.addFileChunk({ path: "./src/auth.ts", content: "old body" });
    guard.addFileChunk({ path: "src/other.ts", content: "other" });
    guard.replaceFileChunk({ path: "src/auth.ts", content: "new body" });

    const files = guard.items.filter((item) => item.kind === "file");
    expect(files.map((item) => item.content)).toEqual(["other", "new body"]);
    expect(guard.exportWithReport().droppedByReason.manual).toBe(1);
  });

  it("cuts large file and tool content to maxItemTokens", () => {
    const guard = bigGuard({ maxItemTokens: 20 });
    const tool = guard.addToolResult({ tool: "shell", content: `HEAD ${"x".repeat(2000)} TAIL` });
    expect(tool.content).toContain("HEAD");
    expect(tool.content).toContain("TAIL");
    expect(tool.content.length).toBeLessThan(200);
    expect(tool.meta.truncated).toBe(true);
    expect(tool.meta.originalTokens).toBeGreaterThan(20);
    expect(tool.tokens).toBeLessThanOrEqual(28);

    const small = guard.addToolResult({ tool: "shell", content: "ok" });
    expect(small.meta.truncated).toBeUndefined();
    expect(() => new ContextGuard({ maxTokens: 10, maxItemTokens: 0 })).toThrowError(/maxItemTokens/);
  });

  it("keeps dropped items for recall when offload is set", () => {
    const guard = new ContextGuard({
      maxTokens: 1_000_000,
      maxItems: 1,
      tokenizer: estimator,
      offload: 2,
    });
    guard.addMessage({ role: "user", content: "a".repeat(40), id: "first" });
    guard.addMessage({ role: "user", content: "b".repeat(40), id: "second" });
    expect(guard.size).toBe(1);
    expect(guard.droppedItems().map((item) => item.id)).toEqual(["first"]);

    guard.setBudget({ maxItems: 10 });
    const back = guard.recall("first");
    expect(back?.id).toBe("first");
    expect(back?.meta.recalled).toBe(true);
    expect(guard.size).toBe(2);
    expect(guard.recall("first")).toBeUndefined();
    expect(guard.recall("missing")).toBeUndefined();

    guard.clearOffload();
    expect(guard.droppedItems()).toHaveLength(0);
  });

  it("does not score items while the buffer is under budget", () => {
    let calls = 0;
    const counted = {
      name: "counted",
      score(): number {
        calls += 1;
        return 0.5;
      },
    };
    const guard = new ContextGuard({
      maxTokens: 1_000_000,
      tokenizer: estimator,
      strategies: [counted],
      strategy: "counted",
    });
    for (let i = 0; i < 200; i += 1) guard.addMessage({ role: "user", content: `item ${i}` });

    expect(calls).toBe(0);
    expect(guard.tokens).toBeGreaterThan(0);
    expect(guard.export()).toHaveLength(200);

    const before = guard.tokens;
    guard.remove(guard.items[0]!.id);
    expect(guard.tokens).toBeLessThan(before);
  });

  it("persists maxItemTokens in state", () => {
    const guard = bigGuard({ maxItemTokens: 50 });
    guard.addToolResult({ tool: "shell", content: "x".repeat(1000) });
    const restored = ContextGuard.fromJSON(guard.serialize(), { tokenizer: estimator });
    expect(restored.options.maxItemTokens).toBe(50);
    expect(restored.tokens).toBe(guard.tokens);
  });
});
