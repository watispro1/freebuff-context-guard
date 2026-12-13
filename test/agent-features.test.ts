import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ContextGuard,
  MemoryStore,
  saveGuard,
  loadGuard,
  createRelevanceStrategy,
  lexicalSimilarity,
  createRollingSummarizer,
  InvalidBudgetError,
  InvalidItemError,
} from "../src/index.js";
import { JsonFileStore } from "../src/node.js";
import { CharEstimator } from "./helpers.js";

const tok = new CharEstimator();

describe("sections", () => {
  it("tags items, reports them per section, and clears a section", () => {
    const guard = new ContextGuard({ maxTokens: 1000, tokenizer: tok });
    guard.addMessage({ role: "user", content: "task", section: "task" });
    guard.addFileChunk({ path: "a.ts", content: "x".repeat(40), section: "repo" });
    guard.addFileChunk({ path: "b.ts", content: "y".repeat(40), section: "repo", pinned: true });
    expect(guard.section("repo").map((item) => item.kind)).toEqual(["file", "file"]);
    expect(guard.stats().bySection.repo).toEqual({ items: 2, tokens: guard.section("repo").reduce((s, i) => s + i.tokens, 0) });
    expect(guard.clearSection("repo")).toBe(2);
    expect(guard.section("repo")).toEqual([]);
    expect(() => guard.addMessage({ role: "user", content: "x", section: "  " })).toThrow(InvalidItemError);
  });

  it("enforces section budgets and survives a round trip", () => {
    const guard = new ContextGuard({ maxTokens: 1000, tokenizer: tok, sectionBudgets: { scratch: 30 } });
    for (let i = 0; i < 5; i += 1) guard.addToolResult({ tool: "shell", content: `${i} ${"z".repeat(40)}`, section: "scratch" });
    guard.addMessage({ role: "user", content: "keep", section: "task" });
    const scratch = guard.section("scratch");
    expect(scratch.reduce((sum, item) => sum + item.tokens, 0)).toBeLessThanOrEqual(30);
    expect(guard.evictionHistory().some((record) => record.reason === "section-budget")).toBe(true);
    expect(guard.explain().find((entry) => entry.reason === "section-budget")?.message).toMatch(/section/);
    const copy = ContextGuard.fromJSON(guard.serialize(), { tokenizer: tok });
    expect(copy.options.sectionBudgets).toEqual({ scratch: 30 });
    expect(copy.section("scratch").map((item) => item.id)).toEqual(scratch.map((item) => item.id));
    copy.setSectionBudget("scratch", undefined);
    expect(copy.options.sectionBudgets).toEqual({});
    copy.setSectionBudget("task", 0);
    expect(copy.section("task")).toEqual([]);
  });
});

describe("response reservation (maxOutputTokens)", () => {
  it("trims to maxTokens - maxOutputTokens and persists the reserve", () => {
    const guard = new ContextGuard({ maxTokens: 100, maxOutputTokens: 60, tokenizer: tok });
    for (let i = 0; i < 10; i += 1) guard.addMessage({ role: "user", content: "w".repeat(40) });
    expect(guard.tokens).toBeLessThanOrEqual(40);
    expect(guard.stats().budget).toBe(40);
    expect(guard.stats().reserved).toBe(60);
    expect(guard.options).toMatchObject({ maxTokens: 100, maxOutputTokens: 60, inputBudget: 40 });
    const copy = ContextGuard.fromJSON(guard.serialize(), { tokenizer: tok });
    expect(copy.options.inputBudget).toBe(40);
    guard.setBudget({ maxOutputTokens: 0 });
    expect(guard.options.inputBudget).toBe(100);
    expect(() => guard.setBudget({ maxOutputTokens: 100 })).toThrow(InvalidBudgetError);
    expect(() => new ContextGuard({ maxTokens: 10, maxOutputTokens: 10 })).toThrow(InvalidBudgetError);
  });

  it("forModel() reads the preset table", () => {
    const guard = ContextGuard.forModel("claude-sonnet-4-20250514");
    expect(guard.options).toMatchObject({ maxTokens: 200_000, maxOutputTokens: 64_000, model: "claude" });
    expect(ContextGuard.forModel("gpt-4o", { maxOutputTokens: 1000 }).options.inputBudget).toBe(127_000);
    expect(ContextGuard.forModel("gpt-4o", { maxTokens: 5000 }).options.maxOutputTokens).toBe(0);
    expect(() => ContextGuard.forModel("mystery")).toThrow(InvalidBudgetError);
  });
});

describe("streaming", () => {
  it("grows a protected item chunk by chunk and trims when it ends", () => {
    const guard = new ContextGuard({ maxTokens: 60, tokenizer: tok });
    const old = guard.addMessage({ role: "user", content: "o".repeat(60) });
    const stream = guard.stream({ kind: "message", role: "assistant", content: "" });
    expect(guard.stats().streaming).toBe(1);
    expect(guard.isProtected(stream.id)).toBe(true);
    for (let i = 0; i < 25; i += 1) stream.append("chunk ");
    expect(guard.get(old.id)).toBeUndefined();
    expect(stream.item?.content).toBe("chunk ".repeat(25));
    // Multi-byte characters split across byte chunks are decoded intact.
    const bytes = new TextEncoder().encode("é🚀");
    stream.append(bytes.slice(0, 1));
    stream.append(bytes.slice(1, 3));
    stream.append(bytes.slice(3));
    const item = stream.end();
    expect(item?.content.endsWith("é🚀")).toBe(true);
    expect(stream.open).toBe(false);
    expect(guard.isProtected(stream.id)).toBe(false);
    expect(stream.append("late")).toBeUndefined();
  });

  it("consumes an async iterable and can abort", async () => {
    const guard = new ContextGuard({ maxTokens: 1000, tokenizer: tok });
    async function* source() {
      yield "a";
      yield "b";
      yield new TextEncoder().encode("c");
    }
    const item = await guard.stream({ kind: "tool-result", tool: "shell", content: "$ ls\n" }).consume(source());
    expect(item?.content).toBe("$ ls\nabc");
    const aborted = guard.stream({ kind: "message", role: "assistant", content: "" });
    aborted.append("partial");
    expect(aborted.abort()).toBe(true);
    expect(guard.get(aborted.id)).toBeUndefined();
    expect(() => guard.stream({ kind: "image", url: "x" } as never)).toThrow(InvalidItemError);
    async function* failing() {
      yield "x";
      throw new Error("pipe broke");
    }
    const broken = guard.stream({ kind: "message", role: "assistant", content: "" });
    await expect(broken.consume(failing())).rejects.toThrow("pipe broke");
    expect(broken.open).toBe(false);
    expect(broken.item?.content).toBe("x");
  });
});

