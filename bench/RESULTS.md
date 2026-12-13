# Performance results

`npm run bench:perf` (tinybench, `bench/perf.mjs`), mean time per operation in
milliseconds. Node.js 22.23, Linux x64 sandbox, one run each; numbers vary by
±15% between runs, and sub-microsecond timings are at the resolution limit,
so large ratios are approximate. "Before" is PR #13 at `fc98809` (0.5.0 round 1), measured
with the same script.

| task | before (ms) | after (ms) | speed-up |
| --- | ---: | ---: | ---: |
| add (full, evicts) n=1000 | 0.545 | 0.194 | 2.8× |
| add (room left) n=1000 | 0.288 | 0.0023 | ~125× |
| add custom id n=1000 | 0.281 | 0.0014 | ~201× |
| export (plan half) n=1000 | 0.515 | 0.526 | ≈ same |
| compact (drop half) n=1000 | 1.56 | 1.54 | ≈ same |
| recall n=1000 | 0.0074 | 0.0001 | ~74× |
| get n=1000 | 0.0024 | 0.0001 | ~24× |
| add (full, evicts) n=10000 | 6.74 | 2.09 | 3.2× |
| add (room left) n=10000 | 0.848 | 0.0023 | ~369× |
| add custom id n=10000 | 0.931 | 0.0014 | ~665× |
| export (plan half) n=10000 | 9.33 | 9.46 | ≈ same |
| compact (drop half) n=10000 | 24.17 | 24.30 | ≈ same |
| recall n=10000 | 0.113 | 0.0002 | ~564× |
| get n=10000 | 0.210 | 0.0001 | >1000× |
| add (full, evicts) n=100000 | 190 | 19.23 | 9.9× |
| add (room left) n=100000 | 20.60 | 0.0027 | >1000× |
| add custom id n=100000 | 21.09 | 0.0013 | >1000× |
| export (plan half) n=100000 | 290 | 157 | 1.8× |
| compact (drop half) n=100000 | 378 | 382 | ≈ same |
| recall n=100000 | 1.63 | 0.0006 | >1000× |
| get n=100000 | 3.71 | 0.0001 | >1000× |

What changed:

- `get()`, duplicate-id checks, `recall()` and the offload store use Maps
  (O(1) instead of a scan).
- Adding to a buffer with room left no longer scans it: the trim is skipped
  in O(1) when no limit, sub-budget or expiry can apply.
- Eviction pulls victims from a binary heap (O(n + k log n)) when few items
  go, and sorts once when many go.
- Built-in strategies rank with `score()` and only `explain()` the items that
  are dropped; the composite score no longer formats note strings.

Bulk `export`/`compact` that drop half of a large buffer are dominated by
building one eviction record (with its score explanation) per dropped item,
so they stay about the same.
