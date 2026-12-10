/**
 * The trim planner: decides which items leave the context. Pure: it never
 * mutates items and never reads the clock or the strategy itself; the guard
 * passes both in.
 */
import type { ContextItem, EvictionReason, EvictionRecord, ItemKind, ScoreExplanation } from "./types.js";
import { itemLabel } from "./scoring/utils.js";

/** Input of {@link planTrim}. */
export interface TrimInput {
  /** Held items, in insertion order. */
  readonly items: readonly ContextItem[];
  /** Sum of `items[].tokens`. */
  readonly totalTokens: number;
  /** Token budget. */
  readonly maxTokens: number;
  /** Item limit. */
  readonly maxItems: number;
  /** Per-kind token sub-budgets. */
  readonly kindBudgets: Readonly<Partial<Record<ItemKind, number>>>;
  /** True for items that are never dropped. */
  readonly isProtected: (item: ContextItem) => boolean;
  /** Wall-clock time used for expiry. */
  readonly now: number;
  /** Score explanation for one item. Called lazily, at most once per item. */
  readonly explain: (item: ContextItem) => ScoreExplanation;
  /** Operation recorded on each eviction. */
  readonly origin: EvictionRecord["origin"];
  /**
   * After the global pass, put back dropped items, best first, that fit in
   * the room the larger drops left. Default `true`.
   */
  readonly backfill?: boolean;
}

/** Result of {@link planTrim}. */
export interface TrimPlan {
  /** Ids that stay. */
  readonly keptIds: ReadonlySet<string>;
  /** Items that leave, in drop order. */
  readonly droppedItems: readonly ContextItem[];
  /** One record per dropped item, same order. */
  readonly dropped: readonly EvictionRecord[];
}

interface Ranked {
  readonly item: ContextItem;
  readonly explanation: ScoreExplanation;
}

/**
 * Worst-first order: lower priority, then lower score, then older, then id.
 * Fully deterministic.
 */
export function compareWorstFirst(a: Ranked, b: Ranked): number {
  const priorityA = a.item.priority ?? 0;
  const priorityB = b.item.priority ?? 0;
  if (priorityA !== priorityB) return priorityA - priorityB;
  if (a.explanation.total !== b.explanation.total) return a.explanation.total - b.explanation.total;
  if (a.item.seq !== b.item.seq) return a.item.seq - b.item.seq;
  if (a.item.id === b.item.id) return 0;
  return a.item.id < b.item.id ? -1 : 1;
}

/**
 * Plan a trim.
 *
 * Order of the passes:
 * 1. Expired items go (`expired`).
 * 2. Each kind over its sub-budget drops its worst items (`kind-budget`).
 * 3. An item larger than the room left after protected items can never fit;
 *    it goes first, so it cannot push every other item out (`token-budget`).
 * 4. The worst items go until both global limits hold (`token-budget`, then
 *    `item-limit`).
 * 5. Backfill: items dropped in pass 4 come back, best first, when they fit.
 *
 * Protected items are never dropped. When they alone exceed a limit, they
 * stay and the caller reports the overflow.
 */
export function planTrim(input: TrimInput): TrimPlan {
  const { items, maxTokens, maxItems, isProtected, origin } = input;
  const kindBudgets = Object.entries(input.kindBudgets).filter(
    (entry): entry is [ItemKind, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]),
  );
  const hasExpiry = items.some((item) => item.expiresAt !== undefined);
  if (!hasExpiry && kindBudgets.length === 0 && input.totalTokens <= maxTokens && items.length <= maxItems) {
    return { keptIds: new Set(items.map((item) => item.id)), droppedItems: [], dropped: [] };
  }

  const explanations = new Map<string, ScoreExplanation>();
  const explain = (item: ContextItem): ScoreExplanation => {
    let explanation = explanations.get(item.id);
    if (!explanation) {
      explanation = input.explain(item);
      explanations.set(item.id, explanation);
    }
    return explanation;
  };

  const kept = new Set(items.map((item) => item.id));
  const droppedItems: ContextItem[] = [];
  const dropped: EvictionRecord[] = [];
  let usedTokens = input.totalTokens;
  let usedCount = items.length;

  const drop = (item: ContextItem, reason: EvictionReason, detail?: string): void => {
    const explanation = explain(item);
    kept.delete(item.id);
    usedTokens -= item.tokens;
    usedCount -= 1;
    droppedItems.push(item);
    dropped.push({
      id: item.id,
      kind: item.kind,
      label: itemLabel(item),
      tokens: item.tokens,
      score: explanation.total,
      parts: explanation.parts,
      reason,
      origin,
      ...(detail !== undefined ? { detail } : {}),
    });
  };
  const keptCandidates = (filter?: (item: ContextItem) => boolean): Ranked[] =>
    items
      .filter((item) => kept.has(item.id) && !isProtected(item) && (!filter || filter(item)))
      .map((item) => ({ item, explanation: explain(item) }))
      .sort(compareWorstFirst);

  // 1. Expired.
  if (hasExpiry) {
    for (const item of items) {
      if (item.expiresAt !== undefined && item.expiresAt <= input.now && !isProtected(item)) {
        drop(item, "expired", `expired ${Math.max(0, Math.round(input.now - item.expiresAt))}ms ago`);
      }
    }
  }

  // 2. Kind sub-budgets.
  const kindTokens = (kind: ItemKind): number =>
    items.reduce((sum, item) => (item.kind === kind && kept.has(item.id) ? sum + item.tokens : sum), 0);
  for (const [kind, budget] of kindBudgets) {
    let used = kindTokens(kind);
    if (used <= budget) continue;
    for (const entry of keptCandidates((item) => item.kind === kind)) {
      if (used <= budget) break;
      used -= entry.item.tokens;
      drop(entry.item, "kind-budget", `${kind} items use more than their ${budget}-token sub-budget`);
    }
  }

  // 3. Items that can never fit.
  if (usedTokens > maxTokens) {
    const protectedTokens = items.reduce(
      (sum, item) => (kept.has(item.id) && isProtected(item) ? sum + item.tokens : sum),
      0,
    );
    const room = Math.max(0, maxTokens - protectedTokens);
    for (const item of items) {
      if (kept.has(item.id) && !isProtected(item) && item.tokens > room) {
        drop(item, "token-budget", `needs ${item.tokens} tokens; only ${room} fit beside protected items`);
      }
    }
  }

  // 4. Global limits, worst first.
  const globalDrops: ContextItem[] = [];
  if (usedTokens > maxTokens || usedCount > maxItems) {
    for (const entry of keptCandidates()) {
      if (usedTokens <= maxTokens && usedCount <= maxItems) break;
      drop(entry.item, usedTokens > maxTokens ? "token-budget" : "item-limit");
      globalDrops.push(entry.item);
    }
  }

  // 5. Backfill, best first.
  if (input.backfill !== false && globalDrops.length > 1) {
    const budgetFor = new Map(kindBudgets);
    for (const item of [...globalDrops].reverse()) {
      if (usedTokens + item.tokens > maxTokens || usedCount + 1 > maxItems) continue;
      const kindBudget = budgetFor.get(item.kind);
      if (kindBudget !== undefined && kindTokens(item.kind) + item.tokens > kindBudget) continue;
      const index = droppedItems.indexOf(item);
      droppedItems.splice(index, 1);
      dropped.splice(index, 1);
      kept.add(item.id);
      usedTokens += item.tokens;
      usedCount += 1;
    }
  }

  return { keptIds: kept, droppedItems, dropped };
}
