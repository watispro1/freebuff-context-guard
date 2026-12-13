/**
 * Hooks and explanations: log every eviction and ask why an item went.
 *
 * Run after a build: `npm run build && node examples/events-and-explain.mjs`.
 */
import { ContextGuard } from "../dist/index.js";

const guard = new ContextGuard({ maxTokens: 120, model: "gpt" });
guard.on("evict", (record) => console.log(`evicted ${record.label} (${record.reason})`));
guard.on("warning", (message) => console.warn(`warning: ${message}`));

guard.addMessage({ role: "system", content: "Be brief.", pinned: true });
guard.addFileChunk({ path: "src/huge.ts", content: "export const x = 1;\n".repeat(200), id: "huge" });
for (let i = 0; i < 6; i += 1) guard.addMessage({ role: "user", content: `question ${i} about the parser` });

for (const entry of guard.explain()) console.log(entry.message);
console.log(guard.explain("huge")[0]?.detail);
