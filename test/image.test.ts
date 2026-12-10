import { describe, expect, it } from "vitest";
import {
  ContextGuard,
  IMAGE_TOKEN_COST,
  MODEL_FAMILIES,
  MODEL_PROFILES,
  createHeuristicEstimator,
  estimateItemTokens,
  formatPromptText,
  fromAnthropicMessages,
  fromGeminiContents,
  fromMistralMessages,
  parseTranscript,
  toAnthropicPayload,
  toAnthropicVisionPayload,
  toGeminiPayload,
  toMistralMessages,
  toOpenAIVisionMessages,
} from "../src/index.js";
import { CharEstimator } from "./helpers.js";

const estimator = new CharEstimator();

function guard(): ContextGuard {
  return new ContextGuard({ maxTokens: 100_000, tokenizer: estimator });
}

describe("image items", () => {
  it("adds an image reference with a fixed cost by detail", () => {
    const big = guard();
    const image = big.addImage({ url: "https://example.com/login.png", content: "login screen", detail: "high" });
    expect(image.kind).toBe("image");
    expect(image.content).toBe("login screen");
    expect(image.tokens).toBe(estimateItemTokens(estimator, image));
    expect(image.tokens).toBeGreaterThanOrEqual(IMAGE_TOKEN_COST.high);

    const low = big.addImage({ url: "https://example.com/login.png", detail: "low" });
    expect(low.tokens).toBeLessThan(image.tokens);
    expect(low.content).toBe("");
  });

  it("rejects invalid image input", () => {
    const big = guard();
    expect(() => big.addImage({ url: "  " })).toThrowError(/url/);
    expect(() => big.addImage({ url: "a", detail: "huge" as never })).toThrowError(/detail/);
    expect(() => big.addImage({ url: "a", content: 5 as unknown as string })).toThrowError(/content/);
  });

  it("keeps a pinned image and reports the overflow", () => {
    const small = new ContextGuard({ maxTokens: 50, tokenizer: estimator });
    const image = small.addImage({ url: "shot.png", detail: "high", pinned: true });
    const report = small.exportWithReport();
    expect(report.items.map((item) => item.id)).toEqual([image.id]);
    expect(report.tokens.overflow).toBeGreaterThan(0);
  });

  it("does not cut an image to maxItemTokens and grows the caption with appendText", () => {
    const trimmed = new ContextGuard({ maxTokens: 100_000, tokenizer: estimator, maxItemTokens: 5 });
    const image = trimmed.addImage({ url: "https://example.com/a.png", content: "a long caption ".repeat(20) });
    expect(image.meta.truncated).toBeUndefined();
    const longer = trimmed.appendText(image.id, " more");
    expect(longer?.kind).toBe("image");
    expect(longer?.content.endsWith(" more")).toBe(true);
    expect(longer?.tokens).toBeGreaterThan(image.tokens);
    const plan = trimmed.addPlanStep({ content: "step" });
    expect(() => trimmed.appendText(plan.id, "x")).toThrowError(/Plan steps/);
  });

  it("round-trips an image through state", () => {
    const big = guard();
    const image = big.addImage({ url: "https://example.com/a.png", content: "alt", mediaType: "image/png", detail: "low" });
    const restored = ContextGuard.fromJSON(big.serialize(), { tokenizer: estimator });
    const back = restored.get(image.id);
    expect(back).toMatchObject({ kind: "image", url: image.url, content: "alt", mediaType: "image/png", detail: "low" });
    expect(restored.tokens).toBe(big.tokens);
  });

  it("reads an image entry from a transcript", () => {
    const entries = parseTranscript(JSON.stringify([{ type: "image", url: "shot.png", content: "alt text" }]));
    expect(entries[0]).toMatchObject({ kind: "image", url: "shot.png", content: "alt text" });
  });
});

