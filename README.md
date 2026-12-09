# freebuff-context-guard

A budget-bounded context and memory buffer for AI coding agents.

`freebuff-context-guard` sits in front of any coding agent — FreeBuff-style
agents, Claude Code, Cursor, LangChain/LangGraph, or a plain LLM API call. It
keeps a working context inside a token budget and an item limit. When the budget
is exceeded it evicts the least relevant items, or replaces them with a summary.

- **Zero runtime dependencies.** ESM first, with a CommonJS build.
- **Typed items:** messages, file excerpts, tool results and plan steps.
- **Two hard bounds:** maximum items and maximum tokens.
- **Pinned items** are never evicted and are always exported, in order.
- **Pluggable scoring:** `recency-role`, `importance`, `semantic`, `composite`,
  or your own strategy by name.
- **Deterministic and synchronous** by default. Only summarization and
  embedding providers are async.
- **Versioned JSON state** with automatic migration of older shapes.
- **`fcg` CLI** to trim a transcript or agent trace from the shell.

MIT licensed. Copyright (c) 2026 Alteric Turner.

---

## Quick start

```ts
import { ContextGuard, toChatMessages } from "freebuff-context-guard";

const guard = new ContextGuard({
  maxTokens: 6000,        // hard token budget
  maxItems: 60,           // hard item limit
  strategy: "composite",  // recency-role | importance | semantic | composite
  model: "gpt",           // token profile
  goal: "Fix the failing auth test",
  importance: {
    paths: ["src/auth.ts"],
    symbols: ["parseToken"],
    terms: ["401", "token"],
  },
});

guard.addMessage({ role: "system", content: "You are a coding agent.", pinned: true });
guard.addPlanStep({ content: "Reproduce the failing test", status: "active", pinned: true });
guard.addFileChunk({
  path: "src/auth.ts",
  content: "export function parseToken(input: string) { return null; }",
  startLine: 10,
  endLine: 20,
  symbol: "parseToken",
});
guard.addMessage({ role: "user", content: "The login test fails with 401." });
guard.addToolResult({ tool: "shell", content: "1 failing test", isError: true });

const messages = toChatMessages(guard.export()); // ready for an LLM call
const report = guard.exportWithReport();         // what was kept, dropped and why

console.log(messages.length, report.tokens.used, report.dropped.length);
```

`guard.export()` never changes the buffer. Use `guard.compact()` (or
`compactAsync()` with a summarizer) to remove the over-budget items.

---

## Install

### npm (Node.js 20+)

```bash
npm install freebuff-context-guard
```

ESM:

```ts
import { ContextGuard } from "freebuff-context-guard";
```

CommonJS:

```js
const { ContextGuard } = require("freebuff-context-guard");
```

TypeScript declarations are bundled. Both builds come from one source tree; the
`exports` map selects `dist/index.js` for `import` and `dist/index.cjs` for
`require`.

### Deno

```bash
deno add npm:freebuff-context-guard
```

```ts
import { ContextGuard } from "npm:freebuff-context-guard";
```

The library modules use no Node built-ins. Only the CLI imports `node:fs` and
`node:process`, so the library also runs in Deno, Bun and edge runtimes that
support ESM.

---

## Library usage

### Add items

```ts
guard.addMessage({ role: "user", content: "..." });         // system | user | assistant | tool
guard.addFileChunk({ path: "src/a.ts", content: "..." });   // file excerpt
guard.addToolResult({ tool: "shell", content: "...", isError: true });
guard.addPlanStep({ content: "Patch parseToken", status: "active" });
guard.pin(id);      // never evict, always export
guard.unpin(id);
guard.remove(id);
guard.clear();
```

Every item has `id`, `kind`, `tokens`, `seq`, `pinned` and `meta`. All add
methods return the created item.

### Export and report

```ts
const items = guard.export();                 // trimmed array, insertion order
const report = guard.exportWithReport();
```

```ts
interface ExportReport {
  items: ContextItem[];
  dropped: EvictionRecord[];   // { id, kind, label, tokens, score, parts, reason }
  tokens: {
    budget: number;
    used: number;
    pinned: number;
    dropped: number;
    overflow: number;          // pinned items above the budget
    estimator: string;
  };
  itemCount: { limit: number; included: number; dropped: number };
  strategy: string;
  model: ModelFamily;
  goal: string;
  summary?: SummaryRecord;
  warnings: string[];
}
```

