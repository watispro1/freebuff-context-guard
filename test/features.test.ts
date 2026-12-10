import { describe, expect, it } from "vitest";
import {
  ContextGuard,
  createPriorityStrategy,
  createRecencyRoleStrategy,
  createTtlStrategy,
  createWeightedStrategy,
  textSimilarity,
} from "../src/index.js";
import type { EvictionRecord } from "../src/index.js";
import { CharEstimator, constantStrategy, ctx, message } from "./helpers.js";

const estimator = new CharEstimator();

function clockGuard(extra: Record<string, unknown> = {}): { guard: ContextGuard; tick: (ms: number) => void } {
  let now = 1_000_000;
  const guard = new ContextGuard({ maxTokens: 10_000, tokenizer: estimator, clock: () => now, ...extra });
  return { guard, tick: (ms) => { now += ms; } };
}

describe("TTL", () => {
  it("drops expired items on the next trim and reports them", () => {
    const { guard, tick } = clockGuard();
    const short = guard.addToolResult({ tool: "shell", content: "build log", ttlMs: 1000 });
    const pinned = guard.addMessage({ role: "user", content: "pinned", ttlMs: 10, pinned: true });
    const forever = guard.addMessage({ role: "user", content: "no ttl" });
    expect(guard.get(short.id)?.expiresAt).toBe(1_001_000);
    tick(1500);
    expect(guard.export().map((item) => item.id)).toEqual([pinned.id, forever.id]);
    guard.compact();
    expect(guard.get(short.id)).toBeUndefined();
    expect(guard.get(pinned.id)).toBeDefined();
    const record = guard.evictionHistory().find((entry) => entry.id === short.id);
    expect(record?.reason).toBe("expired");
    expect(record?.detail).toMatch(/expired 500ms ago/);
  });

  it("accepts an absolute expiresAt and validates TTL input", () => {
    const { guard } = clockGuard();
    const item = guard.addMessage({ role: "user", content: "x", expiresAt: 5 });
    expect(guard.get(item.id)).toBeUndefined();
    expect(() => guard.addMessage({ role: "user", content: "x", ttlMs: -1 })).toThrow(/ttlMs/);
    expect(() => guard.addMessage({ role: "user", content: "x", expiresAt: Number.NaN })).toThrow(/expiresAt/);
  });

  it("scores freshness with the ttl strategy", () => {
    const strategy = createTtlStrategy();
    expect(strategy.score(message("a"), ctx())).toBe(1);
    const half = { ...message("a"), addedAt: 0, expiresAt: 100 };
    expect(strategy.score(half, ctx({ wallClock: 50 }))).toBeCloseTo(0.5);
    expect(strategy.score(half, ctx({ wallClock: 150 }))).toBe(0);
  });
});

