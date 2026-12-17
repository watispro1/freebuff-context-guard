/**
 * Fit native chat message arrays (OpenAI Chat Completions or Anthropic
 * Messages) into a token budget.
 *
 * Unlike the `from*Messages` adapters, which flatten messages into guard
 * items, {@link fitMessages} returns the caller's own message objects,
 * untouched and in order, minus the ones that do not fit. Tool calls and
 * their results are kept or dropped together, so the output never holds a
 * tool result without its call (or a call without its results), which both
 * APIs reject.
 */
import type {
  CompositeWeights,
  ContextItem,
  ImportanceSpec,
  MessageItem,
  MessageRole,
  ModelFamily,
  ScoreContext,
  ScoreExplanation,
  ScoringStrategy,
  Summarizer,
  TokenEstimator,
} from "./types.js";
import { InvalidBudgetError, InvalidItemError } from "./errors.js";
import { createHeuristicEstimator, IMAGE_TOKEN_COST, truncateContent } from "./tokens.js";
import { createBuiltInStrategies, StrategyRegistry } from "./scoring/registry.js";
import { planTrim } from "./trim.js";
import { clamp01 } from "./scoring/utils.js";
import { resolveModelPreset } from "./models.js";

/** Wire format of a message array. */
export type ChatFormat = "openai" | "anthropic" | "gemini";

/** Options for {@link fitMessages}. */
export interface FitMessagesOptions<M = unknown> {
  /**
   * Context window (or plain budget) in tokens. Defaults to the preset of
   * `model` when it names a known model.
   */
  maxTokens?: number;
  /**
   * Tokens reserved for the response; the input budget is
   * `maxTokens - maxOutputTokens`. Defaults to the preset's output limit when
   * `maxTokens` also came from the preset, otherwise `0`.
   */
  maxOutputTokens?: number;
  /** Model id (`gpt-4o`, `claude-sonnet-4`) or heuristic family (`claude`). */
  model?: string;
  /** Message format. Default `auto`: detected from the messages. */
  format?: ChatFormat | "auto";
  /**
   * Anthropic top-level `system` prompt. It is counted against the budget
   * and never dropped; it is not part of the returned array.
   */
  system?: unknown;
  /** Exact tokenizer. Defaults to the heuristic estimator of the model family. */
  tokenizer?: TokenEstimator;
  /** Built-in strategy name or instance. Default `recency-role`. */
  strategy?: string | ScoringStrategy;
  /** Task goal, used by the `importance`, `semantic` and `composite` strategies. */
  goal?: string;
  /** Important paths, symbols and terms. */
  importance?: ImportanceSpec;
  /** Weights for the `composite` strategy. */
  weights?: CompositeWeights;
  /** Never drop system/developer messages. Default `true`. */
  keepSystem?: boolean;
  /** Never drop the last N message groups (a group is a message or a tool exchange). Default `1`. */
  keepLast?: number;
  /** Never drop the first user message (often the task). Default `false`. */
  keepFirstUser?: boolean;
  /** Pin individual messages; a pinned message keeps its whole group. */
  pin?: (message: M, index: number) => boolean;
  /** Eviction priority per message (higher is dropped later); a group takes its highest. */
  priority?: (message: M, index: number) => number;
  /** Fixed per-message token overhead (role markers, separators). Default `4`. */
  messageOverhead?: number;
  /**
   * Optional token limit for individual tool result payloads (OpenAI `tool`
   * messages, Anthropic `tool_result` blocks, Gemini `functionResponse` parts).
   * Oversized tool outputs are truncated on a shallow clone so the surrounding
   * tool exchange can stay in context instead of being dropped whole.
   */
  maxToolResultTokens?: number;
}

/** Options for {@link fitMessagesAsync}. */
export interface FitMessagesAsyncOptions<M = unknown> extends FitMessagesOptions<M> {
  /**
   * Summarize what was dropped into one message that takes their place. The
   * summary must fit in the room left; it is truncated when it does not.
   */
  summarizer?: Summarizer;
}

