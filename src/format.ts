/**
 * Prompt and provider-format helpers.
 *
 * `export()` returns typed items. These helpers turn them into shapes that LLM
 * APIs accept, and parse provider messages back into add inputs:
 *
 * - {@link formatPromptText}: one plain text block.
 * - {@link toChatMessages}: role-only chat messages.
 * - {@link toOpenAIMessages}: OpenAI Chat Completions messages.
 * - {@link toOpenAIVisionMessages}: OpenAI messages with image parts.
 * - {@link toAnthropicPayload}: Anthropic Messages API `{ system, messages }`.
 * - {@link toGeminiPayload}: Gemini `generateContent` request parts.
 * - {@link toMistralMessages}: Mistral chat messages.
 * - {@link fromOpenAIMessages}, {@link fromAnthropicMessages},
 *   {@link fromGeminiContents}, {@link fromMistralMessages}: the reverse.
 *
 * The adapters are pure format converters. They never call a network.
 */
import type { AddItemInput, ContextItem, ImageItem, MessageItem, MessageRole } from "./types.js";
import { IngestError } from "./errors.js";
import { normalizeEntry } from "./ingest.js";

/** One chat message accepted by OpenAI-style and Anthropic-style APIs. */
export interface ChatMessage {
  /** Chat role. Tool results are sent as `user` messages with a tool label. */
  role: Exclude<MessageRole, "tool">;
  /** Text content. */
  content: string;
  /** Optional tool or author name from a message item. */
  name?: string;
}

/** One OpenAI Chat Completions message produced by {@link toOpenAIMessages}. */
export interface OpenAIChatMessage {
  /** OpenAI role: system, user or assistant. Tool output is wrapped as user. */
  role: "system" | "user" | "assistant";
  /** Text content. */
  content: string;
  /** Optional author or tool name. */
  name?: string;
}

/** One Anthropic Messages API message. */
export interface AnthropicChatMessage {
  /** Anthropic role: user or assistant. */
  role: "user" | "assistant";
  /** Text content. */
  content: string;
}

/** Anthropic Messages API request parts produced by {@link toAnthropicPayload}. */
export interface AnthropicPayload {
  /** System prompt, joined from every system message. Empty when none. */
  system: string;
  /** Alternating user/assistant messages. */
  messages: AnthropicChatMessage[];
}

/** One content block in an Anthropic multimodal message. */
export type AnthropicContentBlock =
  | {
      /** Block type. */
      type: "text";
      /** Text content. */
      text: string;
    }
  | {
      /** Block type. */
      type: "image";
      /** Image source (URL or base64 data URI). */
      source:
        | {
            /** Remote URL image source. */
            type: "url";
            /** Image URL. */
            url: string;
          }
        | {
            /** Inline base64 image source. */
            type: "base64";
            /** Media type, for example `image/png`. */
            media_type: string;
            /** Base64-encoded image payload. */
            data: string;
          };
    };

/** One Anthropic Messages API message carrying text and image blocks. */
export interface AnthropicVisionMessage {
  /** Anthropic role: user or assistant. */
  role: "user" | "assistant";
  /** Ordered text and image content blocks. */
  content: AnthropicContentBlock[];
}

/** Anthropic Messages API multimodal request parts produced by {@link toAnthropicVisionPayload}. */
export interface AnthropicVisionPayload {
  /** System prompt, joined from every system message. Empty when none. */
  system: string;
  /** Alternating user/assistant messages with content blocks. */
  messages: AnthropicVisionMessage[];
}

/** One line header for an item, for example `[file src/a.ts:10-20]`. */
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
    case "image":
      return `[image ${item.url}${item.detail ? ` ${item.detail}` : ""}]`;
  }
}

/** Body text for an item. */
function body(item: ContextItem): string {
  switch (item.kind) {
    case "file":
      return `${item.content}${item.symbol ? `\n// symbol: ${item.symbol}` : ""}`;
    case "image":
      return item.content;
    case "message":
    case "tool-result":
    case "plan-step":
      return item.content;
  }
}

/** Render one item as a labeled text block. */
function render(item: ContextItem): string {
  return `${header(item)}\n${body(item)}`;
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
  return items.map((item) => render(item)).join(separator);
}

/**
 * Convert items to chat messages suitable for an LLM API call.
 *
 * Chat messages keep their role. A `tool` role message and every non-message
 * item become a `user` message, because chat APIs only accept system/user/
 * assistant turns. Use a provider adapter below for a closer mapping.
 *
 * @param items - Items in export order.
 */
