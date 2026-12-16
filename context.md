# context.md — Feature spec: cache-prefix eviction, indexed dedupe, BM25 scoring

Target: `freebuff-context-guard` v0.5.0 (`main`, `b7dec94`).

These three features are additive. They keep every existing default, every
existing option and every existing report field. Zero runtime dependencies are
added. No version bump, no npm publish.

## 1. Prompt-cache-aware eviction (`cachePrefix`)

### Problem

Providers discount prompt-prefix cache hits heavily (OpenAI, Anthropic, Gemini).
Evicting one early item changes every token after it, so the whole downstream
cache is lost. Deleting from the tail is free; deleting from the head is
expensive.

### Option

New `ContextGuardOptions.cachePrefix?: boolean | CachePrefixOptions`. Default
`false` (off, so existing behavior is identical).

```ts
export interface CachePrefixOptions {
  /** "protect": drop later items first. "penalize": lower prefix scores. Default "protect". */
  mode?: "protect" | "penalize";
  /** Maximum number of leading held items in the stable prefix. */
  items?: number;
  /** Maximum estimated tokens of the leading prefix. */
  tokens?: number;
  /** Prefix size as a share of the input budget, in (0, 1]. Default 0.5 when items and tokens are absent. */
  ratio?: number;
  /** Score multiplier for prefix items in "penalize" mode, in [0, 1]. Default 0.25. */
  penalty?: number;
}
```

CLI users can keep using the library option; no CLI flag is added in this
change.

### Prefix boundary

At each `planTrim()` call the boundary is the longest leading run of held items
(in insertion order) that:

- has at most `items` items (no limit when omitted), and
- has total tokens at most `tokens`, or `ratio * inputBudget` when `tokens` is
  omitted and `ratio > 0` (no token limit when both are omitted).

The boundary stops at the first item that would exceed a limit. An empty
boundary means no cache protection that turn.

### Trim behavior

`planTrim()` accepts an optional `cachePrefix` descriptor
(`{ isPrefix(item), mode, penalty }`) and computes it inside `trim.ts` so the
planner stays pure.

- **`protect` mode:** the kind-budget, section-budget and global
  token-budget/item-limit passes run in two rounds. Round 1 ranks only
  non-prefix candidates. Round 2 runs only if the budget is still exceeded and
  ranks prefix items. So prefix items are dropped only when later items cannot
  satisfy the budget. Expiry, duplicate and manual removals are unchanged.
  Summarization (`compactAsync`) follows the same planner: a summary may
  replace prefix items only when that is needed to fit.
- **`penalize` mode:** prefix items keep taking part in every pass, but their
  effective score is multiplied by `penalty` (clamped to `[0, 1]`) before
  ranking and recording. A lower score means "dropped earlier".

### Report

`ExportReport.cachePrefix?: CachePrefixReport` is present only when
`cachePrefix` is enabled:

```ts
export interface CachePrefixReport {
  readonly mode: "protect" | "penalize";
  readonly prefixItems: number;      // items in the boundary before trimming
  readonly prefixTokens: number;     // tokens in the boundary before trimming
  readonly keptPrefixItems: number;  // boundary items kept by this plan
  readonly keptPrefixTokens: number; // boundary tokens kept by this plan
  readonly preservation: number;     // keptPrefixTokens / prefixTokens, in [0, 1]; 1 when empty
}
```

`preservation` is the estimated share of the prompt prefix whose cache can
survive this export. `eviction` records and `explainBudget()` keep their
existing shapes.

### Persistence

`cachePrefix` is persisted in `SerializedGuardOptions` (object form) and
restored by `fromJSON` / `fromState` / `deserialize` / `restore`. Invalid
values throw `InvalidBudgetError`.

## 2. Indexed deduplication

### Problem

`#mergeDuplicates()` scanned all `#items` on every `add()` when `dedupe` was
enabled: O(n) per insert, O(n²) for a large buffer.

### Design

The existing lazy `#index` gains `byKey: Map<string, ContextItem[]>`, mapping
`identityKey(item)` to the held items with that key in insertion order. Bucket
order preserves the old scan order, so exact and near-duplicate victims,
details, eviction records and inherited pin/priority/duplicate count stay
identical.

