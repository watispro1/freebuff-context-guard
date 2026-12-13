/**
 * Snapshot before a risky step, restore if it goes wrong, and persist state.
 *
 * Run after a build: `npm run build && node examples/snapshot-restore.mjs`.
 */
import { ContextGuard } from "../dist/index.js";

const guard = new ContextGuard({ maxTokens: 1000, model: "claude" });
guard.addMessage({ role: "user", content: "Refactor the auth module." });
const before = guard.snapshot();

guard.addToolResult({ tool: "shell", content: "rm -rf node_modules && npm install\n...", isError: true });
console.log(`after the risky step: ${guard.size} items`);
guard.restore(before);
console.log(`after restore: ${guard.size} items`);

// Persist across processes: serialize() and ContextGuard.fromJSON().
const json = guard.serialize();
const reloaded = ContextGuard.fromJSON(json);
console.log(`reloaded ${reloaded.size} items, ${reloaded.tokens} tokens, budget ${reloaded.options.maxTokens}`);