Each dropped record carries the strategy score and its named parts, so eviction
is explainable: `{ "recencyRole": 0.71, "importance": 0.3, "semantic": 0.12 }`.

### Summarize instead of dropping

A summarizer is the only async part of the core. With a summarizer configured,
`add()` does not prune; trimming is deferred to `compactAsync()` or
`exportWithReportAsync()` so that the dropped items can be summarized.

```ts
const guard = new ContextGuard({
  maxTokens: 3000,
  summarizer: async ({ items, tokens }) => {
    const text = items.map((item) => item.content).join("\n");
    return await myModel(`Summarize in 120 words:\n${text}`); // SummaryResult | string
  },
});

const report = await guard.exportWithReportAsync();
// report.summary = { id, tokens, replaced, replacedTokens }
// The summary is stored as a pinned system message with meta.summary = true.
```

If the summarizer throws, the guard records a warning and drops the items. It
never throws on an eviction path.

### Strategies

```ts
guard.setStrategy("importance");           // by name, at runtime
guard.setStrategy(myCustomStrategy);       // by instance; registered by its name
guard.strategies.register(myCustomStrategy);
```

#### `recency-role` (default)

`score = 0.6 * 2^(-age/halfLife) + 0.4 * roleWeight`

Default role weights: system `1`, user `0.8`, file `0.75`, plan step `0.65`,
tool result `0.5`, assistant `0.4`. Configurable with
`strategyOptions: { halfLife, recencyWeight, roleWeight, weights }`.

#### `importance`

Exact path or symbol matches score much higher than term matches. Matching is
case-insensitive and word-boundary aware.

| Match | Score |
| --- | --- |
| exact path (`src/auth.ts`) | `1.0` |
| path suffix (`packages/app/src/auth.ts`) | `0.9` |
| file name match (`auth.ts`) | `0.75` |
| symbol (`parseToken`) | `0.7` |
| term (`401`) | `0.3` |

A capped bonus (default `0.5 * best`) is added when more than one distinct kind
of match hits.

#### `semantic`

Similarity between an item and the configured `goal` string. Two paths:

- **Approximate (default, no model):** hashed bag-of-words cosine similarity.
  Lowercased words, identifiers split on `_` and camelCase, stop words removed,
  signed FNV-1a hashing into a 512-dimension vector. It catches shared
  vocabulary, **not meaning**. Synonyms and paraphrases score low. Treat it as a
  cheap ranking signal, not as an embedding.
- **Embedding provider (optional, async):** implement `EmbeddingProvider` and
  pass it as `embedder`. `exportAsync()`, `exportWithReportAsync()` and
  `compactAsync()` call it once per goal and cache cosine scores. This is the
  accurate path.

```ts
const guard = new ContextGuard({
  maxTokens: 4000,
  strategy: "semantic",
  goal: "fix token refresh",
  embedder: {
    name: "local-minilm",
    async embed(texts) {
      return await myLocalModel.embed(texts); // one vector per text
    },
  },
});
```

If preparation fails, the guard records a warning and falls back to the hashed
scores.

#### `composite`

Weighted mean of the three scores. Defaults:
`recencyRole 0.45, importance 0.30, semantic 0.25`.

```ts
new ContextGuard({
  maxTokens: 6000,
  strategy: "composite",
  weights: { recencyRole: 0.3, importance: 0.5, semantic: 0.2 },
});
```

Weights are normalized, so they do not need to sum to 1. Eviction order is
fully deterministic: score ascending, then older `seq` first, then `id`.

#### Custom strategy

```ts
const strategy = {
  name: "my-strategy",
  score(item, ctx) {
    return item.kind === "tool-result" && item.isError ? 1 : 0.2;
  },
  explain(item) {
    return { total: this.score(item, ctx), parts: { custom: 1 } };
  },
};

const guard = new ContextGuard({ maxTokens: 4000, strategies: [strategy], strategy: "my-strategy" });
```

### Token counting

```ts
import { createHeuristicEstimator, estimateItemTokens } from "freebuff-context-guard";

const estimator = createHeuristicEstimator({ model: "claude" });

const guard = new ContextGuard({
  maxTokens: 8000,
  tokenizer: {
    name: "tiktoken-cl100k",
    count: (text) => encode(text).length,
  },
});
```

