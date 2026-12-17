import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { UnknownStrategyError, InvalidBudgetError, CliUsageError } from "../src/index.js";
import { EXIT_CODES, exitCodeFor, helpText, parseArgs } from "../src/cli.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const cjsCli = fileURLToPath(new URL("../dist/cli.cjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "fcg-cmd-"));

const trace = [
  { role: "system", content: "You are a coding agent." },
  { role: "user", content: "Fix the failing test in src/auth.ts" },
  { type: "tool_result", tool: "shell", content: "Error: expected 200, got 500\n".repeat(30), isError: true },
  { type: "tool_result", tool: "shell", content: "Error: expected 200, got 500\n".repeat(30), isError: true },
  { role: "assistant", content: "I will patch parseToken." },
].map((line) => JSON.stringify(line)).join("\n");

function fcg(args: string[], input = "", bin = cli): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [bin, ...args], { input, encoding: "utf8", timeout: 20_000, cwd: dir });
  return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

describe("CLI parsing", () => {
  it("accepts --flag=value, commands and kind budgets", () => {
    const options = parseArgs(["inspect", "--tokens=900", "--kind-budget", "tool-result=200", "--dedupe", "--protect-system", "--strict", "trace.jsonl"]);
    expect(options.command).toBe("inspect");
    expect(options.tokens).toBe(900);
    expect(options.kindBudgets).toEqual({ "tool-result": 200 });
    expect(options.dedupe && options.protectSystem && options.strict).toBe(true);
    expect(options.input).toBe("trace.jsonl");
    expect(parseArgs(["help", "doctor"]).helpTopic).toBe("doctor");
    // A file named like a command, after another positional, is a file.
    expect(parseArgs(["trim", "inspect"]).input).toBe("inspect");
    expect(parseArgs(["--", "doctor"]).input).toBe("doctor");
  });

  it("rejects bad values with usage errors", () => {
    expect(() => parseArgs(["--kind-budget", "nope=1"])).toThrow(CliUsageError);
    expect(() => parseArgs(["--pretty=1"])).toThrow(/does not take a value/);
    expect(() => parseArgs(["--tokens", ""])).toThrow(/positive integer/);
    expect(() => parseArgs(["help", "nope"])).toThrow(/Unknown command/);
  });

  it("maps configuration errors to exit code 2", () => {
    expect(exitCodeFor(new UnknownStrategyError("x", []))).toBe(EXIT_CODES.usage);
    expect(exitCodeFor(new InvalidBudgetError("x"))).toBe(EXIT_CODES.usage);
    expect(exitCodeFor(new Error("disk"))).toBe(EXIT_CODES.runtime);
  });

  it("has per-command help", () => {
    expect(helpText("inspect")).toContain("fcg inspect");
    expect(helpText()).toContain("Exit codes");
  });
});

describe("CLI commands", () => {
  it("inspect shows keep and drop decisions without trimming", () => {
    const result = fcg(["inspect", "--tokens", "150", "--no-config"], trace);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/DROP\s+token-budget/);
    expect(result.stdout).toMatch(/would keep \d+\/5 items/);
  });

  it("inspect --json prints stats, plan and explanations", () => {
    const result = fcg(["inspect", "--json", "--tokens", "150", "--no-config"], trace);
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { format: string; stats: { items: number }; plan: { drop: string[] }; explain: { message: string }[] };
    expect(payload.format).toBe("inspect");
    expect(payload.stats.items).toBe(5);
    expect(payload.plan.drop.length).toBeGreaterThan(0);
    expect(payload.explain[0]?.message).toEqual(expect.any(String));
  });

  it("dedupe and kind budgets work from the command line", () => {
    const result = fcg(["--json", "--dedupe", "--kind-budget=tool-result=60", "--tokens", "100000", "--no-config"], trace);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as { droppedByReason: Record<string, number> };
    expect(report.droppedByReason.duplicate).toBe(1);
    expect(report.droppedByReason["kind-budget"]).toBe(1);
  });

  it("doctor reports checks and fails on a broken config", () => {
    const ok = fcg(["doctor", "--no-config", "--json"]);
    expect(ok.status).toBe(0);
    const payload = JSON.parse(ok.stdout) as { ok: boolean; checks: { name: string }[] };
    expect(payload.ok).toBe(true);
    expect(payload.checks.map((check) => check.name)).toEqual(expect.arrayContaining(["node", "config", "estimator"]));
    const broken = join(dir, "broken.json");
    writeFileSync(broken, "{ nope");
    const failed = fcg(["doctor", "--config", broken]);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toMatch(/FAIL config/);
  });

  it("exits 2 with a JSON error for an unknown strategy in --json mode", () => {
    const result = fcg(["--json", "--strategy", "nope", "--no-config"], trace);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ error: { code: "ERR_UNKNOWN_STRATEGY" } });
  });

  it("exits 3 with --strict when pinned items overflow the budget", () => {
    const result = fcg(["--strict", "--protect-system", "--tokens", "5", "--no-config"], trace);
    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(/exceed the budget/);
    expect(fcg(["--protect-system", "--tokens", "5", "--no-config"], trace).status).toBe(0);
  });

  it("reads multi-byte stdin intact", () => {
    const input = JSON.stringify([{ role: "user", content: "漢字🚀".repeat(5000) }]);
    const result = fcg(["--json", "--tokens", "1000000", "--no-config"], input);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as { items: { content: string }[] };
    expect(report.items[0]?.content).toBe("漢字🚀".repeat(5000));
  });

  it("runs from the CommonJS build and through a symlink", () => {
    expect(fcg(["--version"], "", cjsCli).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    const link = join(dir, "fcg-link");
    try {
      symlinkSync(cli, link);
    } catch (error) {
      // Windows without Developer Mode / admin privileges refuses file symlinks.
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    expect(fcg(["--version"], "", link).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("does not run when a user script named cli.js imports it", () => {
    const script = join(dir, "cli.mjs");
    writeFileSync(script, `import ${JSON.stringify(pathToFileURL(cli).href)};\nconsole.log("user script ran");\n`);
    const result = spawnSync(process.execPath, [script, "--version"], { encoding: "utf8", cwd: dir });
    expect(result.stdout.trim()).toBe("user script ran");
    expect(result.status).toBe(0);
  });
});
