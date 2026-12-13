/**
 * Quick start: hold typed items, stay inside a budget, export for a model.
 *
 * Run after a build: `npm run build && node examples/quick-start.mjs`.
 */
import { ContextGuard, toOpenAIMessages } from "../dist/index.js";

const guard = new ContextGuard({
  maxTokens: 300,
  model: "gpt",
  strategy: "composite",
  goal: "fix the failing auth test",
  protectSystem: true, // system messages are never evicted
});

guard.addMessage({ role: "system", content: "You are a careful coding agent." });
guard.addMessage({ role: "user", content: "The auth test fails with 401. Please fix it." });
guard.addFileChunk({ path: "src/auth.ts", content: "export function parseToken(h) { return null; }", symbol: "parseToken" });
for (let i = 0; i < 10; i += 1) {
  guard.addToolResult({ tool: "shell", content: `run ${i}: 1 failing test\n${"  at parseToken (src/auth.ts:1)\n".repeat(4)}` });
}

const report = guard.exportWithReport();
console.log(`kept ${report.itemCount.included} items, ${report.tokens.used}/${report.tokens.budget} tokens`);
console.log(`dropped: ${JSON.stringify(report.droppedByReason)}`);
console.log(`first message for the model: ${JSON.stringify(toOpenAIMessages(report.items)[0])}`);
