import { defineConfig } from "tsup";
import type { Plugin } from "esbuild";

/**
 * The CLI imports the library through the package's own main entry instead of
 * bundling a second copy of it. Every relative import made by `src/cli.ts`
 * becomes an external import of `./index.js` (ESM) or `./index.cjs` (CJS),
 * which sit next to `cli.js` / `cli.cjs` in `dist/`. Everything the CLI uses is
 * re-exported by `src/index.ts`; `scripts/check-dist.mjs` checks the CLI runs.
 */
const cliUsesMainEntry: Plugin = {
  name: "cli-uses-main-entry",
  setup(build) {
    // With treeshake on, tsup runs esbuild as ESM for both formats and converts
    // to CJS afterwards, so the real output format comes from tsup's
    // TSUP_FORMAT define rather than from esbuild's own `format` option.
    const format = JSON.parse(build.initialOptions.define?.TSUP_FORMAT ?? "null") as string | null;
    if (format !== "esm" && format !== "cjs") throw new Error(`cli-uses-main-entry: unexpected format ${String(format)}`);
    const target = format === "cjs" ? "./index.cjs" : "./index.js";
    build.onResolve({ filter: /^\.\.?\// }, (args) => {
      if (!/[\\/]src[\\/]cli\.ts$/.test(args.importer)) return undefined;
      return { path: target, external: true };
    });
  },
};

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
    node: "src/node.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  // No source maps in the package: they doubled its size and point at sources
  // that are not shipped.
  sourcemap: false,
  target: "node20",
  splitting: false,
  shims: true,
  treeshake: true,
  esbuildPlugins: [cliUsesMainEntry],
  outExtension: ({ format }) => ({ js: format === "cjs" ? ".cjs" : ".js" }),
});
