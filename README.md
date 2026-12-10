# freebuff-context-guard

A budget-bounded context and memory buffer for AI coding agents.

An LLM has a fixed context window. An agent keeps producing messages, file
excerpts, tool results and plan steps. At some point the context is too large
and something must go. This package does that job:

- holds typed context items (messages, file excerpts, tool results, plan steps,
  images),
- enforces a hard token budget, an item limit and optional per-kind
  sub-budgets,
- drops the least useful items first by priority, recency, relevance and TTL,
  with composable weights, or replaces them with a summary (with a timeout and
  a local fallback),
- never drops pinned items or, if you ask, system messages,
- merges duplicates and near duplicates,
- explains exactly what was kept, what was dropped and why (`explain()`,
  eviction events and history, `stats()`),
- estimates tokens without a model, or uses your exact tokenizer through a
  cached hook,
- snapshots and restores its state as versioned JSON,
- ships an `fcg` CLI with `inspect` and `doctor` commands.

Zero runtime dependencies. ESM and CJS. TypeScript types included. Node.js 20+
and Deno. MIT licensed, Copyright (c) 2026 Alteric Turner.

---

## Quick start

```bash
npm install freebuff-context-guard
```

```ts
import { ContextGuard, toOpenAIMessages } from "freebuff-context-guard";

const guard = new ContextGuard({
  maxTokens: 6000,
  maxItems: 60,
  strategy: "composite",
  model: "gpt",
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

const messages = toOpenAIMessages(guard.export());
const report = guard.exportWithReport();

console.log(messages.length, report.tokens.used, report.dropped.length);
```

`export()` is a non-destructive view. Use `compact()` or `compactAsync()` when
you want the over-budget items removed from the buffer.

**Two-minute tour:** add items → call `export()` or a provider adapter → inspect
`exportWithReport()` when something is missing. Pin the system prompt, the task
and the files that matter with `pinned: true` or `pin()`.

---

## Install

### npm (Node.js 20+)

```bash
npm install freebuff-context-guard
```

```ts
import { ContextGuard } from "freebuff-context-guard";        // ESM
```

```js
const { ContextGuard } = require("freebuff-context-guard");   // CommonJS
```

Types are bundled. The `exports` map selects `dist/index.js` for `import` and
`dist/index.cjs` for `require`.

### Deno

```bash
deno add npm:freebuff-context-guard
```

```ts
import { ContextGuard } from "npm:freebuff-context-guard";
```

The library modules use no Node built-ins. Only the CLI imports `node:fs`
and `node:process`. The config parser is pure and runs anywhere.

```bash
deno run -A npm:freebuff-context-guard/cli --help
```

---

## CLI

The package installs an `fcg` binary.

```bash
# Trim a JSONL agent trace to 4000 tokens and print prompt text
fcg trace.jsonl --tokens 4000

# Read a JSON export from stdin and print the full report
cat trace.json | fcg --strategy composite --json --pretty

# Pin the file under test, give the pins a priority, explain the accounting
fcg trace.jsonl --tokens 2000 --pin src/auth.ts --pin-priority 5 --explain

# Merge duplicates and keep tool output under 1500 tokens
fcg trace.jsonl --dedupe --kind-budget tool-result=1500

# Show what a trim would keep and drop, and why, without trimming
fcg inspect --tokens 2000 trace.jsonl

# Check Node.js, the config file and the token estimator
fcg doctor
```

### Commands

| Command | What it does |
| --- | --- |
| `fcg [trim] [options] [file]` | Trim a transcript to the budget. The default. Prints prompt text, or the full report with `--json`. |
| `fcg inspect [options] [file]` | One line per item: keep or drop, the reason, tokens, priority and score, then the stats. Nothing is trimmed. `--json` prints `{ stats, plan, explain }`. |
| `fcg doctor [--json]` | Checks the Node.js version, finds and validates the config file, self-tests the estimator, and checks `--strategy` if given. Exits `1` when a check fails. |
| `fcg help [command]` | Help for one command. `fcg <command> --help` works too. |

A file literally named `inspect`, `doctor`, `trim` or `help` needs `./`,
`--input` or `--`. Run `fcg --help` for the full flag list.

### Flags

