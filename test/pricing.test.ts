import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRICE_TABLE,
  InvalidPriceError,
  MODEL_FAMILIES,
  estimateCost,
  pricePerMillion,
  tokenCost,
} from "../src/index.js";

describe("pricing", () => {
  it("has a price for every model family", () => {
    for (const family of MODEL_FAMILIES) {
      expect(DEFAULT_PRICE_TABLE[family]).toBeGreaterThan(0);
      expect(pricePerMillion(family)).toBe(DEFAULT_PRICE_TABLE[family]);
    }
  });

  it("prices a token count per million tokens", () => {
    expect(tokenCost(1_000_000, 3)).toBe(3);
    expect(tokenCost(500_000, 3)).toBe(1.5);
    expect(tokenCost(0, 3)).toBe(0);
    expect(tokenCost(-5, 3)).toBe(0);
    expect(tokenCost(1000, 0)).toBe(0);
    expect(tokenCost(1, 3)).toBe(0.000003);
  });

  it("counts the dropped tokens as the saving", () => {
    const cost = estimateCost(1_000_000, 500_000, "claude");
    expect(cost.currency).toBe("USD");
    expect(cost.pricePerMillion).toBe(3);
    expect(cost.inputUsd).toBe(3);
    expect(cost.savedUsd).toBe(1.5);
    expect(cost.custom).toBe(false);
  });

  it("accepts a custom table and falls back to generic", () => {
    expect(pricePerMillion("gpt", { gpt: 9 })).toBe(9);
    expect(pricePerMillion("llama", { gpt: 9 })).toBe(DEFAULT_PRICE_TABLE.llama);
    expect(pricePerMillion("llama", { generic: 7 })).toBe(7);
    expect(estimateCost(1_000_000, 0, "gpt", { gpt: 9 }).custom).toBe(true);
  });

  it("rejects a negative or non-finite price", () => {
    expect(() => pricePerMillion("gpt", { gpt: -1 })).toThrowError(InvalidPriceError);
    expect(() => pricePerMillion("gpt", { gpt: Number.NaN })).toThrowError(/non-negative/);
  });
});