describe("stores", () => {
  it("saves and loads through the memory store", async () => {
    const store = new MemoryStore();
    const guard = new ContextGuard({ maxTokens: 500, tokenizer: tok });
    guard.addMessage({ role: "user", content: "remember me", section: "task" });
    await saveGuard(guard, store, "session-1");
    expect(store.keys()).toEqual(["session-1"]);
    const loaded = await loadGuard(store, "session-1", { tokenizer: tok });
    expect(loaded?.items.map((item) => item.content)).toEqual(["remember me"]);
    expect(await loadGuard(store, "missing")).toBeUndefined();
  });

  it("JsonFileStore writes atomically and encodes keys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fcg-store-"));
    try {
      const store = new JsonFileStore(dir, { pretty: true });
      const guard = new ContextGuard({ maxTokens: 500 });
      guard.addMessage({ role: "user", content: "on disk" });
      await saveGuard(guard, store, "../evil/key");
      expect(store.pathFor("../evil/key").startsWith(store.dir)).toBe(true);
      expect(await store.keys()).toEqual(["../evil/key"]);
      expect((await readFile(store.pathFor("../evil/key"), "utf8")).includes("\n  ")).toBe(true);
      const loaded = await loadGuard(store, "../evil/key");
      expect(loaded?.items[0]?.content).toBe("on disk");
      expect(await store.delete("../evil/key")).toBe(true);
      expect(await store.delete("../evil/key")).toBe(false);
      expect(await store.load("../evil/key")).toBeUndefined();
      expect(await new JsonFileStore(join(dir, "none")).keys()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("relevance strategy", () => {
  it("lexical similarity is a bounded cosine and handles CJK", () => {
    expect(lexicalSimilarity("auth token", "auth token")).toBeCloseTo(1);
    expect(lexicalSimilarity("auth", "css layout")).toBe(0);
    expect(lexicalSimilarity("", "x")).toBe(0);
    expect(lexicalSimilarity("認証 トークン", "認証 エラー")).toBeGreaterThan(0);
  });

  it("keeps goal-relevant items and accepts a custom similarity hook", () => {
    const guard = new ContextGuard({ maxTokens: 60, tokenizer: tok, strategy: "relevance", goal: "fix auth token refresh" });
    guard.addToolResult({ tool: "shell", content: "auth token refresh failed with 401" });
    for (let i = 0; i < 6; i += 1) guard.addToolResult({ tool: "shell", content: `css layout tweak number ${i}` });
    expect(guard.items.some((item) => item.content.includes("401"))).toBe(true);

    const calls: string[] = [];
    const custom = createRelevanceStrategy({
      name: "mine",
      similarity: (query, text) => {
        calls.push(query);
        return text.includes("keep") ? 1 : 0;
      },
    });
    const other = new ContextGuard({ maxTokens: 30, tokenizer: tok, strategies: [custom], strategy: "mine", goal: "g" });
    other.addMessage({ role: "user", content: "keep this one please" });
    for (let i = 0; i < 4; i += 1) other.addMessage({ role: "user", content: `noise noise ${i}` });
    expect(other.items.some((item) => item.content.startsWith("keep"))).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    const throwing = createRelevanceStrategy({ similarity: () => {
      throw new Error("x");
    } });
    expect(throwing.score(other.items[0]!, { goal: "g", now: 1, totalTokens: 0, importance: {}, config: {} })).toBeGreaterThanOrEqual(0);
  });
});

describe("rolling summarizer", () => {
  it("folds the previous summary into the next one", async () => {
    const seen: (string | undefined)[] = [];
    const summarizer = createRollingSummarizer(({ previous, items, level }) => {
      seen.push(previous);
      return `L${level + 1}: ${previous ? `${previous} + ` : ""}${items.length} items`;
    });
    const guard = new ContextGuard({ maxTokens: 60, tokenizer: tok, summarizer });
    for (let i = 0; i < 6; i += 1) guard.addMessage({ role: "user", content: `message ${i} ${"m".repeat(30)}` });
    await guard.compactAsync();
    const first = guard.items.find((item) => item.meta.summary === true);
    expect(first?.meta.summaryLevel).toBe(1);
    for (let i = 0; i < 6; i += 1) guard.addMessage({ role: "user", content: `later ${i} ${"n".repeat(30)}` });
    await guard.compactAsync();
    const summaries = guard.items.filter((item) => item.meta.summary === true);
    expect(summaries.length).toBe(1);
    expect(summaries[0]?.meta.summaryLevel).toBe(2);
    expect(seen.at(-1)).toMatch(/^L1:/);
    expect(guard.tokens).toBeLessThanOrEqual(60);
  });
});