| Flag | Meaning | Default |
| --- | --- | --- |
| `-i, --input <file>` | Read the transcript from a file. `-` means stdin. | stdin |
| `-f, --format <fmt>` | `json`, `jsonl`, `auto` or `device` | `auto` |
| `-s, --strategy <name>` | `recency-role`, `importance`, `semantic`, `composite`, or a name from `--load` state | `recency-role` |
| `--tokens <n>` | Hard token budget | `4000` |
| `--max-items <n>` | Maximum exported items | unlimited |
| `--max-item-tokens <n>` | Cut one file excerpt or tool result to n content tokens | none |
| `--offload <n>` | Keep the last n dropped items for recall | `0` |
| `--replace-files` | Keep only the newest excerpt per file path | off |
| `--dedupe` | Merge exact and near-duplicate items | off |
| `--kind-budget <kind=n>` | Token sub-budget for one kind, for example `tool-result=1500`. Repeatable. | none |
| `--protect-system` | Never evict system messages | off |
| `--strict` | Exit `3` when pinned or protected items exceed the budget | off |
| `--pin <path>` | Pin file items that match a path. Repeatable. | none |
| `--pin-symbol <name>` | Pin items that contain a symbol. Repeatable. | none |
| `--term <word>` | Pin items that contain a term. Repeatable. | none |
| `--pin-priority <n>` | Priority to set on matched pins | `0` |
| `--goal <text>` | Goal string for semantic scoring | none |
| `--model <family>` | `gpt`, `claude`, `deepseek`, `llama`, `gemini`, `mistral`, `qwen`, `generic` | `generic` |
| `-o, --out <fmt>` | `text` or `json` | `text` |
| `--json` | Same as `--out json`. Errors are printed as `{"error":{"code","message"}}` on stderr. | off |
| `--pretty` | Indent JSON output | off |
| `--explain` | Print token accounting to stderr | off |
| `--save <file>` | Save state JSON after export | none |
| `--load <file>` | Load state JSON before ingesting | none |
| `-c, --config <file>` | Use this config file | discovered |
| `--no-config` | Do not search for a config file | off |
| `-h, --help` | Print help | |
| `-v, --version` | Print the version | |

`--` ends flag parsing. After it, every argument is treated as the input file.
Every flag that takes a value also accepts `--flag=value`. Input is read from
stdin when no file is given and stdin is not a terminal; `-` forces stdin.
Config keys mirror the flags: `dedupe`, `protectSystem`, `kindBudgets`
(`{ "tool-result": 1500 }`) and `strict` are accepted next to the 0.4 keys.

### Config file

`fcg` searches the working directory and its parents for `.fcgrc`,
`.fcgrc.json` or `fcg.config.json`. JSON comments (`//` and `/* */`) are
allowed. Flags override config values.

```jsonc
{
  // .fcgrc
  "tokens": 4000,
  "maxItems": 40,
  "maxItemTokens": 800,
  "offload": 50,
  "replaceFiles": false,
  "strategy": "composite",
  "model": "gpt",
  "goal": "fix the auth test",
  "format": "auto",
  "out": "text",
  "pretty": false,
  "explain": true,
  "pin": ["src/auth.ts", "test/auth.test.ts"],
  "pinSymbols": ["parseToken"],
  "terms": ["401"],
  "pinPriority": 3
}
```

Accepted aliases: `maxTokens` / `max-tokens` / `budget` for `tokens`;
`max-items` for `maxItems`; `max-item-tokens` for `maxItemTokens`;
`replace-files` for `replaceFiles`; `pins` / `paths` for `pin`; `pin-symbols` /
`symbols` for `pinSymbols`; `pin-priority` for `pinPriority`; `output` for
`out`. Unknown keys are an error, so a typo cannot silently change a budget.

### Input shapes

The CLI accepts:

- a JSON array of entries;
- a JSON object with `items`, `messages`, `events` or `trace`;
- JSONL: one entry per line, blank lines and `//` or `#` comments skipped;
- an OpenAI or Anthropic transcript: `role`/`content`, `tool_calls`,
  `tool_use`, `tool_result`, `thinking` and `image` blocks are flattened;
- normalized items: `{ "kind": "file", "path": "...", "content": "..." }`,
  `{ "kind": "tool-result", "tool": "...", "content": "..." }`,
  `{ "kind": "plan-step", "step": 1, "content": "..." }`,
  `{ "kind": "message", "role": "user", "content": "..." }`;
- agent events: `{ "type": "tool_result", "tool": "shell", "content": "..." }`.

`meta`, `start`, `end`, `done` and `usage` lines are skipped. Entries with empty
content produce a warning on stderr.

The `--json` output is the full `ExportReport` plus `"format": "json"`:

```json
{
  "format": "json",
  "items": [{ "id": "cg_1", "kind": "message", "role": "system", "content": "You are a coding agent.", "tokens": 12, "pinned": true, "priority": 0 }],
  "dropped": [
    {
      "id": "cg_7",
      "kind": "message",
      "label": "assistant",
      "tokens": 240,
      "score": 0.21,
      "parts": { "recencyRole": 0.45, "importance": 0, "semantic": 0.1 },
      "reason": "token-budget",
      "origin": "export"
    }
  ],
  "tokens": { "budget": 4000, "used": 3810, "pinned": 120, "dropped": 240, "overflow": 0, "estimator": "heuristic:gpt" },
  "itemCount": { "limit": 40, "included": 18, "dropped": 1 },
  "strategy": "composite",
  "model": "gpt",
  "goal": "fix the auth test",
  "droppedByReason": { "token-budget": 1, "item-limit": 0, "kind-budget": 0, "expired": 0, "duplicate": 0, "manual": 0, "replaced-by-summary": 0 },
  "warnings": []
}
```

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | success |
| `1` | runtime error: unreadable file, bad state file, failed `doctor` check |
| `2` | usage error, invalid config, invalid transcript, unknown strategy or invalid budget |
| `3` | `--strict` and pinned or protected items exceed the budget |

