# Examples

Every script imports `../dist/index.js`, so run `npm run build` first.

| Script | Shows |
| --- | --- |
| [`quick-start.mjs`](quick-start.mjs) | budget, composite scoring, protected system messages, OpenAI export |
| [`agent-loop.mjs`](agent-loop.mjs) | a full agent loop with a fake model, offload and recall |
| [`exact-tokenizer.mjs`](exact-tokenizer.mjs) | `createTokenizerEstimator` with `gpt-tokenizer`, cache and fallback |
| [`summarize-with-fallback.mjs`](summarize-with-fallback.mjs) | async summarizer, timeout, extractive fallback |
| [`ttl-dedupe-budgets.mjs`](ttl-dedupe-budgets.mjs) | TTLs, duplicate merging, per-kind sub-budgets, stats |
| [`events-and-explain.mjs`](events-and-explain.mjs) | `on("evict")`, `explain()` |
| [`snapshot-restore.mjs`](snapshot-restore.mjs) | `snapshot()`, `restore()`, `serialize()` / `fromJSON()` |
| [`cli.md`](cli.md) | `fcg`, `fcg inspect`, `fcg doctor`, exit codes |
