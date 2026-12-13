import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "fcg-cli-"));

const transcript = [
  { type: "system", content: "You are a coding agent." },
  { role: "user", content: "Fix the failing test in src/auth.ts" },
  { type: "file", path: "src/auth.ts", content: "export function parseToken() { return null; }" },
  { type: "tool_result", tool: "shell", content: "Error: expected 200, got 500", isError: true },
  { type: "plan", content: "Patch parseToken" },
  { type: "meta", elapsed: 12 },
].map((line) => JSON.stringify(line)).join("\n");

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function fcg(args: string[], input = ""): CliResult {
  return fcgIn(dir, args, input);
}

function fcgIn(cwd: string, args: string[], input = ""): CliResult {
  const result = spawnSync(process.execPath, [cli, ...args], {
    input,
    encoding: "utf8",
    timeout: 20_000,
    cwd,
  });
  return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

describe("fcg CLI", () => {
  it("prints trimmed JSON from a JSONL trace", () => {
    const file = join(dir, "trace.jsonl");
    writeFileSync(file, transcript);
    const result = fcg(["--input", file, "--tokens", "100000", "--out", "json"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as {
      format: string;
      items: { kind: string; content: string }[];
      tokens: { used: number; budget: number };
      warnings: string[];
    };
    expect(output.format).toBe("json");
    expect(output.items).toHaveLength(5);
    expect(output.items[0]?.content).toContain("coding agent");
    expect(output.tokens.budget).toBe(100000);
    expect(output.tokens.used).toBeLessThanOrEqual(100000);
  });

  it("prints a prompt-ready text block", () => {
    const file = join(dir, "trace.json");
    writeFileSync(file, JSON.stringify({ items: JSON.parse(`[${transcript.split("\n").join(",")}]`) }));
    const result = fcg(["--input", file, "--out", "text"]);
    expect(result.status).toBe(0);
    expect(result.stdout.startsWith("[system]")).toBe(true);
    expect(result.stdout).toContain("[file src/auth.ts]");
    expect(result.stdout).toContain("[tool-result shell (error)]");
  });

  it("pins a path and keeps it under a tiny budget", () => {
    const file = join(dir, "trace-pin.jsonl");
    writeFileSync(file, transcript);
    const result = fcg([
      "--input", file,
      "--strategy", "importance",
      "--tokens", "40",
      "--pin", "src/auth.ts",
      "--out", "json",
    ]);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { items: { kind: string; pinned: boolean; path?: string }[] };
    const pinned = output.items.find((item) => item.kind === "file" && item.path === "src/auth.ts");
    expect(pinned?.pinned).toBe(true);
  });

  it("saves and loads state", () => {
    const file = join(dir, "trace-state.jsonl");
    const state = join(dir, "state.json");
    writeFileSync(file, transcript);
    const saved = fcg(["--input", file, "--tokens", "100000", "--save", state, "--out", "json"]);
    expect(saved.status).toBe(0);
    const stateText = readFileSync(state, "utf8");
    expect(JSON.parse(stateText).version).toBe(1);
    const loaded = fcg(["--load", state, "--out", "json"]);
    expect(loaded.status).toBe(0);
    const output = JSON.parse(loaded.stdout) as { items: unknown[] };
    expect(output.items).toHaveLength(5);
  });

  it("supports composite strategy, goal and model flags", () => {
    const file = join(dir, "trace-composite.jsonl");
    writeFileSync(file, transcript);
    const result = fcg([
      "--input", file,
      "--strategy", "composite",
      "--goal", "auth token parser",
      "--model", "claude",
      "--tokens", "100000",
      "--out", "json",
    ]);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { strategy: string; model: string };
    expect(output.strategy).toBe("composite");
    expect(output.model).toBe("claude");
  });

  it("exits 2 with a line number for invalid JSONL", () => {
    const file = join(dir, "broken.jsonl");
    writeFileSync(file, '{"role":"user","content":"ok"}\nnot json\n');
    const result = fcg(["--input", file]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Line 2");
  });

  it("exits 2 for an unknown flag and 0 for --help", () => {
    expect(fcg(["--nope"]).status).toBe(2);
    const help = fcg(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage");
  });

  it("prints the current version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(fcg(["--version"]).stdout.trim()).toBe(pkg.version);
  });

  it("supports --json as an alias and --explain accounting", () => {
    const file = join(dir, "trace-json.jsonl");
    writeFileSync(file, transcript);
    const result = fcg(["--input", file, "--tokens", "100000", "--json", "--explain"]);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { format: string; tokens: { budget: number } };
    expect(output.format).toBe("json");
    expect(output.tokens.budget).toBe(100000);
    expect(result.stderr).toContain("kept");
    expect(result.stderr).toContain("tokens");
  });

  it("reads stdin when the file name is -", () => {
    const result = fcg(["--json", "--tokens", "100000", "-"], transcript);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { items: unknown[] };
    expect(output.items).toHaveLength(5);
  });

  it("reads .fcgrc and lets flags override it", () => {
    const configDir = mkdtempSync(join(tmpdir(), "fcg-auto-"));
    writeFileSync(
      join(configDir, ".fcgrc"),
      JSON.stringify({ tokens: 5, strategy: "importance", pin: ["src/auth.ts"], out: "json" }),
    );
    const file = join(configDir, "trace.jsonl");
    writeFileSync(file, transcript);

    const fromConfig = fcgIn(configDir, ["--input", file]);
    expect(fromConfig.status).toBe(0);
    const output = JSON.parse(fromConfig.stdout) as {
      strategy: string;
      tokens: { budget: number };
      items: { pinned: boolean; path?: string }[];
    };
    expect(output.tokens.budget).toBe(5);
    expect(output.strategy).toBe("importance");
    expect(output.items.some((item) => item.pinned && item.path === "src/auth.ts")).toBe(true);

    const overridden = fcgIn(configDir, ["--input", file, "--tokens", "100000"]);
    expect(overridden.status).toBe(0);
    expect((JSON.parse(overridden.stdout) as { tokens: { budget: number } }).tokens.budget).toBe(100000);
  });

  it("skips config discovery with --no-config", () => {
    const configDir = mkdtempSync(join(tmpdir(), "fcg-none-"));
    writeFileSync(join(configDir, ".fcgrc"), JSON.stringify({ tokens: 5 }));
    const file = join(configDir, "trace.jsonl");
    writeFileSync(file, transcript);
    const result = fcgIn(configDir, ["--input", file, "--no-config", "--json"]);
    expect(result.status).toBe(0);
    expect((JSON.parse(result.stdout) as { tokens: { budget: number } }).tokens.budget).toBe(4000);
  });

  it("loads an explicit config file", () => {
    const configDir = mkdtempSync(join(tmpdir(), "fcg-explicit-"));
    const config = join(configDir, "custom.json");
    writeFileSync(config, JSON.stringify({ tokens: 1234, out: "json" }));
    const file = join(dir, "trace-explicit.jsonl");
    writeFileSync(file, transcript);
    const result = fcg(["--input", file, "--config", config]);
    expect(result.status).toBe(0);
    expect((JSON.parse(result.stdout) as { tokens: { budget: number } }).tokens.budget).toBe(1234);
  });

  it("exits 2 for an invalid or missing config file", () => {
    const configDir = mkdtempSync(join(tmpdir(), "fcg-bad-"));
    const config = join(configDir, "bad.json");
    writeFileSync(config, '{"tokns": 1}');
    const invalid = fcg(["--config", config, "--json"]);
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain("bad.json");
    expect(invalid.stderr).toContain("Unknown key");

    const missing = fcg(["--config", join(configDir, "nope.json"), "--json"]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("Cannot read config file");
  });

  it("cuts file content with --max-item-tokens", () => {
    const file = join(dir, "trace-big.jsonl");
    writeFileSync(file, JSON.stringify({ type: "file", path: "src/big.ts", content: `HEAD ${"x".repeat(4000)} TAIL` }));
    const result = fcg(["--input", file, "--json", "--tokens", "100000", "--max-item-tokens", "20"]);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as {
      items: { kind: string; content: string; meta: Record<string, unknown> }[];
    };
    const item = output.items.find((entry) => entry.kind === "file");
    expect(item?.meta.truncated).toBe(true);
    expect(item?.content).toContain("HEAD");
    expect(item?.content).toContain("TAIL");
    expect(item?.content.length).toBeLessThan(400);
  });

  it("accepts --offload and still reports the drops", () => {
    const file = join(dir, "trace-offload.jsonl");
    writeFileSync(file, transcript);
    const result = fcg(["--input", file, "--json", "--tokens", "1", "--offload", "2"]);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { dropped: unknown[]; tokens: { overflow: number } };
    expect(output.dropped.length).toBeGreaterThan(0);
    expect(output.tokens.overflow).toBeGreaterThanOrEqual(0);
  });

  it("keeps one excerpt per path with --replace-files", () => {
    const file = join(dir, "trace-replace.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "file", path: "src/a.ts", content: "old" }),
        JSON.stringify({ type: "file", path: "src/a.ts", content: "new" }),
        JSON.stringify({ type: "file", path: "src/b.ts", content: "other" }),
      ].join("\n"),
    );
    const result = fcg(["--input", file, "--json", "--tokens", "100000", "--replace-files"]);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { items: { kind: string; content: string }[] };
    expect(output.items.filter((item) => item.kind === "file").map((item) => item.content)).toEqual(["new", "other"]);
  });

  it("reads a device stream with --format device", () => {
    const file = join(dir, "device.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ text: "open the failing test", intent: "command" }),
        JSON.stringify({ text: "signal lost", intent: "error", source: "n1" }),
      ].join("\n"),
    );
    const result = fcg(["--input", file, "--json", "--tokens", "100000", "--format", "device"]);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { items: { kind: string; meta: Record<string, unknown> }[] };
    expect(output.items.map((item) => item.kind)).toEqual(["message", "tool-result"]);
    expect(output.items[0]?.meta.intent).toBe("command");
  });

  it("rejects a negative --offload", () => {
    expect(fcg(["--offload", "-1"]).status).toBe(2);
  });

  it("applies --pin-priority to pinned items", () => {
    const file = join(dir, "trace-priority.jsonl");
    writeFileSync(file, transcript);
    const result = fcg([
      "--input", file,
      "--json",
      "--tokens", "100000",
      "--pin", "src/auth.ts",
      "--pin-priority", "4",
    ]);
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as {
      items: { kind: string; path?: string; priority?: number; pinned: boolean }[];
    };
    const pinned = output.items.find((item) => item.kind === "file" && item.path === "src/auth.ts");
    expect(pinned?.pinned).toBe(true);
    expect(pinned?.priority).toBe(4);
  });
});
