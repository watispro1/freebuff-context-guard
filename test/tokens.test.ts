import { describe, expect, it } from "vitest";
import {
  MODEL_FAMILIES,
  MODEL_PROFILES,
  calibrate,
  createHeuristicEstimator,
  estimateItemTokens,
  heuristicCount,
  looksLikeCode,
} from "../src/index.js";
import { CharEstimator, message } from "./helpers.js";

describe("token estimation", () => {
  it("proves monotonic for growing text", () => {
    const estimator = createHeuristicEstimator({ model: "gpt" });
    const base = "function parseToken(input: string) { return input.trim(); }";
    let last = 0;
    for (let i = 1; i <= 40; i += 1) {
      const count = estimator.count(base.repeat(i));
      expect(count).toBeGreaterThanOrEqual(last);
      last = count;
    }
  });

  it("is conservative for long ASCII text with the char-ratio algorithm", () => {
    for (const family of MODEL_FAMILIES) {
      const estimator = createHeuristicEstimator({ model: family, algorithm: "char-ratio" });
      const text = "a".repeat(4000);
      const count = estimator.count(text);
      const profile = MODEL_PROFILES[family];
      expect(count).toBeGreaterThanOrEqual(Math.floor(4000 / profile.proseCharsPerToken));
    }
  });

  it("charges full price for non-ASCII characters", () => {
    const estimator = createHeuristicEstimator({ model: "gpt" });
    const ascii = estimator.count("a".repeat(40));
    const wide = estimator.count("漢".repeat(40));
    expect(wide).toBeGreaterThan(ascii);
  });

  it("detects code and uses a lower character ratio", () => {
    expect(looksLikeCode("export function parseToken(input: string): string {\n  return input.trim();\n}")).toBe(true);
    expect(looksLikeCode("The quick brown fox jumps over the lazy dog and then goes home.")).toBe(false);
    const profile = MODEL_PROFILES.gpt;
    const code = "function f() {\n  return 1;\n}\n";
    expect(heuristicCount(code, profile)).toBeGreaterThanOrEqual(Math.ceil(code.length / profile.codeCharsPerToken));
  });

  it("lets a custom estimator be injected", () => {
    const estimator = new CharEstimator();
    expect(estimator.count("12345678")).toBe(2);
    expect(estimateItemTokens(estimator, message("12345678"))).toBeGreaterThan(2);
  });

  it("rejects non-positive ratios", () => {
    expect(() => createHeuristicEstimator({ model: "gpt", proseCharsPerToken: 0 })).toThrowError(/positive/);
  });

  it("calibrates against measured token counts", () => {
    const estimator = new CharEstimator();
    const result = calibrate(estimator, [
      { text: "a".repeat(40), tokens: 10 },
      { text: "b".repeat(80), tokens: 20 },
    ]);
    expect(result.samples).toBe(2);
    expect(result.meanAbsoluteErrorPct).toBe(0);
    expect(result.rows).toHaveLength(2);
  });
});
