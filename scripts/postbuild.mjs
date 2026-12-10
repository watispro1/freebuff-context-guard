/**
 * Add the executable shebang to the CLI bundle and mark it executable.
 * tsup does not preserve the shebang reliably for both output formats.
 */
import { chmodSync, readFileSync, writeFileSync, existsSync } from "node:fs";

const files = ["dist/cli.js", "dist/cli.cjs", "dist/mcp.js", "dist/mcp.cjs"];
for (const file of files) {
  if (!existsSync(file)) continue;
  const source = readFileSync(file, "utf8");
  if (!source.startsWith("#!")) writeFileSync(file, `#!/usr/bin/env node\n${source}`);
  chmodSync(file, 0o755);
}
