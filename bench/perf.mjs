/**
 * Performance benchmark for the hot paths: add, export/compact and recall at
 * 1k, 10k and 100k items. Dev-only (tinybench). Run `npm run bench:perf`
 * after a build. Pass sizes as arguments: `node bench/perf.mjs 1000 10000`.
 * `--json` prints machine-readable results.
 */
import { Bench } from "tinybench";
import { ContextGuard } from "../dist/index.js";

const args = process.argv.slice(2);
const json = args.includes("--json");
const sizes = args.filter((a) => /^\d+$/.test(a)).map(Number);
const SIZES = sizes.length > 0 ? sizes : [1_000, 10_000, 100_000];
const WORDS = ["auth", "token", "login", "button", "layout", "session", "retry", "cache", "fetch", "parse"];

function text(i) {
  return `${WORDS[i % 10]} ${WORDS[(i * 7) % 10]} line ${i}: ${WORDS[(i * 3) % 10]} value=${i * 13}`;
}

/** A guard holding `n` items at exactly its token budget (every add evicts). */
function fullGuard(n, extra = {}) {
  const filler = new ContextGuard({ maxTokens: 1e12, deferTrim: true, ...extra });
  for (let i = 0; i < n; i += 1) filler.addToolResult({ tool: "shell", content: text(i) });
  const guard = ContextGuard.fromState(filler.snapshot(), { maxTokens: filler.tokens, deferTrim: false, ...extra });
  return guard;
}

const rows = [];
for (const n of SIZES) {
  const time = n >= 100_000 ? 300 : 500;
  const bench = new Bench({ time, iterations: 5, warmup: true, warmupIterations: 2 });

  const evicting = fullGuard(n);
  let k = n;
  bench.add(`add (full, evicts) n=${n}`, () => {
    evicting.addToolResult({ tool: "shell", content: text(k++) });
  });

  const roomy = fullGuard(n, {});
  roomy.setBudget({ maxTokens: 1e12 });
  let r = n;
  bench.add(`add (room left) n=${n}`, () => {
    roomy.addToolResult({ tool: "shell", content: text(r++) });
  });

  const withIds = fullGuard(n);
  withIds.setBudget({ maxTokens: 1e12 });
  let c = 0;
  bench.add(`add custom id n=${n}`, () => {
    withIds.addMessage({ id: `custom-${c++}`, role: "user", content: "hi" });
  });

  const deferred = new ContextGuard({ maxTokens: 1e12, deferTrim: true });
  for (let i = 0; i < n; i += 1) deferred.addToolResult({ tool: "shell", content: text(i) });
  deferred.setBudget({ maxTokens: Math.floor(deferred.tokens / 2) });
  bench.add(`export (plan half) n=${n}`, () => {
    deferred.exportWithReport({ consumeEvictions: false });
  });

  bench.add(`compact (drop half) n=${n}`, () => {
    const g = ContextGuard.fromState(deferredState, { maxTokens: halfBudget, deferTrim: true });
    g.compact();
  });
  const deferredState = deferred.snapshot();
  const halfBudget = Math.floor(deferred.tokens / 2);

  const off = new ContextGuard({ maxTokens: 1e12, deferTrim: true, offload: n });
  const ids = [];
  for (let i = 0; i < n; i += 1) ids.push(off.addToolResult({ tool: "shell", content: text(i) }).id);
  off.setBudget({ maxTokens: 1 });
  off.compact();
  let q = 0;
  bench.add(`recall n=${n}`, () => {
    off.recall(ids[(q++ * 7919) % n]);
  });
  bench.add(`get n=${n}`, () => {
    evicting.get(`missing-${q++}`);
  });

  await bench.run();
  for (const task of bench.tasks) {
    const res = task.result;
    const mean = res?.latency?.mean ?? res?.mean;
    const hz = res?.throughput?.mean ?? res?.hz;
    rows.push({ name: task.name, n, meanMs: Number(mean.toFixed(4)), opsPerSec: Math.round(hz), samples: res?.latency?.samplesCount ?? res?.samples?.length });
  }
}

if (json) console.log(JSON.stringify(rows, null, 2));
else {
  console.log("| task | mean (ms) | ops/s |\n| --- | ---: | ---: |");
  for (const row of rows) console.log(`| ${row.name} | ${row.meanMs} | ${row.opsPerSec} |`);
}
