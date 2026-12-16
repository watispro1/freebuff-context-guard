# freebuff-context-guard

**[API docs](https://watispro1.github.io/freebuff-context-guard/)** · [npm](https://www.npmjs.com/package/freebuff-context-guard) · [Changelog](CHANGELOG.md)

Keep an AI agent's context inside the model's window.

An agent keeps producing messages, file excerpts, tool results and plan steps,
and the model's window is fixed. This package decides what stays: it enforces a
hard token budget, drops the least useful items first (or summarizes them), never
splits a tool call from its result, never drops what you pinned, and tells you
exactly what it dropped and why.

- **Two ways in:** `fitMessages()` trims your own OpenAI or Anthropic message
  array in one call; `ContextGuard` is a long-lived buffer with typed items,
  priorities, TTLs, dedupe, sections and sub-budgets.
- **Model presets:** `gpt-4o`, `claude-sonnet-4`, `gemini-2.5-pro` and 25 more
  set the window, reserve room for the response and pick the token profile.
- **Explainable:** `explain()`, eviction events and history, `stats()`, and a
  dry-run `fcg inspect`.
- **Cache-friendly:** `cachePrefix` protects a stable leading prefix so trims
  drop from the tail and keep provider prompt caches warm, and reports the
  estimated preservation.
- **No model needed** to count tokens (a monotonic lexical estimator), or plug in
  your exact tokenizer through a cached hook.
- Zero runtime dependencies. ESM and CJS with types. Node.js 20+ and Deno. MIT.

## Install

```bash
npm install freebuff-context-guard
```

Deno: `import { ContextGuard } from "npm:freebuff-context-guard";`

## Quick start

```ts
import { ContextGuard, toOpenAIMessages } from "freebuff-context-guard";

const guard = ContextGuard.forModel("gpt-4o", { goal: "Fix the failing auth test" });

guard.addMessage({ role: "system", content: "You are a coding agent.", pinned: true });
guard.addFileChunk({ path: "src/auth.ts", content: "export function parseToken() {}", symbol: "parseToken" });
guard.addMessage({ role: "user", content: "The login test fails with 401." });
guard.addToolResult({ tool: "shell", content: "1 failing test", isError: true });

const messages = toOpenAIMessages(guard.export()); // send these
const report = guard.exportWithReport();            // what was kept, dropped and why
console.log(report.tokens.used, report.dropped.length);
```

`export()` is a non-destructive view; `compact()` / `compactAsync()` remove the
over-budget items from the buffer. Pin anything that must survive with
`pinned: true` or `pin(id)`.

## Recipe: fit a message array

Already holding a provider message array? `fitMessages()` returns your own
objects, untouched and in order, minus what does not fit.

```ts
import { fitMessages } from "freebuff-context-guard";

const history = [
  { role: "system", content: "You are a coding agent." },
  { role: "user", content: "Run the tests." },
  { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "c1", content: "2 failing" },
  { role: "user", content: "Fix the first failure." },
];

const { messages, dropped, tokens, warnings } = fitMessages(history, {
  model: "gpt-4o",       // window and output reserve from the preset
  maxOutputTokens: 4000, // or set maxTokens / maxOutputTokens yourself
  keepFirstUser: true,   // keep the original task
});
```

- System messages and the last turn are always kept; `keepLast`, `pin` and
  `priority` hooks protect more.
- An assistant tool call and its results (OpenAI `tool_calls` + `tool`
  messages, Anthropic `tool_use` + `tool_result`) are one unit: kept or dropped
  together.
- Anthropic: the top-level `system` prompt is counted, and the result never
  starts with an assistant turn.
- `fitMessagesAsync(history, { summarizer })` replaces what it drops with one
  summary message that fits.

## CLI

The package installs `fcg`.

```bash
# Fit a message array (or a request body with "messages") to a model, JSON in and out
cat messages.json | fcg fit --model gpt-4o --max-output 4000 > fitted.json

# Trim a JSONL agent trace to 8k tokens and print the kept context
cat trace.jsonl | fcg --strategy composite --budget 8k

# Show what a trim would keep and drop, and why, without trimming
fcg inspect --budget 2000 trace.jsonl

fcg models                 # preset table
fcg bench                  # add/export/fit timings on this machine
fcg doctor                 # check Node.js, config and estimator
fcg completion zsh > ~/.zfunc/_fcg
```

| Command | Does |
| --- | --- |
| `fcg [trim]` | Trim a transcript (JSON, JSONL or a device stream) to a budget. |
| `fcg fit` | Trim an OpenAI/Anthropic message array; `--report`, `--keep-last`, `--keep-first-user`. |
| `fcg inspect` | Dry-run plan: keep/drop per item, reasons, by kind and by section. |
| `fcg models` | List model presets and budget shorthands. |
| `fcg bench` | Dependency-free timings. |
| `fcg completion <bash\|zsh\|fish>` | Print a completion script. |
| `fcg doctor` | Environment checks. |

Common flags: `--budget` / `--tokens` (`8000`, `128k`, `1m` or a preset name),
`--model <id|family>`, `--max-output <n>`, `--strategy <name>`, `--pin <path>`,
`--dedupe`, `--kind-budget kind=n`, `--protect-system`, `--json`, `--strict`.
Flags also read from `.fcgrc`, `.fcgrc.json` or `fcg.config.json`.
Exit codes: `0` ok, `1` runtime error, `2` usage or input error, `3` `--strict`
overflow. `fcg help <command>` has the full list; `examples/cli.md` has more.

## Model presets

`model` on `ContextGuard.forModel()`, `fitMessages()` and `--model` accepts a
preset id (longest-prefix match, so `gpt-4o-2024-08-06` resolves to `gpt-4o`):

| Family | Presets |
| --- | --- |
| OpenAI | `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`(`-mini`, `-nano`), `gpt-5`(`-mini`, `-nano`), `o3`, `o3-mini`, `o4-mini` |
| Anthropic | `claude-opus-4`, `claude-sonnet-4`, `claude-haiku-4`, `claude-3-7-sonnet`, `claude-3-5-sonnet`, `claude-3-5-haiku` |
| Google | `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.0-flash`, `gemini-1.5-pro` |
| Others | `deepseek-chat`, `deepseek-reasoner`, `llama-3.1`, `llama-3.3`, `mistral-large`, `codestral`, `qwen2.5-coder` |

A preset sets the context window, reserves its output limit (`maxOutputTokens`)
and picks the token family. The table is static; check `fcg models` or
`MODEL_PRESETS`, and pass `maxTokens` / `maxOutputTokens` to override.
`parseTokenCount("128k")` and `BUDGET_PRESETS` cover the shorthands.

The input budget is always `maxTokens - maxOutputTokens`. A reserve at or above
the window is rejected with `InvalidBudgetError`.

## Sections, streaming and stores

**Sections** group items under a name with their own sub-budget:

```ts
import { ContextGuard } from "freebuff-context-guard";

const guard = new ContextGuard({ maxTokens: 8000, sectionBudgets: { scratch: 1500 } });
guard.addMessage({ role: "assistant", content: "Trying approach A…", section: "scratch" });
guard.section("scratch");          // items in the section
guard.setSectionBudget("scratch", 500);
guard.clearSection("scratch");
```

Items over a section budget leave with the reason `section-budget`.
`stats().bySection` reports items and tokens per section.

**Streaming** grows one protected item chunk by chunk (strings, or UTF-8 bytes
decoded across chunk boundaries):

```ts
const stream = guard.stream({ kind: "message", role: "assistant", content: "" });
stream.append("Running ");
stream.append("the tests…");
stream.end(); // or stream.abort(), or await stream.consume(asyncIterable)
```

**Stores** persist a guard under a key. `MemoryStore` ships in the main entry,
`JsonFileStore` (atomic writes) in `freebuff-context-guard/node`; any object
with `load`/`save`/`delete`/`keys` works.

```ts
import { saveGuard, loadGuard } from "freebuff-context-guard";
import { JsonFileStore } from "freebuff-context-guard/node";

const store = new JsonFileStore(".context");
await saveGuard(guard, store, "session-42");
const restored = await loadGuard(store, "session-42"); // undefined when missing
```

## Strategies

Pick by name (`strategy: "relevance"`, `setStrategy()`), pass an instance, or
register your own on `guard.strategies`.

| Strategy | Keeps | Use it when |
| --- | --- | --- |
| `recency-role` (default) | Recent turns, weighted by role | General chat and agent loops |
| `importance` | Items matching your `paths`, `symbols`, `terms` | You know which files matter |
| `semantic` | Items similar to `goal` (lexical or your embedder) | The task is stated up front |
| `relevance` | Blend of similarity to `goal` and recency; pluggable sync `similarity` | You have cached embeddings or a custom similarity hook |
| `bm25` | Okapi BM25 / IDF-weighted match to `goal` over the current buffer, plus recency | Rare identifiers and stack frames matter; zero dependencies |
| `composite` | Weighted mean of recency-role, importance, semantic, priority, TTL | A balanced default for coding agents |
| `priority` | Higher `priority` | Blending with `createWeightedStrategy()` |
| `ttl` | More lifetime left | Blending with `createWeightedStrategy()` |

Eviction order is deterministic: priority, then score, then age, then id.
Pinned and protected items are never evicted.

**Summarize instead of dropping:** pass `summarizer` (with `fallbackSummarizer`
and `summarizerTimeoutMs`) and call `compactAsync()`. `createExtractiveSummarizer()`
needs no model; `createRollingSummarizer()` keeps one summary that grows by levels.
A summary must be smaller than what it replaces.

## Prompt-cache-aware eviction

Providers discount prompt-prefix cache hits heavily, and evicting one early
item changes every token after it. Set `cachePrefix` to keep the leading items
stable and trim from the tail:

```ts
const guard = new ContextGuard({
  maxTokens: 8000,
  cachePrefix: { mode: "protect", items: 2 }, // or { tokens: 1500 } / { ratio: 0.5 }
});
```

- `mode: "protect"` (default) drops items outside the prefix first and touches
  prefix items only when the budget still cannot be met.
- `mode: "penalize"` multiplies prefix scores by `penalty` (default `0.25`) so
  they rank lower without being hard-protected.
- The boundary is the longest leading run of held items within `items` and
  `tokens` (or `ratio` of the input budget; `0.5` when neither is set).
- `exportWithReport().cachePrefix` reports `prefixItems`, `prefixTokens`,
  `keptPrefixItems`, `keptPrefixTokens` and `preservation` (`kept / total`).

## API overview

| Area | Exports |
| --- | --- |
| Buffer | `ContextGuard` (`add*`, `export`, `exportWithReport`, `compact`, `compactAsync`, `explain`, `explainBudget`, `stats`, `stream`, `snapshot`/`restore`, `on`/`off`, `cachePrefix`), `ContextGuard.forModel`, `planTrim` |
| Messages | `fitMessages`, `fitMessagesAsync` |
| Models and tokens | `MODEL_PRESETS`, `resolveModelPreset`, `parseTokenCount`, `createHeuristicEstimator`, `createTokenizerEstimator`, `lexicalCount` |
| Scoring | `create*Strategy` (including `createBm25Strategy`), `createWeightedStrategy`, `lexicalSimilarity`, `StrategyRegistry` |
| Summaries | `createExtractiveSummarizer`, `createRollingSummarizer` |
| State | `guard.serialize()`, `deserialize`, `parseState`, `saveGuard`/`loadGuard`, `MemoryStore`, `JsonFileStore` (`/node`) |
| Adapters | `toOpenAIMessages`, `toAnthropicPayload`, `toGeminiPayload`, `toMistralMessages`, `from*` readers, `parseTranscript` |
| CLI | `run`, `parseArgs`, `EXIT_CODES` from `freebuff-context-guard/cli` |

Every export has TSDoc. The HTML reference is published at
<https://watispro1.github.io/freebuff-context-guard/>; build it locally with
`npm run docs` (output in `docs/api/`). Runnable scripts are in [`examples/`](https://github.com/watispro1/freebuff-context-guard/tree/main/examples), and
[CHANGELOG.md](CHANGELOG.md) lists every change and compatibility note.

## Development

```bash
npm install
npm run verify       # lint, typecheck, build, tests, check:dist
npm run check:types  # are-the-types-wrong on the packed tarball
npm run smoke        # install the tarball in a temp project and use it
npm run bench:perf   # tinybench timings (bench/RESULTS.md)
```

See [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed, Copyright (c) 2026
Alteric Turner.