/** Token accounting of a fit. */
export interface FitTokens {
  /** Context window (`maxTokens`). */
  readonly contextWindow: number;
  /** Tokens reserved for the response. */
  readonly reserved: number;
  /** Input budget: window minus the reserve. */
  readonly budget: number;
  /** Estimated tokens of every input message (plus the system prompt). */
  readonly input: number;
  /** Estimated tokens of the returned messages (plus the system prompt). */
  readonly used: number;
  /** Estimated tokens of the dropped messages. */
  readonly dropped: number;
  /** Tokens over budget left by protected messages; `0` when it fits. */
  readonly overflow: number;
  /** Estimator name. */
  readonly estimator: string;
}

/** Result of {@link fitMessages}. */
export interface FitMessagesResult<M> {
  /** Kept messages: the caller's objects, in their original order. */
  readonly messages: M[];
  /** Dropped messages, in original order. */
  readonly dropped: M[];
  /** Indices (into the input) of the kept messages. */
  readonly keptIndices: number[];
  /** Indices of the dropped messages. */
  readonly droppedIndices: number[];
  /** Format used. */
  readonly format: ChatFormat;
  /** Number of atomic groups the input was split into. */
  readonly groups: number;
  /** Token accounting. */
  readonly tokens: FitTokens;
  /** Non-fatal notes (overflow, dangling tool calls, a failing summarizer). */
  readonly warnings: string[];
  /** The inserted summary message, when {@link fitMessagesAsync} made one. */
  readonly summary?: M;
}

interface Group {
  readonly indices: number[];
  readonly role: MessageRole;
  readonly tokens: number;
  readonly text: string;
  readonly isSystem: boolean;
  readonly isUser: boolean;
}

type Rec = Record<string, unknown>;
const isRecord = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/** Text and fixed image costs of one content value (string or block list). */
function contentCost(content: unknown, count: (text: string) => number): { text: string; fixed: number } {
  if (typeof content === "string") return { text: content, fixed: 0 };
  if (!Array.isArray(content)) return { text: stringify(content), fixed: 0 };
  const parts: string[] = [];
  let fixed = 0;
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!isRecord(block)) continue;
    switch (block.type) {
      case "text":
      case "input_text":
      case "output_text":
        parts.push(typeof block.text === "string" ? block.text : "");
        break;
      case "thinking":
        parts.push(typeof block.thinking === "string" ? block.thinking : "");
        break;
      case "redacted_thinking":
        parts.push(typeof block.data === "string" ? block.data : "");
        break;
      case "image":
      case "image_url":
      case "input_image": {
        const detailSource = isRecord(block.image_url) ? block.image_url.detail : block.detail;
        const detail = detailSource === "low" || detailSource === "high" ? detailSource : "auto";
        fixed += IMAGE_TOKEN_COST[detail];
        break;
      }
      case "tool_use":
        parts.push(`${typeof block.name === "string" ? block.name : ""} ${stringify(block.input)}`);
        break;
      case "tool_result": {
        const inner = contentCost(block.content, count);
        parts.push(inner.text);
        fixed += inner.fixed;
        break;
      }
      default:
        parts.push(stringify(block));
    }
  }
  return { text: parts.join("\n"), fixed };
}

function geminiParts(message: unknown): Rec[] {
  if (!isRecord(message) || !Array.isArray(message.parts)) return [];
  return message.parts.filter(isRecord);
}

function geminiPartsCost(parts: readonly Rec[]): { text: string; fixed: number } {
  const texts: string[] = [];
  let fixed = 0;
  for (const part of parts) {
    if (typeof part.text === "string") texts.push(part.text);
    if (isRecord(part.functionCall)) {
      texts.push(`${stringify(part.functionCall.name)} ${stringify(part.functionCall.args)}`);
    }
    if (isRecord(part.functionResponse)) {
      texts.push(`${stringify(part.functionResponse.name)} ${stringify(part.functionResponse.response)}`);
    }
    if (isRecord(part.fileData) || isRecord(part.inlineData)) {
      fixed += IMAGE_TOKEN_COST.auto;
    }
  }
  return { text: texts.join("\n"), fixed };
}