Profiles built in: `gpt`, `claude`, `deepseek`, `llama`, `generic`. Each splits
code from prose and charges one token per non-ASCII character. Estimates are
monotonic and round up. Inject a real tokenizer through the same
`TokenEstimator` interface when exact counts matter.

#### Calibration note

Measured with `gpt-tokenizer` (cl100k) as the reference on four samples: three
TypeScript source files (first 12,000 characters each) and one prose paragraph.

| Family | Mean abs. error | Smallest error (least conservative) | Largest error |
| --- | --- | --- | --- |
| `gpt` | 10.8% | +7.6% | +15.5% |
| `generic` | 13.7% | +9.8% | +18.8% |
| `deepseek` | 15.5% | +12.0% | +20.5% |
| `claude` | 17.6% | +15.2% | +22.3% |
| `llama` | 24.5% | +20.7% | +29.9% |

Positive error means the estimate is **higher** than the measured count, so the
budget is never exceeded because of under-counting on this corpus. This is a
small, code-heavy sample, not a guarantee. Reproduce it with
`npm run calibrate` (uses the dev-only `gpt-tokenizer`).

#### Limits of approximate counting

| Case | Heuristic behavior |
| --- | --- |
| English prose | Close, slightly conservative |
| Source code, long identifiers | Conservative; BPE merges are not modelled |
| Minified or base64 blobs | Under-counts relative to real tokenizers on some models; pin or pass a real tokenizer |
| CJK and emoji | Over-counts (one token per character) |
| Chat framing (`<|im_start|>`, tool schemas) | Fixed per-item overhead only; add your own margin |
| Images and audio | Not supported; count them as tokens yourself |
| Exact vendor counts | Not guaranteed; use a real tokenizer when the limit is tight |

### Persistence

```ts
const json = guard.serialize(true);        // versioned state, schema v1
const restored = ContextGuard.fromJSON(json, {
  tokenizer: myTokenizer,                  // functions are not persisted
  summarizer: mySummarizer,
});
```

- `version` is stored and checked. Schema v0 (flat `{ messages: [...] }`) is
  migrated automatically.
- A newer version that still contains a compatible `items` array is accepted,
  and unknown fields are preserved under `extensions`.
- Token counts are recomputed on restore with the active estimator, so the
  budget stays consistent.
- Strategies, summarizers and embedders are functions and must be passed again.

### Errors

All errors extend `ContextGuardError` and have a `code`:

| Error | Code | When |
| --- | --- | --- |
| `InvalidBudgetError` | `ERR_INVALID_BUDGET` | budget is zero, negative or not finite |
| `InvalidItemError` | `ERR_INVALID_ITEM` | bad role, path, duplicate id |
| `UnknownStrategyError` | `ERR_UNKNOWN_STRATEGY` | strategy name is not registered |
| `StrategyConfigurationError` | `ERR_STRATEGY_CONFIG` | invalid weights or strategy shape |
| `StateParseError` | `ERR_STATE_PARSE` | state is not valid JSON |
| `StateMigrationError` | `ERR_STATE_MIGRATION` | state shape cannot be migrated |
| `IngestError` | `ERR_INGEST` | transcript entry cannot be parsed |
| `CliUsageError` | `ERR_CLI_USAGE` | bad flag or flag value |

Eviction, pinned overflow, summarizer failure and embedder failure are reported
in `report.warnings` and never thrown.

---

## CLI

The package ships a `fcg` binary.

```bash
fcg --input trace.jsonl --strategy composite --tokens 4000 --out text
fcg trace.json --tokens 2000 --model claude --pin src/auth.ts --out json --pretty
cat agent.jsonl | fcg --strategy importance --tokens 3000 --term login
```

Run without installing:

```bash
npx freebuff-context-guard trace.jsonl --tokens 4000 --out text
deno run -A npm:freebuff-context-guard/cli trace.jsonl --tokens 4000 --out text
```

### Flags

