# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2026-12-10

Minor release. Every 0.4.0 call keeps working and 0.4.0 state files load
without changes, but token counts, some eviction outcomes and two type unions
changed. Read **Compatibility** before upgrading a tight budget.

### Fixed

- **One oversized item flushed the whole buffer.** Adding an unpinned item
  larger than the budget evicted every other item first (they ranked lower),
  then the item itself, leaving an empty buffer. An item that can never fit
  beside the protected items is now dropped on its own, with a `detail` that
  says how many tokens it needed.
- **Overlapping `compactAsync()` calls corrupted the token total.** Both calls
  planned against the same items and subtracted their tokens twice, and the
  summarizer ran twice. Async compaction now runs one call at a time per
  guard, and drops only apply to items that are still held, so an item removed
  while a summarizer runs is never counted twice.
- **A summary larger than what it replaced pushed extra items out.** The
  pinned summary forced a second trim that evicted items the budget had kept.
  Summaries must now be smaller than the items they replace; otherwise the
  fallback is tried, then the items are dropped with a warning.
- **The token estimate under-counted code and data badly.** Against OpenAI
  `o200k_base` the 0.4 heuristic counted JSON at about ½, indented code at ⅓
  and hashes at ¼ of the real value (worst case −70%), while over-counting
  Cyrillic by 2.7×. See **Changed** for the new estimator.
- **The 0.4 heuristic was not monotonic under insertion.** Inserting a line
  break could lower the count (12 → 10 tokens in a found case), which breaks
  the binary search in `truncateContent()`. The new default is monotonic by
  construction and has a property test.
- **A lone high surrogate swallowed the next character** in the token count.
- **Warnings raised while adding items were lost.** A failing strategy or a
  throwing hook during add-time pruning, or the `compact()` summarizer
  warning, was cleared by the next report before anyone saw it. Warnings now
  wait for the next report.
- **`recall()` kept a stale token count** after `setTokenizer()`.
- **Restoring a state with repeated ids** made the copies unreachable by
  `get()`, `remove()` and `pin()`. Later copies now get a `~2`, `~3` suffix.
- **Unknown eviction reasons in a state file** produced a `NaN` key in
  `droppedByReason`; unknown reasons and origins are now normalized. An
  unusable `maxItems` (0, negative, fractional) in a state file now means
  unlimited instead of a constructor error, and a non-positive `maxTokens`
  is a `StateMigrationError`.
- **CLI exit codes:** an unknown `--strategy` or an invalid budget exited `1`
  (runtime); they are usage errors and exit `2`.
- **The CLI ran when imported** by any script whose file name ended in
  `cli.js`, `cli.mjs` or `fcg.js`. It now runs only when it is the process
  entry point (`fcg`, `node dist/cli.js`, npm shims).
- **CLI stdin decoding** joined chunks as strings, which could split a
  multi-byte character across chunks; stdin is now decoded once.
- **`exports` map types for `require`** pointed at `index.d.ts` instead of
  `index.d.cts`.

### Added

- **Lexical token estimator** (`lexicalCount`, `LEXICAL_TUNING`), the new
  default of `createHeuristicEstimator()`. It charges words, camelCase parts,
  digit groups, punctuation runs, indentation, non-Latin scripts, CJK and emoji
  separately, with a per-family scale (`TokenProfile.lexicalScale`).
- **Exact-tokenizer hook:** `createTokenizerEstimator({ name, encode | count,
  cacheSize, fallback, onError })` with an LRU cache, a heuristic fallback that
  never throws, and `stats()` / `clearCache()`.
- **TTL:** `ttlMs` and `expiresAt` on every add input, a `clock` option, and
  the `expired` eviction reason. Items carry `expiresAt` / `addedAt`, and both
  are saved in state.
- **Scoring:** `priority` and `ttl` strategies, `priority` and `ttl` weights
  in `composite` (default `0`), and `createWeightedStrategy()` to blend any
  strategies with normalized weights.