describe("priority and composable weights", () => {
  it("maps priority to [0, 1]", () => {
    const strategy = createPriorityStrategy({ range: 10 });
    expect(strategy.score(message("a"), ctx())).toBe(0.5);
    expect(strategy.score(message("a", { meta: {} }) && { ...message("a"), priority: 10 }, ctx())).toBe(1);
    expect(strategy.score({ ...message("a"), priority: -50 }, ctx())).toBe(0);
    expect(() => createPriorityStrategy({ range: 0 })).toThrow(/range/);
  });

  it("blends any strategies with normalized weights and explains each part", () => {
    const strategy = createWeightedStrategy({
      name: "blend",
      parts: [
        { strategy: constantStrategy(1), weight: 3, key: "one" },
        { strategy: constantStrategy(0), weight: 1, key: "zero" },
        { strategy: createRecencyRoleStrategy(), weight: 0 },
      ],
    });
    expect(strategy.name).toBe("blend");
    expect(strategy.score(message("x"), ctx())).toBeCloseTo(0.75);
    expect(strategy.explain?.(message("x"), ctx()).parts).toEqual({ one: 1, zero: 0 });
    expect(() => createWeightedStrategy({ parts: [] })).toThrow(/at least one part/);
    expect(() => createWeightedStrategy({ parts: [{ strategy: constantStrategy(1), weight: 0 }] })).toThrow(/> 0/);
    expect(() => createWeightedStrategy({ parts: [{ strategy: constantStrategy(1), weight: -1 }] })).toThrow(/non-negative/);
  });

  it("treats a throwing part as 0 instead of failing the score", () => {
    const broken = { name: "broken", score: () => { throw new Error("no"); } };
    const strategy = createWeightedStrategy({ parts: [{ strategy: broken, weight: 1 }, { strategy: constantStrategy(1), weight: 1 }] });
    expect(strategy.score(message("x"), ctx())).toBeCloseTo(0.5);
  });

  it("adds priority and ttl to composite only when they carry weight", () => {
    const plain = new ContextGuard({ maxTokens: 1000, tokenizer: estimator, strategy: "composite" });
    plain.addMessage({ role: "user", content: "hello", id: "m" });
    expect(Object.keys(plain.explainBudget().items[0]?.parts ?? {}).sort()).toEqual(["importance", "recencyRole", "semantic"]);
    const weighted = new ContextGuard({ maxTokens: 1000, tokenizer: estimator, strategy: "composite", weights: { priority: 1, ttl: 1 } });
    weighted.addMessage({ role: "user", content: "hello", priority: 10 });
    const parts = weighted.explainBudget().items[0]?.parts ?? {};
    expect(parts.priority).toBe(1);
    expect(parts.ttl).toBe(1);
    expect(weighted.strategies.names()).toEqual(expect.arrayContaining(["priority", "ttl"]));
  });
});

describe("dedupe", () => {
  it("merges exact duplicates: the newest stays and inherits pin and priority", () => {
    const guard = new ContextGuard({ maxTokens: 10_000, tokenizer: estimator, dedupe: true });
    const first = guard.addToolResult({ tool: "shell", content: "npm test\n1 failing", pinned: true, priority: 5 });
    const second = guard.addToolResult({ tool: "shell", content: "npm test  1 failing" });
    expect(guard.size).toBe(1);
    expect(guard.get(first.id)).toBeUndefined();
    expect(second.pinned).toBe(true);
    expect(second.priority).toBe(5);
    expect(second.meta.duplicates).toBe(1);
    expect(guard.exportWithReport().droppedByReason.duplicate).toBe(1);
  });

  it("merges near duplicates above the threshold but not different items", () => {
    const guard = new ContextGuard({ maxTokens: 10_000, tokenizer: estimator, dedupe: { threshold: 0.8 } });
    const base = "The login test fails because parseToken returns null when the header has a bearer prefix and trailing spaces";
    guard.addMessage({ role: "assistant", content: base });
    guard.addMessage({ role: "assistant", content: `${base} again` });
    expect(guard.size).toBe(1);
    guard.addMessage({ role: "assistant", content: "Completely different text about the database migration and the schema change" });
    expect(guard.size).toBe(2);
    // Same text from another role is not a duplicate.
    guard.addMessage({ role: "user", content: `${base} again` });
    expect(guard.size).toBe(3);
    expect(textSimilarity(base, `${base} again`)).toBeGreaterThan(0.8);
  });

  it("dedupes an existing buffer on demand", () => {
    const guard = new ContextGuard({ maxTokens: 10_000, tokenizer: estimator });
    guard.addFileChunk({ path: "src/a.ts", content: "export const a = 1;" });
    guard.addFileChunk({ path: "./src/a.ts", content: "export const a = 1;" });
    guard.addFileChunk({ path: "src/b.ts", content: "export const a = 1;" });
    expect(guard.dedupe()).toBe(1);
    expect(guard.size).toBe(2);
  });
});