| Flag | Meaning | Default |
| --- | --- | --- |
| `-i, --input <file>` | input file (or stdin) | stdin |
| `-f, --format <fmt>` | `json`, `jsonl`, `auto` | `auto` |
| `-s, --strategy <name>` | strategy name | `recency-role` |
| `--tokens <n>` | token budget | `4000` |
| `--max-items <n>` | item limit | unlimited |
| `--pin <path>` | pin matching paths (repeatable) | — |
| `--pin-symbol <name>` | pin matching symbols (repeatable) | — |
| `--term <word>` | pin matching terms (repeatable) | — |
| `--goal <text>` | goal string for semantic scoring | — |
| `--model <family>` | token profile | `generic` |
| `-o, --out <fmt>` | `json` or `text` | `text` |
| `--save <file>` | write versioned state JSON | — |
| `--load <file>` | load state JSON first | — |
| `--pretty` | indent JSON output | off |
| `-h, --help` / `-v, --version` | help / version | — |

Exit codes: `0` success, `1` runtime error, `2` usage error or bad transcript.

### Accepted input shapes

**JSON:** an array of entries, or an object with an `items`, `messages`,
`events` or `trace` array.

**JSONL:** one entry per line. Blank lines and `//` lines are ignored.
`meta`, `start`, `end`, `done` and `usage` entries are skipped.

Each entry may be:

```jsonc
// chat message (OpenAI / Anthropic style)
{ "role": "user", "content": "Fix the test" }
{ "role": "assistant", "content": [{ "type": "text", "text": "Looking at it" }] }

// agent event
{ "type": "system", "content": "You are a coding agent." }
{ "type": "tool_result", "tool": "shell", "content": "1 failing", "isError": true }
{ "type": "file", "path": "src/auth.ts", "content": "...", "startLine": 10, "endLine": 20, "symbol": "parseToken" }
{ "type": "plan", "content": "Patch parseToken", "step": 2, "status": "active" }

// normalized library item
{ "kind": "file", "path": "src/a.ts", "content": "...", "pinned": true }
{ "kind": "tool-result", "tool": "shell", "content": "..." }
```

`content` may be a string, an array of Anthropic-style text blocks, or any
JSON value (it is stringified). Entries accept `pinned`, `id` and `meta`.

### JSON output

```jsonc
{
  "format": "json",
  "items": [ { "kind": "message", "role": "system", "content": "...", "tokens": 9, "pinned": true } ],
  "dropped": [ { "id": "...", "label": "assistant", "tokens": 120, "score": 0.31, "reason": "token-budget", "origin": "export" } ],
  "tokens": { "budget": 4000, "used": 3980, "pinned": 9, "dropped": 610, "overflow": 0, "estimator": "heuristic:gpt" },
  "itemCount": { "limit": 5, "included": 5, "dropped": 2 },
  "strategy": "recency-role",
  "model": "gpt",
  "goal": "",
  "warnings": []
}
```

`--out text` prints a prompt-ready block:

```text
[system]
You are a coding agent.

[file src/auth.ts:10-20]
export function parseToken(input: string) { return null; }
```

---

## Architecture

### Modules

```text
src/
  types.ts          all public types and interfaces
  errors.ts         typed errors
  buffer.ts         ContextGuard: storage, eviction, reports, state
  tokens.ts         heuristic estimators, profiles, calibration
  scoring/
    registry.ts     name -> strategy registry
    recency-role.ts
    importance.ts
    semantic.ts     hashed fallback + embedding provider
    composite.ts    normalized weighted mean
    utils.ts        path, label, word-boundary helpers
  serialization.ts  versioned state schema and migration
  ingest.ts         transcript parsing (JSON / JSONL)
  format.ts         prompt text and chat message helpers
  cli.ts            the fcg binary
```

### Buffer design

```text
addMessage/addFileChunk/addToolResult/addPlanStep
        │
        ▼
  items[]  (typed, insertion-ordered, token cost fixed at add time)
        │
        ├── pinned?  ──> always kept
        │
        └── candidate ──> score(item, ctx)
                              │
                              ▼
                     worst-first ranking
                (score ↑, seq ↑, id ↑ for ties)
                              │
                              ▼
          remove from the worst end until tokens ≤ budget
                          and items ≤ maxItems
                              │
                              ▼
             export() view  /  compact() mutation
                              │
                              ▼
            summary (if a summarizer is configured)
```

Rules:

