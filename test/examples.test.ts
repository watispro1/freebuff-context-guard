import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = fileURLToPath(new URL("../examples/", import.meta.url));
const scripts = readdirSync(dir).filter((name) => name.endsWith(".mjs"));

describe("examples", () => {
  it("has examples to run", () => {
    expect(scripts.length).toBeGreaterThanOrEqual(6);
  });

  for (const script of scripts) {
    it(`runs ${script} against the build`, () => {
      const result = spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8", timeout: 20_000 });
      expect(result.stderr.includes("Error:") && result.status !== 0 ? result.stderr : "").toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout.length).toBeGreaterThan(0);
    });
  }
});
