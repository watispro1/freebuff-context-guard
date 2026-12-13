import { describe, expect, it } from "vitest";
import { ContextGuard, migrateState } from "../src/index.js";
import { CharEstimator } from "./helpers.js";

const estimator = new CharEstimator();

describe("serialization round-trips", () => {
  it("round-trips TTLs, priorities, protection, dedupe and kind budgets", () => {
    let now = 1000;
    const guard = new ContextGuard({
      maxTokens: 900,
      maxItems: 50,
      tokenizer: estimator,
      clock: () => now,
      protectSystem: true,
      dedupe: { threshold: 0.85 },
      kindBudgets: { "tool-result": 300 },
    });
    guard.addMessage({ role: "system", content: "rules" });
    const tool = guard.addToolResult({ tool: "shell", content: "ok", ttlMs: 500, priority: 3 });
    guard.addImage({ url: "shot.png", content: "caption", detail: "low" });
    const json = guard.serialize();
    const restored = ContextGuard.fromJSON(json, { tokenizer: estimator, clock: () => now });
    const strip = (text: string): unknown => ({ ...JSON.parse(text), createdAt: undefined });
    expect(strip(restored.serialize())).toEqual(strip(json));
    expect(restored.get(tool.id)?.expiresAt).toBe(1500);
    expect(restored.get(tool.id)?.priority).toBe(3);
    expect(restored.options.protectSystem).toBe(true);
    expect(restored.options.dedupe).toEqual({ nearDuplicates: true, threshold: 0.85, minLength: 40 });
    expect(restored.options.kindBudgets).toEqual({ "tool-result": 300 });
    now = 2000;
    expect(restored.export().some((item) => item.id === tool.id)).toBe(false);
  });

  it("is stable across repeated save and load cycles", () => {
    const guard = new ContextGuard({ maxTokens: 500, tokenizer: estimator });
    guard.addMessage({ role: "user", content: "漢字 and emoji 🚀 survive" });
    guard.addFileChunk({ path: "src/a.ts", content: "const a = '\\u0000';", startLine: 1, endLine: 2, symbol: "a" });
    let json = guard.serialize();
    for (let i = 0; i < 3; i += 1) json = ContextGuard.fromJSON(json, { tokenizer: estimator }).serialize();
    expect(JSON.parse(json).items).toEqual(JSON.parse(guard.serialize()).items);
  });

  it("renames duplicate ids from a hand-edited state instead of shadowing them", () => {
    const guard = ContextGuard.fromState(
      { version: 1, options: { maxTokens: 100 }, items: [{ id: "x", role: "user", content: "one" }, { id: "x", role: "user", content: "two" }] },
      { tokenizer: estimator },
    );
    expect(guard.items.map((item) => item.id)).toEqual(["x", "x~2"]);
    expect(guard.remove("x~2")).toBe(true);
    expect(guard.get("x")?.content).toBe("one");
  });

  it("sanitizes unknown eviction reasons and unusable limits", () => {
    const state = migrateState({
      version: 1,
      options: { maxTokens: 100, maxItems: 0, kindBudgets: { bogus: 5, file: -1, message: 10 } },
      items: [],
      pending: [{ id: "p", reason: "exploded", origin: "space" }],
    });
    expect(state.pending[0]?.reason).toBe("token-budget");
    expect(state.pending[0]?.origin).toBe("export");
    expect(state.options.maxItems).toBeNull();
    expect(state.options.kindBudgets).toEqual({ message: 10 });
    const guard = ContextGuard.fromState(state, { tokenizer: estimator });
    expect(guard.exportWithReport().droppedByReason["token-budget"]).toBe(1);
    expect(() => migrateState({ options: { maxTokens: -5 }, items: [] })).toThrow(/non-positive/);
  });

  it("recounts recalled items with the current tokenizer", () => {
    const guard = new ContextGuard({ maxTokens: 1000, tokenizer: estimator, offload: 5 });
    const item = guard.addMessage({ role: "user", content: "x".repeat(80) });
    guard.remove(item.id);
    guard.setTokenizer({ name: "double", count: (text) => text.length * 2 });
    const recalled = guard.recall(item.id);
    expect(recalled?.tokens).toBeGreaterThan(item.tokens);
    expect(guard.tokens).toBe(guard.items.reduce((sum, entry) => sum + entry.tokens, 0));
  });
});
