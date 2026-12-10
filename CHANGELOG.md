# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2026-12-10

Additive release. Every 0.4.0 call keeps working. The new report fields are
optional, and reader adapters now return image items, which adds entries.

### Added

- **Claude vision and prompt caching.** `toAnthropicVisionPayload()` sends an
  `image` item as a real image block: a `url` source for a link, a `base64`
  source for a `data:` URL. `{ cache: true }` adds an `ephemeral` cache marker
  to the last system block and to the last message block, so a stable prefix can
  be reused at a lower price. `toAnthropicPayload()` keeps its text-only shape.
- **Image round trips.** `fromOpenAIMessages`, `fromAnthropicMessages`,
  `fromGeminiContents`, `fromMistralMessages` and the transcript parser turn an
  image block into a real `image` item. OpenAI `image_url`, Anthropic `url` and
  `base64` sources, and Gemini `inlineData` and `fileData` are understood. A
  base64 payload becomes a `data:` URL.
- **Gemini inline images.** A `data:` URL becomes an `inlineData` part instead
  of a `fileData` part, so a screenshot needs no Files API upload first.
- **Reply reserve.** `reserveOutputTokens` trims to
  `maxTokens - reserveOutputTokens`. `TokenAccounting` gained `window` and
  `reserve`; `budget` stays the enforced input budget.
- **Dedupe.** `dedupe: true` drops an older item with the same kind, label and
  content hash before an add. `replaceByKey(input, key?)` does the same on
  demand, and `meta.dedupeKey` overrides the computed key.
- **Cost estimates.** New `pricing` module: `DEFAULT_PRICE_TABLE`,
  `pricePerMillion`, `tokenCost`, `estimateCost` and `costFromAccounting`.
  `ExportReport` and `BudgetPlan` carry an optional `cost` with `inputUsd` and
  `savedUsd`. Override the table with `pricing` or `setPricing()`.
- **MCP server.** `freebuff-context-guard/mcp` exports `handleMcpRequest()` and
  `runMcpServer()` and installs the `fcg-mcp` binary. Two tools, `guard_trim`
  and `guard_plan`, over newline-delimited JSON-RPC on stdio. No dependency.
- **`fcg plan` and `fcg diff`.** `plan` prints the keep/drop table from
  `explainBudget()`. `diff` compares two traces under the same settings. Both
  accept `--json`.
- **`fcg` flags `--reserve-output`, `--dedupe` and `--price`,** plus
  `reserveOutputTokens`, `dedupe` and `pricePerMillion` in a config file.
- **Retention replay.** New `quality` module: `measureRetention()` and
  `compareBudgets()`. `npm run replay` prints a coverage table for
  `examples/trace.jsonl`. It measures term, path and symbol coverage, not task
  success.
- **Portability job.** CI now runs `scripts/deno-smoke.mjs` on Deno, and a test
  rejects a Node built-in import in any library module.
- **Device stream options.** `sortByTime` orders events by `at`, and
  `dropRepeats` skips a repeat of the previous text and intent. The CLI sorts
  device events by time for `--format device`.

### Changed

- `appendText()` now grows an image caption. It still rejects a plan step.
- A `data:` URL image costs a fixed `DATA_URL_LINK_TOKENS` (8) for its link, not
  one token per base64 character. This also applies to restored state.
- The CLI and `package.json` report 0.5.0.
- 50 new tests (168 total), covering vision payloads, image round trips, the
  output reserve, dedupe, pricing, the MCP server, `plan` and `diff`, retention
  and device options.

### Compatibility

- `TokenAccounting.window` and `TokenAccounting.reserve` are optional, and
  `ExportReport.cost` and `BudgetPlan.cost` are optional. Code that builds a
  report by hand keeps compiling.
- Reader adapters can return more entries than before when a message holds an
  image block. Count entries, do not assume one per message.
- No existing field changed meaning. With no reserve, `tokens.budget` equals
  `maxTokens` as before.
- No runtime dependency was added. The main entry still imports no Node
  built-in; only `cli` and `mcp` do.

