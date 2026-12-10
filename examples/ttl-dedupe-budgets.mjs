/**
 * TTLs, duplicate merging and per-kind sub-budgets.
 *
 * Run after a build: `npm run build && node examples/ttl-dedupe-budgets.mjs`.
 */
import { ContextGuard } from "../dist/index.js";

let now = Date.now();
const guard = new ContextGuard({
  maxTokens: 4000,
  clock: () => now, // inject a clock so the example is deterministic
  dedupe: true, // newest copy wins, inherits pins and priority
  kindBudgets: { "tool-result": 120 }, // tool output never crowds out the rest
});

guard.addMessage({ role: "user", content: "Why does the build fail?" });
guard.addMessage({ role: "assistant", content: "CI status: 3 jobs running", ttlMs: 60_000 });
for (let i = 0; i < 3; i += 1) guard.addToolResult({ tool: "shell", content: "npm test\n1 failing: auth.test.ts" });
for (let i = 0; i < 6; i += 1) guard.addToolResult({ tool: "shell", content: `log chunk ${i}: ${"warning ".repeat(20)}` });

now += 120_000; // two minutes later the CI status is stale
guard.compact();

const stats = guard.stats();
console.log(`items: ${stats.items}, tool-result tokens: ${stats.byKind["tool-result"].tokens}`);
console.log(`evictions: ${JSON.stringify(stats.evictions)}`);
