import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  fitMessages,
  fitMessagesAsync,
  groupToolExchanges,
  detectChatFormat,
  resolveModelPreset,
  parseTokenCount,
  InvalidBudgetError,
} from "../src/index.js";
import { CharEstimator } from "./helpers.js";

type OpenAIMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

const words = (n: number, seed = "w") => Array.from({ length: n }, (_, i) => `${seed}${i}`).join(" ");

function openaiConversation(): OpenAIMessage[] {
  return [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: `Fix the login bug ${words(40)}` },
    { role: "assistant", content: null, tool_calls: [
      { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"auth.ts"}' } },
      { id: "c2", type: "function", function: { name: "grep", arguments: '{"q":"token"}' } },
    ] },
    { role: "tool", tool_call_id: "c1", content: words(200, "file") },
    { role: "tool", tool_call_id: "c2", content: words(100, "grep") },
    { role: "assistant", content: `Found it ${words(30)}` },
    { role: "user", content: "Great, now run the tests." },
  ];
}

describe("fitMessages (OpenAI)", () => {
  it("returns the input untouched when it fits", () => {
    const messages = openaiConversation();
    const fit = fitMessages(messages, { maxTokens: 100_000 });
    expect(fit.messages).toEqual(messages);
    expect(fit.messages[0]).toBe(messages[0]);
    expect(fit.dropped).toEqual([]);
    expect(fit.format).toBe("openai");
    expect(fit.groups).toBe(5);
  });

  it("drops a tool call together with all of its results", () => {
    const messages = openaiConversation();
    const fit = fitMessages(messages, { maxTokens: 250, tokenizer: new CharEstimator() });
    const kept = new Set(fit.keptIndices);
    expect(kept.has(2)).toBe(kept.has(3));
    expect(kept.has(3)).toBe(kept.has(4));
    expect(kept.has(0)).toBe(true); // system
    expect(kept.has(6)).toBe(true); // last group
    expect(fit.tokens.used).toBeLessThanOrEqual(250);
    expect(fit.droppedIndices).toContain(3);
  });

  it("reserves output tokens and reads model presets", () => {
    const messages = openaiConversation();
    const plain = fitMessages(messages, { maxTokens: 5_000, tokenizer: new CharEstimator() });
    const reserved = fitMessages(messages, { maxTokens: 600, maxOutputTokens: 400, tokenizer: new CharEstimator() });
    expect(reserved.tokens.budget).toBe(200);
    expect(reserved.tokens.used).toBeLessThanOrEqual(200);
    expect(reserved.messages.length).toBeLessThan(plain.messages.length);
    const preset = fitMessages(messages, { model: "gpt-4o-2024-08-06" });
    expect(preset.tokens.contextWindow).toBe(128_000);
    expect(preset.tokens.reserved).toBe(16_384);
    expect(() => fitMessages(messages, { model: "nope" })).toThrow(InvalidBudgetError);
    expect(() => fitMessages(messages, { maxTokens: 100, maxOutputTokens: 100 })).toThrow(InvalidBudgetError);
  });

  it("honours keepLast, keepFirstUser, pin and priority", () => {
    const messages = openaiConversation();
    const opts = { maxTokens: 120, tokenizer: new CharEstimator() };
    expect(fitMessages(messages, { ...opts, keepFirstUser: true }).keptIndices).toContain(1);
    expect(fitMessages(messages, { ...opts, pin: (_m, i) => i === 5 }).keptIndices).toContain(5);
    const last2 = fitMessages(messages, { ...opts, keepLast: 2 });
    expect(last2.keptIndices).toEqual(expect.arrayContaining([5, 6]));
    const pri = fitMessages(messages, { ...opts, priority: (m) => (m.role === "user" ? 5 : 0) });
    expect(pri.keptIndices).toContain(1);
  });

  it("reports overflow when protected messages alone exceed the budget", () => {
    const fit = fitMessages([{ role: "system", content: words(100) }, { role: "user", content: "hi" }], { maxTokens: 10 });
    expect(fit.tokens.overflow).toBeGreaterThan(0);
    expect(fit.warnings.join(" ")).toMatch(/over by/);
  });

  it("warns about trailing tool calls without results", () => {
    const messages = openaiConversation().slice(0, 3);
    expect(fitMessages(messages, { maxTokens: 10_000 }).warnings.join(" ")).toMatch(/without results/);
  });
});

