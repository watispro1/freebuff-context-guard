import { describe, expect, it } from "vitest";
import type { ContextItem } from "../src/index.js";
import { ContextGuard } from "../src/index.js";
import { compareBudgets, measureRetention, type RetentionGold } from "../src/quality.js";

/** Untrimmed items from a small, realistic login-test run. */
function sampleItems(): ContextItem[] {
  const guard = new ContextGuard({ maxTokens: 1_000_000, deferTrim: true });
  guard.addMessage({
    id: "sys",
    role: "system",
    content: "You are a coding agent. Follow the plan and keep changes small.",
  });
  guard.addPlanStep({ id: "plan-1", content: "Reproduce the failing login test", step: 1, status: "active" });
  guard.addFileChunk({
    id: "auth-file",
    path: "src/auth.ts",
    startLine: 1,
    endLine: 20,
    symbol: "parseToken",
    content: "export function parseToken(input: string) {\n  // TODO: rotate the refresh token\n  return null;\n}",
  });
  guard.addFileChunk({
    id: "test-file",
    path: "test/auth.test.ts",
    content: "expect(res.status).toBe(200);",
  });
  guard.addToolResult({
    id: "shell-1",
    tool: "shell",
    content: "FAIL test/auth.test.ts\n  Expected: 200\n  Received: 401 Unauthorized",
    isError: true,
  });
  guard.addMessage({ id: "user-last", role: "user", content: "Please fix it." });
  return [...guard.items];
}

const GOLD: RetentionGold = {
  terms: ["401", "refresh token"],
  paths: ["src/auth.ts"],
  symbols: ["parseToken"],
};

/** One file item with the given path, content and optional symbol. */
function fileItem(path: string, content: string, symbol?: string): ContextItem {
  return {
    kind: "file",
    id: `f_${Math.random().toString(36).slice(2, 8)}`,
    seq: 1,
    tokens: 10,
    pinned: false,
    meta: {},
    path,
    content,
    ...(symbol !== undefined ? { symbol } : {}),
  };
}

describe("measureRetention", () => {
  it("reports full coverage when every gold fact is present", () => {
    const result = measureRetention(sampleItems(), GOLD);
    expect(result.coverage).toBe(1);
    expect(result.matched).toEqual(["term:401", "term:refresh token", "path:src/auth.ts", "symbol:parseToken"]);
    expect(result.missed).toEqual([]);
    expect(result.items).toBe(6);
    expect(result.tokens).toBeGreaterThan(0);
  });

  it("reports zero coverage when the accepted items miss the gold facts", () => {
    const items = sampleItems();
    const last = items[items.length - 1];
    expect(last).toBeDefined();
    const result = measureRetention([last as ContextItem], GOLD);
    expect(result.coverage).toBe(0);
    expect(result.matched).toEqual([]);
    expect(result.missed).toHaveLength(4);
    expect(result.items).toBe(1);
  });

  it("matches a gold path by suffix but not a near miss", () => {
    const nested = fileItem("packages/app/src/auth.ts", "export const auth = true;");
    expect(measureRetention([nested], { paths: ["src/auth.ts"] }).coverage).toBe(1);

    const sibling = fileItem("packages/app/src/auth.tsx", "export const auth = true;");
    expect(measureRetention([sibling], { paths: ["src/auth.ts"] }).coverage).toBe(0);
  });

  it("matches a symbol on the field or in the file content, with word boundaries", () => {
    const byField = fileItem("src/auth.ts", "export function anything() {}", "parseToken");
    expect(measureRetention([byField], { symbols: ["parseToken"] }).coverage).toBe(1);

    const byContent = fileItem("src/auth.ts", "export function parseToken(input: string) {}");
    expect(measureRetention([byContent], { symbols: ["parseToken"] }).coverage).toBe(1);

    const longerName = fileItem("src/auth.ts", "export function parseTokenized(input: string) {}");
    expect(measureRetention([longerName], { symbols: ["parseToken"] }).coverage).toBe(0);
  });

  it("does not match a term inside a longer word", () => {
    const base = {
      kind: "message" as const,
      id: "m_1",
      seq: 1,
      tokens: 4,
      pinned: false,
      meta: {},
      role: "user" as const,
    };
    const withPrerendered: ContextItem = { ...base, content: "The prerendered page is cached." };
    expect(measureRetention([withPrerendered], { terms: ["render"] }).coverage).toBe(0);

    const withRender: ContextItem = { ...base, content: "Render the login page again." };
    expect(measureRetention([withRender], { terms: ["render"] }).coverage).toBe(1);
  });

  it("gives zero coverage and empty lists for an empty gold set", () => {
    const result = measureRetention(sampleItems(), {});
    expect(result.coverage).toBe(0);
    expect(result.matched).toEqual([]);
    expect(result.missed).toEqual([]);
    expect(result.tokens).toBeGreaterThan(0);
  });

  it("puts every gold entry in exactly one list, in gold order", () => {
    const gold: RetentionGold = {
      terms: ["401", "nope"],
      paths: ["src/auth.ts", "docs/none.md"],
      symbols: ["parseToken", "missing"],
    };
    const result = measureRetention(sampleItems(), gold);
    expect(result.matched).toEqual(["term:401", "path:src/auth.ts", "symbol:parseToken"]);
    expect(result.missed).toEqual(["term:nope", "path:docs/none.md", "symbol:missing"]);
    expect(result.matched.length + result.missed.length).toBe(6);
    for (const label of result.matched) expect(result.missed).not.toContain(label);
  });
});

describe("compareBudgets", () => {
  it("keeps the given budget order and splits kept and dropped", () => {
    const items = sampleItems();
    const rows = compareBudgets(items, GOLD, [60, 1_000_000]);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.budget).toBe(60);
    expect(rows[1]?.budget).toBe(1_000_000);
    for (const row of rows) {
      expect(row.kept + row.dropped).toBe(items.length);
      expect(row.coverage).toBeGreaterThanOrEqual(0);
      expect(row.coverage).toBeLessThanOrEqual(1);
    }
    expect(rows[1]?.kept).toBe(items.length);
    expect(rows[1]?.dropped).toBe(0);
    expect(rows[1]?.coverage).toBe(1);
    expect(rows[1]?.missed).toEqual([]);
  });

  it("does not reorder budgets", () => {
    const rows = compareBudgets(sampleItems(), GOLD, [1_000_000, 60]);
    expect(rows.map((row) => row.budget)).toEqual([1_000_000, 60]);
  });

  it("never reports more coverage at a smaller budget", () => {
    const rows = compareBudgets(sampleItems(), GOLD, [30, 1_000_000]);
    expect(rows[0]?.coverage).toBeLessThanOrEqual(rows[1]?.coverage ?? 0);
  });

  it("is deterministic for the same items and budgets", () => {
    const items = sampleItems();
    const first = compareBudgets(items, GOLD, [40, 120, 1_000_000], { model: "gpt" });
    const second = compareBudgets(items, GOLD, [40, 120, 1_000_000], { model: "gpt" });
    expect(second).toEqual(first);
  });

  it("accepts a named strategy", () => {
    const rows = compareBudgets(sampleItems(), GOLD, [1_000_000], { strategy: "importance" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kept).toBe(6);
  });
});
