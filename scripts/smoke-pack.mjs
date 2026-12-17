/**
 * Install the packed tarball in a clean temporary project and use it the way a
 * consumer would:
 *
 * - `import` every entry point from ESM and `require` it from CJS;
 * - type-check an `.mts` and a `.cts` consumer with `tsc --module nodenext`
 *   (no `@types/node`, so the published types must stand alone);
 * - run the installed `fcg` binary with `--help` and `--version`.
 *
 * Usage: npm run build && node scripts/smoke-pack.mjs
 * Needs no network: the package has no runtime dependencies.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const dir = mkdtempSync(join(tmpdir(), "fcg-smoke-"));
const run = (cmd, args, cwd = dir) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32" && /\.cmd$/i.test(cmd),
  });
let failed = false;
const step = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed = true;
    console.error(`FAIL ${name}\n${String(error.stdout ?? "")}${String(error.stderr ?? "")}${error.stdout ? "" : String(error.message)}`);
  }
};

try {
  const packed = JSON.parse(run(npm, ["pack", "--json", "--pack-destination", dir], root));
  const filename = Array.isArray(packed) ? packed[0]?.filename : packed?.filename;
  if (!filename) throw new Error(`npm pack --json returned no filename: ${JSON.stringify(packed)}`);
  const tarball = join(dir, filename);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fcg-smoke", private: true, version: "0.0.0" }));
  run(npm, ["install", "--no-audit", "--no-fund", "--no-package-lock", "--ignore-scripts", tarball]);

  writeFileSync(
    join(dir, "esm.mjs"),
    `import { ContextGuard, fitMessages, parseTokenCount } from "freebuff-context-guard";
import { JsonFileStore } from "freebuff-context-guard/node";
import { run, EXIT_CODES } from "freebuff-context-guard/cli";
const guard = new ContextGuard({ maxTokens: parseTokenCount("1k") });
guard.addMessage({ role: "user", content: "hello" });
const fit = fitMessages([{ role: "user", content: "hi" }], { maxTokens: 100 });
if (guard.stats().items !== 1 || fit.messages.length !== 1) throw new Error("esm: unexpected result");
if (typeof JsonFileStore !== "function" || typeof run !== "function" || EXIT_CODES.ok !== 0) throw new Error("esm: missing export");
`,
  );
  writeFileSync(
    join(dir, "cjs.cjs"),
    `const { ContextGuard, fitMessages } = require("freebuff-context-guard");
const { JsonFileStore } = require("freebuff-context-guard/node");
const { run } = require("freebuff-context-guard/cli");
const guard = new ContextGuard({ maxTokens: 1000 });
guard.addMessage({ role: "user", content: "hello" });
if (guard.stats().items !== 1 || typeof fitMessages !== "function") throw new Error("cjs: unexpected result");
if (typeof JsonFileStore !== "function" || typeof run !== "function") throw new Error("cjs: missing export");
if (require("freebuff-context-guard/package.json").version !== ${JSON.stringify(pkg.version)}) throw new Error("cjs: version");
`,
  );
  const typed = `import { ContextGuard, fitMessages, type ExportReport, type GuardStats } from "freebuff-context-guard";
import { JsonFileStore, type GuardStore } from "freebuff-context-guard/node";
import { parseArgs } from "freebuff-context-guard/cli";
const guard: ContextGuard = new ContextGuard({ maxTokens: 1000, maxOutputTokens: 200 });
const stats: GuardStats = guard.stats();
const report: ExportReport = guard.exportWithReport();
const store: GuardStore = new JsonFileStore("state");
const fit = fitMessages([{ role: "user" as const, content: "hi" }], { maxTokens: 100 });
const n: number = stats.reserved + report.tokens.used + fit.messages.length;
void [n, store, parseArgs];
`;
  writeFileSync(join(dir, "types.mts"), typed);
  writeFileSync(join(dir, "types.cts"), typed);
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "es2022", strict: true, noEmit: true, skipLibCheck: false, types: [] },
      files: ["types.mts", "types.cts"],
    }),
  );

  step("ESM import (., ./node, ./cli)", () => run(process.execPath, ["esm.mjs"]));
  step("CJS require (., ./node, ./cli, ./package.json)", () => run(process.execPath, ["cjs.cjs"]));
  step("tsc --module nodenext (.mts + .cts, no @types/node)", () => run(process.execPath, [tsc, "-p", "tsconfig.json"]));
  const bin = join(dir, "node_modules", ".bin", process.platform === "win32" ? "fcg.cmd" : "fcg");
  step("fcg --help", () => {
    if (!run(bin, ["--help"]).includes("fcg")) throw new Error("help text missing");
  });
  step("fcg --version", () => {
    const out = run(bin, ["--version"]).trim();
    if (!out.includes(pkg.version)) throw new Error(`expected ${pkg.version}, got ${out}`);
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failed) {
  console.error("smoke test failed");
  process.exit(1);
}
console.log(`smoke test passed (${pkg.name}@${pkg.version})`);
