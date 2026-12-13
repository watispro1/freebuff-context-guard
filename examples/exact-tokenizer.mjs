/**
 * Plug in an exact tokenizer. `gpt-tokenizer` is a dev dependency of this
 * repository; in your project, install the tokenizer you use.
 *
 * Run after a build: `npm run build && node examples/exact-tokenizer.mjs`.
 */
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import { ContextGuard, createHeuristicEstimator, createTokenizerEstimator } from "../dist/index.js";

const tokenizer = createTokenizerEstimator({
  name: "o200k",
  encode,
  cacheSize: 1024,
  // If the tokenizer throws, the guard keeps working with this estimate.
  fallback: createHeuristicEstimator({ model: "gpt" }),
  onError: (error) => console.warn("tokenizer failed:", error),
});

const text = 'const config = { retries: 3, backoff: "exponential" };\n// 漢字 and emoji 🚀';
const heuristic = createHeuristicEstimator({ model: "gpt" });
console.log(`exact: ${tokenizer.count(text)} tokens, heuristic: ${heuristic.count(text)} tokens`);

const guard = new ContextGuard({ maxTokens: 2000, tokenizer });
guard.addMessage({ role: "user", content: text });
console.log(`guard uses ${guard.options.estimator}: ${guard.tokens} tokens held`);
console.log(`cache: ${JSON.stringify(tokenizer.stats())}`);