## [0.4.0] - 2026-12-10

Additive release. Every 0.3.0 call keeps working, and 0.3.0 state files load
without changes. One type grew: `ItemKind` now includes `"image"`.

### Added

- **`image` items.** `addImage({ url, content, mediaType, detail })` stores a
  link and a caption, not the pixels. The token cost is fixed per detail level
  (`IMAGE_TOKEN_COST`: 85 for `low`, 340 for `auto`, 765 for `high`) plus the
  caption and link. Images can be pinned, prioritized, dropped and saved in
  state like every other item. `maxItemTokens` does not cut an image.
- **Device streams.** `deviceEventsToInputs()` and `parseDeviceStream()` turn
  short text events from a phone, a watch, an accessibility keyboard or a
  brain-computer interface such as Neuralink into guard items. Neuralink has no
  public API, so the adapter takes plain JSON or JSONL. Commands and notes
  become user messages; errors become tool results. The CLI reads the same text
  with `--format device`.
- **Three model profiles.** `gemini`, `mistral` and `qwen` join `gpt`, `claude`,
  `deepseek`, `llama` and `generic`.
- **Gemini and Mistral adapters.** `toGeminiPayload()`, `fromGeminiContents()`,
  `toMistralMessages()` and `fromMistralMessages()`. Gemini images become
  `fileData` parts.
- **OpenAI vision adapter.** `toOpenAIVisionMessages()` returns text and
  `image_url` content parts. `toOpenAIMessages()` keeps its text-only shape.
- **CLI flags for 0.3.0 options.** `--max-item-tokens`, `--offload` and
  `--replace-files`, plus `maxItemTokens`, `offload` and `replaceFiles` in a
  config file. `--format` accepts `device`.

### Changed

- The CLI and `package.json` report 0.4.0.
- 25 new tests (118 total), covering image items, device streams, the new
  profiles, the Gemini, Mistral and vision adapters, and the new CLI flags.

### Compatibility

- `ItemKind` gained `"image"`. A `switch` that handles every kind needs a case
  for it. No existing field changed type or meaning.
- No runtime dependency was added. Offloaded items and device metadata are
  saved in state only as part of the items they belong to.

## [0.3.0] - 2026-12-10

Additive release. Every 0.2.0 call keeps working, and 0.2.0 state files load
without changes.

### Added

- **`maxItemTokens` option.** File excerpts and tool results above this content
  token size are cut to the head and the tail. The middle becomes
  `… [truncated] …`. The item gets `meta.truncated` and `meta.originalTokens`.
  The option is saved in state.
- **`replaceFileChunk()`.** Removes older excerpts of the same path, then adds
  the new excerpt. Use it when an agent re-reads a file, so the buffer does not
  hold many copies. Replaced items are reported as `manual` drops.
- **`offload` option and `recall()`.** With `offload: n`, the last `n` dropped
  items stay available. `droppedItems()` lists them, `recall(id)` puts one back
  with a new sequence number, and `clearOffload()` forgets them. Offloaded items
  are not saved in state.
- **`scripts/bench.mjs`.** A synthetic comparison of the four strategies with
  drop-oldest, drop-longest and random baselines. It measures lexical relevance
  only, not task success. Run `npm run bench`.
- **`examples/agent-loop.mjs`.** A runnable agent loop with a fake model. Run
  `npm run example`.
- **CI compatibility job.** Node 22 and 24 run the same verify steps as the
  required Node 20 job.
- Dependabot, security policy and issue templates.

### Changed

- The buffer keeps a running token total instead of summing every item on each
  read, and a trim exits early when the buffer is inside both limits. Adding
  items under the budget no longer scores the whole buffer.
- `compactAsync()` trims again after it inserts the pinned summary. If the
  summary alone does not fit, it is unpinned and dropped, and the report stays
  inside the budget.

### Fixed

- A summarized compaction could return a report with `tokens.overflow` above
  zero. It now stays inside the budget unless the caller's own pinned items
  alone exceed it.

## [0.2.0] - 2026-12-09