export function toChatMessages(items: readonly ContextItem[]): ChatMessage[] {
  return items.map((item) => {
    if (item.kind === "message") {
      const message: MessageItem = item;
      const role: Exclude<MessageRole, "tool"> = message.role === "tool" ? "user" : message.role;
      return { role, content: message.content, ...(message.name ? { name: message.name } : {}) };
    }
    return { role: "user", content: render(item) };
  });
}

/**
 * Convert items to OpenAI Chat Completions messages.
 *
 * - System, user and assistant messages keep their role.
 * - A message with role `tool` becomes a `user` message with a `[tool:x]`
 *   header, because OpenAI needs a `tool_call_id` for a true tool turn and the
 *   guard does not store one.
 * - File excerpts, tool results and plan steps become `user` messages with a
 *   labeled header.
 *
 * @param items - Items in export order.
 */
export function toOpenAIMessages(items: readonly ContextItem[]): OpenAIChatMessage[] {
  return items.map((item) => {
    if (item.kind === "message") {
      if (item.role === "tool") {
        return { role: "user", content: render(item), ...(item.name ? { name: item.name } : {}) };
      }
      return { role: item.role, content: item.content, ...(item.name ? { name: item.name } : {}) };
    }
    return { role: "user", content: render(item) };
  });
}

/**
 * Convert items to an Anthropic Messages API payload.
 *
 * System messages are joined into the top-level `system` string. User and
 * assistant messages keep their role. Tool messages and non-message items
 * become user blocks with a labeled header. Consecutive messages with the same
 * role are merged, because the Anthropic API expects alternating turns.
 *
 * @param items - Items in export order.
 */
export function toAnthropicPayload(items: readonly ContextItem[]): AnthropicPayload {
  const systemParts: string[] = [];
  const messages: AnthropicChatMessage[] = [];
  const push = (role: AnthropicChatMessage["role"], content: string): void => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content = `${last.content}\n\n${content}`;
    } else {
      messages.push({ role, content });
    }
  };
  for (const item of items) {
    if (item.kind === "message" && item.role === "system") {
      systemParts.push(item.content);
    } else if (item.kind === "message" && (item.role === "user" || item.role === "assistant")) {
      push(item.role, item.content);
    } else {
      push("user", render(item));
    }
  }
  return { system: systemParts.join("\n\n"), messages };
}

/** Parse a `data:<mime>;base64,<data>` URI into an Anthropic image source, else a URL source. */
function anthropicImageBlock(item: ImageItem): AnthropicContentBlock {
  const dataUri = /^data:([^;,]+);base64,(.+)$/i.exec(item.url);
  if (dataUri) {
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: item.mediaType ?? dataUri[1]!,
        data: dataUri[2]!,
      },
    };
  }
  return {
    type: "image",
    source: { type: "url", url: item.url },
  };
}

/**
 * Convert items to an Anthropic Messages API payload with native image blocks.
 *
 * System messages are joined into the top-level `system` string. Image items
 * become Anthropic `image` blocks (`base64` for `data:` URIs, `url` otherwise)
 * followed by a `text` block when a caption is present. Consecutive messages
 * with the same role are merged into one content-block array.
 *
 * @param items - Items in export order.
 */
export function toAnthropicVisionPayload(items: readonly ContextItem[]): AnthropicVisionPayload {
  const systemParts: string[] = [];
  const messages: AnthropicVisionMessage[] = [];
  const push = (role: AnthropicVisionMessage["role"], blocks: AnthropicContentBlock[]): void => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };
  for (const item of items) {
    if (item.kind === "message" && item.role === "system") {
      systemParts.push(item.content);
    } else if (item.kind === "message" && (item.role === "user" || item.role === "assistant")) {
      push(item.role, [{ type: "text", text: item.content }]);
    } else if (item.kind === "image") {
      const blocks: AnthropicContentBlock[] = [anthropicImageBlock(item)];
      if (item.content) blocks.push({ type: "text", text: item.content });
      push("user", blocks);
    } else {
      push("user", [{ type: "text", text: render(item) }]);
    }
  }
  return { system: systemParts.join("\n\n"), messages };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageArray(input: unknown, provider: string): readonly unknown[] {
  if (Array.isArray(input)) return input;
  if (isRecord(input) && Array.isArray(input.messages)) return input.messages;
  throw new IngestError(`${provider} input must be an array of messages or an object with a "messages" array.`);
}

/**
 * Read OpenAI Chat Completions messages into add inputs.
 *
 * Accepts an array of messages or an API request object with `messages`. The
 * function understands `role`/`content`, `name`, `tool_calls` on assistant
 * messages, and `tool` messages.
 *
 * @param input - OpenAI messages or request object.
 * @throws {@link IngestError} when the input is not a message list.
 */
