import { describe, expect, it } from "vitest";
import { CliConfigError, parseConfig, stripJsonComments } from "../src/index.js";

describe("CLI config files", () => {
  it("parses config keys and aliases with comments", () => {
    const config = parseConfig(
      `{
        // budget and limits
        "budget": 2048,
        "max-items": 12,
        "strategy": "composite",
        "model": "claude",
        "goal": "fix the auth test",
        "format": "jsonl",
        "output": "json",
        "pretty": true,
        "explain": true,
        "pin": "src/auth.ts",
        "pin-symbols": ["parseToken"],
        "terms": ["401"],
        "pin-priority": 3
      }`,
      ".fcgrc",
    );
    expect(config).toEqual({
      tokens: 2048,
      maxItems: 12,
      strategy: "composite",
      model: "claude",
      goal: "fix the auth test",
      format: "jsonl",
      out: "json",
      pretty: true,
      explain: true,
      pins: ["src/auth.ts"],
      pinSymbols: ["parseToken"],
      terms: ["401"],
      pinPriority: 3,
    });
  });

  it("parses reserve, dedupe and price keys", () => {
    const config = parseConfig('{"tokens":100,"reserve-output":30,"dedupe":true,"price":2.5}');
    expect(config.reserveOutputTokens).toBe(30);
    expect(config.dedupe).toBe(true);
    expect(config.pricePerMillion).toBe(2.5);
    expect(() => parseConfig('{"price": -1}')).toThrowError(CliConfigError);
    expect(() => parseConfig('{"reserve-output": -1}')).toThrowError(CliConfigError);
  });

  it("keeps arrays and defaults empty", () => {
    const config = parseConfig('{"pins": ["a.ts", "b.ts"], "symbols": ["parseToken"], "term": "x", "maxTokens": 100}');
    expect(config.pins).toEqual(["a.ts", "b.ts"]);
    expect(config.pinSymbols).toEqual(["parseToken"]);
    expect(config.terms).toEqual(["x"]);
    expect(config.tokens).toBe(100);
    expect(parseConfig("{}")).toEqual({ pins: [], pinSymbols: [], terms: [] });
  });

  it("does not strip comment markers inside strings", () => {
    expect(stripJsonComments('{"goal": "http://example.com/a/*b*/"}')).toBe('{"goal": "http://example.com/a/*b*/"}');
    expect(stripJsonComments('{"a": 1} // tail')).toBe('{"a": 1} \n');
  });

  it("rejects unknown keys with the source name", () => {
    try {
      parseConfig('{"tokns": 100}', "my.fcgrc");
      throw new Error("expected to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(CliConfigError);
      expect((error as Error).message).toContain("my.fcgrc");
      expect((error as Error).message).toContain("tokns");
    }
  });

  it("parses maxItemTokens, offload, replaceFiles and the device format", () => {
    const config = parseConfig('{"max-item-tokens": 120, "offload": 0, "replace-files": true, "format": "device"}');
    expect(config.maxItemTokens).toBe(120);
    expect(config.offload).toBe(0);
    expect(config.replaceFiles).toBe(true);
    expect(config.format).toBe("device");
    expect(() => parseConfig('{"maxItemTokens": 0}')).toThrowError(/positive integer/);
    expect(() => parseConfig('{"offload": -1}')).toThrowError(/non-negative/);
    expect(() => parseConfig('{"replaceFiles": "yes"}')).toThrowError(/replaceFiles/);
  });

  it("rejects invalid JSON", () => {
    expect(() => parseConfig("{nope}")).toThrowError(/Invalid JSON/);
  });

  it("rejects invalid values", () => {
    expect(() => parseConfig('{"tokens": 0}')).toThrowError(/positive integer/);
    expect(() => parseConfig('{"maxItems": 1.5}')).toThrowError(/positive integer/);
    expect(() => parseConfig('{"model": "nope"}')).toThrowError(/model/);
    expect(() => parseConfig('{"out": "yaml"}')).toThrowError(/out/);
    expect(() => parseConfig('{"format": "xml"}')).toThrowError(/format/);
    expect(() => parseConfig('{"pin": 42}')).toThrowError(/pin/);
    expect(() => parseConfig('{"pretty": "yes"}')).toThrowError(/pretty/);
    expect(() => parseConfig('{"pinPriority": 1.5}')).toThrowError(/integer/);
  });
});
