import { describe, expect, it } from "vitest";
import {
  StrategyConfigurationError,
  StrategyRegistry,
  createCompositeStrategy,
  createImportanceStrategy,
  createRecencyRoleStrategy,
  createSemanticStrategy,
  hashedSimilarity,
  type ContextItem,
  type EmbeddingProvider,
} from "../src/index.js";
import { ctx, message } from "./helpers.js";

function file(path: string, content: string, symbol?: string): ContextItem {
  return {
    kind: "file",
    id: `f_${path}`,
    seq: 5,
    tokens: 1,
    pinned: false,
    meta: {},
    path,
    content,
    ...(symbol ? { symbol } : {}),
  };
}

describe("recency-role", () => {
  const strategy = createRecencyRoleStrategy();

  it("scores newer items higher and system highest", () => {
    const base = ctx({ now: 100 });
    const older = strategy.score(message("old", { seq: 10 }), base);
    const newer = strategy.score(message("new", { seq: 99 }), base);
    expect(newer).toBeGreaterThan(older);
    const system = strategy.score(message("sys", { seq: 10, role: "system" }), base);
    const assistant = strategy.score(message("asst", { seq: 10, role: "assistant" }), base);
    expect(system).toBeGreaterThan(assistant);
    const user = strategy.score(message("u", { seq: 10, role: "user" }), base);
    const plan = strategy.score(
      {
        kind: "plan-step",
        id: "p1",
        seq: 10,
        tokens: 1,
        pinned: false,
        meta: {},
        step: 1,
        content: "plan",
      },
      base,
    );
    expect(user).toBeGreaterThan(plan);
    expect(strategy.explain?.(message("x", { seq: 10 }), base).parts.recency).toBeDefined();
  });

  it("rejects a bad half life", () => {
    expect(() => createRecencyRoleStrategy({ halfLife: 0 })).toThrowError(StrategyConfigurationError);
  });
});

describe("importance", () => {
  const strategy = createImportanceStrategy();
  const base = ctx({
    importance: { paths: ["src/auth.ts"], symbols: ["parseToken"], terms: ["login"] },
  });

  it("scores exact path matches much higher than term matches", () => {
    const exact = strategy.score(file("src/auth.ts", "nothing here"), base);
    const suffix = strategy.score(file("packages/app/src/auth.ts", "x"), base);
    const termOnly = strategy.score(message("please login"), base);
    expect(exact).toBe(1);
    expect(suffix).toBeGreaterThan(termOnly);
    expect(exact).toBeGreaterThan(termOnly);
  });

  it("matches symbols case-insensitively on word boundaries", () => {
    const hit = strategy.score(message("call parseToken here"), base);
    const nearMiss = strategy.score(message("call parseTokenValue here"), base);
    expect(hit).toBeGreaterThan(0);
    expect(nearMiss).toBe(0);
  });

  it("adds a bonus when path and symbol both match", () => {
    const both = strategy.score(file("packages/app/src/auth.ts", "export function parseToken() {}"), base);
    const one = strategy.score(file("packages/app/src/auth.ts", "export function other() {}"), base);
    expect(both).toBeGreaterThan(one);
    expect(one).toBeGreaterThan(0);
  });

  it("returns zero without important values", () => {
    expect(strategy.score(file("any.ts", "text"), ctx())).toBe(0);
  });
});

describe("semantic", () => {
  const strategy = createSemanticStrategy();

  it("uses the approximate hashed path without an embedder", () => {
    expect(strategy.approximate).toBe(true);
    const goal = "fix the login token parser";
    const relevant = hashedSimilarity("src/auth/login.ts parseToken token login", goal);
    const unrelated = hashedSimilarity("css grid layout for the settings page", goal);
    expect(relevant).toBeGreaterThan(unrelated);
  });

  it("scores a relevant item above an unrelated one", () => {
    const base = ctx({ goal: "fix the login token parser", now: 10 });
    const relevant = strategy.score(message("login token parser returns null"), base);
    const unrelated = strategy.score(message("change the button colour"), base);
    expect(relevant).toBeGreaterThan(unrelated);
  });

  it("uses an injected embedding provider after prepare", async () => {
    const embedder: EmbeddingProvider = {
      name: "fake",
      async embed(texts) {
        return texts.map((text) => (text.includes("login") ? [1, 0] : [0, 1]));
      },
    };
    const embedded = createSemanticStrategy({ embedder });
    expect(embedded.approximate).toBe(false);
    const items = [message("login token", { id: "a", seq: 1 }), message("css grid", { id: "b", seq: 2 })];
    const base = ctx({ goal: "login flow" });
    const prepared = await embedded.prepare?.(items, base);
    expect(prepared?.get("a")).toBeCloseTo(1);
    expect(prepared?.get("b")).toBeCloseTo(0);
    expect(embedded.score(items[0] as ContextItem, base)).toBeCloseTo(1);
    expect(embedded.score(items[1] as ContextItem, base)).toBeCloseTo(0);
  });

  it("rejects a provider with the wrong vector count", async () => {
    const embedded = createSemanticStrategy({ embedder: { async embed() { return [[1, 2]]; } } });
    await expect(embedded.prepare?.([message("x")], ctx({ goal: "g" }))).rejects.toThrowError(/vectors/);
  });
});

describe("composite", () => {
  it("normalizes weights and exposes all three parts", () => {
    const strategy = createCompositeStrategy({ weights: { recencyRole: 1, importance: 0, semantic: 0 } });
    const ranked = message("parseToken login", { seq: 9, role: "user" });
    const explanation = strategy.explain?.(ranked, ctx({ goal: "login", importance: { terms: ["login"] }, now: 10 }));
    expect(explanation?.parts.recencyRole).toBeDefined();
    expect(explanation?.parts.importance).toBeDefined();
    expect(explanation?.parts.semantic).toBeDefined();
    expect(strategy.score(ranked, ctx({ now: 10 }))).toBeLessThanOrEqual(1);
    expect(strategy.score(ranked, ctx({ now: 10 }))).toBeGreaterThanOrEqual(0);
  });

  it("rejects all-zero weights", () => {
    expect(() => createCompositeStrategy({ weights: { recencyRole: 0, importance: 0, semantic: 0 } })).toThrowError(
      /at least one weight/,
    );
  });
});

describe("registry", () => {
  it("registers custom strategies and resolves names", () => {
    const registry = new StrategyRegistry();
    const custom = { name: "mine", score: () => 0.9 };
    registry.register(custom);
    expect(registry.has("mine")).toBe(true);
    expect(registry.names()).toContain("mine");
    expect(registry.resolve("mine")).toBe(custom);
    expect(() => registry.resolve("missing")).toThrowError(/Unknown strategy/);
    expect(() => registry.register({ name: "", score: () => 0 })).toThrowError(/name/);
  });
});
