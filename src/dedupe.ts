/**
 * Duplicate detection helpers used by the `dedupe` option.
 */
import type { ContextItem } from "./types.js";
import { normalizePath } from "./scoring/utils.js";

/**
 * Identity key of an item: two items can only be duplicates when their keys
 * match. Messages match on role and name, files on path, tool results on tool
 * name, plan steps on step number and images on URL.
 *
 * @param item - Item to key.
 */
export function identityKey(item: ContextItem): string {
  switch (item.kind) {
    case "message":
      return `message:${item.role}:${item.name ?? ""}`;
    case "file":
      return `file:${normalizePath(item.path).toLowerCase()}`;
    case "tool-result":
      return `tool:${item.tool}:${item.isError === true ? "error" : "ok"}`;
    case "plan-step":
      return `plan:${item.step}`;
    case "image":
      return `image:${item.url}`;
  }
}

/** Normalize text for exact comparison: trimmed, whitespace runs collapsed. */
export function normalizeForDedupe(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Word 3-gram shingles of a text, lowercased. Texts with fewer than three
 * words produce their words as shingles.
 *
 * @param text - Source text.
 */
export function shingles(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const result = new Set<string>();
  if (words.length < 3) {
    for (const word of words) result.add(word);
    return result;
  }
  for (let i = 0; i + 2 < words.length; i += 1) result.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return result;
}

/**
 * Jaccard similarity of two shingle sets, in `[0, 1]`. Two empty sets are
 * `1` (identical); one empty set is `0`.
 */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const value of small) if (large.has(value)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * Similarity of two texts with word 3-gram Jaccard. Cheap, deterministic,
 * and blind to meaning: it finds re-sent or slightly edited text.
 */
export function textSimilarity(a: string, b: string): number {
  return jaccard(shingles(a), shingles(b));
}