describe("events, history and explain()", () => {
  it("emits add, evict and warning events and isolates listener errors", () => {
    const guard = new ContextGuard({ maxTokens: 30, tokenizer: estimator, strategy: constantStrategy(0.5) });
    const added: string[] = [];
    const evicted: EvictionRecord[] = [];
    guard.on("add", (item) => added.push(item.id));
    const off = guard.on("evict", (record) => evicted.push(record));
    guard.on("evict", () => { throw new Error("bad hook"); });
    for (let i = 0; i < 4; i += 1) guard.addMessage({ role: "user", content: `message number ${i}`, id: `m${i}` });
    expect(added).toEqual(["m0", "m1", "m2", "m3"]);
    expect(evicted.length).toBeGreaterThan(0);
    expect(evicted[0]?.at).toEqual(expect.any(Number));
    expect(guard.exportWithReport().warnings.join(" ")).toContain("bad hook");
    off();
    const before = evicted.length;
    guard.remove("m3");
    expect(evicted.length).toBe(before);
  });

  it("keeps a bounded history that survives consumeEvictions", () => {
    const guard = new ContextGuard({ maxTokens: 10_000, tokenizer: estimator, historyLimit: 2 });
    for (const id of ["a", "b", "c"]) {
      guard.addMessage({ role: "user", content: id, id });
      guard.remove(id);
    }
    guard.exportWithReport({ consumeEvictions: true });
    expect(guard.evictionHistory().map((record) => record.id)).toEqual(["b", "c"]);
    expect(guard.stats().evictions.manual).toBe(3);
  });

  it("explains dropped, kept and would-drop items in plain words", () => {
    const guard = new ContextGuard({ maxTokens: 40, tokenizer: estimator, deferTrim: true });
    guard.addMessage({ role: "system", content: "rules", pinned: true, id: "sys" });
    guard.addMessage({ role: "user", content: "x".repeat(120), id: "old" });
    guard.addMessage({ role: "user", content: "fix it", id: "new" });
    guard.addMessage({ role: "user", content: "gone", id: "gone" });
    guard.remove("gone");
    const explained = guard.explain();
    const byId = Object.fromEntries(explained.map((entry) => [entry.id, entry]));
    expect(byId.gone?.status).toBe("dropped");
    expect(byId.gone?.message).toMatch(/removed explicitly/);
    expect(byId.sys?.reason).toBe("protected");
    expect(byId.old?.status).toBe("would-drop");
    expect(byId.new?.status).toBe("kept");
    expect(guard.explain("old")).toHaveLength(1);
  });
});

describe("stats and snapshots", () => {
  it("reports budget use, per-kind totals and lifetime evictions", () => {
    const guard = new ContextGuard({ maxTokens: 100, tokenizer: estimator, offload: 5 });
    guard.addMessage({ role: "system", content: "rules", pinned: true });
    guard.addFileChunk({ path: "a.ts", content: "const a = 1;" });
    const tool = guard.addToolResult({ tool: "shell", content: "ok", ttlMs: 60_000 });
    guard.remove(tool.id);
    const stats = guard.stats();
    expect(stats.items).toBe(2);
    expect(stats.byKind.file.items).toBe(1);
    expect(stats.byKind["tool-result"].items).toBe(0);
    expect(stats.protected).toBe(1);
    expect(stats.remaining).toBe(100 - stats.tokens);
    expect(stats.utilization).toBeCloseTo(stats.tokens / 100);
    expect(stats.evictions.manual).toBe(1);
    expect(stats.offloaded).toBe(1);
    expect(stats.estimator).toBe("test:chars4");
    guard.clear();
    expect(guard.stats().evictions.manual).toBe(0);
  });

  it("restores a snapshot in place and keeps hooks and tokenizer", () => {
    const guard = new ContextGuard({ maxTokens: 500, tokenizer: estimator, goal: "a" });
    guard.addMessage({ role: "user", content: "keep me", id: "k" });
    const snapshot = guard.snapshot();
    const added: string[] = [];
    guard.on("add", (item) => added.push(item.id));
    guard.addMessage({ role: "user", content: "later", id: "l" });
    guard.setGoal("b");
    guard.setBudget({ maxTokens: 200 });
    guard.restore(snapshot);
    expect(guard.items.map((item) => item.id)).toEqual(["k"]);
    expect(guard.options.goal).toBe("a");
    expect(guard.options.maxTokens).toBe(500);
    expect(guard.options.estimator).toBe("test:chars4");
    guard.addMessage({ role: "user", content: "after", id: "after" });
    expect(added).toEqual(["l", "after"]);
    guard.restore(JSON.stringify(snapshot));
    expect(guard.size).toBe(1);
  });
});