function messageText(message: unknown, count: (text: string) => number): { text: string; fixed: number } {
  if (!isRecord(message)) return { text: stringify(message), fixed: 0 };
  if (Array.isArray(message.parts)) {
    return geminiPartsCost(geminiParts(message));
  }
  const content = contentCost(message.content, count);
  const extras: string[] = [];
  if (typeof message.name === "string") extras.push(message.name);
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (!isRecord(call)) continue;
      const fn = isRecord(call.function) ? call.function : {};
      extras.push(`${stringify(fn.name)} ${stringify(fn.arguments)}`);
    }
  }
  if (isRecord(message.function_call)) {
    extras.push(`${stringify(message.function_call.name)} ${stringify(message.function_call.arguments)}`);
  }
  return { text: [content.text, ...extras].filter((part) => part.length > 0).join("\n"), fixed: content.fixed };
}

function roleOf(message: unknown): string {
  return isRecord(message) && typeof message.role === "string" ? message.role : "user";
}

function toRole(role: string): MessageRole {
  if (role === "system" || role === "developer") return "system";
  if (role === "assistant" || role === "model") return "assistant";
  if (role === "tool" || role === "function") return "tool";
  return "user";
}

function blocks(message: unknown, type: string): Rec[] {
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  return message.content.filter((block): block is Rec => isRecord(block) && block.type === type);
}

/**
 * Detect the format of a message array: Gemini when messages carry `parts`
 * arrays, Anthropic when a message carries `tool_use` / `tool_result` blocks,
 * OpenAI otherwise.
 */
export function detectChatFormat(messages: readonly unknown[]): ChatFormat {
  for (const message of messages) {
    if (isRecord(message) && Array.isArray(message.parts)) return "gemini";
    if (blocks(message, "tool_use").length > 0 || blocks(message, "tool_result").length > 0) return "anthropic";
    if (isRecord(message) && (Array.isArray(message.tool_calls) || message.role === "tool" || message.role === "system" || message.role === "developer")) {
      return "openai";
    }
  }
  return "openai";
}

/**
 * Split messages into atomic groups. A group is one message, or an
 * assistant tool call together with every result that answers it.
 *
 * - OpenAI: an assistant message with `tool_calls` plus the `tool` (or
 *   legacy `function`) messages that follow it.
 * - Anthropic: an assistant message with `tool_use` blocks plus the next
 *   user message when it carries their `tool_result` blocks.
 * - Gemini: a `model` content with `functionCall` parts plus the next `user`
 *   content when it carries `functionResponse` parts.
 *
 * @returns Groups as lists of indices into `messages`, in order.
 */
export function groupToolExchanges(messages: readonly unknown[], format: ChatFormat = detectChatFormat(messages)): number[][] {
  const groups: number[][] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    const group = [i];
    if (format === "openai") {
      const calls = isRecord(message) && roleOf(message) === "assistant" && Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const legacy = isRecord(message) && roleOf(message) === "assistant" && isRecord(message.function_call);
      if (calls.length > 0 || legacy) {
        const ids = new Set(calls.map((call) => (isRecord(call) ? call.id : undefined)).filter((id) => typeof id === "string"));
        while (i + 1 < messages.length) {
          const next = messages[i + 1];
          const role = roleOf(next);
          if (role === "function" && legacy) {
            group.push((i += 1));
            continue;
          }
          if (role !== "tool") break;
          const id = isRecord(next) ? next.tool_call_id : undefined;
          if (typeof id === "string" && ids.size > 0 && !ids.has(id)) break;
          group.push((i += 1));
        }
      }
    } else if (format === "gemini") {
      if (roleOf(message) === "model") {
        const calls = geminiParts(message).filter((part) => isRecord(part.functionCall));
        if (calls.length > 0 && i + 1 < messages.length) {
          const next = messages[i + 1];
          const responses = geminiParts(next).filter((part) => isRecord(part.functionResponse));
          if (responses.length > 0) group.push((i += 1));
        }
      }
    } else if (roleOf(message) === "assistant") {
      const ids = new Set(blocks(message, "tool_use").map((block) => block.id).filter((id) => typeof id === "string"));
      if (ids.size > 0 && i + 1 < messages.length) {
        const results = blocks(messages[i + 1], "tool_result");
        if (results.some((block) => typeof block.tool_use_id === "string" && ids.has(block.tool_use_id))) group.push((i += 1));
      }
    }
    groups.push(group);
  }
  return groups;
}

