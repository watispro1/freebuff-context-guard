import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  MCP_TOOLS,
  handleMcpRequest,
  runMcpServer,
} from "../src/mcp.js";

const transcript = [
  { type: "system", content: "You are a coding agent." },
  { role: "user", content: "Fix the failing test in src/auth.ts" },
  { type: "file", path: "src/auth.ts", content: "export function parseToken() { return null; }" },
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

interface JsonRpcResponse {
  jsonrpc: string;
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface ToolTextResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

function request(method: string, params?: unknown, id: unknown = 1): Record<string, unknown> {
  return params === undefined
    ? { jsonrpc: "2.0", id, method }
    : { jsonrpc: "2.0", id, method, params };
}

function asResponse(value: unknown): JsonRpcResponse {
  return value as JsonRpcResponse;
}

function toolResult(value: unknown): ToolTextResult {
  const response = asResponse(value);
  expect(response.error).toBeUndefined();
  return response.result as unknown as ToolTextResult;
}

function resultText(value: unknown): string {
  return toolResult(value).content[0]?.text ?? "";
}

describe("MCP server", () => {
  it("answers initialize with the protocol version and server info", async () => {
    const response = asResponse(await handleMcpRequest(request("initialize")));
    expect(response.id).toBe(1);
    expect(response.error).toBeUndefined();
    expect(response.result?.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(response.result?.serverInfo).toEqual(MCP_SERVER_INFO);
    expect(response.result?.capabilities).toEqual({ tools: {} });
    expect(typeof response.result?.instructions).toBe("string");
  });

  it("answers ping with an empty result", async () => {
    const response = asResponse(await handleMcpRequest(request("ping", undefined, "p1")));
    expect(response.id).toBe("p1");
    expect(response.result).toEqual({});
  });

  it("lists both tools with input schemas", async () => {
    const response = asResponse(await handleMcpRequest(request("tools/list")));
    const tools = response.result?.tools as Array<{ name: string; description: string; inputSchema: unknown }>;
    expect(tools.map((tool) => tool.name)).toEqual(["guard_trim", "guard_plan"]);
    expect(MCP_TOOLS).toHaveLength(2);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(10);
      const schema = tool.inputSchema as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      expect(Object.keys(schema.properties ?? {})).toContain("transcript");
      expect(schema.required).toContain("transcript");
    }
  });

  it("trims a transcript and appends a summary line", async () => {
    const text = resultText(
      await handleMcpRequest(
        request("tools/call", { name: "guard_trim", arguments: { transcript, tokens: 4000 } }),
      ),
    );
    expect(text).toContain("Fix the failing test in src/auth.ts");
    expect(text).toContain("[file src/auth.ts]");
    expect(text).toMatch(/kept \d+\/\d+ items, \d+\/\d+ tokens, \d+ dropped/);
  });

  it("drops items under a tiny budget and reports the count", async () => {
    const full = resultText(
      await handleMcpRequest(
        request("tools/call", { name: "guard_trim", arguments: { transcript, tokens: 4000 } }),
      ),
    );
    const text = resultText(
      await handleMcpRequest(
        request("tools/call", { name: "guard_trim", arguments: { transcript, tokens: 20 } }),
      ),
    );
    const dropped = Number(/(\d+) dropped/.exec(text)?.[1] ?? "0");
    expect(dropped).toBeGreaterThan(0);
    expect(text.length).toBeLessThan(full.length);
  });

  it("returns an isError tool result for an invalid transcript", async () => {
    const result = toolResult(
      await handleMcpRequest(
        request("tools/call", { name: "guard_trim", arguments: { transcript: "not json" } }),
      ),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text.startsWith("Error:")).toBe(true);
  });

  it("renders a keep and drop plan as a table", async () => {
    const text = resultText(
      await handleMcpRequest(
        request("tools/call", { name: "guard_plan", arguments: { transcript, tokens: 40 } }),
      ),
    );
    expect(text).toContain("DECISION");
    expect(text).toContain("LABEL");
    expect(text).toMatch(/^keep\s/m);
    expect(text).toMatch(/^drop\s/m);
    expect(text).toMatch(/kept \d+\/\d+ items/);
  });

  it("rejects an unknown method with -32601", async () => {
    const response = asResponse(await handleMcpRequest(request("nope")));
    expect(response.error?.code).toBe(-32601);
    expect(response.id).toBe(1);
  });

  it("rejects an unknown tool with -32602", async () => {
    const response = asResponse(
      await handleMcpRequest(
        request("tools/call", { name: "nope", arguments: { transcript } }),
      ),
    );
    expect(response.error?.code).toBe(-32602);
  });

  it("rejects bad tool arguments with -32602", async () => {
    const response = asResponse(
      await handleMcpRequest(request("tools/call", { name: "guard_trim", arguments: {} })),
    );
    expect(response.error?.code).toBe(-32602);
    expect(response.error?.message).toContain("transcript");
  });

  it("returns nothing for a notification", async () => {
    const response = await handleMcpRequest({ jsonrpc: "2.0", method: "tools/list" });
    expect(response).toBeUndefined();
  });

  it("reads two JSON lines from a stream and writes two responses", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    const done = runMcpServer({ input, output });
    input.write(`${JSON.stringify(request("initialize", undefined, 1))}\n`);
    input.write(`${JSON.stringify(request("tools/list", undefined, 2))}\n`);
    input.end();
    await done;
    const lines = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(lines).toHaveLength(2);
    expect(lines[0]?.id).toBe(1);
    expect(lines[0]?.result?.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(lines[1]?.id).toBe(2);
    expect(Array.isArray(lines[1]?.result?.tools)).toBe(true);
  });

  it("reports a parse error and keeps the stream alive", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    const done = runMcpServer({ input, output });
    input.write("not json\n");
    input.write(`${JSON.stringify(request("ping", undefined, 7))}\n`);
    input.end();
    await done;
    const lines = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(lines[0]?.error?.code).toBe(-32700);
    expect(lines[0]?.id).toBeNull();
    expect(lines[1]?.id).toBe(7);
    expect(lines[1]?.result).toEqual({});
  });
});