---

## How it works

### Items

Every item has `id`, `kind`, `tokens`, `seq`, `pinned`, `priority` and `meta`.
Kinds:

| Kind | Extra fields |
| --- | --- |
| `message` | `role` (`system`, `user`, `assistant`, `tool`), `content`, `name?` |
| `file` | `path`, `content`, `startLine?`, `endLine?`, `symbol?` |
| `tool-result` | `tool`, `content`, `isError?` |
| `plan-step` | `content`, `step`, `status?` (`pending`, `active`, `done`) |
| `image` | `url`, `content` (caption), `mediaType?`, `detail?` (`low`, `high`, `auto`) |

Add with `addMessage`, `addFileChunk`, `addToolResult`, `addPlanStep`, `addImage`,
or the discriminated union `add({ kind: "file", ... })`. Every add method returns
the created item and rejects malformed data with a typed error.

### Budget rules

1. Pinned items (and system messages with `protectSystem`) are always
   exported, in insertion order.
2. Expired items (`ttlMs` / `expiresAt`) go first, reason `expired`.
3. Each kind above its `kindBudgets` entry drops its own worst items, reason
   `kind-budget`.
4. An item larger than the room left beside the protected items can never
   fit. It goes on its own, so one huge tool output cannot flush the whole
   buffer. Its record says how many tokens it needed.
5. The remaining items are ranked worst-first: lower `priority`, then lower
   strategy score, then older `seq`, then `id`. The order is deterministic.
   Items are removed from the worst end until the token budget and the item
   limit are both met.
6. Backfill: items dropped in step 5 come back, best first, when they fit in
   the room a larger drop left.
7. If protected items alone exceed the budget, they stay and the report shows
   `tokens.overflow`.

`planTrim()` is the same planner as a pure function, for tests and custom
buffers.

The guard never throws while evicting. Every drop is a record.

### Priority

Priority is a simple integer band that outranks the scoring strategy. Use it
for "this must survive longer" without pinning:

```ts
guard.addMessage({ role: "user", content: "The failing test", priority: 5 });
guard.addFileChunk({ path: "src/auth.ts", content: "...", priority: 3 });
guard.setPriority(item.id, 2);
guard.pin(item.id, { priority: 10 });
guard.pinMatching({ path: "src/auth.ts" }, { priority: 4 });
```

### Large items, repeated reads and recall

Three options cut the tokens that agents waste most:

- `maxItemTokens` cuts one file excerpt or tool result to a content token limit.
  The head and the tail stay, the middle becomes `… [truncated] …`, and the item
  gets `meta.truncated` and `meta.originalTokens`.
- `replaceFileChunk()` removes older excerpts of the same path before it adds
  the new one, so a re-read does not keep many copies of the file.
- `offload` keeps the last N dropped items. `recall(id)` puts one back with a
  new sequence number, and `clearOffload()` forgets them.

```ts
const guard = new ContextGuard({ maxTokens: 6000, maxItemTokens: 800, offload: 50 });

guard.addToolResult({ tool: "shell", content: hugeOutput });   // cut to 800 content tokens
guard.replaceFileChunk({ path: "src/auth.ts", content: currentText });

const dropped = guard.droppedItems();
if (dropped[0]) guard.recall(dropped[0].id);
```

The truncation is applied when the item is added. The full text is not kept.
Offloaded items are not saved in state.

### Images and device streams

An `image` item stores a link, a caption and a detail hint, not the pixels. The
token cost is fixed per detail level, so a screenshot can be budgeted, pinned
and dropped like any other item. `IMAGE_TOKEN_COST` holds the numbers: 85 for
`low`, 340 for `auto` and 765 for `high`.

```ts
guard.addImage({ url: "https://example.com/login.png", content: "login screen", detail: "high" });
guard.add({ kind: "image", url: "shot.png", pinned: true });
```

A device stream is a list of short text events from anything that can send
text: a phone, a watch, an accessibility keyboard, or a brain-computer
interface such as Neuralink. Neuralink publishes no public API, so this adapter
takes plain JSON instead of a vendor call.

```ts
import { deviceEventsToInputs, parseDeviceStream } from "freebuff-context-guard";

const { entries, warnings } = deviceEventsToInputs([
  { text: "open the failing test", intent: "command", source: "n1" },
  { text: "signal lost", intent: "error", source: "n1" },
]);
for (const entry of entries) guard.add(entry);

// Or parse JSON or JSONL text first.
const stream = parseDeviceStream('{"text":"note","intent":"note"}');
```

`command` and `note` become user messages. `error` becomes a tool result with
`isError: true`. Each item carries `meta.deviceEvent`, `meta.intent` and, when
known, `meta.device` and `meta.at`. The CLI reads the same text with
`--format device`.

### Deferred trimming and streaming

By default, `add()` trims immediately. Set `deferTrim: true` to ingest first and
trim later. A caller can then pin items after ingestion. `export*()` still
returns a trimmed view; only `compact*()` removes items from the buffer.

