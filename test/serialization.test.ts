import { describe, expect, it } from "vitest";
import { ContextGuard, deserialize } from "../src/index.js";
import { CharEstimator } from "./helpers.js";

const estimator = new CharEstimator();

describe("serialization", () => {
  it("round-trips items, pins, goal and budget", () => {
    const guard = new ContextGuard({
      maxTokens: 500,
      strategy: "importance",
      tokenizer: estimator,
      goal: "fix auth",
      importance: { paths: ["src/auth.ts"] },
    });
    const system = guard.addMessage({ role: "system", content: "You are a coding agent.", pinned: true });
    guard.addFileChunk({ path: "src/auth.ts", content: "export function parseToken() {}", symbol: "parseToken" });
    guard.addToolResult({ tool: "shell", content: "ok" });
    guard.addPlanStep({ content: "Patch parseToken", status: "active" });

    const json = guard.serialize();
    const restored = ContextGuard.fromJSON(json, { tokenizer: estimator });
    expect(restored.options.maxTokens).toBe(500);
    expect(restored.options.strategy).toBe("importance");
    expect(restored.options.goal).toBe("fix auth");
    expect(restored.size).toBe(guard.size);
    expect(restored.get(system.id)?.pinned).toBe(true);
    expect(restored.items.map((item) => item.content)).toEqual(guard.items.map((item) => item.content));
    expect(restored.strategy.name).toBe("importance");
    expect(restored.tokens).toBe(guard.tokens);
    restored.addMessage({ role: "user", content: "after restore" });
    expect(restored.size).toBe(5);
  });

  it("serializes unlimited items as null and restores them", () => {
    const guard = new ContextGuard({ maxTokens: 1000, tokenizer: estimator });
    guard.addMessage({ role: "user", content: "hi" });
    const state = JSON.parse(guard.serialize()) as { options: { maxItems: number | null } };
    expect(state.options.maxItems).toBeNull();
    expect(deserialize(guard.serialize(), { tokenizer: estimator }).options.maxItems).toBe(Infinity);
  });

  it("migrates the legacy v0 messages shape", () => {
    const legacy = {
      maxTokens: 120,
      messages: [
        { role: "system", content: "legacy system" },
        { role: "user", content: "legacy question" },
      ],
    };
    const guard = deserialize(legacy, { tokenizer: estimator });
    expect(guard.size).toBe(2);
    expect(guard.items[0]?.kind).toBe("message");
    expect(guard.items[0]?.content).toBe("legacy system");
    expect(guard.options.maxTokens).toBe(120);
  });

  it("accepts a newer version with the same item shape", () => {
    const future = {
      version: 99,
      options: { maxTokens: 100, strategy: "recency-role" },
      clock: 2,
      items: [{ kind: "message", role: "user", content: "from the future", tokens: 5, seq: 1 }],
      someNewField: { keep: true },
    };
    const guard = ContextGuard.fromState(future, { tokenizer: estimator });
    expect(guard.size).toBe(1);
    expect(guard.items[0]?.content).toBe("from the future");
    const roundTrip = JSON.parse(guard.serialize()) as { extensions?: Record<string, unknown> };
    expect(roundTrip.extensions).toEqual({ someNewField: { keep: true } });
  });

  it("throws typed errors for bad state", () => {
    expect(() => ContextGuard.fromJSON("{not json")).toThrowError(/valid JSON/);
    expect(() => ContextGuard.fromState({ version: 1 })).toThrowError(/items/);
    expect(() => ContextGuard.fromState({ options: { maxTokens: 10 }, items: ["bad"] })).toThrowError(/index 0/);
  });

  it("recomputes stored token counts with the active estimator", () => {
    const guard = new ContextGuard({ maxTokens: 1000, tokenizer: estimator });
    guard.addMessage({ role: "user", content: "x".repeat(40) });
    const state = JSON.parse(guard.serialize()) as { items: { tokens: number }[] };
    expect(state.items[0]?.tokens).toBeGreaterThan(0);
    state.items[0]!.tokens = 1;
    const restored = ContextGuard.fromState(state, { tokenizer: estimator });
    expect(restored.items[0]?.tokens).toBeGreaterThan(1);
  });
});
