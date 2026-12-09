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
  const result = spawnSync(process.execPath, [cli, ...args], {
    input,
    encoding: "utf8",
    timeout: 20_000,
    cwd: dir,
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
});
