import { describe, expect, it } from "vitest";
import {
  ContextGuard,
  IMAGE_TOKEN_COST,
  MODEL_FAMILIES,
  MODEL_PROFILES,
  createHeuristicEstimator,
  estimateItemTokens,
  formatPromptText,
  fromGeminiContents,
  fromMistralMessages,
  parseTranscript,
  toAnthropicPayload,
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

  it("does not cut an image to maxItemTokens and refuses appendText", () => {
    const trimmed = new ContextGuard({ maxTokens: 100_000, tokenizer: estimator, maxItemTokens: 5 });
    const image = trimmed.addImage({ url: "https://example.com/a.png", content: "a long caption ".repeat(20) });
    expect(image.meta.truncated).toBeUndefined();
    expect(() => trimmed.appendText(image.id, " more")).toThrowError(/images/);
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
    expect(gemini[2]).toMatchObject({ kind: "message", role: "assistant", content: "seen" });

    const big = guard();
    big.addImage({ url: "a.png" });
    expect(toMistralMessages(big.export())[0]?.content).toContain("[image a.png]");
    const mistral = fromMistralMessages({ messages: [{ role: "user", content: "hi" }] });
    expect(mistral[0]).toMatchObject({ role: "user", content: "hi" });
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