1. **Pinned items are hard retention.** They are never scored for eviction,
   never removed, and always exported in insertion order. If pinned items alone
   exceed the budget, they all stay and `tokens.overflow` reports the excess.
2. **Two independent bounds.** Token budget and item limit are enforced
   together. Whichever is exceeded drives the eviction reason.
3. **Non-destructive reads.** `export()` and `exportWithReport()` compute a
   trimmed view. `compact()` and `compactAsync()` remove the items.
4. **Deterministic order.** Ties break on older `seq`, then `id`. The same
   buffer, options and strategy always produce the same export.
5. **Token cost is fixed at add time.** Changing the estimator recounts existing
   items so the budget stays consistent.
6. **No throwing on eviction paths.** A strategy, embedder or summarizer that
   fails produces a warning and a safe fallback.

### Scoring pipeline

```text
item ─┬─ recency-role: exp decay × role weight
      ├─ importance:    path / symbol / term matches
      └─ semantic:      cosine(goal, item) hashed or embedded
                │
                ▼
        composite: Σ normalized_weight × score
                │
                ▼
        ScoreExplanation { total, parts, notes }
                │
                ▼
        ranking + eviction report
```

`recency-role` runs on pure math. `importance` compiles word-boundary matchers
once per importance spec. `semantic` hashes words into a fixed vector, and only
uses an embedder inside `prepare()`. `composite` combines them and reports each
part, which gives you the "why" for every drop.

Async preparation is separate from scoring so that eviction itself stays
synchronous:

```ts
await guard.exportAsync();          // prepares embeddings, then exports
await guard.compactAsync();         // prepares, summarizes, mutates
```

---

## Integration

### Generic coding agent loop

```ts
import { ContextGuard, toChatMessages } from "freebuff-context-guard";

const guard = new ContextGuard({
  maxTokens: 8000,
  maxItems: 80,
  strategy: "composite",
  model: "gpt",
  goal: task,
  importance: { paths: openFiles, symbols: symbolsFromTask, terms: ["error", "stack"] },
  summarizer: async ({ items }) => await summarizeWithModel(items), // optional
});

guard.addMessage({ role: "system", content: systemPrompt, pinned: true });
guard.addPlanStep({ content: task, pinned: true });

for (let step = 0; step < 20; step += 1) {
  const messages = toChatMessages(await guard.exportAsync());
  const reply = await llm.chat(messages);

  guard.addMessage({ role: "assistant", content: reply.text });

  if (reply.toolCall) {
    const result = await runTool(reply.toolCall);
    guard.addToolResult({
      tool: reply.toolCall.name,
      content: result.output,
      isError: result.isError,
      pinned: result.isError,       // keep error traces
    });
  }

  for (const file of reply.openedFiles ?? []) {
    guard.addFileChunk({ path: file.path, content: file.text, symbol: file.symbol });
    guard.pinMatching({ path: file.path });   // open files stay
  }

  const report = await guard.exportWithReportAsync();
  console.error(`context: ${report.tokens.used}/${report.tokens.budget} tokens, ${report.dropped.length} dropped`);
}
```

### FreeBuff-style agent (trace in, trimmed context out)

A FreeBuff-style agent emits a trace of messages, file reads, tool calls and
plan steps. Save it as JSONL and put the guard in front of the next model call:

```bash
fcg agent-trace.jsonl \
  --strategy composite \
  --goal "Fix the failing auth test" \
  --model gpt \
  --tokens 6000 \
  --pin src/auth.ts \
  --pin-symbol parseToken \
  --save session.json \
  --out text
```

Or in TypeScript with the same trace:

```ts
import { ContextGuard, parseTranscript, toChatMessages } from "freebuff-context-guard";

const entries = parseTranscript(traceText, { format: "jsonl" });
const guard = new ContextGuard({
  maxTokens: 6000,
  model: "gpt",
  strategy: "importance",
  importance: { paths: ["src/auth.ts"], symbols: ["parseToken"] },
});

for (const entry of entries) guard.add(entry);
guard.pinMatching({ path: "src/auth.ts" });
guard.pinMatching({ symbol: "parseToken" });

const messages = toChatMessages(guard.export());
// send `messages` to the next model call
```

---

## API reference (overview)

### `new ContextGuard(options)`

