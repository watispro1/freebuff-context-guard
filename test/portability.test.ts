import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Portability checks.
 *
 * The README says the library runs on Deno and the browser, and that no library
 * module imports a Node built-in. These tests read the source and the built
 * bundle, so the claim cannot break without a failure.
 *
 * `src/cli.ts` and `src/mcp.ts` are excluded on purpose: both are Node-only
 * entry points, and the package documents that.
 */

const root = fileURLToPath(new URL("..", import.meta.url));
const srcDir = join(root, "src");
const distEsm = join(root, "dist", "index.js");
const distCjs = join(root, "dist", "index.cjs");

/** Node built-in module names that must never appear in library code. */
const NODE_BUILTINS = [
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "crypto",
  "dgram",
  "dns",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "worker_threads",
  "zlib",
];

/** A specifier check: `from "x"`, `import("x")` or `require("x")`. */
function specifierPattern(names: string): RegExp {
  return new RegExp(`(?:from\\s*|import\\s*\\(\\s*|require\\s*\\(\\s*)["'](?:${names})["']`);
}

/** Every check the source scan applies. Each entry is named in a failure. */
const SOURCE_RULES: readonly { label: string; pattern: RegExp }[] = [
  { label: "node: specifier", pattern: specifierPattern("node:") },
  { label: "bare built-in specifier", pattern: specifierPattern(NODE_BUILTINS.join("|")) },
  { label: "CommonJS require() call", pattern: /\brequire\s*\(/ },
  {
    label: "Node process global",
    pattern: /\bprocess\.(?:env|argv|exit|cwd|stdout|stderr|stdin|platform|on)\b/,
  },
  { label: "Node-only __dirname", pattern: /\b__dirname\b/ },
  { label: "Node-only __filename", pattern: /\b__filename\b/ },
];

/** The subset that also applies to a built bundle, which may use its own helpers. */
const BUNDLE_RULES: readonly { label: string; pattern: RegExp }[] = [
  { label: "node: specifier", pattern: specifierPattern("node:") },
  { label: "bare built-in specifier", pattern: specifierPattern(NODE_BUILTINS.join("|")) },
];

/**
 * Remove `//` and block comments while keeping string literals intact.
 *
 * Doc comments mention names such as `node:fs`, so they must not count as an
 * import. A template literal is treated as one string; the library uses none
 * that contain a comment marker.
 */
function stripComments(text: string): string {
  let output = "";
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const character = text.charAt(i);
    const next = text.charAt(i + 1);
    if (quote !== null) {
      output += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      output += character;
      continue;
    }
    if (character === "/" && next === "/") {
      while (i < text.length && text.charAt(i) !== "\n") i += 1;
      i -= 1;
      continue;
    }
    if (character === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text.charAt(i) === "*" && text.charAt(i + 1) === "/")) i += 1;
      i += 1;
      continue;
    }
    output += character;
  }
  return output;
}

/** Source files that must stay portable. */
function librarySourceFiles(): string[] {
  const files: string[] = [];
  const directories = [srcDir, join(srcDir, "scoring")];
  for (const directory of directories) {
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".ts")) continue;
      if (name === "cli.ts" || name === "mcp.ts") continue;
      files.push(join(directory, name));
    }
  }
  return files;
}

/** Human-readable list of the rules a text breaks. */
function violations(text: string, rules: readonly { label: string; pattern: RegExp }[]): string[] {
  const code = stripComments(text);
  return rules.filter((rule) => rule.pattern.test(code)).map((rule) => rule.label);
}

const hasEsm = existsSync(distEsm);
const hasCjs = existsSync(distCjs);

describe("portability", () => {
  it("keeps every library module free of Node built-ins", () => {
    const files = librarySourceFiles();
    expect(files.length).toBeGreaterThan(5);
    const failures = files
      .map((file) => ({ file, found: violations(readFileSync(file, "utf8"), SOURCE_RULES) }))
      .filter((entry) => entry.found.length > 0)
      .map((entry) => `${entry.file}: ${entry.found.join(", ")}`);
    expect(failures).toEqual([]);
  });

  it.skipIf(!hasEsm)("does not import a Node built-in into the built ESM bundle", () => {
    expect(violations(readFileSync(distEsm, "utf8"), BUNDLE_RULES)).toEqual([]);
  });

  it.skipIf(!hasCjs)("does not import a Node built-in into the built CJS bundle", () => {
    expect(violations(readFileSync(distCjs, "utf8"), BUNDLE_RULES)).toEqual([]);
  });

  it.skipIf(!hasEsm)("keeps the library entry importable: no shebang, and ContextGuard loads", async () => {
    const source = readFileSync(distEsm, "utf8");
    expect(source.startsWith("#!")).toBe(false);
    const href = new URL("../dist/index.js", import.meta.url).href;
    const loaded: unknown = await import(href);
    const exported = loaded as { ContextGuard?: unknown };
    expect(typeof exported.ContextGuard).toBe("function");
  });
});