Feature release. The public API is backward compatible: every 0.1.0 call keeps
working, and 0.1.0 state files load without changes. No CLI flag was removed or
renamed.

### Added

- **Item priority.** Items accept an optional `priority` (default `0`). Lower
  priority items are evicted first, before score and age. `pin()` and
  `pinMatching()` accept `{ priority }`, and `setPriority(id, priority)` updates
  an item. Add methods accept `priority` directly.
- **`explainBudget()`.** A dry-run `BudgetPlan` with one decision per item
  (`keep` or `drop`, score, score parts, priority, reason) plus token and item
  accounting. It never changes the buffer.
- **`droppedByReason`.** `ExportReport` now counts dropped items per reason:
  `token-budget`, `item-limit`, `manual` and `replaced-by-summary`.
- **`consumeEvictions`.** `exportWithReport()` and `exportWithReportAsync()`
  take an optional `ExportOptions`; set `consumeEvictions: true` when the
  report is the only reader of the eviction log.
- **`deferTrim`.** New guard option that disables trimming during `add()` and
  budget changes. Trimming then happens in `export*()` and `compact*()`. This
  lets callers ingest first and pin afterwards. The CLI uses it.
- **Streaming helper `appendText(id, delta)`.** Append text to a message, file
  excerpt or tool result and recount tokens without rebuilding the item.
- **OpenAI and Anthropic adapters** in `format`:
  `toOpenAIMessages`, `toAnthropicPayload`, `fromOpenAIMessages`,
  `fromAnthropicMessages`. The reader adapters understand `tool_calls`,
  `tool_use`, `tool_result`, `thinking` and `image` blocks.
- **CLI config files.** `.fcgrc`, `.fcgrc.json` and `fcg.config.json` are
  discovered from the working directory upwards. JSON comments are allowed.
  New flags: `--config`, `--no-config`, `--json`, `--explain`, `--pin-priority`.
  Use `-` as the input file to read stdin explicitly. Flags override config.
- **`parseTranscriptDetailed()`.** Returns entries, warnings and the detected
  format. It also accepts OpenAI `tool_calls`, Anthropic content blocks, `//`
  and `#` comment lines in JSONL, and maps the `developer` role to `system`.
- **`stripJsonComments()`** and **`parseConfig()`** are exported for reuse.
- 42 new tests (86 total), covering priority, planning, deferred trimming,
  streaming append, provider adapters, config parsing and the new CLI flags.

### Changed

- Eviction order is now: priority ascending, score ascending, then older `seq`,
  then `id`. With no priorities set, the order is identical to 0.1.0.
- `toChatMessages()` keeps the `name` of a message item.
- The CLI pins after reading the whole input, so a tight budget no longer
  discards a pinned match before `--pin` can select it.
- The CLI now reports skipped or empty transcript entries as warnings on
  stderr.
- `ExportReport` gained the required `droppedByReason` field. Code that builds
  an `ExportReport` by hand must add it.

### Fixed

- Running `fcg` with no input and a terminal on stdin no longer hangs; it exits
  2 with a usage message.
- Pinned term matching now respects word boundaries (`render` no longer
  matches `prerendered`).
- `--pin` no longer loses its match to add-time pruning under a tight budget.

### Compatibility

- 0.1.0 items and state JSON load unchanged. `priority` defaults to `0`.
- No runtime dependencies were added. `dist` is still ESM plus CJS plus types.
- New exports: `BudgetDecision`, `BudgetPlan`, `ExportOptions`, `PinOptions`,
  `GuardConfig`, `CONFIG_FILE_NAMES`, `parseConfig`, `stripJsonComments`,
  `ParsedTranscript`, `parseTranscriptDetailed`, provider adapters and their
  types.

## [0.1.0]

First public release.

- Typed items: messages, file excerpts, tool results and plan steps.
- Hard token budget and item limit.
- Pinning and deterministic eviction.
- Strategies: `recency-role`, `importance`, `semantic`, `composite`, plus a
  strategy registry.
- Heuristic token profiles and injectable tokenizers.
- Summarizer hook, versioned state, `fcg` CLI.
- MIT license.