| Option | Type | Default |
| --- | --- | --- |
| `maxTokens` | `number` (required) | — |
| `maxItems` | `number` | unlimited |
| `strategy` | `string \| ScoringStrategy` | `recency-role` |
| `model` | `ModelFamily` | `generic` |
| `tokenizer` | `TokenEstimator` | heuristic profile |
| `goal` | `string` | `""` |
| `importance` | `{ paths?, symbols?, terms? }` | `{}` |
| `weights` | `CompositeWeights` | 0.45 / 0.30 / 0.25 |
| `strategyOptions` | `Record<string, unknown>` | `{}` |
| `summarizer` | `(request) => Promise<string \| SummarizeResult>` | none |
| `embedder` | `EmbeddingProvider` | none |
| `strategies` | `ScoringStrategy[]` | none |
| `idFactory` | `() => string` | built-in counter |

### Methods

| Method | Result | Notes |
| --- | --- | --- |
| `addMessage(input)` | `MessageItem` | role must be system/user/assistant/tool |
| `addFileChunk(input)` | `FileChunkItem` | path required |
| `addToolResult(input)` | `ToolResultItem` | tool name required |
| `addPlanStep(input)` | `PlanStepItem` | step defaults to plan length + 1 |
| `add(input)` | `ContextItem` | discriminated union |
| `pin(id)` / `unpin(id)` | `boolean` | |
| `pinMatching({ path, symbol, term })` | `number` | pins matching items |
| `remove(id)` / `clear()` | — | |
| `export()` | `ContextItem[]` | trimmed view, no mutation |
| `exportWithReport()` | `ExportReport` | includes dropped items and reasons |
| `exportAsync()` | `Promise<ContextItem[]>` | prepares embeddings |
| `exportWithReportAsync()` | `Promise<ExportReport>` | summarizes when configured |
| `compact()` | `void` | removes over-budget items |
| `compactAsync()` | `Promise<ExportReport>` | summarizes when configured |
| `serialize(pretty?)` / `toJSON()` | `string` / `SerializedGuardState` | versioned |
| `ContextGuard.fromJSON(json, overrides?)` | `ContextGuard` | static |
| `ContextGuard.fromState(state, overrides?)` | `ContextGuard` | static |
| `deserialize(input, overrides?)` | `ContextGuard` | accepts string or object |
| `setStrategy(nameOrInstance)` | `void` | runtime selection |
| `setGoal(goal)` / `setImportance(spec)` | `void` | |
| `setBudget({ maxTokens?, maxItems? })` | `void` | prunes immediately without a summarizer |
| `setTokenizer(estimatorOrFamily)` | `void` | recounts items |
| `stats()` | `GuardStats` | counts and pending evictions |

### Helpers

- `createHeuristicEstimator`, `estimateItemTokens`, `calibrate`,
  `MODEL_PROFILES`, `MODEL_FAMILIES`, `looksLikeCode`
- `createRecencyRoleStrategy`, `createImportanceStrategy`,
  `createSemanticStrategy`, `createCompositeStrategy`,
  `createBuiltInStrategies`, `StrategyRegistry`
- `hashedSimilarity`, `hashedVector`, `semanticTokens`, `cosineSimilarity`
- `parseTranscript`, `detectFormat`, `normalizeEntry`, `ingestEntries`
- `formatPromptText`, `toChatMessages`
- All types from `src/types.ts`

---

## Comparison with other approaches

| Approach | Strength | Weakness |
| --- | --- | --- |
| Sliding window (last N messages) | Simple, predictable | Loses the system prompt and early plan unless handled separately |
| Fixed truncation by characters | No dependencies | Ignores structure and relevance; code and prose differ |
| LangChain `ConversationSummaryBufferMemory` | Compact | Summary-only; no per-item scoring or pinning |
| Vector store retrieval | Good recall for large corpora | Extra service, latency, no hard budget accounting |
| **freebuff-context-guard** | Typed items, hard budget, explainable scores, pins, zero deps | Approximate token counts; semantic fallback is lexical, not semantic |

---

## Development

```bash
npm install
npm run typecheck
npm test          # builds, then runs 44 tests (vitest)
npm run build     # tsup: ESM + CJS + .d.ts
npm run calibrate # dev-only tokenizer comparison
npm publish --dry-run
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. Copyright (c) 2026 Alteric Turner. See [LICENSE](LICENSE).
