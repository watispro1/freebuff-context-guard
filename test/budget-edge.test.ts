import { describe, expect, it } from "vitest";
import { ContextGuard, InvalidBudgetError, planTrim } from "../src/index.js";
import type { ContextItem } from "../src/index.js";
import { CharEstimator, constantStrategy, message } from "./helpers.js";

const estimator = new CharEstimator();

describe("budget edge cases", () => {
  it("rejects zero, negative, NaN and infinite budgets everywhere", () => {
    for (const maxTokens of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new ContextGuard({ maxTokens })).toThrow(InvalidBudgetError);
    }
    const guard = new ContextGuard({ maxTokens: 100, tokenizer: estimator });
    for (const maxTokens of [0, -5, Number.NaN]) expect(() => guard.setBudget({ maxTokens })).toThrow(InvalidBudgetError);
    for (const maxItems of [0, -1, 1.5]) expect(() => guard.setBudget({ maxItems })).toThrow(InvalidBudgetError);
    expect(() => new ContextGuard({ maxTokens: 10, kindBudgets: { file: -1 } })).toThrow(/kindBudgets/);
    expect(() => new ContextGuard({ maxTokens: 10, kindBudgets: { nope: 1 } as never })).toThrow(/unknown kind/);
    expect(() => new ContextGuard({ maxTokens: 10, historyLimit: -1 })).toThrow(/historyLimit/);
    expect(() => new ContextGuard({ maxTokens: 10, summarizerTimeoutMs: 0 })).toThrow(/summarizerTimeoutMs/);
    expect(() => new ContextGuard({ maxTokens: 10, dedupe: { threshold: 2 } })).toThrow(/threshold/);
  });

  it("drops an oversized item alone instead of flushing the whole buffer (regression)", () => {
    const guard = new ContextGuard({ maxTokens: 100, tokenizer: estimator });
    const kept = ["one", "two", "three"].map((content) => guard.addMessage({ role: "user", content }));
    const huge = guard.addMessage({ role: "user", content: "x".repeat(2000) });
    expect(guard.get(huge.id)).toBeUndefined();
    expect(guard.items.map((item) => item.id)).toEqual(kept.map((item) => item.id));
    const record = guard.exportWithReport().dropped.find((entry) => entry.id === huge.id);
    expect(record?.reason).toBe("token-budget");
    expect(record?.detail).toMatch(/only \d+ fit/);
  });

  it("drops an item larger than the room left beside pinned items", () => {
    const guard = new ContextGuard({ maxTokens: 100, tokenizer: estimator });
    guard.addMessage({ role: "system", content: "s".repeat(240), pinned: true }); // ~65 tokens
    const small = guard.addMessage({ role: "user", content: "small" });
    const big = guard.addMessage({ role: "user", content: "b".repeat(200) }); // ~55 tokens, room is ~35
    expect(guard.get(big.id)).toBeUndefined();
    expect(guard.get(small.id)).toBeDefined();
  });

  it("keeps pinned items over budget and reports the overflow", () => {
    const guard = new ContextGuard({ maxTokens: 20, tokenizer: estimator });
    const pinned = guard.addMessage({ role: "system", content: "p".repeat(200), pinned: true });
    guard.addMessage({ role: "user", content: "hello" });
    const report = guard.exportWithReport();
    expect(report.items.map((item) => item.id)).toEqual([pinned.id]);
    expect(report.tokens.overflow).toBeGreaterThan(0);
    expect(guard.stats().overBudget).toBe(true);
  });

  it("protects system messages when protectSystem is set", () => {
    const guard = new ContextGuard({ maxTokens: 30, tokenizer: estimator, protectSystem: true, strategy: constantStrategy(0) });
    const system = guard.addMessage({ role: "system", content: "rules ".repeat(10) });
    for (let i = 0; i < 5; i += 1) guard.addMessage({ role: "user", content: `message ${i} with some text` });
    expect(guard.get(system.id)).toBeDefined();
    expect(guard.isProtected(system.id)).toBe(true);
    expect(guard.explain(system.id).at(-1)?.reason).toBe("protected");
  });

  it("evicts in a stable order: priority, score, age, then id", () => {
    const guard = new ContextGuard({ maxTokens: 1_000_000, maxItems: 2, tokenizer: estimator, strategy: constantStrategy(0.5), deferTrim: true, now: () => 1 });
    guard.addMessage({ role: "user", content: "b", id: "b" });
    guard.addMessage({ role: "user", content: "a", id: "a" });
    guard.addMessage({ role: "user", content: "c", id: "c", priority: -1 });
    guard.addMessage({ role: "user", content: "d", id: "d" });
    // Same seq and score: c goes first (priority), then a (id order).
    const order = (): string[] => guard.exportWithReport().dropped.map((record) => record.id);
    expect(order()).toEqual(["c", "a"]);
    for (let i = 0; i < 5; i += 1) expect(order()).toEqual(["c", "a"]);
  });

  it("backfills small items into the room a large drop leaves", () => {
    const items: ContextItem[] = [
      message("a", { id: "small", seq: 1, tokens: 5 }),
      message("b", { id: "large", seq: 2, tokens: 80 }),
      message("c", { id: "newest", seq: 3, tokens: 45 }),
    ];
    const scores: Record<string, number> = { small: 0.1, large: 0.2, newest: 0.9 };
    const plan = planTrim({
      items,
      totalTokens: 130,
      maxTokens: 100,
      maxItems: Number.POSITIVE_INFINITY,
      kindBudgets: {},
      isProtected: () => false,
      now: 0,
      explain: (item) => ({ total: scores[item.id] ?? 0, parts: {} }),
      origin: "export",
    });
    expect([...plan.keptIds].sort()).toEqual(["newest", "small"]);
    expect(plan.dropped.map((record) => record.id)).toEqual(["large"]);
    const strict = planTrim({ items, totalTokens: 130, maxTokens: 100, maxItems: Number.POSITIVE_INFINITY, kindBudgets: {}, isProtected: () => false, now: 0, explain: (item) => ({ total: scores[item.id] ?? 0, parts: {} }), origin: "export", backfill: false });
    expect(strict.dropped.map((record) => record.id)).toEqual(["small", "large"]);
  });

  it("enforces per-kind sub-budgets without touching other kinds", () => {
    const guard = new ContextGuard({ maxTokens: 10_000, tokenizer: estimator, kindBudgets: { "tool-result": 40 } });
    const user = guard.addMessage({ role: "user", content: "run the tests" });
    const outputs = [1, 2, 3, 4].map((n) => guard.addToolResult({ tool: "shell", content: `${n} `.repeat(30) }));
    const toolTokens = guard.items.filter((item) => item.kind === "tool-result").reduce((sum, item) => sum + item.tokens, 0);
    expect(toolTokens).toBeLessThanOrEqual(40);
    expect(guard.get(user.id)).toBeDefined();
    expect(guard.get(outputs[3]?.id ?? "")).toBeDefined();
    expect(guard.stats().evictions["kind-budget"]).toBeGreaterThan(0);
  });

  it("handles fractional budgets and an empty buffer", () => {
    const guard = new ContextGuard({ maxTokens: 0.5, tokenizer: estimator });
    expect(guard.export()).toEqual([]);
    guard.addMessage({ role: "user", content: "x" });
    expect(guard.size).toBe(0);
    expect(guard.exportWithReport().tokens.used).toBe(0);
  });
});