```ts
const guard = new ContextGuard({ maxTokens: 4000, deferTrim: true });
for (const entry of transcript) guard.add(entry);
guard.pinMatching({ path: "src/auth.ts" });
const report = guard.exportWithReport();   // buffer unchanged

// Stream tokens into one assistant message.
const reply = guard.addMessage({ role: "assistant", content: "" });
guard.appendText(reply.id, "First ");
guard.appendText(reply.id, "second ");
```

The CLI uses `deferTrim`, so `--pin` never loses its match to add-time pruning.

### Budget plan and report

```ts
const plan = guard.explainBudget();
// plan.items: [{ id, kind, label, tokens, score, parts, priority, pinned, decision, reason }]
// plan.keep / plan.drop: ids
// plan.tokens / plan.itemCount: accounting
```

`exportWithReport(options?)` returns the report but leaves the buffer alone.
Drops are accumulated until you read them. Pass `{ consumeEvictions: true }` to
clear the log after the report:

```ts
const report = guard.exportWithReport({ consumeEvictions: true });
```

`ExportReport` also gives `droppedByReason`, so a UI can say "4 items left the
token budget, 1 was removed by hand".

---

## Agent-framework features

### TTL

```ts
const guard = new ContextGuard({ maxTokens: 4000, clock: () => Date.now() });
guard.addToolResult({ tool: "ci-status", content: "3 jobs running", ttlMs: 60_000 });
guard.addMessage({ role: "user", content: "deadline today", expiresAt: Date.parse("2026-12-31") });
```

An item past its expiry is dropped on the next trim (`export()`, `compact()`,
add-time pruning) with reason `expired`. Pinned and protected items never
expire. `clock` is injectable for tests; it defaults to `Date.now`. The `ttl`
strategy scores freshness, so expiring items can also rank lower before they
expire.

### Duplicates

```ts
const guard = new ContextGuard({ maxTokens: 4000, dedupe: true });
// or: dedupe: { threshold: 0.85, nearDuplicates: true, minLength: 40 }
guard.dedupe(); // merge duplicates already in the buffer, on demand
```

Two items are compared only when they share an identity: messages by role and
name, files by path, tool results by tool name and error flag, plan steps by
number, images by URL. Exact duplicates (ignoring whitespace) and near
duplicates (word 3-gram Jaccard ≥ `threshold`, default `0.9`) are merged. The
newest copy stays, inherits the pin and the highest priority, and counts the
merges in `meta.duplicates`. The older copy is recorded with reason
`duplicate`.

### Per-kind sub-budgets

```ts
new ContextGuard({ maxTokens: 8000, kindBudgets: { "tool-result": 2000, image: 1500 } });
```

A kind over its sub-budget drops its own worst items first. Other kinds are
not touched. Protected items count towards their kind but are never dropped.

### Protected system messages

`protectSystem: true` treats every system message like a pinned item.
`guard.isProtected(id)` tells you whether an item can be evicted.

### Events and history

```ts
const off = guard.on("evict", (record) => log.info(record.label, record.reason, record.detail));
guard.on("add", (item) => metrics.count(item.kind));
guard.on("summarize", (summary) => log.info(`summary replaced ${summary.replaced} items`));
guard.on("warning", (message) => log.warn(message));
off(); // unsubscribe
guard.evictionHistory(); // last `historyLimit` (default 200) evictions
```

Every eviction record has `at` (wall-clock ms) and, when useful, `detail`. A
listener that throws never breaks eviction; the error becomes a report
warning. The history survives `consumeEvictions` and `clearEvictionLog()`.

### `explain()`

```ts
for (const entry of guard.explain()) console.log(entry.message);
// "src/huge.ts [t1] was dropped during add: it ranked lowest while the buffer
//  was over the token budget (needs 1410 tokens; only 112 fit beside protected
//  items), score 0.900, 1410 tokens."
// "system [s1] is kept: it is pinned and is never evicted."
guard.explain("t1"); // one item
```

Entries are `dropped` (from the history), `kept` or `would-drop` (a dry run of
the current budget). `explainBudget()` is the structured plan behind it.

### Stats

`guard.stats()` returns `items`, `tokens`, `budget`, `remaining`,
`utilization`, `overBudget`, `pinned`, `protected`, `protectedTokens`,
`byKind` (items and tokens per kind), lifetime `evictions` per reason,
`summaries`, `offloaded`, `expiring`, `estimator` and `strategy`.

### Snapshots

```ts
const before = guard.snapshot();   // deep copy of the versioned state
// ... risky step ...
guard.restore(before);             // in place: hooks, tokenizer and callbacks stay
const json = guard.serialize();    // persist across processes
const again = ContextGuard.fromJSON(json, { tokenizer, summarizer });
```

TTLs, priorities, `protectSystem`, `dedupe` and `kindBudgets` are saved.
Callbacks, hooks, the offload list and the eviction history are not.

### Concurrency

The core is synchronous. The async calls (`compactAsync()`,
`exportWithReportAsync()`) run one at a time per guard, so two overlapping
compactions cannot summarize or subtract the same items twice. Items added or
removed while a summarizer runs are respected: only items still held are
dropped.

---

## Strategies