describe("fitMessages (Anthropic)", () => {
  const conversation = () => [
    { role: "user", content: `Task: ${words(30)}` },
    { role: "assistant", content: [{ type: "text", text: "Reading." }, { type: "tool_use", id: "t1", name: "read", input: { path: "a.ts" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: words(300, "a") }] },
    { role: "assistant", content: [{ type: "text", text: `Done ${words(20)}` }] },
    { role: "user", content: [{ type: "image", source: { type: "url", url: "x.png" } }, { type: "text", text: "and this?" }] },
  ];

  it("detects the format and pairs tool_use with tool_result", () => {
    const messages = conversation();
    expect(detectChatFormat(messages)).toBe("anthropic");
    expect(groupToolExchanges(messages)).toEqual([[0], [1, 2], [3], [4]]);
    const fit = fitMessages(messages, { maxTokens: 200, tokenizer: new CharEstimator(), system: "Be brief." });
    const kept = new Set(fit.keptIndices);
    expect(kept.has(1)).toBe(kept.has(2));
    expect(kept.has(4)).toBe(true);
    expect(fit.tokens.input).toBeGreaterThan(fit.tokens.used);
  });

  it("never starts with an assistant turn", () => {
    const messages = conversation();
    const fit = fitMessages(messages, { maxTokens: 180, tokenizer: new CharEstimator(), format: "anthropic" });
    const first = fit.messages[0] as { role: string };
    expect(first.role).toBe("user");
  });

  it("counts images with the fixed image cost", () => {
    const withImage = fitMessages(conversation().slice(4), { maxTokens: 100_000, format: "anthropic" });
    expect(withImage.tokens.input).toBeGreaterThan(300);
  });
});

describe("fitMessagesAsync", () => {
  it("replaces dropped messages with a summary that fits", async () => {
    const messages = openaiConversation();
    const fit = await fitMessagesAsync(messages, {
      maxTokens: 260,
      tokenizer: new CharEstimator(),
      summarizer: ({ items }) => `Dropped ${items.length} groups: read auth.ts and grepped for token.`,
    });
    expect(fit.summary).toBeDefined();
    expect(fit.messages[1]).toBe(fit.summary);
    expect((fit.summary as { role: string }).role).toBe("system");
    expect(fit.tokens.used).toBeLessThanOrEqual(260);
    const kept = new Set(fit.keptIndices);
    expect(kept.has(2)).toBe(kept.has(3));
  });

  it("truncates a long summary and survives a failing summarizer", async () => {
    const messages = openaiConversation();
    const long = await fitMessagesAsync(messages, { maxTokens: 260, tokenizer: new CharEstimator(), summarizer: () => words(500) });
    expect(long.tokens.used).toBeLessThanOrEqual(260);
    const failing = await fitMessagesAsync(messages, {
      maxTokens: 260,
      tokenizer: new CharEstimator(),
      summarizer: () => {
        throw new Error("boom");
      },
    });
    expect(failing.summary).toBeUndefined();
    expect(failing.warnings.join(" ")).toMatch(/boom/);
  });
});

describe("model presets", () => {
  it("resolves ids by longest prefix and parses budgets", () => {
    expect(resolveModelPreset("gpt-4o-mini-2024-07-18")?.name).toBe("gpt-4o-mini");
    expect(resolveModelPreset("anthropic/claude-sonnet-4-20250514")?.contextWindow).toBe(200_000);
    expect(resolveModelPreset("claude-sonnet-4.5")?.name).toBe("claude-sonnet-4-5");
    expect(resolveModelPreset("unknown-model")).toBeUndefined();
    expect(parseTokenCount("128k")).toBe(128_000);
    expect(parseTokenCount("1.5m")).toBe(1_500_000);
    expect(parseTokenCount("200_000")).toBe(200_000);
    expect(parseTokenCount(" 32K ")).toBe(32_768);
    expect(() => parseTokenCount("lots")).toThrow(InvalidBudgetError);
    expect(() => parseTokenCount(0)).toThrow(InvalidBudgetError);
  });
});

describe("property: fitMessages never splits a tool exchange", () => {
  const convo = fc.array(
    fc.oneof(
      fc.record({ kind: fc.constant("user" as const), n: fc.integer({ min: 0, max: 80 }) }),
      fc.record({ kind: fc.constant("assistant" as const), n: fc.integer({ min: 0, max: 80 }) }),
      fc.record({ kind: fc.constant("tools" as const), calls: fc.integer({ min: 1, max: 3 }), n: fc.integer({ min: 0, max: 120 }) }),
    ),
    { maxLength: 25 },
  );

  it("OpenAI and Anthropic", () => {
    fc.assert(
      fc.property(convo, fc.integer({ min: 20, max: 1500 }), fc.boolean(), (spec, maxTokens, anthropic) => {
        const messages: Record<string, unknown>[] = [];
        let id = 0;
        for (const step of spec) {
          if (step.kind !== "tools") {
            messages.push({ role: step.kind, content: words(step.n) });
            continue;
          }
          const ids = Array.from({ length: step.calls }, () => `id${id++}`);
          if (anthropic) {
            messages.push({ role: "assistant", content: ids.map((tid) => ({ type: "tool_use", id: tid, name: "t", input: {} })) });
            messages.push({ role: "user", content: ids.map((tid) => ({ type: "tool_result", tool_use_id: tid, content: words(step.n) })) });
          } else {
            messages.push({ role: "assistant", content: null, tool_calls: ids.map((tid) => ({ id: tid, type: "function", function: { name: "t", arguments: "{}" } })) });
            for (const tid of ids) messages.push({ role: "tool", tool_call_id: tid, content: words(step.n) });
          }
        }
        const fit = fitMessages(messages, { maxTokens, tokenizer: new CharEstimator(), format: anthropic ? "anthropic" : "openai" });
        const calls = new Set<string>();
        const results = new Set<string>();
        for (const message of fit.messages) {
          if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls as { id: string }[]) calls.add(call.id);
          if (typeof message.tool_call_id === "string") results.add(message.tool_call_id);
          if (Array.isArray(message.content)) {
            for (const block of message.content as Record<string, string>[]) {
              if (block.type === "tool_use") calls.add(block.id!);
              if (block.type === "tool_result") results.add(block.tool_use_id!);
            }
          }
        }
        expect([...calls].sort()).toEqual([...results].sort());
        expect(fit.messages.length + fit.dropped.length).toBe(messages.length);
        if (fit.tokens.overflow === 0) expect(fit.tokens.used).toBeLessThanOrEqual(fit.tokens.budget);
        // Order is preserved.
        expect(fit.keptIndices).toEqual([...fit.keptIndices].sort((a, b) => a - b));
        if (anthropic && fit.messages.length > 0 && fit.messages[0]!.role === "assistant") {
          // Only allowed when that turn is protected (the last group) or the
          // input itself starts with it.
          const lastStart = groupToolExchanges(messages, "anthropic").at(-1)![0]!;
          expect(fit.keptIndices[0] === 0 || fit.keptIndices[0]! >= lastStart).toBe(true);
        }
      }),
      { numRuns: Number(process.env.FC_RUNS ?? 150) * 2 },
    );
  });
});
