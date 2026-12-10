/**
 * Package version, in one place.
 *
 * `package.json`, the CLI and the MCP server must agree. Import this constant
 * instead of repeating the number. `test/cli.test.ts` compares the CLI answer
 * with `package.json`, so a stale constant fails the suite.
 */
export const PACKAGE_VERSION = "0.5.0";