Select by name at runtime, or pass an instance:

```ts
guard.setStrategy("importance");
guard.strategies.register(myStrategy);   // custom name
guard.setStrategy("my-strategy");
```

| Strategy | What it optimizes for |
| --- | --- |
| `recency-role` | Recent turns and important roles. The default. |
| `importance` | Caller-supplied paths, symbols and terms. |
| `semantic` | Similarity to the current `goal` string. |
| `composite` | Weighted mean of recency-role, importance, semantic, and optionally priority and TTL. |
| `priority` | `priority` mapped to `[0, 1]` (`0.5` at priority 0). Meant for blending. |
| `ttl` | Fraction of the item's lifetime left; `1` without an expiry. Meant for blending. |

### `recency-role`

`score = 0.6 * 2^(-age/halfLife) + 0.4 * roleWeight`

Role weights: system `1`, user `0.8`, file `0.75`, image `0.7`, plan step
`0.65`, tool result `0.5`, assistant `0.4`. Configure with
`strategyOptions: { halfLife, recencyWeight, roleWeight, weights }`.

### `importance`

| Match | Score |
| --- | --- |
| exact path (`src/auth.ts`) | `1.0` |
| path suffix (`packages/app/src/auth.ts`) | `0.9` |
| file name (`auth.ts`) | `0.75` |
| symbol (`parseToken`) | `0.7` |
| term (`401`) | `0.3` |

Matching is case-insensitive and word-boundary aware. A capped bonus is added
when more than one kind of match hits.

### `semantic`

Two paths:

- **Approximate, default:** hashed bag-of-words cosine similarity. Lowercased
  words, camelCase and `_` splitting, stop words removed, signed FNV-1a hashing
  into a 512-dimension vector. It catches shared vocabulary, **not meaning**.
  Synonyms and paraphrases score low.
- **Embedding provider, optional:** pass `embedder` with an async `embed(texts)`
  method. `exportAsync()`, `exportWithReportAsync()` and `compactAsync()` embed
  the goal and the items, then cache cosine scores per goal.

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

A failed preparation is reported as a warning, then the hashed fallback scores
are used.

### `composite`

Weighted mean. Defaults: `recencyRole 0.45`, `importance 0.30`,
`semantic 0.25`, `priority 0`, `ttl 0`. Weights are normalized, so they need
not sum to 1. Give `priority` or `ttl` a weight to blend them in:

```ts
new ContextGuard({ maxTokens: 4000, strategy: "composite", weights: { semantic: 0.4, ttl: 0.2 } });
```

### Compose your own

```ts
import { createWeightedStrategy, createRecencyRoleStrategy, createSemanticStrategy, createTtlStrategy } from "freebuff-context-guard";

const freshAndRelevant = createWeightedStrategy({
  name: "fresh-and-relevant",
  parts: [
    { strategy: createRecencyRoleStrategy(), weight: 2 },
    { strategy: createSemanticStrategy(), weight: 1 },
    { strategy: createTtlStrategy(), weight: 1 },
  ],
});
new ContextGuard({ maxTokens: 4000, strategies: [freshAndRelevant], strategy: "fresh-and-relevant" });
```

A part that throws scores `0` instead of failing the whole score.

### Custom strategy

```ts
const myStrategy = {
  name: "errors-first",
  score(item, ctx) {
    const text = item.content ?? "";
    return /error|failed|exception/i.test(text) ? 1 : 0.2;
  },
  explain(item, ctx) {
    const total = this.score(item, ctx);
    return { total, parts: { errorSignal: total } };
  },
};

const guard = new ContextGuard({
  maxTokens: 4000,
  strategies: [myStrategy],
  strategy: "errors-first",
});
```

Strategies run synchronously. Optional async setup goes in `prepare()`.

---

## Summarize instead of dropping

A summarizer is the only async part of the core. With a summarizer configured,
`add()` does not prune by itself. Trimming waits for `compactAsync()` or
`exportWithReportAsync()`, so the dropped items can be summarized.

```ts
const guard = new ContextGuard({
  maxTokens: 3000,
  summarizer: async ({ items, tokens, budget, goal }) => {
    const text = items.map((item) => item.content).join("\n");
    return await myModel(`Summarize in 120 words. Budget: ${budget} tokens.\n${text}`);
  },
});

const report = await guard.exportWithReportAsync({ consumeEvictions: true });
// report.summary = { id, tokens, replaced, replacedTokens }
```

The summary is stored as a pinned system message with `meta.summary = true`.
A summarizer may be async or sync.

**Fallback, timeout and the shrink rule.**

```ts
import { createExtractiveSummarizer } from "freebuff-context-guard";

new ContextGuard({
  maxTokens: 3000,
  summarizer: callMyModel,
  summarizerTimeoutMs: 10_000,
  fallbackSummarizer: createExtractiveSummarizer(), // deterministic, no model
});
```

The guard asks the summarizer, then the fallback. A result is rejected when
the call throws, times out, returns empty text, or returns a summary that is
not smaller than the items it replaces; a summary that grows the buffer would
otherwise push more items out. When nothing usable comes back, the items are
dropped and the report says why. Expired and duplicate items are never sent to
a summarizer. The guard never throws on an eviction path.

