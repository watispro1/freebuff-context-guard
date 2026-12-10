/**
 * A small agent loop with a fake model. It makes no network calls.
 *
 * Run `npm run example` after a build.
 */
import { ContextGuard, toOpenAIMessages } from "../dist/index.js";

const guard = new ContextGuard({
  maxTokens: 600,
  maxItems: 12,
  strategy: "composite",
  model: "gpt",
  goal: "fix the failing login test",
  maxItemTokens: 120,
  offload: 20,
  importance: { paths: ["src/auth.ts"], terms: ["401", "token"] },
});

guard.addMessage({ role: "system", content: "You are a coding agent. Keep answers short.", pinned: true });
guard.addPlanStep({ content: "Reproduce the failing test", status: "active", pinned: true });

// The agent reads the same file twice. The second read replaces the first.
guard.addFileChunk({ path: "src/auth.ts", content: "export function parseToken() { return null; }" });
guard.replaceFileChunk({ path: "src/auth.ts", content: "export function parseToken(input) { return input ?? null; }" });

// A big tool result is cut to the item limit.
guard.addToolResult({ tool: "shell", content: `$ npm test\n${"error: login returned 401\n".repeat(60)}` });

// Fake model: answer by rule, no network.
function fakeModel(messages) {
  const last = messages.at(-1)?.content ?? "";
  return last.includes("401")
    ? "The token is null for empty input. Fix parseToken and re-run the test."
    : "Done. Run the tests.";
}

for (let turn = 0; turn < 3; turn += 1) {
  const reply = fakeModel(toOpenAIMessages(guard.export()));
  guard.addMessage({ role: "assistant", content: reply });
  guard.addMessage({ role: "user", content: `Next step ${turn + 1}.` });
}

const report = guard.exportWithReport();
console.log(`kept ${report.itemCount.included} items, used ${report.tokens.used}/${report.tokens.budget} tokens`);
console.log(`dropped ${report.dropped.length}, offloaded ${guard.droppedItems().length} for recall`);
console.log(`first kept item: ${report.items[0]?.content.split("\n")[0]}`);
