/**
 * Replay a JSONL trace at several budgets and report what the trim keeps.
 *
 * This measures term and path coverage of the gold facts, not task success. A
 * model can still fail with every gold term in the context, and a short but
 * well-chosen context can win without them. Read the columns as a regression
 * guard, not as a score.
 *
 * Usage: `npm run replay [trace.jsonl]`
 *
 * The trace is JSONL. One line may be a gold set:
 *
 * ```json
 * {"type":"gold","terms":["401"],"paths":["src/auth.ts"],"symbols":["parseToken"]}
 * ```
 *
 * Every other line is a normal transcript entry. The script needs a build,
 * because it imports the package from `dist`.
 */
import { readFile } from "node:fs/promises";
import { ContextGuard, compareBudgets, parseTranscript } from "../dist/index.js";

const DEFAULT_TRACE = "examples/trace.jsonl";
const tracePath = process.argv[2] ?? DEFAULT_TRACE;

let text;
try {
  text = await readFile(tracePath, "utf8");
} catch (error) {
  console.error(`replay: cannot read ${tracePath}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const lines = text
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith("//") && !line.startsWith("#"));

let gold;
const body = [];
for (const line of lines) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch (error) {
    console.error(`replay: invalid JSON line: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (entry && (entry.type === "gold" || entry.kind === "gold")) {
    gold = {
      terms: Array.isArray(entry.terms) ? entry.terms : [],
      paths: Array.isArray(entry.paths) ? entry.paths : [],
      symbols: Array.isArray(entry.symbols) ? entry.symbols : [],
    };
    continue;
  }
  body.push(JSON.stringify(entry));
}

if (!gold) {
  console.error(`replay: ${tracePath} has no gold line. Add {"type":"gold","terms":[...],"paths":[...],"symbols":[...]}.`);
  process.exit(1);
}

const entries = parseTranscript(body.join("\n"), { format: "jsonl" });
if (entries.length === 0) {
  console.error(`replay: ${tracePath} has no usable transcript entries.`);
  process.exit(1);
}

// Build the untrimmed item list once, then replay it at each budget.
const probe = new ContextGuard({ maxTokens: 1_000_000_000, deferTrim: true });
for (const entry of entries) probe.add(entry);
const items = probe.items;
const totalTokens = items.reduce((sum, item) => sum + item.tokens, 0);

const budgets = [];
for (const share of [0.25, 0.5, 0.75, 1]) {
  const budget = Math.max(1, Math.round(totalTokens * share));
  if (!budgets.includes(budget)) budgets.push(budget);
}

const rows = compareBudgets(items, gold, budgets);
const goldCount = (gold.terms?.length ?? 0) + (gold.paths?.length ?? 0) + (gold.symbols?.length ?? 0);

console.log(`Replay: ${tracePath}`);
console.log("This measures term and path coverage of the gold facts, not task success.");
console.log(`${items.length} items, ${totalTokens} tokens untrimmed, ${goldCount} gold facts.\n`);

const percent = (value) => `${(value * 100).toFixed(0)}%`;
const shorten = (value, width) => (value.length <= width ? value : `${value.slice(0, width - 1)}…`);
const pad = (value, width) => String(value).padStart(width);

console.log(
  `${{"BUDGET".padEnd(8)}} ${{"KEPT".padEnd(6)}} ${{"DROPPED".padEnd(8)}} ${{"TOKENS".padEnd(8)}} ${{"COVERAGE".padEnd(9)}} MISSED`,
);
console.log("-".repeat(78));
for (const row of rows) {
  console.log(
    `${pad(row.budget, 8)} ${pad(row.kept, 6)} ${pad(row.dropped, 8)} ${pad(row.tokens, 8)} ${percent(row.coverage).padEnd(9)} ${shorten(row.missed.join(", ") || "-", 40)}`,
  );
}
