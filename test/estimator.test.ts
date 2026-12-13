import { describe, expect, it } from "vitest";
import { encode as o200k } from "gpt-tokenizer/encoding/o200k_base";
import {
  ContextGuard,
  LEXICAL_TUNING,
  MODEL_FAMILIES,
  createHeuristicEstimator,
  createTokenizerEstimator,
  heuristicCount,
  lexicalCount,
  MODEL_PROFILES,
  truncateContent,
} from "../src/index.js";

const SAMPLES: Record<string, string> = {
  prose: "The quick brown fox jumps over the lazy dog. A coding agent keeps a working context for every task.",
  code: "export function add(a: number, b: number): number {\n  return a + b;\n}\nconst x = add(1, 2);\n",
  python: "def add(a, b):\n    return a + b\n\nclass Foo:\n    def __init__(self):\n        self.x = [i for i in range(10)]\n",
  json: JSON.stringify({ a: 1, b: [1, 2, 3], c: { d: "hello world", e: null }, list: [{ id: 1 }, { id: 2 }] }),
  minified: "function(a,b){return a+b};var c=d(e,f);if(g){h()}else{i()};",
  hex: "0x7f3a9b2c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7",
  cjk: "这是一个用于测试中文分词的句子。我们需要确保估计是保守的。",
  japanese: "これは日本語のテストです。トークン数を見積もります。",
  korean: "이것은 한국어 테스트 문장입니다. 토큰 수를 추정합니다.",
  cyrillic: "Привет, как дела? Это тестовое предложение на русском языке.",
  emoji: "🎉🔥👍🏽👨‍👩‍👧‍👦🚀✨ great job!",
  log: "2026-12-10 19:03:45.123 ERROR [main] java.lang.NullPointerException at com.example.Foo.bar(Foo.java:42)\n",
};

describe("lexical token estimator", () => {
  it("is the default algorithm and keeps the heuristic name", () => {
    const estimator = createHeuristicEstimator({ model: "gpt" });
    expect(estimator.name).toBe("heuristic:gpt");
    expect(estimator.count(SAMPLES.code ?? "")).toBe(lexicalCount(SAMPLES.code ?? "", 1));
    expect(createHeuristicEstimator({ model: "gpt", algorithm: "char-ratio" }).name).toBe("heuristic:gpt:char-ratio");
  });

  it("uses char-ratio when ratios are tuned, so tuned ratios keep their meaning", () => {
    const tuned = createHeuristicEstimator({ model: "gpt", proseCharsPerToken: 2 });
    expect(tuned.count("a".repeat(100))).toBe(50);
  });

  it("never under-counts o200k by more than 10% on code, data, CJK and emoji with the gpt profile", () => {
    const estimator = createHeuristicEstimator({ model: "gpt" });
    for (const [label, text] of Object.entries(SAMPLES)) {
      const real = o200k(text).length;
      const estimate = estimator.count(text);
      expect(estimate, `${label}: estimate ${estimate}, o200k ${real}`).toBeGreaterThanOrEqual(Math.floor(real * 0.9));
    }
  });

  it("is far closer than char-ratio on JSON and whitespace-heavy code", () => {
    const lexical = createHeuristicEstimator({ model: "gpt" });
    const legacy = createHeuristicEstimator({ model: "gpt", algorithm: "char-ratio" });
    for (const text of [SAMPLES.json ?? "", `${"  x = 1\n".repeat(20)}`, SAMPLES.hex ?? ""]) {
      const real = o200k(text).length;
      expect(Math.abs(lexical.count(text) - real)).toBeLessThan(Math.abs(legacy.count(text) - real));
    }
  });

  it("does not wildly over-count Cyrillic like the char-ratio algorithm does", () => {
    const text = SAMPLES.cyrillic ?? "";
    const lexical = createHeuristicEstimator({ model: "gpt" }).count(text);
    const legacy = createHeuristicEstimator({ model: "gpt", algorithm: "char-ratio" }).count(text);
    expect(lexical).toBeLessThan(legacy);
  });

  it("charges CJK per character and emoji per code point", () => {
    expect(lexicalCount("漢字漢字")).toBe(4 * LEXICAL_TUNING.cjkTokensPerChar);
    expect(lexicalCount("🚀🚀🚀")).toBe(3 * LEXICAL_TUNING.emojiTokens);
    // A ZWJ family sequence costs more than a single emoji.
    expect(lexicalCount("👨‍👩‍👧‍👦")).toBeGreaterThan(lexicalCount("👨"));
  });

  it("splits camelCase identifiers and groups digits", () => {
    expect(lexicalCount("parseTokenFromHeader")).toBeGreaterThan(lexicalCount("parsetokenfromheader"));
    expect(lexicalCount("1234567890")).toBe(Math.ceil(10 / LEXICAL_TUNING.digitsPerToken));
  });

  it("counts lone surrogates without swallowing the next character", () => {
    expect(lexicalCount("\ud83dA")).toBeGreaterThan(lexicalCount("A"));
    expect(lexicalCount("A\ud83d")).toBeGreaterThan(lexicalCount("A"));
    // The legacy algorithm had the same bug; it is fixed too.
    const profile = MODEL_PROFILES.gpt;
    expect(heuristicCount("\ud83dA", profile)).toBeGreaterThan(heuristicCount("A", profile));
  });

  it("is monotonic under insertion anywhere (property test)", () => {
    const alphabet = ["a", "Z", "q", "7", " ", "  ", "\n", "\t", "{", "}", ";", "=", "é", "漢", "🚀", "\u200d", "Ж", "_", "\ud83d"];
    let seed = 42;
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let trial = 0; trial < 3000; trial += 1) {
      let text = "";
      const length = 1 + random(40);
      for (let i = 0; i < length; i += 1) text += alphabet[random(alphabet.length)];
      const before = lexicalCount(text);
      const position = random(text.length + 1);
      const inserted = alphabet[random(alphabet.length)] ?? "a";
      const after = lexicalCount(text.slice(0, position) + inserted + text.slice(position));
      expect(after, JSON.stringify({ text, position, inserted })).toBeGreaterThanOrEqual(before);
    }
  });

  it("scales by model family and rejects bad options", () => {
    const text = SAMPLES.code ?? "";
    const gpt = createHeuristicEstimator({ model: "gpt" }).count(text);
    const claude = createHeuristicEstimator({ model: "claude" }).count(text);
    expect(claude).toBeGreaterThan(gpt);
    for (const family of MODEL_FAMILIES) expect(createHeuristicEstimator({ model: family }).count(text)).toBeGreaterThan(0);
    expect(() => createHeuristicEstimator({ lexicalScale: 0 })).toThrow(/lexicalScale/);
    expect(() => createHeuristicEstimator({ algorithm: "nope" as never })).toThrow(/algorithm/);
  });

  it("returns 0 for empty text and at least 1 otherwise", () => {
    expect(lexicalCount("")).toBe(0);
    expect(lexicalCount(" ")).toBe(1);
  });

  it("keeps truncateContent inside its limit for mixed scripts", () => {
    const estimator = createHeuristicEstimator({ model: "gpt" });
    const text = `${SAMPLES.cjk}${SAMPLES.code}${SAMPLES.emoji}`.repeat(20);
    for (const limit of [5, 20, 80]) {
      const result = truncateContent(text, estimator, limit);
      expect(result.truncated).toBe(true);
      expect(estimator.count(result.content)).toBeLessThanOrEqual(limit);
    }
  });
});