/** Shrink oversized tool results on shallow clones without mutating caller objects. */
function truncateToolResultMessage<M>(message: M, format: ChatFormat, estimator: TokenEstimator, limit: number): M {
  if (!isRecord(message)) return message;
  if (format === "openai" && (roleOf(message) === "tool" || roleOf(message) === "function") && typeof message.content === "string") {
    const cut = truncateContent(message.content, estimator, limit);
    return cut.truncated ? ({ ...message, content: cut.content } as M) : message;
  }
  if (format === "anthropic" && Array.isArray(message.content)) {
    let changed = false;
    const nextBlocks = message.content.map((block) => {
      if (!isRecord(block) || block.type !== "tool_result") return block;
      if (typeof block.content === "string") {
        const cut = truncateContent(block.content, estimator, limit);
        if (cut.truncated) {
          changed = true;
          return { ...block, content: cut.content };
        }
      }
      return block;
    });
    return changed ? ({ ...message, content: nextBlocks } as M) : message;
  }
  if (format === "gemini" && Array.isArray(message.parts)) {
    let changed = false;
    const nextParts = message.parts.map((part) => {
      if (!isRecord(part) || !isRecord(part.functionResponse)) return part;
      const serialized = stringify(part.functionResponse.response);
      const cut = truncateContent(serialized, estimator, limit);
      if (cut.truncated) {
        changed = true;
        return {
          ...part,
          functionResponse: {
            ...part.functionResponse,
            response: { truncated: true, output: cut.content },
          },
        };
      }
      return part;
    });
    return changed ? ({ ...message, parts: nextParts } as M) : message;
  }
  return message;
}

interface Prepared<M> {
  readonly messages: readonly M[];
  readonly format: ChatFormat;
  readonly groups: Group[];
  readonly estimator: TokenEstimator;
  readonly contextWindow: number;
  readonly reserved: number;
  readonly budget: number;
  readonly systemTokens: number;
  readonly overhead: number;
  readonly strategy: ScoringStrategy;
  readonly options: FitMessagesOptions<M>;
  readonly warnings: string[];
}