export function fromOpenAIMessages(input: unknown): AddItemInput[] {
  const messages = messageArray(input, "OpenAI");
  const entries: AddItemInput[] = [];
  messages.forEach((raw, index) => {
    const entry = normalizeEntry(raw, index);
    if (entry) entries.push(entry);
  });
  return entries;
}

/**
 * Read Anthropic Messages API input into add inputs.
 *
 * Accepts `{ system, messages }` or a bare message array. Text, `tool_use`,
 * `tool_result`, `thinking` and `image` content blocks are flattened to text.
 *
 * @param input - Anthropic request object or message array.
 * @param system - System prompt to use when `input` has none.
 * @throws {@link IngestError} when the input is not a message list.
 */
export function fromAnthropicMessages(input: unknown, system?: string | readonly unknown[]): AddItemInput[] {
  const messages = messageArray(input, "Anthropic");
  const entries: AddItemInput[] = [];
  const systemValue = isRecord(input) && input.system !== undefined ? input.system : system;
  if (systemValue !== undefined && systemValue !== null) {
    const entry = normalizeEntry({ role: "system", content: systemValue }, 0);
    if (entry && (entry.content ?? "").trim().length > 0) entries.push(entry);
  }
  messages.forEach((raw, index) => {
    const entry = normalizeEntry(raw, index + 1);
    if (entry) entries.push(entry);
  });
  return entries;
}

/** One part in an OpenAI vision message. */
export type OpenAIContentPart =
  | {
      /** Part type. */
      type: "text";
      /** Text content. */
      text: string;
    }
  | {
      /** Part type. */
      type: "image_url";
      /** Image reference. */
      image_url: {
        /** Image URL or data URL. */
        url: string;
        /** Vision detail level. */
        detail?: "low" | "high" | "auto";
      };
    };

/** One OpenAI chat message whose content may hold text and image parts. */
export interface OpenAIVisionMessage {
  /** OpenAI role. */
  role: "system" | "user" | "assistant";
  /** Text, or a list of content parts. */
  content: string | OpenAIContentPart[];
  /** Optional author name. */
  name?: string;
}

/** One part in a Gemini content block. */
export interface GeminiPart {
  /** Text part. */
  text?: string;
  /** Remote file part, used for images. */
  fileData?: {
    /** Media type, for example `image/png`. */
    mimeType: string;
    /** URI of the file. */
    fileUri: string;
  };
}

/** One Gemini content block. */
export interface GeminiContent {
  /** Gemini role: `user` or `model`. */
  role: "user" | "model";
  /** Parts of this turn. */
  parts: GeminiPart[];
}

/** Gemini `generateContent` request parts produced by {@link toGeminiPayload}. */
export interface GeminiPayload {
  /** System instruction, joined from every system message. */
  systemInstruction?: {
    /** System prompt parts. */
    parts: GeminiPart[];
  };
  /** Turns in order. */
  contents: GeminiContent[];
}

/** One Mistral chat message. */
export interface MistralChatMessage {
  /** Mistral role. Tool output is wrapped as user, as in the OpenAI adapter. */
  role: "system" | "user" | "assistant";
  /** Text content. */
  content: string;
  /** Optional author or tool name. */
  name?: string;
}

/** Parts for one image item: the file, then the caption when present. */
function geminiImageParts(item: ImageItem): GeminiPart[] {
  const parts: GeminiPart[] = [
    { fileData: { mimeType: item.mediaType ?? "image/png", fileUri: item.url } },
  ];
  if (item.content) parts.push({ text: item.content });
  return parts;
}

/**
 * Convert items to OpenAI messages that carry real image parts.
 *
 * Use this instead of {@link toOpenAIMessages} when the model accepts vision
 * input. Text behaves the same; an image item becomes a `user` message with an
 * `image_url` part and, when present, a caption part.
 *
 * @param items - Items in export order.
 */
export function toOpenAIVisionMessages(items: readonly ContextItem[]): OpenAIVisionMessage[] {
  return items.map((item) => {
    if (item.kind === "image") {
      const parts: OpenAIContentPart[] = [
        {
          type: "image_url",
          image_url: { url: item.url, ...(item.detail ? { detail: item.detail } : {}) },
        },
      ];
      if (item.content) parts.push({ type: "text", text: item.content });
      return { role: "user", content: parts };
    }
    if (item.kind === "message" && item.role !== "tool") {
      return { role: item.role, content: item.content, ...(item.name ? { name: item.name } : {}) };
    }
    return { role: "user", content: render(item) };
  });
}

