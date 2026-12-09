/**
 * Prompt formatting helpers. `export()` returns typed items; these helpers
 * turn them into shapes that LLM APIs accept.
 */
import type { ContextItem, MessageItem, MessageRole } from "./types.js";

/** One chat message accepted by OpenAI-style and Anthropic-style APIs. */
export interface ChatMessage {
  /** Chat role. Tool results are sent as `user` messages with a tool label. */
  role: Exclude<MessageRole, "tool">;
  /** Text content. */
  content: string;
}

function header(item: ContextItem): string {
  switch (item.kind) {
    case "message":
      return `[${item.role}${item.name ? `:${item.name}` : ""}]`;
    case "file": {
      const range = item.startLine !== undefined
        ? `:${item.startLine}${item.endLine !== undefined ? `-${item.endLine}` : ""}`
        : "";
      return `[file ${item.path}${range}]`;
    }
    case "tool-result":
      return `[tool-result ${item.tool}${item.isError ? " (error)" : ""}]`;
    case "plan-step":
      return `[plan-step ${item.step}${item.status ? ` ${item.status}` : ""}]`;
  }
}

function body(item: ContextItem): string {
  switch (item.kind) {
    case "file":
      return `${item.content}${item.symbol ? `\n// symbol: ${item.symbol}` : ""}`;
    default:
      return item.content;
  }
}

/**
 * Render items as a plain, prompt-ready text block.
 *
 * Each item becomes a labeled header plus its body, for example
 * `[system]` or `[file src/buffer.ts:10-24]`.
 *
 * @param items - Items in export order.
 * @param separator - Between items. Default two newlines.
 */
export function formatPromptText(items: readonly ContextItem[], separator = "\n\n"): string {
  return items.map((item) => `${header(item)}\n${body(item)}`).join(separator);
}

/**
 * Convert items to chat messages suitable for an LLM API call.
 *
 * Chat messages keep their role. File excerpts, tool results and plan steps
 * become `user` messages with a labeled header, because chat APIs only accept
 * system/user/assistant turns.
 *
 * @param items - Items in export order.
 */
export function toChatMessages(items: readonly ContextItem[]): ChatMessage[] {
  return items.map((item) => {
    if (item.kind === "message") {
      const message: MessageItem = item;
      const role: Exclude<MessageRole, "tool"> = message.role === "tool" ? "user" : message.role;
      return { role, content: message.content };
    }
    return { role: "user", content: `${header(item)}\n${body(item)}` };
  });
}
