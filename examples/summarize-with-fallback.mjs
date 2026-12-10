/**
 * Summarize instead of dropping, with a timeout and a local fallback.
 *
 * Run after a build: `npm run build && node examples/summarize-with-fallback.mjs`.
 */
import { ContextGuard, createExtractiveSummarizer } from "../dist/index.js";

// A "model" summarizer that is down today.
async function modelSummarizer() {
  throw new Error("model endpoint returned 503");
}

const guard = new ContextGuard({
  maxTokens: 200,
  model: "gpt",
  summarizer: modelSummarizer,
  summarizerTimeoutMs: 5_000,
  fallbackSummarizer: createExtractiveSummarizer({ maxCharsPerItem: 60 }),
});

guard.addMessage({ role: "system", content: "You are a coding agent.", pinned: true });
for (let i = 0; i < 8; i += 1) {
  guard.addMessage({ role: i % 2 ? "assistant" : "user", content: `turn ${i}: ${"details about the bug ".repeat(6)}` });
}

const report = await guard.compactAsync();
console.log(report.warnings.join("\n"));
console.log(`summary replaced ${report.summary?.replaced ?? 0} items; ${report.tokens.used}/${report.tokens.budget} tokens`);
console.log(guard.items.find((item) => item.meta.summary)?.content);
