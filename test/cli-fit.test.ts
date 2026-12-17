import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { completionScript, parseArgs, EXIT_CODES } from "../src/cli.js";
import { CliUsageError } from "../src/index.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "fcg-fit-"));

function fcg(args: string[], input = ""): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cli, ...args, "--no-config"], { input, encoding: "utf8", timeout: 30_000, cwd: dir });
  return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

const openai = [
  { role: "system", content: "You are a coding agent." },
  { role: "user", content: "Fix auth. ".repeat(20) },
  { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "c1", content: "file body ".repeat(200) },
  { role: "assistant", content: "Patched." },
  { role: "user", content: "Run tests." },
];

describe("fcg fit", () => {
  it("fits an OpenAI array and keeps tool pairs together", () => {
    const result = fcg(["fit", "--budget", "120", "--explain"], JSON.stringify(openai));
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as typeof openai;
    expect(out[0]).toEqual(openai[0]);
    expect(out.at(-1)).toEqual(openai.at(-1));
    const hasCall = out.some((m) => m.tool_calls);
    const hasResult = out.some((m) => m.role === "tool");
    expect(hasCall).toBe(hasResult);
    expect(result.stderr).toMatch(/kept \d+\/6 messages/);
  });

  it("keeps the request object shape, reads presets and prints a report", () => {
    const request = { model: "claude-sonnet-4", system: "Be brief.", max_tokens: 1000, messages: openai.slice(1).map((m) => ({ role: m.role === "tool" ? "user" : m.role, content: m.content ?? "" })) };
    const shaped = fcg(["fit", "--model", "claude-sonnet-4"], JSON.stringify(request));
    expect(shaped.status).toBe(0);
    const out = JSON.parse(shaped.stdout);
    expect(out.model).toBe("claude-sonnet-4");
    expect(out.system).toBe("Be brief.");
    expect(out.messages.length).toBe(request.messages.length);
    const report = JSON.parse(fcg(["fit", "--model", "gpt-4o", "--report"], JSON.stringify(openai)).stdout);
    expect(report.tokens).toMatchObject({ contextWindow: 128_000, reserved: 16_384 });
    expect(report.groups).toBe(5);
  });

  it("uses exit codes 2 (usage) and 3 (strict overflow)", () => {
    expect(fcg(["fit"], "not json").status).toBe(EXIT_CODES.usage);
    expect(fcg(["fit"], '{"x":1}').status).toBe(EXIT_CODES.usage);
    expect(fcg(["fit", "--strategy", "nope"], "[]").status).toBe(EXIT_CODES.usage);
    expect(fcg(["fit", "--budget", "10", "--strict"], JSON.stringify(openai)).status).toBe(EXIT_CODES.overflow);
    expect(fcg(["fit", "--budget", "100", "--max-output", "100"], "[]").status).toBe(EXIT_CODES.usage);
  });
});

describe("fcg models, bench, completion and budget flags", () => {
  it("lists presets", () => {
    const text = fcg(["models"]);
    expect(text.stdout).toMatch(/claude-sonnet-4\s+200000/);
    const json = JSON.parse(fcg(["models", "--json"]).stdout);
    expect(json.models["gpt-4o"].contextWindow).toBe(128_000);
  });

  it("benchmarks quickly", () => {
    const result = fcg(["bench", "--items", "500", "--json"]);
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.rows).toHaveLength(4);
    expect(payload.rows.every((row: { meanMs: number }) => row.meanMs >= 0)).toBe(true);
  });

  it("prints completion scripts", () => {
    expect(fcg(["completion", "bash"]).stdout).toContain("complete -F _fcg fcg");
    expect(completionScript("zsh")).toContain("#compdef fcg");
    expect(completionScript("fish")).toContain("complete -c fcg -l budget");
    expect(fcg(["completion", "tcsh"]).status).toBe(EXIT_CODES.usage);
    expect(fcg(["completion"]).status).toBe(EXIT_CODES.usage);
  });

  it("parses --budget shorthands, --model presets and --max-output", () => {
    expect(parseArgs(["--budget", "128k"]).tokens).toBe(128_000);
    expect(parseArgs(["--tokens=32K"]).tokens).toBe(32_768);
    const preset = parseArgs(["--model", "gpt-4o-mini-2024-07-18", "--max-output", "2k"]);
    expect(preset).toMatchObject({ model: "gpt", modelPreset: "gpt-4o-mini", maxOutputTokens: 2000 });
    expect(parseArgs(["--model", "claude"]).modelPreset).toBeUndefined();
    expect(() => parseArgs(["--model", "nope"])).toThrow(CliUsageError);
    expect(parseArgs(["--chat", "gemini"]).chat).toBe("gemini");
    expect(() => parseArgs(["--chat", "unknown"])).toThrow(CliUsageError);
    expect(() => parseArgs(["--keep-last", "-1"])).toThrow(CliUsageError);
  });

  it("inspect shows the reserve, sections and per-reason totals", () => {
    const trace = JSON.stringify([
      { role: "user", content: "a ".repeat(400) },
      { role: "user", content: "b ".repeat(400) },
      { role: "user", content: "c" },
    ]);
    const result = fcg(["inspect", "--budget", "500", "--max-output", "300"], trace);
    expect(result.stdout).toMatch(/300 reserved for output/);
    expect(result.stdout).toMatch(/drop \d+ \(token-budget \d+\/\d+t\)/);
    expect(result.stdout).toMatch(/budget\s+\[[#.]+\]/);
  });
});