- **Protected system messages:** `protectSystem` and `isProtected(id)`.
- **Dedupe:** the `dedupe` option (exact and near duplicates by word 3-gram
  Jaccard, newest copy wins and inherits pin and priority), `guard.dedupe()`,
  the `duplicate` reason, and the `dedupe` module helpers.
- **Per-kind sub-budgets:** `kindBudgets` and the `kind-budget` reason.
- **Events and history:** `on()` / `off()` for `add`, `evict`, `summarize`
  and `warning`; `evictionHistory()` with `historyLimit`; `at` and `detail` on
  eviction records.
- **`explain(id?)`:** readable kept / would-drop / dropped explanations, plus
  `describeReason()` and `buildExplanations()`. `explainBudget()` decisions
  gained `protected` and `detail`.
- **Summarizer fallback:** `fallbackSummarizer`, `summarizerTimeoutMs`,
  `createExtractiveSummarizer()` (deterministic, no model) and support for
  synchronous summarizers.
- **Stats:** `stats()` gained `budget`, `maxItems`, `remaining`,
  `utilization`, `overBudget`, `protected`, `protectedTokens`, `byKind`,
  lifetime `evictions`, `summaries`, `offloaded`, `expiring` and `estimator`.
- **Snapshots:** `snapshot()` and in-place `restore()`.
- **`planTrim()`**, the eviction planner as a pure function, with backfill of
  small items into the room a large drop leaves.
- **CLI:** `fcg inspect` (dry-run plan, text or JSON), `fcg doctor`
  (environment checks), `fcg help <command>`, `--flag=value`, `--dedupe`,
  `--kind-budget kind=n`, `--protect-system`, `--strict` (exit `3` on
  overflow), JSON errors on stderr with `--json`, and the matching config
  keys `dedupe`, `protectSystem`, `kindBudgets` and `strict`. `run`,
  `parseArgs`, `helpText`, `exitCodeFor` and `EXIT_CODES` are exported from
  `freebuff-context-guard/cli`.
- **Examples:** `examples/` gained quick-start, exact-tokenizer,
  summarize-with-fallback, TTL/dedupe/budgets, events/explain and
  snapshot/restore scripts, and a CLI page. The test suite runs every script.
- **Tooling:** ESLint (flat config, typescript-eslint), `npm run lint`,
  `npm run test:coverage` (v8), `scripts/check-dist.mjs` (entry files, ESM/CJS
  parity, CLI shebang and version), and `publishConfig.access = public`.
  `npm run calibrate` now compares both algorithms with `o200k_base` and
  `cl100k_base` on 30 samples.

### Changed

- The default estimator is `lexical`. Against `o200k_base` with the `gpt`
  profile its mean error is +13.6% and its worst under-count −16.7% (2 of 30
  samples under-counted), where the 0.4 estimator had a worst under-count of
  −70% (12 of 30). The `generic` and `claude` profiles never under-counted
  `o200k_base` in the calibration set. `algorithm: "char-ratio"`, or passing
  `proseCharsPerToken` / `codeCharsPerToken`, keeps the 0.4 behaviour; that
  estimator is named `heuristic:<family>:char-ratio`.
- Eviction backfills: after the global pass, dropped items come back best
  first when they fit.
- The trim planner, summarizer helpers, duplicate helpers, explanations and
  the event emitter moved to their own modules (`trim`, `summarize`,
  `dedupe`, `explain`, `events`); `buffer.ts` uses them.
- CI runs lint, typecheck, build, tests, `check:dist` and `npm pack --dry-run`
  on Node 20, 22 and 24, plus a coverage job; the required `verify` check
  aggregates them.
- 74 new tests (192 total).

### Compatibility

- `EvictionReason` gained `kind-budget`, `expired` and `duplicate`;
  `droppedByReason` and `stats().evictions` have seven keys.
- `CompositeWeights` gained optional `priority` and `ttl`;
  `DEFAULT_COMPOSITE_WEIGHTS` and `options.weights` include them as `0`.
- `Summarizer` may return a value synchronously.
- Token counts differ from 0.4 (see **Changed**).
- `strategies.names()` includes `priority` and `ttl`.
- No runtime dependency was added. Node.js 20 or newer, as before.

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
