import { describe, expect, it } from "vitest";
import { ContextGuard, StrategyConfigurationError, createBm25Strategy } from "../src/index.js";
import { CharEstimator, ctx, message } from "./helpers.js";

describe("bm25 strategy", () => {
  it("weights rare identifiers above terms that appear in every document", () => {
    const docs = [
      message("function return value", { id: "a", seq: 1 }),
      message("function parsejwt error", { id: "b", seq: 1 }),
      message("function other value", { id: "c", seq: 1 }),
    ];
    const base = ctx({ goal: "function parsejwt", now: 10, items: docs, totalTokens: 3 });
    const strategy = createBm25Strategy();
    const a = strategy.score(docs[0]!, base);
    const b = strategy.score(docs[1]!, base);
    const c = strategy.score(docs[2]!, base);
    expect(b).toBeGreaterThan(a);
    expect(b).toBeGreaterThan(c);
    expect(b).toBeGreaterThan(0);
    expect(b).toBeLessThanOrEqual(1);
  });

  it("normalizes scores to [0, 1] and explains the bm25 and recency parts", () => {
    const docs = [
      message("parseJwtExpiry validates the token", { id: "a", seq: 1 }),
      message("css grid layout", { id: "b", seq: 5 }),
    ];
    const base = ctx({ goal: "parseJwtExpiry token", now: 10, items: docs, totalTokens: 2 });
    const strategy = createBm25Strategy();
    const explanation = strategy.explain?.(docs[0]!, base);
    expect(explanation?.parts.bm25).toBeGreaterThan(0);
    expect(explanation?.parts.recency).toBeGreaterThan(0);
    expect(explanation?.total).toBeCloseTo(strategy.score(docs[0]!, base));
    expect(explanation?.total).toBeGreaterThanOrEqual(0);
    expect(explanation?.total).toBeLessThanOrEqual(1);
    expect(explanation?.notes?.join(" ")).toContain("bm25");
    expect(explanation?.notes?.join(" ")).toContain("2 docs");
    for (const item of docs) {
      const score = strategy.score(item, base);
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(1);
    }
  });

  it("falls back to recency without a goal or corpus and accepts a fixed query", () => {
    const strategy = createBm25Strategy();
    const older = message("parseJwtExpiry newer text", { id: "a", seq: 1 });
    const newer = message("unrelated css layout", { id: "b", seq: 9 });
    const noGoal = ctx({ goal: "", now: 10, items: [older, newer], totalTokens: 2 });
    expect(strategy.explain?.(older, noGoal).parts.bm25).toBe(0);
    expect(strategy.score(newer, noGoal)).toBeGreaterThan(strategy.score(older, noGoal));

    // No items: relevance is 0, recency still orders the items.
    const noItems = ctx({ goal: "parseJwtExpiry", now: 10 });
    expect(strategy.explain?.(newer, noItems).parts.bm25).toBe(0);

    const fixed = createBm25Strategy({ query: "parseJwtExpiry" });
    const withItems = ctx({ goal: "css grid", now: 10, items: [older, newer], totalTokens: 2 });
    expect(fixed.explain?.(older, withItems).parts.bm25).toBeGreaterThan(0);
    expect(fixed.explain?.(newer, withItems).parts.bm25).toBe(0);
  });

  it("is a built-in strategy selectable by name and keeps the relevant item", () => {
    const estimator = new CharEstimator();
    const guard = new ContextGuard({
      maxTokens: 20,
      tokenizer: estimator,
      strategy: "bm25",
      goal: "parseJwtExpiry",
      deferTrim: true,
    });
    expect(guard.strategies.names()).toContain("bm25");
    expect(guard.strategy.name).toBe("bm25");
    const relevant = guard.addMessage({ role: "user", content: "parseJwtExpiry returns null", id: "relevant" });
    const irrelevant = guard.addMessage({ role: "user", content: "change the button colour", id: "irrelevant" });
    const report = guard.exportWithReport();
    expect(report.items.map((item) => item.id)).toEqual([relevant.id]);
    expect(report.dropped.map((record) => record.id)).toEqual([irrelevant.id]);
    expect(report.strategy).toBe("bm25");

    guard.setStrategy("recency-role");
    expect(guard.strategy.name).toBe("recency-role");
    guard.setStrategy("bm25");
    expect(guard.strategy.name).toBe("bm25");
  });

  it("rejects invalid parameters", () => {
    expect(() => createBm25Strategy({ k1: 0 })).toThrowError(StrategyConfigurationError);
    expect(() => createBm25Strategy({ b: 1.5 })).toThrowError(StrategyConfigurationError);
    expect(() => createBm25Strategy({ halfLife: 0 })).toThrowError(StrategyConfigurationError);
    expect(() => createBm25Strategy({ relevanceWeight: 0, recencyWeight: 0 })).toThrowError(StrategyConfigurationError);
    expect(() => createBm25Strategy({ relevanceWeight: -1 })).toThrowError(StrategyConfigurationError);
  });
});