/**
 * Convert items to a Gemini `generateContent` payload.
 *
 * System messages become `systemInstruction`. Assistant messages become the
 * `model` role. Images become `fileData` parts, with the caption as a text
 * part. Consecutive turns with the same role are merged into one content.
 *
 * @param items - Items in export order.
 */
export function toGeminiPayload(items: readonly ContextItem[]): GeminiPayload {
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];
  const push = (role: GeminiContent["role"], parts: GeminiPart[]): void => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const item of items) {
    if (item.kind === "message" && item.role === "system") {
      systemParts.push(item.content);
    } else if (item.kind === "message" && (item.role === "user" || item.role === "assistant")) {
      push(item.role === "assistant" ? "model" : "user", [{ text: item.content }]);
    } else if (item.kind === "image") {
      push("user", geminiImageParts(item));
    } else {
      push("user", [{ text: render(item) }]);
    }
  }
  return {
    ...(systemParts.length > 0 ? { systemInstruction: { parts: [{ text: systemParts.join("\n\n") }] } } : {}),
    contents,
  };
}

/**
 * Convert items to Mistral chat messages.
 *
 * Mistral accepts the same role shape as OpenAI, so this adapter mirrors
 * {@link toOpenAIMessages}: tool messages and non-message items become `user`
 * messages with a labeled header. Images render as `[image <url>]` text; use
 * {@link toOpenAIVisionMessages} for a provider that takes image parts.
 *
 * @param items - Items in export order.
 */
export function toMistralMessages(items: readonly ContextItem[]): MistralChatMessage[] {
  return items.map((item) => {
    if (item.kind === "message" && item.role !== "tool") {
      return { role: item.role, content: item.content, ...(item.name ? { name: item.name } : {}) };
    }
    return { role: "user", content: render(item) };
  });
}

/** Flatten Gemini parts (or a system instruction) to text. */
function flattenGeminiParts(value: unknown): string {
  const parts = isRecord(value) && Array.isArray(value.parts) ? value.parts : value;
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isRecord(part)) return "";
      if (typeof part.text === "string") return part.text;
      if (isRecord(part.fileData) && typeof part.fileData.fileUri === "string") {
        return `[image ${part.fileData.fileUri}]`;
      }
      if (isRecord(part.inlineData) && typeof part.inlineData.mimeType === "string") {
        return `[image ${part.inlineData.mimeType}]`;
      }
      return "";
    })
    .filter((part) => part.length > 0)
    .join("\n");
}

/**
 * Read Gemini `contents` into add inputs.
 *
 * Accepts `{ systemInstruction, contents }` or a bare contents array. Text and
 * `fileData` parts are flattened to text.
 *
 * @param input - Gemini request object or contents array.
 * @param system - System text to use when `input` has no `systemInstruction`.
 * @throws {@link IngestError} when the input is not a content list.
 */
export function fromGeminiContents(input: unknown, system?: string): AddItemInput[] {
  const contents = Array.isArray(input)
    ? input
    : isRecord(input) && Array.isArray(input.contents)
      ? input.contents
      : undefined;
  if (!contents) {
    throw new IngestError("Gemini input must be an array of contents or an object with a \"contents\" array.");
  }
  const entries: AddItemInput[] = [];
  const systemValue = isRecord(input) && input.systemInstruction !== undefined ? input.systemInstruction : system;
  if (systemValue !== undefined && systemValue !== null) {
    const entry = normalizeEntry({ role: "system", content: flattenGeminiParts(systemValue) }, 0);
    if (entry && (entry.content ?? "").trim().length > 0) entries.push(entry);
  }
  contents.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const role = raw.role === "model" ? "assistant" : "user";
    const entry = normalizeEntry({ role, content: flattenGeminiParts(raw.parts ?? raw.content) }, index + 1);
    if (entry) entries.push(entry);
  });
  return entries;
}

/**
 * Read Mistral chat messages into add inputs.
 *
 * Accepts an array of messages or an object with `messages`. Roles and text
 * content follow the OpenAI shape.
 *
 * @param input - Mistral messages or request object.
 * @throws {@link IngestError} when the input is not a message list.
 */
export function fromMistralMessages(input: unknown): AddItemInput[] {
  const messages = messageArray(input, "Mistral");
  const entries: AddItemInput[] = [];
  messages.forEach((raw, index) => {
    const entry = normalizeEntry(raw, index);
    if (entry) entries.push(entry);
  });
  return entries;
}
