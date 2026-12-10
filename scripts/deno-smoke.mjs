/**
 * Deno smoke test.
 *
 * Why this file exists: the README says the library runs on Deno and uses no
 * Node built-ins. CI runs this script with Deno against the built ESM bundle,
 * so a Node-only import cannot slip into `dist/index.js` without failing a
 * check. The script needs no network and no npm cache: it imports one local
 * file.
 */

const moduleUrl = new URL("../dist/index.js", import.meta.url).href;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function fail(error) {
  const text = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(text);
  if (typeof Deno !== "undefined") Deno.exit(1);
  else process.exit(1);
}

try {
  const mod = await import(moduleUrl);
  const { ContextGuard, toChatMessages, parseDeviceStream } = mod;
  assert(typeof ContextGuard === "function", "ContextGuard is not exported as a function.");
  assert(typeof toChatMessages === "function", "toChatMessages is not exported as a function.");
  assert(typeof parseDeviceStream === "function", "parseDeviceStream is not exported as a function.");

  const guard = new ContextGuard({ maxTokens: 500, strategy: "composite", model: "gpt" });
  guard.addMessage({ role: "system", content: "You are a coding agent.", pinned: true });
  guard.addFileChunk({
    path: "src/auth.ts",
    content: "export function parseToken(input: string) { return null; }",
    symbol: "parseToken",
  });
  guard.addImage({ url: "https://example.com/login.png", content: "login screen", detail: "low" });
  guard.addMessage({ role: "user", content: "The login test fails with 401." });

  const report = guard.exportWithReport();
  assert(report.items.length > 0, "exportWithReport returned no items.");
  assert(report.tokens.used > 0, "exportWithReport counted no tokens.");
  assert(
    toChatMessages(report.items).length === report.items.length,
    "toChatMessages does not return one message per item.",
  );

  const stream = parseDeviceStream(
    ['{"text":"open the failing test","intent":"command"}', '{"text":"signal lost","intent":"error"}'].join("\n"),
  );
  assert(stream.entries.length === 2, `parseDeviceStream returned ${stream.entries.length} entries, expected 2.`);

  // The vision adapter is newer than the rest of the bundle. Check it only when
  // it is present, so this script still guards the older exports.
  if (typeof mod.toAnthropicVisionPayload === "function") {
    const payload = mod.toAnthropicVisionPayload(report.items, { cache: true });
    assert(Array.isArray(payload.messages), "toAnthropicVisionPayload did not return a messages array.");
    assert(payload.messages.length > 0, "toAnthropicVisionPayload returned no messages.");
  } else {
    console.log("deno smoke: toAnthropicVisionPayload is not present, skipped that check.");
  }

  console.log("deno smoke ok");
} catch (error) {
  fail(error);
}