function prepare<M>(messages: readonly M[], options: FitMessagesOptions<M>): Prepared<M> {
  if (!Array.isArray(messages)) throw new InvalidItemError("fitMessages expects an array of messages.");
  const preset = options.model !== undefined ? resolveModelPreset(options.model) : undefined;
  const familyNames: readonly string[] = ["gpt", "claude", "deepseek", "llama", "gemini", "mistral", "qwen", "generic"];
  const family: ModelFamily = preset?.family
    ?? (options.model !== undefined && familyNames.includes(options.model) ? (options.model as ModelFamily) : "generic");
  const contextWindow = options.maxTokens ?? preset?.contextWindow;
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    throw new InvalidBudgetError(
      options.maxTokens === undefined && options.model !== undefined
        ? `Unknown model "${options.model}"; pass maxTokens.`
        : `maxTokens must be a positive finite number, got ${String(options.maxTokens)}.`,
    );
  }
  const reserved = options.maxOutputTokens ?? (options.maxTokens === undefined && preset ? preset.maxOutputTokens : 0);
  if (!Number.isFinite(reserved) || reserved < 0 || reserved >= contextWindow) {
    throw new InvalidBudgetError(`maxOutputTokens must be at least 0 and below maxTokens (${contextWindow}), got ${String(reserved)}.`);
  }
  const overhead = options.messageOverhead ?? 4;
  if (!Number.isFinite(overhead) || overhead < 0) throw new InvalidBudgetError("messageOverhead must be a non-negative number.");
  const keepLast = options.keepLast ?? 1;
  if (!Number.isInteger(keepLast) || keepLast < 0) throw new InvalidBudgetError("keepLast must be a non-negative integer.");
  const maxToolResultTokens = options.maxToolResultTokens;
  if (maxToolResultTokens !== undefined && (!Number.isFinite(maxToolResultTokens) || maxToolResultTokens <= 0)) {
    throw new InvalidBudgetError(`maxToolResultTokens must be a positive finite number, got ${String(maxToolResultTokens)}.`);
  }
  const estimator = options.tokenizer ?? createHeuristicEstimator({ model: family });
  const count = (text: string): number => (text.length === 0 ? 0 : estimator.count(text));
  const detected = detectChatFormat(messages);
  const format = options.format === undefined || options.format === "auto"
    ? (detected === "gemini" ? "gemini" : options.system !== undefined ? "anthropic" : detected)
    : options.format;
  if (format !== "openai" && format !== "anthropic" && format !== "gemini") {
    throw new InvalidItemError(`Unknown chat format "${String(options.format)}".`);
  }

  const workingMessages = maxToolResultTokens !== undefined
    ? messages.map((message) => truncateToolResultMessage(message, format, estimator, maxToolResultTokens))
    : messages;

  const perMessage = workingMessages.map((message) => {
    const { text, fixed } = messageText(message, count);
    return { text, tokens: overhead + count(roleOf(message)) + count(text) + fixed };
  });
  const groups: Group[] = groupToolExchanges(workingMessages, format).map((indices) => {
    const first = workingMessages[indices[0]!];
    const role = toRole(roleOf(first));
    const isToolResultTurn = blocks(first, "tool_result").length > 0
      || geminiParts(first).some((part) => isRecord(part.functionResponse));
    return {
      indices,
      role,
      tokens: indices.reduce((sum, index) => sum + perMessage[index]!.tokens, 0),
      text: indices.map((index) => perMessage[index]!.text).join("\n"),
      isSystem: role === "system",
      isUser: role === "user" && !isToolResultTurn,
    };
  });
  const system = options.system !== undefined
    ? (isRecord(options.system) && Array.isArray(options.system.parts)
        ? geminiPartsCost(geminiParts(options.system))
        : contentCost(options.system, count))
    : undefined;
  const systemTokens = system ? overhead + count(system.text) + system.fixed : 0;
  const registry = new StrategyRegistry(createBuiltInStrategies({ weights: options.weights }));
  const strategy = registry.resolve(options.strategy ?? "recency-role");
  return {
    messages: workingMessages,
    format,
    groups,
    estimator,
    contextWindow,
    reserved,
    budget: contextWindow - reserved,
    systemTokens,
    overhead,
    strategy,
    options,
    warnings: [],
  };
}

interface Plan {
  readonly kept: Set<number>;
  readonly droppedGroups: number[];
}

