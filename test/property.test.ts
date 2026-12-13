/**
 * Property-based tests (fast-check) for the budget invariants:
 * - after any sequence of operations the guard is never over budget, except
 *   when protected items alone exceed it;
 * - `tokens` always equals the sum of the held items' tokens, and `get()`
 *   finds exactly the held items (the incremental index never drifts);
 * - protected items are never evicted;
 * - snapshot/restore round-trips;
 * - token estimates are monotonic, finite and non-negative for any Unicode.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  ContextGuard,
  createHeuristicEstimator,
  createBuiltInStrategies,
  createExtractiveSummarizer,
  planTrim,
  InvalidBudgetError,
  type ContextItem,
  type ScoreContext,
} from "../src/index.js";
import { CharEstimator } from "./helpers.js";

const RUNS = Number(process.env.FC_RUNS ?? 150);

const text = fc.oneof(
  fc.string({ maxLength: 80 }),
  fc.string({ unit: "grapheme", maxLength: 40 }),
  fc.string({ unit: "binary", maxLength: 40 }),
  fc.constantFrom("", " ", "\n", "日本語のテキスト", "👨‍👩‍👧‍👦🚀", "const x = { a: 1 };", "\uD800", "a\u0301"),
);

type Op =
  | { op: "message"; role: "system" | "user" | "assistant" | "tool"; content: string; pinned: boolean; priority: number }
  | { op: "file"; path: string; content: string; pinned: boolean }
  | { op: "tool"; content: string; ttlMs?: number }
  | { op: "remove"; pick: number }
  | { op: "pin"; pick: number }
  | { op: "unpin"; pick: number }
  | { op: "append"; pick: number; delta: string }
  | { op: "recall"; pick: number }
  | { op: "budget"; maxTokens: number }
  | { op: "dedupe" }
  | { op: "tick"; ms: number }
  | { op: "compact" }
  | { op: "tokenizer"; exact: boolean }
  | { op: "sectioned"; section: string; content: string }
  | { op: "stream"; chunks: string[]; abort: boolean };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.record({
    op: fc.constant("message" as const),
    role: fc.constantFrom("system" as const, "user" as const, "assistant" as const, "tool" as const),
    content: text,
    pinned: fc.integer({ min: 0, max: 9 }).map((n) => n < 3),
    priority: fc.integer({ min: -3, max: 3 }),
  }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("file" as const), path: fc.constantFrom("a.ts", "b/c.ts", "x.md"), content: text, pinned: fc.integer({ min: 0, max: 9 }).map((n) => n === 0) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("tool" as const), content: text, ttlMs: fc.option(fc.integer({ min: 1, max: 50 }), { nil: undefined }) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("remove" as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("pin" as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("unpin" as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("append" as const), pick: fc.nat(), delta: text }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("recall" as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("budget" as const), maxTokens: fc.integer({ min: 1, max: 400 }) }) },
  { weight: 1, arbitrary: fc.constant({ op: "dedupe" as const }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("tick" as const), ms: fc.integer({ min: 0, max: 40 }) }) },
  { weight: 1, arbitrary: fc.constant({ op: "compact" as const }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("tokenizer" as const), exact: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("sectioned" as const), section: fc.constantFrom("scratch", "repo"), content: text }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("stream" as const), chunks: fc.array(text, { maxLength: 5 }), abort: fc.boolean() }) },
);

const configArb = fc.record({
  maxTokens: fc.integer({ min: 1, max: 400 }),
  maxItems: fc.option(fc.integer({ min: 1, max: 12 }), { nil: undefined }),
  protectSystem: fc.boolean(),
  dedupe: fc.boolean(),
  offload: fc.integer({ min: 0, max: 5 }),
  kindBudget: fc.option(fc.integer({ min: 0, max: 200 }), { nil: undefined }),
  strategy: fc.constantFrom("recency-role", "composite", "priority", "ttl", "importance"),
  exact: fc.boolean(),
  maxItemTokens: fc.option(fc.integer({ min: 1, max: 30 }), { nil: undefined }),
  syncSummary: fc.boolean(),
  reserve: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
  sectionBudget: fc.option(fc.integer({ min: 0, max: 150 }), { nil: undefined }),
});

type Config = typeof configArb extends fc.Arbitrary<infer T> ? T : never;

function makeGuard(config: Config, clock: { now: number }): ContextGuard {
  return new ContextGuard({
    maxTokens: config.maxTokens,
    ...(config.maxItems !== undefined ? { maxItems: config.maxItems } : {}),
    protectSystem: config.protectSystem,
    dedupe: config.dedupe,
    offload: config.offload,
    ...(config.kindBudget !== undefined ? { kindBudgets: { "tool-result": config.kindBudget } } : {}),
    strategy: config.strategy,
    ...(config.reserve !== undefined && config.reserve < config.maxTokens ? { maxOutputTokens: config.reserve } : {}),
    ...(config.sectionBudget !== undefined ? { sectionBudgets: { scratch: config.sectionBudget } } : {}),
    ...(config.maxItemTokens !== undefined ? { maxItemTokens: config.maxItemTokens } : {}),
    ...(config.syncSummary ? { summarizer: createExtractiveSummarizer({ maxCharsPerItem: 40 }) } : {}),
    ...(config.exact ? { tokenizer: new CharEstimator() } : {}),
    clock: () => clock.now,
  });
}

function apply(guard: ContextGuard, op: Op, clock: { now: number }): void {
  const items = guard.items;
  const target = (pick: number): ContextItem | undefined => (items.length > 0 ? items[pick % items.length] : undefined);
  switch (op.op) {
    case "message":
      guard.addMessage({ role: op.role, content: op.content, pinned: op.pinned, priority: op.priority });
      return;
    case "file":
      guard.addFileChunk({ path: op.path, content: op.content, pinned: op.pinned });
      return;
    case "tool":
      guard.addToolResult({ tool: "shell", content: op.content, ...(op.ttlMs !== undefined ? { ttlMs: op.ttlMs } : {}) });
      return;
    case "remove": {
      const item = target(op.pick);
      if (item) guard.remove(item.id);
      return;
    }
    case "pin": {
      const item = target(op.pick);
      if (item) guard.pin(item.id);
      return;
    }
    case "unpin": {
      const item = target(op.pick);
      if (item) guard.unpin(item.id);
      return;
    }
    case "append": {
      const item = target(op.pick);
      if (item && item.kind !== "plan-step" && item.kind !== "image") guard.appendText(item.id, op.delta);
      return;
    }
    case "recall": {
      const dropped = guard.droppedItems();
      if (dropped.length > 0) guard.recall(dropped[op.pick % dropped.length]!.id);
      return;
    }
    case "budget":
      // A window at or below the response reserve is rejected, not clamped.
      if (op.maxTokens <= guard.options.maxOutputTokens) {
        expect(() => guard.setBudget({ maxTokens: op.maxTokens })).toThrow(InvalidBudgetError);
        return;
      }
      guard.setBudget({ maxTokens: op.maxTokens });
      return;
    case "dedupe":
      guard.dedupe();
      return;
    case "tick":
      clock.now += op.ms;
      return;
    case "compact":
      guard.compact();
      return;
    case "tokenizer":
      guard.setTokenizer(op.exact ? new CharEstimator() : "generic");
      return;
    case "sectioned":
      guard.addToolResult({ tool: "t", content: op.content, section: op.section });
      return;
    case "stream": {
      const stream = guard.stream({ kind: "message", role: "assistant", content: "" });
      for (const chunk of op.chunks) stream.append(chunk);
      if (op.abort) stream.abort();
      else stream.end();
      return;
    }
  }
}

function checkInvariants(guard: ContextGuard, budgetHolds = true): void {
  const items = guard.items;
  const sum = items.reduce((total, item) => total + item.tokens, 0);
  expect(guard.tokens).toBe(sum);
  expect(guard.size).toBe(items.length);
  const ids = new Set(items.map((item) => item.id));
  expect(ids.size).toBe(items.length);
  for (const item of items) {
    expect(guard.get(item.id)).toBe(item);
    expect(Number.isInteger(item.tokens) && item.tokens >= 0).toBe(true);
  }
  const stats = guard.stats();
  expect(stats.streaming).toBe(0);
  const budget = stats.budget;
  expect(budget).toBe(guard.options.inputBudget);
  const maxItems = guard.options.maxItems;
  // Never over budget, unless protected items alone exceed it. With a
  // summarizer, adds defer trimming to compact(), so only the export holds it.
  if (budgetHolds && guard.tokens > budget) expect(stats.protectedTokens).toBeGreaterThan(budget);
  if (budgetHolds && items.length > maxItems) expect(stats.protected).toBeGreaterThan(maxItems);
  const report = guard.exportWithReport({ consumeEvictions: false });
  const used = report.items.reduce((total, item) => total + item.tokens, 0);
  expect(report.tokens.used).toBe(used);
  if (used > budget) expect(stats.protectedTokens).toBeGreaterThan(budget);
}

describe("property: budget invariants", () => {
  it("never exceeds the budget, keeps totals exact and the index in sync", () => {
    fc.assert(
      fc.property(configArb, fc.array(opArb, { maxLength: 60 }), (config, ops) => {
        const clock = { now: 1_000 };
        const guard = makeGuard(config, clock);
        for (const op of ops) {
          apply(guard, op, clock);
          // Expired items leave on the next trim, so a tick alone may leave
          // the guard holding them; every other invariant holds after any op.
          checkInvariants(guard, !config.syncSummary || op.op === "compact");
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("never evicts a protected item", () => {
    fc.assert(
      fc.property(configArb, fc.array(opArb.filter((op) => op.op !== "remove" && op.op !== "unpin" && op.op !== "dedupe"), { maxLength: 50 }), (config, ops) => {
        const clock = { now: 1_000 };
        const guard = makeGuard({ ...config, dedupe: false }, clock);
        const keep = guard.addMessage({ role: "user", content: "keep me", pinned: true });
        const system = config.protectSystem ? guard.addMessage({ role: "system", content: "rules" }) : undefined;
        for (const op of ops) {
          apply(guard, op, clock);
          expect(guard.get(keep.id)).toBeDefined();
          if (system) expect(guard.get(system.id)).toBeDefined();
        }
        guard.compact();
        expect(guard.get(keep.id)).toBeDefined();
        expect(guard.export().some((item) => item.id === keep.id)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("round-trips through serialize/fromJSON and snapshot/restore", () => {
    fc.assert(
      fc.property(configArb, fc.array(opArb, { maxLength: 40 }), (config, ops) => {
        const clock = { now: 1_000 };
        const guard = makeGuard(config, clock);
        for (const op of ops) apply(guard, op, clock);
        // The estimator is a function and is not persisted: pass the active one.
        const lastTokenizer = [...ops].reverse().find((op) => op.op === "tokenizer");
        const exact = lastTokenizer && lastTokenizer.op === "tokenizer" ? lastTokenizer.exact : config.exact;
        const overrides = { clock: () => clock.now, ...(exact ? { tokenizer: new CharEstimator() } : {}) };
        const copy = ContextGuard.fromJSON(guard.serialize(), overrides);
        const strip = (items: readonly ContextItem[]) => items.map((item) => ({ ...item }));
        expect(strip(copy.items)).toEqual(strip(guard.items));
        expect(copy.tokens).toBe(guard.tokens);
        expect(copy.export().map((item) => item.id)).toEqual(guard.export().map((item) => item.id));

        const other = makeGuard({ ...config, exact, maxTokens: 999 }, clock);
        other.restore(guard.snapshot());
        expect(strip(other.items)).toEqual(strip(guard.items));
        expect(other.tokens).toBe(guard.tokens);
        // A restored copy keeps working: further adds hold the invariants.
        other.addMessage({ role: "user", content: "after restore" });
        checkInvariants(other, !config.syncSummary);
      }),
      { numRuns: RUNS },
    );
  });
});

describe("property: token estimation", () => {
  const estimators = [
    createHeuristicEstimator({ model: "generic" }),
    createHeuristicEstimator({ model: "claude" }),
    createHeuristicEstimator({ model: "gpt", algorithm: "char-ratio" }),
  ];
  const anyText = fc.oneof(
    fc.string({ unit: "grapheme", maxLength: 200 }),
    fc.string({ unit: "binary", maxLength: 200 }),
    fc.string({ maxLength: 300 }),
  );

  it("is a finite non-negative integer, zero only for empty text", () => {
    fc.assert(
      fc.property(anyText, (value) => {
        for (const estimator of estimators) {
          const count = estimator.count(value);
          expect(Number.isInteger(count)).toBe(true);
          expect(count).toBeGreaterThanOrEqual(0);
          if (value.length === 0) expect(count).toBe(0);
        }
      }),
      { numRuns: RUNS * 3 },
    );
  });

  it("is monotonic under appending and inserting text (lexical)", () => {
    const lexical = estimators.slice(0, 2);
    fc.assert(
      fc.property(anyText, anyText, fc.nat(), (a, b, at) => {
        const cut = a.length === 0 ? 0 : at % (a.length + 1);
        const inserted = a.slice(0, cut) + b + a.slice(cut);
        for (const estimator of lexical) {
          const base = estimator.count(a);
          expect(estimator.count(a + b)).toBeGreaterThanOrEqual(base);
          expect(estimator.count(inserted)).toBeGreaterThanOrEqual(base);
        }
      }),
      { numRuns: RUNS * 3 },
    );
  });

  it("counts CJK and emoji at least once per character cluster group", () => {
    const estimator = estimators[0]!;
    expect(estimator.count("日本語のテキスト")).toBeGreaterThanOrEqual(4);
    expect(estimator.count("👨‍👩‍👧‍👦")).toBeGreaterThanOrEqual(1);
    expect(estimator.count("🚀".repeat(100))).toBeGreaterThanOrEqual(100);
    expect(estimator.count("中".repeat(1000))).toBeGreaterThanOrEqual(500);
  });

  it("handles a very large input in linear time", () => {
    const estimator = estimators[0]!;
    const big = "const value = compute(input) + 42; // 日本 🚀\n".repeat(50_000);
    const started = performance.now();
    const count = estimator.count(big);
    const elapsed = performance.now() - started;
    expect(count).toBeGreaterThan(big.length / 10);
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe("property: planner", () => {
  const strategies = createBuiltInStrategies();
  const ctx: ScoreContext = { goal: "auth", now: 100, totalTokens: 0, importance: {}, config: {} };

  it("partitions items, respects limits, and is deterministic; score() agrees with explain().total", () => {
    const itemArb = fc.record({
      tokens: fc.integer({ min: 0, max: 60 }),
      pinned: fc.integer({ min: 0, max: 9 }).map((n) => n < 2),
      priority: fc.integer({ min: -2, max: 2 }),
      content: fc.string({ maxLength: 30 }),
    });
    fc.assert(
      fc.property(
        fc.array(itemArb, { maxLength: 80 }),
        fc.integer({ min: 0, max: 600 }),
        fc.integer({ min: 1, max: 40 }),
        fc.constantFrom(...strategies),
        (raw, maxTokens, maxItems, strategy) => {
          const items: ContextItem[] = raw.map((entry, index) => ({
            kind: "message",
            id: `i${index}`,
            seq: index,
            role: "user",
            meta: {},
            ...entry,
          }));
          const total = items.reduce((sum, item) => sum + item.tokens, 0);
          for (const item of items) {
            if (strategy.explain) expect(strategy.score(item, ctx)).toBeCloseTo(strategy.explain(item, ctx).total, 12);
          }
          const input = {
            items,
            totalTokens: total,
            maxTokens,
            maxItems,
            kindBudgets: {},
            isProtected: (item: ContextItem) => item.pinned,
            now: 0,
            explain: (item: ContextItem) => strategy.explain?.(item, ctx) ?? { total: strategy.score(item, ctx), parts: {} },
            score: (item: ContextItem) => strategy.score(item, ctx),
            origin: "export" as const,
          };
          const plan = planTrim(input);
          const slow = planTrim({ ...input, score: undefined });
          expect([...plan.keptIds].sort()).toEqual([...slow.keptIds].sort());
          expect(plan.dropped.map((record) => record.id)).toEqual(slow.dropped.map((record) => record.id));
          expect(plan.keptIds.size + plan.droppedItems.length).toBe(items.length);
          const kept = items.filter((item) => plan.keptIds.has(item.id));
          const keptTokens = kept.reduce((sum, item) => sum + item.tokens, 0);
          const pinnedTokens = items.filter((item) => item.pinned).reduce((sum, item) => sum + item.tokens, 0);
          const pinnedCount = items.filter((item) => item.pinned).length;
          expect(keptTokens <= maxTokens || pinnedTokens > maxTokens).toBe(true);
          expect(kept.length <= maxItems || pinnedCount > maxItems).toBe(true);
          for (const item of items) if (item.pinned) expect(plan.keptIds.has(item.id)).toBe(true);
          for (const record of plan.dropped) expect(Number.isFinite(record.score)).toBe(true);
        },
      ),
      { numRuns: RUNS * 2 },
    );
  });
});

describe("concurrency", () => {
  it("interleaved compactAsync, add and remove keep totals exact", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(fc.constantFrom("add", "remove", "compact"), fc.string({ maxLength: 40 })), { maxLength: 30 }), async (steps) => {
        let calls = 0;
        const guard = new ContextGuard({
          maxTokens: 60,
          tokenizer: new CharEstimator(),
          summarizer: async ({ items }) => {
            calls += 1;
            await new Promise((resolve) => setTimeout(resolve, 0));
            return `s${items.length}`;
          },
        });
        const pending: Promise<unknown>[] = [];
        for (const [step, content] of steps) {
          if (step === "add") guard.addMessage({ role: "user", content: content || "x" });
          else if (step === "remove" && guard.items.length > 0) guard.remove(guard.items[0]!.id);
          else pending.push(guard.compactAsync());
        }
        await Promise.all(pending);
        await guard.compactAsync();
        const sum = guard.items.reduce((total, item) => total + item.tokens, 0);
        expect(guard.tokens).toBe(sum);
        expect(new Set(guard.items.map((item) => item.id)).size).toBe(guard.items.length);
        expect(guard.tokens <= 60 || guard.stats().protectedTokens > 60).toBe(true);
        expect(calls).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 60 },
    );
  });
});

describe("fuzz: untrusted input", () => {
  const json = fc.jsonValue({ maxDepth: 4 });
  const messageLike = fc.array(
    fc.record(
      {
        role: fc.oneof(fc.constantFrom("system", "user", "assistant", "tool", "developer", "function"), fc.string()),
        content: fc.oneof(fc.string(), json, fc.array(fc.record({ type: fc.constantFrom("text", "tool_use", "tool_result", "image", "thinking"), text: fc.string(), content: json, input: json, id: fc.string() }, { requiredKeys: [] }))),
        tool_calls: fc.array(fc.record({ id: fc.string(), type: fc.constant("function"), function: fc.record({ name: fc.string(), arguments: fc.string() }) }), { maxLength: 2 }),
        tool_call_id: fc.string(),
        name: fc.string(),
      },
      { requiredKeys: [] },
    ),
    { maxLength: 12 },
  );

  it("state migration throws only library errors", async () => {
    const { migrateState, ContextGuardError } = await import("../src/index.js");
    fc.assert(
      fc.property(fc.oneof(json, fc.record({ version: fc.oneof(fc.integer(), json), items: fc.array(json), options: json, messages: fc.array(json) }, { requiredKeys: [] })), (value) => {
        try {
          const state = migrateState(value);
          ContextGuard.fromState(state);
        } catch (error) {
          expect(error).toBeInstanceOf(ContextGuardError);
        }
      }),
      { numRuns: RUNS * 3 },
    );
  });

  it("message adapters throw only library errors and every entry is addable", async () => {
    const { fromOpenAIMessages, fromAnthropicMessages, ContextGuardError } = await import("../src/index.js");
    fc.assert(
      fc.property(fc.oneof(messageLike, json), (value) => {
        for (const adapter of [fromOpenAIMessages, (input: unknown) => fromAnthropicMessages(input)]) {
          try {
            const entries = adapter(value);
            const guard = new ContextGuard({ maxTokens: 100 });
            for (const entry of entries) guard.add(entry);
            checkInvariants(guard);
          } catch (error) {
            expect(error).toBeInstanceOf(ContextGuardError);
          }
        }
      }),
      { numRuns: RUNS * 3 },
    );
  });
});
