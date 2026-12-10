/**
 * Synthetic strategy benchmark.
 *
 * This is not a task-success benchmark. It measures one narrow thing: when
 * some items are lexically related to the goal, how many of their tokens does
 * each strategy keep at a tight budget, compared with simple baselines.
 *
 * Run `npm run bench` after a build.
 */
import { ContextGuard, createHeuristicEstimator, estimateItemTokens } from "../dist/index.js";

const GOAL = "fix the failing auth token login test";
const GOAL_TERMS = ["auth", "token", "login", "401", "session"];
const NOISE_TERMS = ["button", "layout", "css", "color", "spacing", "font", "grid", "header"];

/** Small deterministic PRNG so every run prints the same table. */
function mulberry32(seed) {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const random = mulberry32(42);
const pick = (values) => values[Math.floor(random() * values.length)];
const estimator = createHeuristicEstimator({ model: "generic" });

function makeEntry(index) {
  const relevant = index % 4 === 0;
  const terms = relevant ? GOAL_TERMS : NOISE_TERMS;
  const words = Array.from({ length: 18 + Math.floor(random() * 50) }, () => pick(terms));
  return {
    kind: "tool-result",
    id: `bench-${index}`,
    tool: relevant ? "shell" : "read_file",
    content: `${relevant ? "FAIL" : "UI"} ${words.join(" ")}`,
    meta: { relevant },
  };
}

const entries = Array.from({ length: 240 }, (_, index) => makeEntry(index));

/** Baseline selection: keep items in the given order until the budget fills. */
function baseline(order, budget) {
  const kept = new Set();
  let used = 0;
  for (const item of order) {
    if (used + item.tokens <= budget) {
      kept.add(item.id);
      used += item.tokens;
    }
  }
  return kept;
}

function measure(keptIds, items, budget) {
  let relevantKept = 0;
  let relevantTotal = 0;
  let used = 0;
  for (const item of items) {
    if (item.meta.relevant === true) relevantTotal += item.tokens;
    if (keptIds.has(item.id)) {
      used += item.tokens;
      if (item.meta.relevant === true) relevantKept += item.tokens;
    }
  }
  return {
    relevant: relevantTotal === 0 ? 0 : relevantKept / relevantTotal,
    fill: used / budget,
  };
}

const probe = new ContextGuard({ maxTokens: 1_000_000_000, tokenizer: estimator });
for (const entry of entries) probe.add(entry);
const items = probe.items;
const totalTokens = items.reduce((sum, item) => sum + estimateItemTokens(estimator, item), 0);

const rows = [];
for (const share of [0.25, 0.5]) {
  const budget = Math.floor(totalTokens * share);

  for (const strategy of ["recency-role", "importance", "semantic", "composite"]) {
    const guard = new ContextGuard({
      maxTokens: budget,
      strategy,
      model: "generic",
      tokenizer: estimator,
      goal: GOAL,
      importance: { terms: GOAL_TERMS },
    });
    for (const entry of entries) guard.add(entry);
    const kept = new Set(guard.export().map((item) => item.id));
    rows.push({ budget: `${share * 100}%`, method: strategy, ...measure(kept, items, budget) });
  }

  const baselines = [
    ["drop-oldest", [...items].sort((a, b) => b.seq - a.seq)],
    ["drop-longest", [...items].sort((a, b) => a.tokens - b.tokens)],
    ["random", [...items].sort(() => random() - 0.5)],
  ];
  for (const [name, order] of baselines) {
    rows.push({ budget: `${share * 100}%`, method: name, ...measure(baseline(order, budget), items, budget) });
  }
}

const percent = (value) => `${(value * 100).toFixed(1)}%`;
console.log(`Synthetic trace: ${items.length} items, ${totalTokens} tokens.`);
console.log("Relevant items share the goal words. This is a lexical check, not a task-success test.\n");
console.table(
  rows.map((row) => ({
    budget: row.budget,
    method: row.method,
    "relevant kept": percent(row.relevant),
    "budget fill": percent(row.fill),
  })),
);
