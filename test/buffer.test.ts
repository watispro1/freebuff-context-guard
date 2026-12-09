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
