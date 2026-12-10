# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
