/**
 * Calibration script (development only).
 *
 * Compares the built-in heuristic estimators with a reference tokenizer on a
 * small corpus of real project files and prose. `gpt-tokenizer` is a dev
 * dependency and is never shipped with the package.
 *
 * Usage: npm run build && node scripts/calibrate.mjs
 */
import { readFileSync } from "node:fs";
import { encode } from "gpt-tokenizer";
import { createHeuristicEstimator, calibrate } from "../dist/index.js";

const files = ["src/buffer.ts", "src/tokens.ts", "src/cli.ts"];

const prose = `A coding agent keeps a working context for every task. The context
holds the system prompt, the user request, file excerpts, tool results and the
current plan. Every item costs tokens, and the model window is finite. The
buffer trims the least relevant items when the budget is exceeded. Recency and
role are useful signals, but importance and semantic similarity matter more for
long tasks where the goal is stable and the file set is small.`;

const samples = [];
for (const file of files) {
  try {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8").slice(0, 12000);
    if (text.trim().length > 0) samples.push({ text, tokens: encode(text).length, label: file });
  } catch {
    // File not present in this checkout; skip it.
  }
}
samples.push({ text: prose, tokens: encode(prose).length, label: "prose" });

const families = ["gpt", "claude", "deepseek", "llama", "generic"];
const results = [];
for (const family of families) {
  const estimator = createHeuristicEstimator({ model: family });
  const result = calibrate(estimator, samples);
  results.push({
    family,
    samples: result.samples,
    meanAbsoluteErrorPct: Number(result.meanAbsoluteErrorPct.toFixed(1)),
    meanErrorPct: Number(result.meanErrorPct.toFixed(1)),
    worstUnderCountPct: Number(result.worstUnderCountPct.toFixed(1)),
    worstOverCountPct: Number(result.worstOverCountPct.toFixed(1)),
    rows: result.rows.map((row) => ({ label: row.label, estimated: row.estimated, measured: row.measured, errorPct: Number(row.errorPct.toFixed(1)) })),
  });
}

console.log(JSON.stringify(results, null, 2));
