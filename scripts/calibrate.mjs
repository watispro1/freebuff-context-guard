/**
 * Calibration script (development only).
 *
 * Compares the built-in estimators (the default `lexical` algorithm and the
 * older `char-ratio` one) with two reference tokenizers, OpenAI `o200k_base`
 * and `cl100k_base`, on project files plus prose, data, CJK, other scripts
 * and emoji. `gpt-tokenizer` is a dev dependency and is never shipped.
 *
 * Usage: npm run build && node scripts/calibrate.mjs [--rows]
 */
import { readFileSync } from "node:fs";
import { encode as o200k } from "gpt-tokenizer/encoding/o200k_base";
import { encode as cl100k } from "gpt-tokenizer/encoding/cl100k_base";
import { calibrate, createHeuristicEstimator } from "../dist/index.js";

const samples = [];
for (const file of ["src/buffer.ts", "src/tokens.ts", "src/cli.ts", "README.md", "package.json"]) {
  try {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    for (let i = 0; i < Math.min(text.length, 12_000); i += 3000) samples.push({ label: `${file}@${i}`, text: text.slice(i, i + 3000) });
  } catch {
    // File not present in this checkout; skip it.
  }
}
const extra = {
  prose: "A coding agent keeps a working context for every task. The context holds the system prompt, the user request, file excerpts, tool results and the current plan.",
  json: JSON.stringify({ a: 1, b: [1, 2, 3], c: { d: "hello world", e: null }, list: [{ id: 1, name: "x" }, { id: 2, name: "y" }] }),
  "json-pretty": JSON.stringify({ a: 1, b: [1, 2, 3], c: { d: "hello world", e: null } }, null, 2),
  indentation: "  x = 1\n".repeat(20),
  minified: "function(a,b){return a+b};var c=d(e,f);if(g){h()}else{i()};".repeat(4),
  hex: "0x7f3a9b2c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7 sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  log: "2026-12-10 19:03:45.123 ERROR [main] java.lang.NullPointerException at com.example.Foo.bar(Foo.java:42)\n".repeat(3),
  chinese: "这是一个用于测试中文分词的句子。我们需要确保估计是保守的。上下文窗口是有限的。",
  japanese: "これは日本語のテストです。トークン数を見積もります。",
  korean: "이것은 한국어 테스트 문장입니다. 토큰 수를 추정합니다.",
  cyrillic: "Привет, как дела? Это тестовое предложение на русском языке.",
  accents: "Café crème brûlée à la française, naïve résumé façade. Über München.",
  emoji: "🎉🔥👍🏽👨‍👩‍👧‍👦🚀✨ great job! 😀😃😄 ok ✅❌",
};
for (const [label, text] of Object.entries(extra)) samples.push({ label, text });

const references = { o200k, cl100k };
const estimators = {
  "lexical:gpt": createHeuristicEstimator({ model: "gpt" }),
  "lexical:claude": createHeuristicEstimator({ model: "claude" }),
  "lexical:generic": createHeuristicEstimator({ model: "generic" }),
  "char-ratio:gpt": createHeuristicEstimator({ model: "gpt", algorithm: "char-ratio" }),
  "char-ratio:generic": createHeuristicEstimator({ model: "generic", algorithm: "char-ratio" }),
};

const round = (value) => Number(value.toFixed(1));
const table = [];
for (const [refName, encode] of Object.entries(references)) {
  const measured = samples.map((sample) => ({ ...sample, tokens: encode(sample.text).length }));
  for (const [name, estimator] of Object.entries(estimators)) {
    const result = calibrate(estimator, measured);
    table.push({
      reference: refName,
      estimator: name,
      meanErrorPct: round(result.meanErrorPct),
      meanAbsoluteErrorPct: round(result.meanAbsoluteErrorPct),
      worstUnderCountPct: round(result.worstUnderCountPct),
      underCounted: result.rows.filter((row) => row.errorPct < 0).length,
      samples: result.samples,
      ...(process.argv.includes("--rows") ? { rows: result.rows.map((row) => ({ ...row, errorPct: round(row.errorPct) })) } : {}),
    });
  }
}
console.table(table.map(({ rows, ...row }) => row));
if (process.argv.includes("--rows")) console.log(JSON.stringify(table, null, 2));
