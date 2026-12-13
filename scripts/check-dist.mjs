/**
 * Check the built package before it is packed or published.
 *
 * - every file named by `main`, `module`, `types`, `bin` and `exports` exists;
 * - the ESM and CJS entry points load and expose the same API;
 * - the CLI has a shebang, is executable and reports the package version;
 * - the CLI loads the library from the main entry instead of bundling a copy.
 *
 * Usage: npm run build && node scripts/check-dist.mjs
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const problems = [];

const files = new Set([pkg.main, pkg.module, pkg.types, ...Object.values(pkg.bin ?? {})]);
const walk = (value) => {
  if (typeof value === "string") files.add(value);
  else if (value && typeof value === "object") Object.values(value).forEach(walk);
};
walk(pkg.exports);
for (const file of files) {
  if (!file || file === "./package.json") continue;
  if (!existsSync(new URL(`../${file}`, import.meta.url))) problems.push(`missing ${file}`);
}

const esm = await import(new URL("../dist/index.js", import.meta.url).href);
const cjs = createRequire(import.meta.url)("../dist/index.cjs");
for (const name of ["ContextGuard", "createHeuristicEstimator", "createTokenizerEstimator", "createExtractiveSummarizer", "createWeightedStrategy", "planTrim"]) {
  if (typeof esm[name] !== "function") problems.push(`ESM build does not export ${name}`);
  if (typeof cjs[name] !== "function") problems.push(`CJS build does not export ${name}`);
}
const esmKeys = Object.keys(esm).sort().join(",");
const cjsKeys = Object.keys(cjs).filter((key) => key !== "default").sort().join(",");
if (esmKeys !== cjsKeys) problems.push("ESM and CJS builds export different names");

const nodeEsm = await import(new URL("../dist/node.js", import.meta.url).href);
const nodeCjs = createRequire(import.meta.url)("../dist/node.cjs");
if (typeof nodeEsm.JsonFileStore !== "function") problems.push("ESM node entry does not export JsonFileStore");
if (typeof nodeCjs.JsonFileStore !== "function") problems.push("CJS node entry does not export JsonFileStore");
for (const name of ["fitMessages", "resolveModelPreset", "MemoryStore", "createRelevanceStrategy", "createRollingSummarizer"]) {
  if (esm[name] === undefined) problems.push(`ESM build does not export ${name}`);
  if (cjs[name] === undefined) problems.push(`CJS build does not export ${name}`);
}

const bin = new URL(`../${pkg.bin.fcg}`, import.meta.url);
const binSource = readFileSync(bin, "utf8");
if (!binSource.startsWith("#!/usr/bin/env node")) problems.push("CLI has no shebang");
try {
  accessSync(bin, constants.X_OK);
} catch {
  if (process.platform !== "win32") problems.push(`CLI is not executable (mode ${statSync(bin).mode.toString(8)})`);
}
const version = execFileSync(process.execPath, [fileURLToPath(bin), "--version"], { cwd: root, encoding: "utf8" }).trim();
if (version !== pkg.version) problems.push(`CLI reports ${version}, package.json says ${pkg.version}`);

// The CLI imports the library from the main entry (see tsup.config.ts), so
// it must not carry a second copy of it.
for (const [file, entry] of [["dist/cli.js", "./index.js"], ["dist/cli.cjs", "./index.cjs"]]) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  if (!source.includes(`'${entry}'`) && !source.includes(`"${entry}"`)) problems.push(`${file} does not import ${entry}`);
  if (/\bContextGuard = class\b|class ContextGuard\b/.test(source)) problems.push(`${file} bundles its own copy of the library`);
}
const cjsVersion = execFileSync(process.execPath, [fileURLToPath(new URL("../dist/cli.cjs", import.meta.url)), "--version"], { cwd: root, encoding: "utf8" }).trim();
if (cjsVersion !== pkg.version) problems.push(`CJS CLI reports ${cjsVersion}, package.json says ${pkg.version}`);

if (problems.length > 0) {
  console.error(`check-dist: ${problems.length} problem(s)\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`check-dist: ok (${files.size} entry files, ${Object.keys(esm).length} exports, CLI ${version})`);