---

## Provider adapters

Pure format converters. No network calls.

```ts
import {
  toOpenAIMessages,
  toAnthropicPayload,
  fromOpenAIMessages,
  fromAnthropicMessages,
} from "freebuff-context-guard";

const openaiMessages = toOpenAIMessages(guard.export());
// [{ role: "system" | "user" | "assistant", content }]

const anthropic = toAnthropicPayload(guard.export());
// { system: "...", messages: [{ role: "user" | "assistant", content }] }
// System messages are lifted out. Consecutive same-role turns are merged.

const openaiEntries = fromOpenAIMessages(request.messages);
const anthropicEntries = fromAnthropicMessages(request); // { system, messages }
for (const entry of anthropicEntries) guard.add(entry);
```

`toChatMessages()` returns the minimal `{ role, content, name? }` shape. Tool
messages and non-message items become `user` blocks with a header, because chat
APIs only accept system/user/assistant turns.

### Gemini, Mistral and vision

```ts
import {
  toGeminiPayload,
  fromGeminiContents,
  toMistralMessages,
  fromMistralMessages,
  toOpenAIVisionMessages,
} from "freebuff-context-guard";

const gemini = toGeminiPayload(guard.export());
// { systemInstruction: { parts }, contents: [{ role: "user" | "model", parts }] }
// An image item becomes a fileData part, with the caption as a text part.

const back = fromGeminiContents(gemini);             // AddItemInput[]
const mistral = toMistralMessages(guard.export());   // OpenAI-style roles
const fromMistral = fromMistralMessages(mistral);

const vision = toOpenAIVisionMessages(guard.export());
// Text stays a string. An image becomes an image_url part.
```

`toOpenAIMessages()` and `toMistralMessages()` keep the plain text shape, so an
image is rendered as `[image <url>]`. Use `toOpenAIVisionMessages()` or the
Gemini adapter when the model accepts real image parts.

---

## Integration examples

### Generic agent loop

```ts
import { ContextGuard, toOpenAIMessages } from "freebuff-context-guard";

const guard = new ContextGuard({
  maxTokens: 8000,
  strategy: "composite",
  model: "gpt",
  goal: "fix the failing test",
  importance: { paths: ["src/auth.ts"], symbols: ["parseToken"] },
});
guard.addMessage({ role: "system", content: SYSTEM_PROMPT, pinned: true });

for (const turn of turns) {
  guard.addMessage({ role: turn.role, content: turn.text });

  for (const call of turn.toolCalls) {
    const output = await runTool(call);
    guard.addToolResult({ tool: call.name, content: output.text, isError: output.failed });
  }

  const reply = await llm.chat(toOpenAIMessages(guard.export()));
  guard.addMessage({ role: "assistant", content: reply.text });
}
```

### FreeBuff-style agent

```ts
import { ContextGuard, fromAnthropicMessages, toAnthropicPayload } from "freebuff-context-guard";

// Restore a saved working context, or start a new one.
const guard = savedState
  ? ContextGuard.fromJSON(savedState, { deferTrim: true })
  : new ContextGuard({ maxTokens: 12000, maxItems: 80, strategy: "composite", goal: task });

guard.addMessage({ role: "system", content: "You are a coding agent.", pinned: true });
guard.addPlanStep({ content: "Read the failing test", status: "active", pinned: true });

// Import the trace and pin the files the task names.
for (const entry of fromAnthropicMessages(trace)) guard.add(entry);
guard.pinMatching({ path: "src/auth.ts" });

const report = guard.exportWithReport();
await saveState(guard.serialize());

const payload = toAnthropicPayload(report.items);
const reply = await anthropic.messages.create({
  ...payload,
  model: "claude-sonnet-4-5",
  max_tokens: 2048,
});
```

---

## Token estimation

The default estimator needs no model and no dependency. Its `lexical`
algorithm splits text into runs and charges each run roughly what a byte-pair
tokenizer would:

| Run | Cost |
| --- | --- |
| word, per camelCase part | `ceil(letters / 9)`; accented Latin letters weigh 3 |
| digits | `ceil(digits / 2)` |
| punctuation | `ceil(chars / 4)` |
| whitespace | `1` if it holds a line break, plus `ceil((spaces - 1) / 8)`; single spaces are free |
| Cyrillic, Greek, Arabic, Hebrew, Indic, Thai | `ceil(letters / 2)` |
| CJK ideograph, kana, Hangul | `1` per character |
| emoji and other astral symbols | `2` per code point (ZWJ and modifiers `1`) |

The total is multiplied by a per-family scale (`gpt 1.0`, `deepseek`,
`llama`, `gemini`, `qwen 1.1`, `mistral 1.15`, `claude` and `generic 1.2`)
and rounded up. Every run cost grows with its length and is sub-additive, so
**inserting any character never lowers the count**; `truncateContent()`
depends on that. The 0.4 `char-ratio` algorithm is not monotonic under
insertion.

