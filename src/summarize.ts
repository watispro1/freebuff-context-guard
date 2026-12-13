/**
 * Summarizer helpers: a deterministic local summarizer that works as a
 * fallback, and the timeout wrapper the guard uses for summarizer calls.
 */
import type { ContextItem, Summarizer, SummarizeRequest, SummarizeResult } from "./types.js";
import { itemLabel } from "./scoring/utils.js";

/** Options for {@link createExtractiveSummarizer}. */
export interface ExtractiveSummarizerOptions {
  /** Characters kept from each item's first non-empty line. Default `120`. */
  maxCharsPerItem?: number;
  /** Items listed before the rest are counted only. Default `20`. */
  maxItems?: number;
  /** Heading line. Default `Earlier context (extractive summary):`. */
  heading?: string;
}

function firstLine(item: ContextItem): string {
  const text = item.kind === "image" ? item.content || item.url : item.content;
  const line = text.split(/\r?\n/).find((candidate) => candidate.trim().length > 0) ?? "";
  return line.trim();
}

/**
 * Create a deterministic summarizer that needs no model.
 *
 * It lists one line per dropped item: its label and the start of its first
 * non-empty line. It is a fallback for when a model summarizer fails, not a
 * replacement for one. The guard rejects any summary that is not smaller than
 * the items it replaces, so a fallback can never grow the buffer.
 *
 * @param options - Line and item limits.
 */
export function createExtractiveSummarizer(options: ExtractiveSummarizerOptions = {}): Summarizer {
  const maxChars = Math.max(8, options.maxCharsPerItem ?? 120);
  const maxItems = Math.max(1, options.maxItems ?? 20);
  const heading = options.heading ?? "Earlier context (extractive summary):";
  return (request: SummarizeRequest): SummarizeResult => {
    const lines = request.items.slice(0, maxItems).map((item) => {
      const line = firstLine(item);
      const clipped = line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
      return `- ${itemLabel(item)}${clipped ? `: ${clipped}` : ""}`;
    });
    const rest = request.items.length - lines.length;
    if (rest > 0) lines.push(`- … and ${rest} more item${rest === 1 ? "" : "s"}`);
    return { content: [heading, ...lines].join("\n"), meta: { extractive: true } };
  };
}

/** Error raised inside the guard when a summarizer exceeds its timeout. */
export class SummarizerTimeoutError extends Error {
  constructor(ms: number) {
    super(`summarizer timed out after ${ms}ms`);
    this.name = "SummarizerTimeoutError";
  }
}

/**
 * Call a summarizer, with an optional timeout. Sync and async summarizers
 * are both accepted. The timer is cleared when the call settles.
 *
 * @param summarizer - Summarizer to call.
 * @param request - Request to pass.
 * @param timeoutMs - Milliseconds, or `undefined` for no timeout.
 */
export async function callSummarizer(
  summarizer: Summarizer,
  request: SummarizeRequest,
  timeoutMs: number | undefined,
): Promise<string | SummarizeResult> {
  const call = Promise.resolve().then(() => summarizer(request));
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return call;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SummarizerTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([call, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Input of the callback given to {@link createRollingSummarizer}. */
export interface RollingSummaryInput {
  /** Text of the previous rolling summary, when one was among the items. */
  readonly previous?: string;
  /** Summary level of the previous summary (0 when there is none). */
  readonly level: number;
  /** Items to fold in (previous summaries removed). */
  readonly items: readonly ContextItem[];
  /** Task goal. */
  readonly goal: string;
  /** Token budget of the guard. */
  readonly budget: number;
}

/**
 * Wrap a summary callback into a rolling (hierarchical) summarizer: when
 * the items to summarize include an earlier summary, its text is passed as
 * `previous` and the callback folds the new items into it, so the context
 * keeps one summary that grows by levels instead of a pile of summaries.
 * The result carries `meta.summaryLevel` and `meta.rolledItems`. The guard
 * recognizes a rolling summarizer and passes the summaries it holds (pinned
 * or not) back in on the next compaction.
 *
 * @example
 * ```ts
 * const summarizer = createRollingSummarizer(async ({ previous, items }) =>
 *   llm(`Update this summary:\n${previous ?? "(none)"}\nwith:\n${items.map((i) => i.content).join("\n")}`));
 * const guard = new ContextGuard({ maxTokens: 8000, summarizer });
 * ```
 */
export function createRollingSummarizer(
  summarize: (input: RollingSummaryInput) => Promise<string> | string,
): Summarizer & {
  /** Marker: the guard passes the summaries it holds back in to be folded. */
  readonly foldsSummaries: true;
} {
  if (typeof summarize !== "function") throw new TypeError("createRollingSummarizer needs a function.");
  const summarizer: Summarizer = async (request) => {
    const previous: string[] = [];
    let level = 0;
    let rolled = 0;
    const items = request.items.filter((item) => {
      if (item.meta.summary !== true) return true;
      previous.push(item.content.replace(/^Conversation summary:\n/, ""));
      const itemLevel = typeof item.meta.summaryLevel === "number" ? item.meta.summaryLevel : 1;
      level = Math.max(level, itemLevel);
      rolled += typeof item.meta.rolledItems === "number" ? item.meta.rolledItems : (typeof item.meta.replacedItems === "number" ? item.meta.replacedItems : 0);
      return false;
    });
    const content = await summarize({
      ...(previous.length > 0 ? { previous: previous.join("\n") } : {}),
      level,
      items,
      goal: request.goal,
      budget: request.budget,
    });
    return { content, meta: { summaryLevel: level + 1, rolledItems: rolled + items.length } };
  };
  // Tells the guard to pass the summaries it already holds back in, so they
  // are folded into the new one instead of piling up.
  return Object.assign(summarizer, { foldsSummaries: true as const });
}