function plan<M>(prepared: Prepared<M>, budget: number): Plan {
  const { groups, options, messages, strategy, format } = prepared;
  const keepLast = options.keepLast ?? 1;
  const keepSystem = options.keepSystem !== false;
  const nonSystem = groups.map((group, index) => (group.isSystem ? -1 : index)).filter((index) => index >= 0);
  const lastProtected = new Set(nonSystem.slice(Math.max(0, nonSystem.length - keepLast)));
  const firstUser = options.keepFirstUser ? groups.findIndex((group) => group.isUser) : -1;
  const items: MessageItem[] = groups.map((group, index) => {
    let pinned = (keepSystem && group.isSystem) || lastProtected.has(index) || index === firstUser;
    let priority = 0;
    for (const messageIndex of group.indices) {
      const message = messages[messageIndex]!;
      if (options.pin?.(message, messageIndex)) pinned = true;
      const value = options.priority?.(message, messageIndex);
      if (typeof value === "number" && Number.isFinite(value)) priority = Math.max(priority, value);
    }
    return {
      kind: "message",
      id: `g${index}`,
      seq: index + 1,
      tokens: group.tokens,
      pinned,
      priority,
      meta: {},
      role: group.role,
      content: group.text,
    };
  });
  const total = items.reduce((sum, item) => sum + item.tokens, 0);
  const ctx: ScoreContext = {
    goal: options.goal ?? "",
    now: items.length,
    totalTokens: total,
    importance: options.importance ?? {},
    config: {},
  };
  const explain = (item: ContextItem): ScoreExplanation => {
    try {
      if (strategy.explain) {
        const explanation = strategy.explain(item, ctx);
        return { ...explanation, total: Number.isFinite(explanation.total) ? clamp01(explanation.total) : 0 };
      }
      const value = strategy.score(item, ctx);
      return { total: Number.isFinite(value) ? clamp01(value) : 0, parts: {} };
    } catch {
      return { total: 0, parts: {} };
    }
  };
  const trim = planTrim({
    items,
    totalTokens: total,
    maxTokens: budget,
    maxItems: Number.POSITIVE_INFINITY,
    kindBudgets: {},
    isProtected: (item) => item.pinned,
    now: 0,
    explain,
    origin: "export",
  });
  const keptGroups = new Set(items.filter((item) => trim.keptIds.has(item.id)).map((item) => Number(item.id.slice(1))));
  // Anthropic and Gemini: the first non-system turn must be a user turn. Drop
  // leading unprotected assistant/model groups that the trim left at the front.
  if (format === "anthropic" || format === "gemini") {
    for (let index = 0; index < groups.length; index += 1) {
      if (!keptGroups.has(index) || groups[index]!.isSystem) continue;
      if (groups[index]!.role !== "assistant" || items[index]!.pinned) break;
      keptGroups.delete(index);
    }
  }
  const kept = new Set<number>();
  const droppedGroups: number[] = [];
  groups.forEach((group, index) => {
    if (keptGroups.has(index)) for (const messageIndex of group.indices) kept.add(messageIndex);
    else droppedGroups.push(index);
  });
  return { kept, droppedGroups };
}

function result<M>(prepared: Prepared<M>, fitted: Plan, summary?: { message: M; tokens: number; at: number }): FitMessagesResult<M> {
  const { messages, groups } = prepared;
  const kept: M[] = [];
  const dropped: M[] = [];
  const keptIndices: number[] = [];
  const droppedIndices: number[] = [];
  messages.forEach((message, index) => {
    if (fitted.kept.has(index)) {
      kept.push(message);
      keptIndices.push(index);
    } else {
      dropped.push(message);
      droppedIndices.push(index);
    }
  });
  const groupTokens = (indices: Iterable<number>): number => {
    let sum = 0;
    for (const index of indices) sum += groups[index]!.tokens;
    return sum;
  };
  const input = groupTokens(groups.keys()) + prepared.systemTokens;
  const droppedTokens = groupTokens(fitted.droppedGroups);
  let used = input - droppedTokens;
  if (summary) {
    kept.splice(summary.at, 0, summary.message);
    used += summary.tokens;
  }
  const warnings = [...prepared.warnings];
  const overflow = Math.max(0, used - prepared.budget);
  if (overflow > 0) {
    warnings.push(`Protected messages need ${used} tokens; the input budget is ${prepared.budget} (over by ${overflow}).`);
  }
  if (prepared.format === "openai") {
    const last = messages[messages.length - 1];
    if (isRecord(last) && roleOf(last) === "assistant" && Array.isArray(last.tool_calls) && last.tool_calls.length > 0) {
      warnings.push("The last message has tool calls without results; send their tool results before calling the API.");
    }
  }
  return {
    messages: kept,
    dropped,
    keptIndices,
    droppedIndices,
    format: prepared.format,
    groups: groups.length,
    tokens: {
      contextWindow: prepared.contextWindow,
      reserved: prepared.reserved,
      budget: prepared.budget,
      input,
      used,
      dropped: droppedTokens,
      overflow,
      estimator: prepared.estimator.name,
    },
    warnings,
    ...(summary ? { summary: summary.message } : {}),
  };
}

