/** Internal helpers shared by scoring strategies. */
import type { ContextItem } from "../types.js";

/** Clamp a number into `[0, 1]`. Non-finite values become `0`. */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** Escape a string so it can be placed inside a `RegExp` literally. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Normalize a path for comparisons: forward slashes, no leading `./` or `/`. */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "");
}

/** Last path segment. */
export function basename(path: string): string {
  const normalized = normalizePath(path);
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
}

/**
 * Build a case-insensitive, word-boundary-aware matcher.
 *
 * Symbols and terms usually contain only word characters, so `\b` behaves.
 * Values that start or end with a non-word character fall back to a literal
 * search, because `\b` would never match there.
 */
export function createWordMatcher(value: string): (text: string) => boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return () => false;
  const escaped = escapeRegExp(trimmed);
  const needsBoundary = /^\w/.test(trimmed) && /\w$/.test(trimmed);
  if (!needsBoundary) {
    const lower = trimmed.toLowerCase();
    return (text: string) => text.toLowerCase().includes(lower);
  }
  const pattern = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, "i");
  return (text: string) => pattern.test(text);
}

/** Count matches of a matcher, capped to keep work bounded. */
export function countMatches(text: string, matcher: (text: string) => boolean): number {
  if (!matcher(text)) return 0;
  return 1;
}

/** Text used for semantic and importance scoring of an item. */
export function itemText(item: ContextItem): string {
  switch (item.kind) {
    case "message":
      return `${item.role}: ${item.name ?? ""}\n${item.content}`;
    case "file":
      return `${item.path} ${item.symbol ?? ""}\n${item.content}`;
    case "tool-result":
      return `${item.tool}\n${item.content}`;
    case "plan-step":
      return `${item.content}`;
    case "image":
      return `${item.url} ${item.content}`;
  }
}

/** Short label for reports. */
export function itemLabel(item: ContextItem): string {
  switch (item.kind) {
    case "message":
      return `${item.role}${item.name ? `:${item.name}` : ""}`;
    case "file":
      return item.path;
    case "tool-result":
      return `tool:${item.tool}`;
    case "plan-step":
      return `plan-step:${item.step}`;
    case "image":
      return `image:${basename(item.url)}`;
  }
}