describe("createTokenizerEstimator", () => {
  it("wraps an exact encode() and caches counts", () => {
    let calls = 0;
    const estimator = createTokenizerEstimator({
      name: "o200k",
      encode: (text) => {
        calls += 1;
        return o200k(text);
      },
    });
    expect(estimator.name).toBe("o200k");
    expect(estimator.count("hello world")).toBe(o200k("hello world").length);
    estimator.count("hello world");
    expect(calls).toBe(1);
    expect(estimator.stats()).toMatchObject({ hits: 1, misses: 1, fallbacks: 0, cached: 1 });
    estimator.clearCache();
    expect(estimator.stats().cached).toBe(0);
  });

  it("evicts the least recently used entry when the cache is full", () => {
    const estimator = createTokenizerEstimator({ name: "len", count: (text) => text.length, cacheSize: 2 });
    estimator.count("a");
    estimator.count("bb");
    estimator.count("a");
    estimator.count("ccc");
    expect(estimator.stats().cached).toBe(2);
    estimator.count("a");
    expect(estimator.stats().hits).toBe(2);
  });

  it("falls back to the heuristic when the tokenizer throws or returns garbage", () => {
    const errors: unknown[] = [];
    const estimator = createTokenizerEstimator({
      name: "broken",
      count: (text) => (text.startsWith("nan") ? Number.NaN : (() => { throw new Error("boom"); })()),
      onError: (error) => errors.push(error),
    });
    expect(estimator.count("hello")).toBeGreaterThan(0);
    expect(estimator.count("nan value")).toBeGreaterThan(0);
    expect(estimator.stats().fallbacks).toBe(2);
    expect(errors).toHaveLength(2);
  });

  it("plugs into a guard and validates its options", () => {
    const tokenizer = createTokenizerEstimator({ name: "o200k", encode: o200k });
    const guard = new ContextGuard({ maxTokens: 1000, tokenizer });
    guard.addMessage({ role: "user", content: "hello world" });
    expect(guard.options.estimator).toBe("o200k");
    expect(() => createTokenizerEstimator({ name: "x" })).toThrow(/count/);
    expect(() => createTokenizerEstimator({ name: "", count: () => 1 })).toThrow(/name/);
    expect(() => createTokenizerEstimator({ name: "x", count: () => 1, cacheSize: -1 })).toThrow(/cacheSize/);
  });
});