/**
 * Fit a chat message array into a token budget.
 *
 * Returns the caller's message objects, unchanged and in order, minus the
 * least useful ones. System messages, the last group and pinned messages are
 * never dropped. A tool call and its results always stay or go together.
 *
 * @example
 * ```ts
 * const { messages, tokens } = fitMessages(history, { model: "gpt-4o", maxOutputTokens: 4000 });
 * await openai.chat.completions.create({ model: "gpt-4o", messages, max_tokens: 4000 });
 * ```
 *
 * @param messages - OpenAI or Anthropic messages.
 * @param options - Budget, model and protection rules.
 * @throws {@link InvalidBudgetError} for an unusable budget or an unknown model without `maxTokens`.
 */
export function fitMessages<M>(messages: readonly M[], options: FitMessagesOptions<M> = {}): FitMessagesResult<M> {
  const prepared = prepare(messages, options);
  return result(prepared, plan(prepared, prepared.budget - prepared.systemTokens));
}

/**
 * Like {@link fitMessages}, and when a `summarizer` is given, the dropped
 * messages are replaced by one summary message: an OpenAI `system` message
 * after the leading system messages, or an Anthropic `user` message at the
 * front. The summary is counted against the budget (the plan is redone to
 * make room for it) and truncated if it still does not fit. A failing
 * summarizer leaves the plain fit and a warning.
 */
export async function fitMessagesAsync<M>(
  messages: readonly M[],
  options: FitMessagesAsyncOptions<M> = {},
): Promise<FitMessagesResult<M>> {
  const prepared = prepare(messages, options);
  const budget = prepared.budget - prepared.systemTokens;
  const first = plan(prepared, budget);
  const summarizer = options.summarizer;
  if (!summarizer || first.droppedGroups.length === 0) return result(prepared, first);

  const summarize = async (fitted: Plan): Promise<string | undefined> => {
    const dropped = fitted.droppedGroups.map((index) => {
      const group = prepared.groups[index]!;
      const item: MessageItem = {
        kind: "message",
        id: `g${index}`,
        seq: index + 1,
        tokens: group.tokens,
        pinned: false,
        meta: {},
        role: group.role,
        content: group.text,
      };
      return item;
    });
    const response = await summarizer({
      items: dropped,
      tokens: dropped.reduce((sum, item) => sum + item.tokens, 0),
      budget,
      goal: options.goal ?? "",
    });
    const text = typeof response === "string" ? response : response?.content;
    return typeof text === "string" && text.trim().length > 0 ? text.trim() : undefined;
  };

  try {
    let text = await summarize(first);
    if (text === undefined) return result(prepared, first);
    const role = prepared.format === "openai" ? "system" : "user";
    const cost = (value: string): number => prepared.overhead + prepared.estimator.count(value) + prepared.estimator.count(role);
    const prefix = "Conversation summary:\n";
    const fitted = plan(prepared, budget - cost(prefix + text));
    if (fitted.droppedGroups.length !== first.droppedGroups.length) {
      text = (await summarize(fitted)) ?? text;
    }
    const keptTokens = prepared.groups.reduce((sum, group, index) => (fitted.droppedGroups.includes(index) ? sum : sum + group.tokens), 0);
    const room = budget - keptTokens - cost(prefix);
    if (room <= 0) {
      prepared.warnings.push("No room left for a summary; returning the plain fit.");
      return result(prepared, first);
    }
    const content = prefix + truncateContent(text, prepared.estimator, room).content;
    const message = (prepared.format === "gemini"
      ? { role: "user", parts: [{ text: content }] }
      : { role, content }) as M;
    let at = 0;
    if (prepared.format === "openai") {
      while (at < messages.length && fitted.kept.has(at) && roleOf(messages[at]) === "system") at += 1;
    }
    // `at` counts kept messages before the insertion point.
    const keptBefore = [...fitted.kept].filter((index) => index < at).length;
    return result(prepared, fitted, { message, tokens: cost(content), at: keptBefore });
  } catch (error) {
    prepared.warnings.push(`Summarizer failed (${error instanceof Error ? error.message : String(error)}); dropped messages were not summarized.`);
    return result(prepared, first);
  }
}