Measured with `npm run calibrate` against `gpt-tokenizer` on 30 samples
(project source, README, JSON, logs, hashes, CJK, Cyrillic, accents, emoji):

| Estimator | vs o200k: mean error | worst under-count | samples under-counted |
| --- | --- | --- | --- |
| `lexical:gpt` (0.5 default for `gpt`) | +13.6% | −16.7% | 2 of 30 |
| `lexical:generic` (0.5 default) | +36.8% | 0% | 0 of 30 |
| `char-ratio:gpt` (0.4 default) | +6.2% | −70.0% | 12 of 30 |

The 0.4 average looked close only because large over-counts (Cyrillic ×2.7,
prose) cancelled large under-counts (JSON ½, indented code ⅓, hashes ¼). An
under-count is the dangerous direction: the request overflows the model
window. The lexical estimate is still a heuristic; random base64 and very long
runs of indentation can be under-counted.

The old algorithm stays available: `createHeuristicEstimator({ algorithm:
"char-ratio" })`, or pass `proseCharsPerToken` / `codeCharsPerToken`, which
selects it automatically. `heuristicCount()` and `lexicalCount()` are exported.

### Exact tokenizers

```ts
import { encode } from "gpt-tokenizer";
import { createTokenizerEstimator } from "freebuff-context-guard";

const tokenizer = createTokenizerEstimator({
  name: "o200k",
  encode,              // or count: (text) => number
  cacheSize: 1024,     // LRU; 0 disables
  fallback: createHeuristicEstimator({ model: "gpt" }),
  onError: (error) => log.warn(error),
});
const guard = new ContextGuard({ maxTokens: 6000, tokenizer });
```

The wrapper caches counts, so recounts after `setTokenizer()` or a restore are
cheap, and it never throws: a failing tokenizer or a non-numeric result falls
back to the heuristic and is counted in `tokenizer.stats().fallbacks`. Any
object with `name` and `count(text)` also works as `tokenizer`.

A small fixed overhead is added per item kind for structural fields (role,
path, tool name). An image costs a fixed price by detail level instead:
`low` 85, `auto` 340, `high` 765 tokens, plus the caption and the link.
Token counts are recomputed on restore with the active estimator. They are not
trusted from the saved file.

---

## API overview

| Module | Main exports |
| --- | --- |
| `ContextGuard` | `add`, `addMessage`, `addFileChunk`, `replaceFileChunk`, `addToolResult`, `addImage`, `addPlanStep`, `appendText`, `export`, `exportWithReport`, `exportAsync`, `exportWithReportAsync`, `compact`, `compactAsync`, `explainBudget`, `explain`, `pin`, `unpin`, `pinMatching`, `isProtected`, `setPriority`, `setStrategy`, `setGoal`, `setImportance`, `setBudget`, `setTokenizer`, `stats`, `dedupe`, `on`, `off`, `evictionHistory`, `droppedItems`, `recall`, `clearOffload`, `snapshot`, `restore`, `serialize`, `toJSON`, `ContextGuard.fromJSON`, `ContextGuard.fromState` |
| `trim` | `planTrim`, `compareWorstFirst` |
| `explain` | `describeReason`, `buildExplanations` |
| `summarize` | `createExtractiveSummarizer`, `callSummarizer`, `SummarizerTimeoutError` |
| `dedupe` | `identityKey`, `textSimilarity`, `shingles`, `jaccard`, `normalizeForDedupe` |
| `format` | `formatPromptText`, `toChatMessages`, `toOpenAIMessages`, `toOpenAIVisionMessages`, `toAnthropicPayload`, `toGeminiPayload`, `toMistralMessages`, `fromOpenAIMessages`, `fromAnthropicMessages`, `fromGeminiContents`, `fromMistralMessages` |
| `device` | `deviceEventsToInputs`, `parseDeviceStream` |
| `ingest` | `parseTranscript`, `parseTranscriptDetailed`, `normalizeEntry`, `detectFormat`, `ingestEntries` |
| `config` | `parseConfig`, `stripJsonComments`, `CONFIG_FILE_NAMES` |
| `tokens` | `createHeuristicEstimator`, `createTokenizerEstimator`, `lexicalCount`, `heuristicCount`, `LEXICAL_TUNING`, `estimateItemTokens`, `truncateContent`, `TRUNCATION_MARKER`, `IMAGE_TOKEN_COST`, `calibrate`, `MODEL_PROFILES`, `MODEL_FAMILIES` |
| `scoring` | `createRecencyRoleStrategy`, `createImportanceStrategy`, `createSemanticStrategy`, `createCompositeStrategy`, `createPriorityStrategy`, `createTtlStrategy`, `createWeightedStrategy`, `StrategyRegistry` |
| `cli` (`freebuff-context-guard/cli`) | `run`, `parseArgs`, `helpText`, `exitCodeFor`, `EXIT_CODES`, `CLI_COMMANDS`, `CLI_VERSION` |
| `serialization` | `deserialize`, `STATE_VERSION`, `migrateState`, `parseState` |
| `errors` | `ContextGuardError` and typed subclasses |