describe("provider adapters for images", () => {
  it("renders an image as a labeled text block", () => {
    const big = guard();
    big.addImage({ url: "shot.png", content: "login screen", detail: "high" });
    expect(formatPromptText(big.export())).toBe("[image shot.png high]\nlogin screen");
    expect(toAnthropicPayload(big.export()).messages[0]?.content).toContain("[image shot.png high]");
  });

  it("builds OpenAI vision parts", () => {
    const big = guard();
    big.addImage({ url: "shot.png", content: "login screen", detail: "low" });
    const [message] = toOpenAIVisionMessages(big.export());
    expect(message?.content).toEqual([
      { type: "image_url", image_url: { url: "shot.png", detail: "low" } },
      { type: "text", text: "login screen" },
    ]);
  });

  it("builds a Gemini payload with file data and a system instruction", () => {
    const big = guard();
    big.addMessage({ role: "system", content: "You are a coding agent." });
    big.addImage({ url: "shot.png", content: "login screen", mediaType: "image/jpeg" });
    big.addMessage({ role: "assistant", content: "I see it." });
    const payload = toGeminiPayload(big.export());
    expect(payload.systemInstruction?.parts).toEqual([{ text: "You are a coding agent." }]);
    expect(payload.contents[0]?.parts[0]).toEqual({ fileData: { mimeType: "image/jpeg", fileUri: "shot.png" } });
    expect(payload.contents[1]?.role).toBe("model");
  });

  it("reads Gemini and Mistral messages back", () => {
    const gemini = fromGeminiContents({
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [
        { role: "user", parts: [{ text: "look" }, { fileData: { mimeType: "image/png", fileUri: "a.png" } }] },
        { role: "model", parts: [{ text: "seen" }] },
      ],
    });
    expect(gemini[0]).toMatchObject({ kind: "message", role: "system", content: "sys" });
    expect(gemini[1]?.content).toContain("[image a.png]");
    expect(gemini).toContainEqual(expect.objectContaining({ kind: "image", url: "a.png", mediaType: "image/png" }));
    expect(gemini.find((entry) => entry.kind === "message" && entry.role === "assistant")).toMatchObject({
      content: "seen",
    });

    const big = guard();
    big.addImage({ url: "a.png" });
    expect(toMistralMessages(big.export())[0]?.content).toContain("[image a.png]");
    const mistral = fromMistralMessages({ messages: [{ role: "user", content: "hi" }] });
    expect(mistral[0]).toMatchObject({ role: "user", content: "hi" });
  });

  it("builds an Anthropic payload with image blocks and cache markers", () => {
    const big = guard();
    big.addMessage({ role: "system", content: "You are a coding agent.", pinned: true });
    big.addImage({ url: "https://example.com/shot.png", content: "login screen" });
    const payload = toAnthropicVisionPayload(big.export(), { cache: true });
    const system = payload.system as { type: string; cache_control?: { type: string } }[];
    expect(Array.isArray(system)).toBe(true);
    expect(system[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(payload.messages[0]?.content[0]).toEqual({
      type: "image",
      source: { type: "url", url: "https://example.com/shot.png" },
    });
    expect(payload.messages[0]?.content[1]).toMatchObject({ type: "text", text: "login screen" });
    const last = payload.messages[payload.messages.length - 1];
    expect(last?.content[last.content.length - 1]?.cache_control).toEqual({ type: "ephemeral" });
    expect(toAnthropicVisionPayload(big.export()).system).toBe("You are a coding agent.");
  });

  it("sends a data URL as base64 to Anthropic and as inline data to Gemini", () => {
    const big = guard();
    big.addImage({ url: "data:image/png;base64,AAAA", mediaType: "image/png" });
    expect(toAnthropicVisionPayload(big.export()).messages[0]?.content[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AAAA" },
    });
    expect(toGeminiPayload(big.export()).contents[0]?.parts[0]).toEqual({
      inlineData: { mimeType: "image/png", data: "AAAA" },
    });
  });

  it("does not charge a data URL by its length", () => {
    const big = guard();
    const short = big.addImage({ url: "https://example.com/a.png" });
    const long = big.addImage({ url: `data:image/png;base64,${"A".repeat(200_000)}` });
    expect(long.tokens).toBeLessThan(short.tokens + 100);
  });

  it("reads Anthropic image blocks as image items", () => {
    const entries = fromAnthropicMessages({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } },
          ],
        },
      ],
    });
    expect(entries.find((entry) => entry.kind === "image")).toMatchObject({
      url: "data:image/jpeg;base64,BBBB",
      mediaType: "image/jpeg",
    });
  });
});

describe("model profiles", () => {
  it("includes gemini, mistral and qwen", () => {
    expect(MODEL_FAMILIES).toContain("gemini");
    expect(MODEL_FAMILIES).toContain("mistral");
    expect(MODEL_FAMILIES).toContain("qwen");
    for (const family of ["gemini", "mistral", "qwen"] as const) {
      const profile = MODEL_PROFILES[family];
      expect(profile.proseCharsPerToken).toBeGreaterThan(0);
      expect(profile.codeCharsPerToken).toBeGreaterThan(0);
      expect(createHeuristicEstimator({ model: family }).count("hello world")).toBeGreaterThan(0);
    }
  });
});