Invariants:

- `#pushItem`, `#replaceItem`, `remove`, `#mergeDuplicates` and `#applyDrops`
  update `byId`, `byKey` buckets and `expiring` in step with `#items`.
- `#setItems` (bulk rewrite: restore, recount, clear, dedupe filter) resets the
  index to `null`; the next lookup rebuilds it in one pass.
- Empty buckets are deleted.
- `#mergeDuplicates` reads only `byKey.get(identityKey(incoming))`, then runs
  the same kind, image-detail, normalized-content and shingle-Jaccard checks as
  before. No new dedupe semantics.

The helper `identityKey()` and the public `dedupe.ts` API do not change.

## 3. BM25 / IDF-weighted scoring (`bm25` strategy)

New module `src/scoring/bm25.ts`, exported from `index.ts`, registered as the
built-in strategy name `"bm25"` (selectable with `strategy: "bm25"`,
`setStrategy("bm25")`, `StrategyRegistry`, and the CLI strategy list).

### Options

```ts
export interface Bm25Options {
  k1?: number;              // term-frequency saturation, > 0. Default 1.2
  b?: number;               // length normalization, in [0, 1]. Default 0.75
  query?: string;           // fixed query; default: ctx.goal
  relevanceWeight?: number; // default 0.8
  recencyWeight?: number;   // default 0.2
  halfLife?: number;        // recency half-life in items, > 0. Default 20
  name?: string;            // default "bm25"
}
```

### Corpus and scoring

- Tokens come from `semanticTokens(itemText(item))` (camelCase, snake_case and
  kebab-case split, stop words removed), so `parseJwtExpiry` yields
  `parse`, `jwt`, `expiry` and rare parts get a high IDF.
- Documents are `ScoreContext.items` (new optional field; the guard passes its
  held items). If absent or empty, there are no documents and relevance is 0.
- Document frequency `df(t)`, document count `N` and average document length
  `avgdl` are computed once per scoring context (cached in a `WeakMap` keyed by
  the context, invalidated when the item array, its length or `totalTokens`
  changes). Per-item term counts are cached in a `WeakMap<ContextItem, ...>`.
- `idf(t) = ln(1 + (N - df(t) + 0.5) / (df(t) + 0.5))` (non-negative).
- `bm25(d, q) = Σ_{t ∈ unique(q)} idf(t) * (tf(t,d) * (k1 + 1)) / (tf(t,d) + k1 * (1 - b + b * |d| / avgdl))`
- Normalized to `[0, 1]` by dividing by the saturation bound
  `Σ idf(t) * (k1 + 1)`, so `relevance = clamp01(raw / maxRaw)`.
- Final score: `(relevanceWeight * relevance + recencyWeight * recency) / (relevanceWeight + recencyWeight)`,
  where `recency = 2^(-max(0, ctx.now - item.seq) / halfLife)`. Same shape as
  the `relevance` strategy. With no goal/query, relevance is 0.
- `explain()` returns parts `{ bm25, recency }` with notes naming `k1`, `b` and
  the corpus size.
- All scores are deterministic, synchronous and in `[0, 1]`.

## Files

- `src/types.ts`: `CachePrefixOptions`, `ResolvedCachePrefixOptions`,
  `CachePrefixReport`, `ScoreContext.items`, report/option fields.
- `src/trim.ts`: prefix stats, two-round `protect`, `penalize` score scaling,
  `cachePrefix` report.
- `src/buffer.ts`: option validation/resolution, boundary computation, index
  `byKey`, incremental index maintenance, report wiring.
- `src/serialization.ts`: persist and restore `cachePrefix`.
- `src/scoring/bm25.ts`: new strategy.
- `src/scoring/registry.ts`, `src/index.ts`, `src/cli.ts`: register/export/list.
- `test/cache-prefix.test.ts`, `test/dedupe-index.test.ts`,
  `test/bm25.test.ts`: new tests.
- `README.md`, `CHANGELOG.md`: docs and unreleased notes.

## Verification

`npm run verify` (lint, typecheck, build, vitest, check:dist),
`npm run check:types`, `npm run smoke`. Existing tests must pass unchanged.