Every exported symbol has TSDoc. Errors have a stable `code`
(`ERR_INVALID_BUDGET`, `ERR_UNKNOWN_STRATEGY`, `ERR_STATE_PARSE`,
`ERR_CLI_CONFIG`, and so on), so callers can branch on the type or the code.

### State

`serialize(pretty?)` writes a versioned JSON object with items, pins,
priorities, budget, strategy, goal, importance and pending evictions. Unknown
future fields are kept under `extensions`. Version `0` flat `{ messages: [...] }`
state is migrated automatically. Function options (summarizer, embedder, custom
id factory) are not persisted; pass them to `fromJSON` again if you still need
them. Image items are saved with their link, caption and detail hint.

---

## Compatibility

0.5.0 keeps every 0.4.0 call working, and 0.4.0 state files load without
changes. What can change for you:

- **Token counts changed.** The default estimator is now `lexical`. Code,
  JSON and logs count higher than before (closer to real tokenizers), plain
  prose and non-Latin scripts may count lower. A buffer that fit before may
  drop more code. Pass `algorithm: "char-ratio"` to keep the 0.4 numbers.
- **Type unions grew.** `EvictionReason` gained `kind-budget`, `expired` and
  `duplicate`, so `droppedByReason` and `stats().evictions` have seven keys. A
  `switch` over every reason, or an exact `toEqual` on `droppedByReason`,
  needs updating. `CompositeWeights` gained optional `priority` and `ttl`.
  `Summarizer` may now return synchronously.
- **Eviction is smarter.** An item that can never fit is dropped alone instead
  of flushing the buffer first, and smaller items are backfilled into the room
  a large drop leaves. Some reports list fewer drops than 0.4 did.
- **Summaries must shrink.** A summary that is not smaller than what it
  replaces is rejected; the items are dropped instead.
- **Warnings are kept until the next report.** Warnings raised while adding
  items (a failing strategy, a throwing hook) used to be lost.
- **CLI exit codes.** An unknown strategy or an invalid budget now exits `2`
  (usage) instead of `1`. New code `3` only with `--strict`.
- **The CLI no longer runs when imported** by a script whose name ends in
  `cli.js`; only `fcg`, `node dist/cli.js` and the npm shims run it.
- No runtime dependency was added.

0.4.0 is additive over 0.3.0:

- New item kind `image`, with `addImage()` and `IMAGE_TOKEN_COST`.
- New model profiles: `gemini`, `mistral` and `qwen`.
- New adapters: `toGeminiPayload`, `fromGeminiContents`, `toMistralMessages`,
  `fromMistralMessages` and `toOpenAIVisionMessages`.
- New `device` module for device streams, and `--format device` in the CLI.
- New CLI flags `--max-item-tokens`, `--offload` and `--replace-files`, with the
  same keys in a config file.
- `ItemKind` gained `"image"`. Code that switches over every kind must add a
  case; nothing else changed shape.
- No runtime dependency was added.

0.3.0 is additive over 0.2.0:

- `maxItemTokens` and `offload` are optional and off by default.
- `replaceFileChunk()`, `droppedItems()`, `recall()` and `clearOffload()` are
  new methods. No existing method changed its signature.
- A summarized `compactAsync()` trims after it inserts the summary. This fixes
  an over-budget report; it is not an API change.
- `maxItemTokens` is saved in state. Offloaded items are not.
- No runtime dependency was added.

0.2.0 was additive over 0.1.0:

- `priority` is optional and defaults to `0`; eviction order without priorities
  is unchanged.
- `pin()`, `pinMatching()` and `exportWithReport()` gained optional parameters.
- `ExportReport` gained the required `droppedByReason` field. Code that builds a
  report by hand must add it.
- Old state files load without migration steps.
- No CLI flag was removed or renamed.
- No runtime dependency was added.

See [CHANGELOG.md](CHANGELOG.md) for the full list.

---

## Development

```bash
npm install            # supported install for a clone or a contribution
npm run lint           # eslint (flat config, typescript-eslint)
npm run typecheck      # tsc --noEmit, strict
npm test               # build, then vitest
npm run test:coverage  # vitest with v8 coverage into coverage/
npm run verify         # lint, typecheck, build, tests, check:dist
npm run check:dist     # entry files exist, ESM/CJS parity, CLI shebang and version
npm run calibrate      # compare estimators with gpt-tokenizer
npm run bench          # synthetic strategy comparison
npm run example        # run the agent loop example
```

`npm install` is the supported install for a clone or a contribution. No
lockfile is committed, so use `npm install`, not `npm ci`. CI
(`.github/workflows/ci.yml`) runs lint, typecheck, build, tests, `check:dist`
and `npm pack --dry-run` on Node 20, 22 and 24, plus a coverage run on Node 22
whose summary appears on the workflow page. The required `verify` check passes
only when all of them pass. A pull request branch must be up to date with
`main` before it can merge.

Runnable examples live in [`examples/`](examples/README.md) and are executed by
the test suite. Node.js 20 or newer. Keep the package free of runtime
dependencies.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the rules.

## License

MIT. Copyright (c) 2026 Alteric Turner. See [LICENSE](LICENSE).
