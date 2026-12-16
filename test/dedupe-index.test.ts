import { describe, expect, it } from "vitest";
import { ContextGuard } from "../src/index.js";
import { CharEstimator } from "./helpers.js";

const estimator = new CharEstimator();

describe("indexed dedupe", () => {
  it("keeps the identity index consistent across add, remove, replace and merge", () => {
    const guard = new ContextGuard({ maxTokens: 1_000_000, tokenizer: estimator, dedupe: true, offload: 10 });
    guard.addFileChunk({ path: "src/a.ts", content: "const a = 1;", id: "a1" });
    guard.addFileChunk({ path: "src/b.ts", content: "const b = 1;", id: "b1" });
    guard.addFileChunk({ path: "src/c.ts", content: "const c = 1;", id: "c1" });
    guard.remove("b1");
    guard.addFileChunk({ path: "src/b.ts", content: "const b = 2;", id: "b2" });
    expect(guard.items.map((item) => item.id)).toEqual(["a1", "c1", "b2"]);

    // Exact duplicate of an existing file merges and inherits pin and priority.
    guard.addFileChunk({ path: "./src/a.ts", content: " const  a = 1; ", id: "a2", pinned: true, priority: 7 });
    expect(guard.get("a1")).toBeUndefined();
    const a2 = guard.get("a2");
    expect(a2?.pinned).toBe(true);
    expect(a2?.priority).toBe(7);
    expect(a2?.meta.duplicates).toBe(1);
    expect(guard.size).toBe(3);

    // A file path replaced through replaceFileChunk is gone from its bucket.
    guard.replaceFileChunk({ path: "src/c.ts", content: "const c = 2;", id: "c2" });
    expect(guard.get("c1")).toBeUndefined();
    guard.addFileChunk({ path: "src/c.ts", content: "const c = 2;", id: "c3" });
    expect(guard.get("c2")).toBeUndefined();
    expect(guard.get("c3")?.meta.duplicates).toBe(1);
    guard.addFileChunk({ path: "src/c.ts", content: "const c = 3;", id: "c4" });
    expect(guard.get("c3")).toBeDefined();
    expect(guard.get("c4")?.meta.duplicates).toBeUndefined();
    expect(guard.items.map((item) => item.id)).toEqual(["b2", "a2", "c3", "c4"]);
  });

  it("finds duplicates that existed before dedupe() was called", () => {
    const guard = new ContextGuard({ maxTokens: 1_000_000, tokenizer: estimator });
    guard.addFileChunk({ path: "src/x.ts", content: "one", id: "x1" });
    guard.addFileChunk({ path: "src/x.ts", content: "two", id: "x2" });
    guard.addFileChunk({ path: "src/x.ts", content: "same content", id: "x3" });
    guard.addFileChunk({ path: "src/x.ts", content: " same   content ", id: "x4" });
    expect(guard.size).toBe(4);
    expect(guard.dedupe()).toBe(1);
    expect(guard.get("x3")).toBeUndefined();
    expect(guard.items.map((item) => item.id)).toEqual(["x1", "x2", "x4"]);
    expect(guard.get("x4")?.meta.duplicates).toBe(1);

    // Adding is still manual-dedupe only here: dedupe() must find the indexed item.
    guard.addFileChunk({ path: "src/x.ts", content: "same content", id: "x5" });
    expect(guard.size).toBe(4);
    expect(guard.dedupe()).toBe(1);
    expect(guard.get("x4")).toBeUndefined();
    expect(guard.get("x5")?.meta.duplicates).toBe(2);
    expect(guard.size).toBe(3);
  });

  it("keeps image detail variants distinct and rebuilds the index after clear/restore", () => {
    const guard = new ContextGuard({ maxTokens: 1_000_000, tokenizer: estimator, dedupe: true });
    guard.addImage({ url: "https://example.com/a.png", content: "shot", detail: "low", id: "low1" });
    guard.addImage({ url: "https://example.com/a.png", content: "shot", detail: "high", id: "high1" });
    expect(guard.size).toBe(2);
    guard.addImage({ url: "https://example.com/a.png", content: "shot", detail: "low", id: "low2" });
    expect(guard.get("low1")).toBeUndefined();
    expect(guard.get("high1")).toBeDefined();
    expect(guard.size).toBe(2);

    const snapshot = guard.snapshot();
    guard.clear();
    guard.addImage({ url: "https://example.com/a.png", content: "shot", detail: "low", id: "fresh" });
    expect(guard.size).toBe(1);

    const restored = ContextGuard.fromState(snapshot, { tokenizer: estimator });
    restored.addImage({ url: "https://example.com/a.png", content: "shot", detail: "high", id: "high2" });
    expect(restored.get("high1")).toBeUndefined();
    expect(restored.get("high2")?.meta.duplicates).toBe(1);
  });

  it("handles a large buffer with dedupe enabled", () => {
    const guard = new ContextGuard({ maxTokens: 100_000_000, tokenizer: estimator, dedupe: true });
    for (let i = 0; i < 3000; i += 1) {
      guard.addFileChunk({ path: `src/file-${i}.ts`, content: `export const v${i} = ${i};` });
    }
    expect(guard.size).toBe(3000);
    const duplicate = guard.addFileChunk({ path: "src/file-1500.ts", content: "export const v1500 = 1500;" });
    expect(guard.size).toBe(3000);
    expect(duplicate.meta.duplicates).toBe(1);
  });
});
