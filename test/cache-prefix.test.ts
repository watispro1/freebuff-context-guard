import { describe, expect, it } from "vitest";
import { ContextGuard, type ScoringStrategy } from "../src/index.js";
import { CharEstimator } from "./helpers.js";

const estimator = new CharEstimator();
const BODY = "x".repeat(40); // 10 content tokens + 5 label/role tokens = 15 per message

describe("cachePrefix", () => {
  it("protect mode drops items outside the prefix first", () => {
    const guard = new ContextGuard({
      maxTokens: 40,
      tokenizer: estimator,
      deferTrim: true,
      cachePrefix: { mode: "protect", items: 2 },
    });
    guard.addMessage({ role: "user", content: BODY, id: "a" });
    guard.addMessage({ role: "user", content: BODY, id: "b" });
    guard.addMessage({ role: "user", content: BODY, id: "c" });
    const report = guard.exportWithReport();
    // Without cachePrefix, recency-role would drop the oldest item (a).
    expect(report.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(report.dropped.map((record) => record.id)).toEqual(["c"]);
    expect(report.cachePrefix).toEqual({
      mode: "protect",
      prefixItems: 2,
      prefixTokens: 30,
      keptPrefixItems: 2,
      keptPrefixTokens: 30,
      preservation: 1,
    });
  });

  it("protect mode falls back to prefix items when the budget still cannot fit", () => {
    const guard = new ContextGuard({
      maxTokens: 20,
      tokenizer: estimator,
      deferTrim: true,
      cachePrefix: { mode: "protect", items: 2 },
    });
    guard.addMessage({ role: "user", content: BODY, id: "a" });
    guard.addMessage({ role: "user", content: BODY, id: "b" });
    guard.addMessage({ role: "user", content: BODY, id: "c" });
    const report = guard.exportWithReport();
    expect(report.items.map((item) => item.id)).toEqual(["b"]);
    expect(report.cachePrefix?.prefixItems).toBe(2);
    expect(report.cachePrefix?.prefixTokens).toBe(30);
    expect(report.cachePrefix?.keptPrefixItems).toBe(1);
    expect(report.cachePrefix?.keptPrefixTokens).toBe(15);
    expect(report.cachePrefix?.preservation).toBeCloseTo(0.5);
  });

  it("penalize mode lowers prefix scores so prefix items can go first", () => {
    const olderBetter: ScoringStrategy = {
      name: "older-better",
      score: (item) => (item.seq <= 1 ? 1 : 0.2),
    };
    const build = (cachePrefix?: boolean | Record<string, unknown>): ContextGuard => {
      const guard = new ContextGuard({
        maxTokens: 20,
        tokenizer: estimator,
        deferTrim: true,
        strategy: olderBetter,
        ...(cachePrefix !== undefined ? { cachePrefix } : {}),
      });
      guard.addMessage({ role: "user", content: BODY, id: "a" });
      guard.addMessage({ role: "user", content: BODY, id: "b" });
      return guard;
    };
    // Without cachePrefix, the older item scores 1 and stays.
    expect(build().exportWithReport().items.map((item) => item.id)).toEqual(["a"]);

    const guard = build({ mode: "penalize", items: 1, penalty: 0.1 });
    const report = guard.exportWithReport();
    expect(report.items.map((item) => item.id)).toEqual(["b"]);
    expect(report.dropped.map((record) => record.id)).toEqual(["a"]);
    expect(report.dropped[0]?.score).toBeCloseTo(0.1);
    expect(report.cachePrefix).toMatchObject({
      mode: "penalize",
      prefixItems: 1,
      keptPrefixItems: 0,
      preservation: 0,
    });
  });

  it("sizes the boundary by tokens and ratio as well as item count", () => {
    const make = (cachePrefix: boolean | Record<string, unknown>): ContextGuard => {
      const guard = new ContextGuard({ maxTokens: 100, tokenizer: estimator, deferTrim: true, cachePrefix });
      for (const id of ["a", "b", "c", "d"]) guard.addMessage({ role: "user", content: BODY, id });
      return guard;
    };
    expect(make({ tokens: 15 }).exportWithReport().cachePrefix?.prefixItems).toBe(1);
    expect(make({ items: 3 }).exportWithReport().cachePrefix?.prefixItems).toBe(3);
    // true -> ratio 0.5 of 100 tokens = 50 tokens -> 3 items of 15 tokens.
    const byDefault = make(true).exportWithReport();
    expect(byDefault.cachePrefix?.prefixItems).toBe(3);
    expect(byDefault.cachePrefix?.prefixTokens).toBe(45);
    expect(make({ ratio: 0.1 }).exportWithReport().cachePrefix?.prefixItems).toBe(0);
  });

  it("omits the report when disabled and reports in compactAsync", async () => {
    const plain = new ContextGuard({ maxTokens: 100, tokenizer: estimator });
    plain.addMessage({ role: "user", content: "hello" });
    expect(plain.exportWithReport().cachePrefix).toBeUndefined();

    const guard = new ContextGuard({
      maxTokens: 30,
      tokenizer: estimator,
      cachePrefix: { mode: "protect", items: 1 },
      summarizer: async ({ items }) => `summary of ${items.length}`,
    });
    for (const id of ["a", "b", "c", "d"]) guard.addMessage({ role: "user", content: BODY, id });
    const report = await guard.compactAsync();
    expect(report.cachePrefix).toBeDefined();
    expect(report.cachePrefix?.prefixItems).toBe(1);
    expect(report.cachePrefix?.preservation).toBe(1);
  });

  it("exposes resolved options, persists them and rejects invalid values", () => {
    const guard = new ContextGuard({
      maxTokens: 1000,
      tokenizer: estimator,
      cachePrefix: { mode: "penalize", items: 3, penalty: 0.5 },
    });
    expect(guard.options.cachePrefix).toEqual({
      mode: "penalize",
      items: 3,
      tokens: null,
      ratio: 0,
      penalty: 0.5,
    });
    const restored = ContextGuard.fromJSON(guard.serialize(), { tokenizer: estimator });
    expect(restored.options.cachePrefix).toEqual(guard.options.cachePrefix);

    expect(() => new ContextGuard({ maxTokens: 100, cachePrefix: { mode: "nope" as never } })).toThrow(/cachePrefix/);
    expect(() => new ContextGuard({ maxTokens: 100, cachePrefix: { items: 0 } })).toThrow(/cachePrefix/);
    expect(() => new ContextGuard({ maxTokens: 100, cachePrefix: { tokens: 0 } })).toThrow(/cachePrefix/);
    expect(() => new ContextGuard({ maxTokens: 100, cachePrefix: { ratio: 2 } })).toThrow(/cachePrefix/);
    expect(() => new ContextGuard({ maxTokens: 100, cachePrefix: { penalty: 2 } })).toThrow(/cachePrefix/);
    expect(() => new ContextGuard({ maxTokens: 100, cachePrefix: "yes" as never })).toThrow(/cachePrefix/);
  });
});
