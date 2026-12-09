import { describe, expect, it } from "vitest";
import {
  ContextGuard,
  formatPromptText,
  fromAnthropicMessages,
  fromOpenAIMessages,
  toAnthropicPayload,
  toChatMessages,
  toOpenAIMessages,
} from "../src/index.js";
import { CharEstimator } from "./helpers.js";

function sampleItems(): ReturnType<ContextGuard["export"]> {
  const guard = new ContextGuard({ maxTokens: 100_000, tokenizer: new CharEstimator() });
  guard.addMessage({ role: "system", content: "You are a coding agent." });
  guard.addMessage({ role: "user", content: "Fix the failing test." });
  guard.addMessage({ role: "assistant", content: "Working on it." });
  guard.addMessage({ role: "tool", content: "tool output", name: "shell" });
  guard.addFileChunk({ path: "src/a.ts", content: "const a = 1;", startLine: 3, endLine: 5 });
  guard.addToolResult({ tool: "shell", content: "boom", isError: true });
  guard.addPlanStep({ content: "Patch a", step: 1, status: "active" });
  return guard.export();
}

describe("format adapters", () => {
  it("renders a labeled prompt block", () => {
    const text = formatPromptText(sampleItems());
    expect(text).toContain("[system]\nYou are a coding agent.");
    expect(text).toContain("[file src/a.ts:3-5]\nconst a = 1;");
    expect(text).toContain("[tool-result shell (error)]\nboom");
    expect(text).toContain("[plan-step 1 active]\nPatch a");
  });

  it("keeps roles and names in chat messages", () => {
    const messages = toChatMessages(sampleItems());
    expect(messages[0]).toEqual({ role: "system", content: "You are a coding agent." });
    expect(messages[3]).toEqual({ role: "user", content: "tool output", name: "shell" });
    expect(messages[4]?.role).toBe("user");
    expect(messages[4]?.content).toContain("[file src/a.ts:3-5]");
  });

  it("maps items to OpenAI Chat Completions messages", () => {
    const messages = toOpenAIMessages(sampleItems());
    expect(messages.slice(0, 3).map((message) => message.role)).toEqual(["system", "user", "assistant"]);
    expect(messages[3]).toEqual({ role: "user", content: "[tool:shell]\ntool output", name: "shell" });
    expect(messages[4]?.content).toContain("[file src/a.ts:3-5]");
    expect(messages[5]?.content).toContain("[tool-result shell (error)]");
  });

  it("builds an Anthropic payload with a system string and merged turns", () => {
    const payload = toAnthropicPayload(sampleItems());
    expect(payload.system).toBe("You are a coding agent.");
    expect(payload.messages[0]).toEqual({ role: "user", content: "Fix the failing test." });
    expect(payload.messages[1]).toEqual({ role: "assistant", content: "Working on it." });
    expect(payload.messages[2]?.role).toBe("user");
    expect(payload.messages[2]?.content).toContain("[tool:shell]");
    expect(payload.messages[2]?.content).toContain("[file src/a.ts:3-5]");
    for (let i = 1; i < payload.messages.length; i += 1) {
      expect(payload.messages[i]?.role).not.toBe(payload.messages[i - 1]?.role);
    }
  });

  it("returns an empty system string when there are no system messages", () => {
    const guard = new ContextGuard({ maxTokens: 1000, tokenizer: new CharEstimator() });
    guard.addMessage({ role: "user", content: "hi" });
    expect(toAnthropicPayload(guard.export()).system).toBe("");
  });

  it("reads OpenAI messages including tool calls", () => {
    const entries = fromOpenAIMessages([
      { role: "system", content: "sys" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "file body" },
    ]);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ kind: "message", role: "system", content: "sys" });
    expect(entries[1]?.content).toContain("[tool-call read_file]");
    expect(entries[1]?.content).toContain('
"path":"a.ts"');
    expect(entries[2]).toMatchObject({ kind: "message", role: "tool", content: "file body" });
  });

  it("reads an OpenAI request object", () => {
    const entries = fromOpenAIMessages({ messages: [{ role: "user", content: "hello" }] });
    expect(entries).toHaveLength(1);
  });

  it("reads Anthropic messages and content blocks", () => {
    const entries = fromAnthropicMessages({
      system: [{ type: "text", text: "sys prompt" }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look at this" },
            { type: "tool_result", tool_use_id: "t1", content: "ok" },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", name: "read_file", input: { path: "a.ts" } }],
        },
      ],
    });
    expect(entries[0]).toMatchObject({ kind: "message", role: "system", content: "sys prompt" });
    expect(entries[1]?.content).toContain("look at this");
    expect(entries[1]?.content).toContain("[tool-result t1]\nok");
    expect(entries[2]?.content).toContain("[tool-use read_file]");
  });

  it("accepts a bare Anthropic message array with a separate system prompt", () => {
    const entries = fromAnthropicMessages([{ role: "user", content: "hi" }], "sys");
    expect(entries[0]).toMatchObject({ role: "system", content: "sys" });
    expect(entries[1]).toMatchObject({ role: "user", content: "hi" });
  });

  it("rejects provider input that is not a message list", () => {
    expect(() => fromOpenAIMessages(42)).toThrowError(/messages/);
    expect(() => fromAnthropicMessages({})).toThrowError(/messages/);
  });
});
