/**
 * The trim planner: decides which items leave the context. Pure: it never
 * mutates items and never reads the clock or the strategy itself; the guard
 * passes both in.
 */
import type {
  CachePrefixReport,
  ContextItem,
  EvictionReason,
  EvictionRecord,
  ItemKind,
  ScoreExplanation,
} from "./types.js";
import { clamp01, itemLabel } from "./scoring/utils.js";

/** Prompt-cache prefix descriptor passed to {@link planTrim}. */
export interface TrimCachePrefix {
  /** True for items inside the stable prefix boundary. */
  readonly isPrefix: (item: ContextItem) => boolean;
  /** `protect` drops non-prefix items first; `penalize` scales prefix scores. */
  readonly mode: "protect" | "penalize";
  /** Score multiplier for prefix items in `penalize` mode, in `[0, 1]`. */
  readonly penalty: number;
}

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
  /** Per-section token sub-budgets, keyed by `item.section`. */
  readonly sectionBudgets?: Readonly<Record<string, number>>;
  /** True for items that are never dropped. */
  readonly isProtected: (item: ContextItem) => boolean;
  /** Wall-clock time used for expiry. */
  readonly now: number;
  /** Score explanation for one item. Called lazily, at most once per item. */
  readonly explain: (item: ContextItem) => ScoreExplanation;
  /**
   * Optional fast score used only for ranking. When given, `explain` is
   * called just for the items that are dropped, so ranking a large buffer
   * allocates no explanation per item. It must agree with
   * `explain(item).total`.
   */
  readonly score?: (item: ContextItem) => number;
  /** Operation recorded on each eviction. */
  readonly origin: EvictionRecord["origin"];
  /**
   * After the global pass, put back dropped items, best first, that fit in
   * the room the larger drops left. Default `true`.
   */
  readonly backfill?: boolean;
  /** Optional prompt-cache prefix protection or score penalty. */
  readonly cachePrefix?: TrimCachePrefix;
}

/** Result of {@link planTrim}. */
export interface TrimPlan {
  /** Ids that stay. */
  readonly keptIds: ReadonlySet<string>;
  /** Items that leave, in drop order. */
  readonly droppedItems: readonly ContextItem[];
  /** One record per dropped item, same order. */
  readonly dropped: readonly EvictionRecord[];
  /** Prompt-cache preservation estimate, present when `cachePrefix` was given. */
  readonly cachePrefix?: CachePrefixReport;
}

const NO_PARTS: Readonly<Record<string, number>> = Object.freeze({});

/** An item with its score explanation, as {@link compareWorstFirst} orders them. */
export interface Ranked {
  /** The item. */
  readonly item: ContextItem;
  /** Its score explanation. */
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
 * Lazily yield entries worst first. Heapify is O(n) and each pull is
 * O(log n), so taking k victims out of n items costs O(n + k log n) instead
 * of the O(n log n) of a full sort. Same order as sorting with
 * {@link compareWorstFirst}.
 */
function* worstFirst(entries: Ranked[], many = false): Generator<Ranked> {
  if (many) {
    // A large share will be taken: one native sort beats many heap pulls.
    yield* entries.sort(compareWorstFirst);
    return;
  }
  const heap = entries;
  const n0 = heap.length;
  const siftDown = (start: number, size: number): void => {
    let i = start;
    for (;;) {
      const left = 2 * i + 1;
      if (left >= size) return;
      const right = left + 1;
      let smallest = left;
      if (right < size && compareWorstFirst(heap[right]!, heap[left]!) < 0) smallest = right;
      if (compareWorstFirst(heap[smallest]!, heap[i]!) >= 0) return;
      const tmp = heap[i]!;
      heap[i] = heap[smallest]!;
      heap[smallest] = tmp;
      i = smallest;
    }
  };
  for (let i = (n0 >> 1) - 1; i >= 0; i -= 1) siftDown(i, n0);
  for (let size = n0; size > 0; size -= 1) {
    const top = heap[0]!;
    heap[0] = heap[size - 1]!;
    siftDown(0, size - 1);
    yield top;
  }
}

/**
 * Read-only set of kept ids, built lazily: planning on the add path never
 * reads it, so it costs nothing there; the first read materializes it once.
 */
class KeptIds implements ReadonlySet<string> {
  #items: readonly ContextItem[];
  #removed: ReadonlySet<ContextItem>;
  #set: Set<string> | undefined;

  constructor(items: readonly ContextItem[], removed: ReadonlySet<ContextItem>) {
    this.#items = items;
    this.#removed = removed;
  }

  #materialize(): Set<string> {
    if (!this.#set) {
      const set = new Set<string>();
      for (const item of this.#items) if (!this.#removed.has(item)) set.add(item.id);
      this.#set = set;
    }
    return this.#set;
  }

  get size(): number {
    return this.#materialize().size;
  }
  has(id: string): boolean {
    return this.#materialize().has(id);
  }
  forEach(callback: (value: string, key: string, set: ReadonlySet<string>) => void, thisArg?: unknown): void {
    for (const id of this.#materialize()) callback.call(thisArg, id, id, this);
  }
  entries(): SetIterator<[string, string]> {
    return this.#materialize().entries();
  }
  keys(): SetIterator<string> {
    return this.#materialize().keys();
  }
  values(): SetIterator<string> {
    return this.#materialize().values();
  }
  [Symbol.iterator](): SetIterator<string> {
    return this.#materialize()[Symbol.iterator]();
  }
}

/**
 * Plan a trim.
 *
 * Order of the passes:
 * 1. Expired items go (`expired`).
 * 2. Each kind over its sub-budget drops its worst items (`kind-budget`),
 *    then each section over its sub-budget (`section-budget`).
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
  const sectionBudgets = Object.entries(input.sectionBudgets ?? {}).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]),
  );
  const cache = input.cachePrefix;
  const protectPrefix = cache?.mode === "protect" ? cache.isPrefix : undefined;
  let prefixItems = 0;
  let prefixTokens = 0;
  if (cache) {
    for (const item of items) {
      if (cache.isPrefix(item)) {
        prefixItems += 1;
        prefixTokens += item.tokens;
      }
    }
  }
  let keptPrefixItems = prefixItems;
  let keptPrefixTokens = prefixTokens;
  const cacheReport = (): { cachePrefix?: CachePrefixReport } =>
    cache
      ? {
          cachePrefix: {
            mode: cache.mode,
            prefixItems,
            prefixTokens,
            keptPrefixItems,
            keptPrefixTokens,
            preservation: prefixTokens > 0 ? clamp01(keptPrefixTokens / prefixTokens) : 1,
          },
        }
      : {};
  const hasExpiry = items.some((item) => item.expiresAt !== undefined);
  if (!hasExpiry && kindBudgets.length === 0 && sectionBudgets.length === 0 && input.totalTokens <= maxTokens && items.length <= maxItems) {
    return { keptIds: new KeptIds(items, new Set()), droppedItems: [], dropped: [], ...cacheReport() };
  }

  // Explanations are memoized by item identity; every item is scored at
  // most once per plan. In `penalize` mode, prefix scores are scaled down
  // before ranking and recording.
  const explanations = new Map<ContextItem, ScoreExplanation>();
  const explain = (item: ContextItem): ScoreExplanation => {
    let explanation = explanations.get(item);
    if (!explanation) {
      explanation = input.explain(item);
      if (cache?.mode === "penalize" && cache.isPrefix(item)) {
        explanation = {
          ...explanation,
          total: clamp01(explanation.total * cache.penalty),
          notes: [...(explanation.notes ?? []), `cache-prefix penalty ×${cache.penalty}`],
        };
      }
      explanations.set(item, explanation);
    }
    return explanation;
  };

  // Track the (usually few) dropped items rather than every kept id.
  const removed = new Set<ContextItem>();
  const kept = {
    has: (item: ContextItem): boolean => !removed.has(item),
    delete: (item: ContextItem): void => void removed.add(item),
    add: (item: ContextItem): void => void removed.delete(item),
  };
  const droppedItems: ContextItem[] = [];
  const dropped: EvictionRecord[] = [];
  let usedTokens = input.totalTokens;
  let usedCount = items.length;
  // Per-kind totals, only for kinds with a sub-budget, kept current by drop()
  // and backfill so no pass rescans the items.
  const kindUsed = new Map<ItemKind, number>();
  const sectionUsed = new Map<string, number>();
  for (const [section] of sectionBudgets) sectionUsed.set(section, 0);
  if (sectionUsed.size > 0) {
    for (const item of items) {
      const used = item.section !== undefined ? sectionUsed.get(item.section) : undefined;
      if (used !== undefined) sectionUsed.set(item.section!, used + item.tokens);
    }
  }
  for (const [kind] of kindBudgets) kindUsed.set(kind, 0);
  if (kindUsed.size > 0) {
    for (const item of items) {
      const used = kindUsed.get(item.kind);
      if (used !== undefined) kindUsed.set(item.kind, used + item.tokens);
    }
  }

  const drop = (item: ContextItem, reason: EvictionReason, detail?: string): void => {
    const explanation = explain(item);
    kept.delete(item);
    usedTokens -= item.tokens;
    usedCount -= 1;
    if (cache?.isPrefix(item)) {
      keptPrefixItems -= 1;
      keptPrefixTokens -= item.tokens;
    }
    if (kindUsed.has(item.kind)) kindUsed.set(item.kind, kindUsed.get(item.kind)! - item.tokens);
    if (item.section !== undefined && sectionUsed.has(item.section)) {
      sectionUsed.set(item.section, sectionUsed.get(item.section)! - item.tokens);
    }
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
  // The score-only fast path pays off when few items go (the add path);
  // when a large share must go, every dropped item is explained anyway, so
  // ranking by explanation avoids scoring those items twice.
  const overTokens = input.totalTokens > 0 ? Math.max(0, input.totalTokens - maxTokens) / input.totalTokens : 0;
  const overItems = items.length > 0 ? Math.max(0, items.length - maxItems) / items.length : 0;
  const heavy = Math.max(overTokens, overItems) >= 0.2;
  const rawScore = heavy ? undefined : input.score;
  const scoreOf = rawScore
    ? (item: ContextItem): number => {
        const value = rawScore(item);
        return cache?.mode === "penalize" && cache.isPrefix(item) ? clamp01(value * cache.penalty) : value;
      }
    : undefined;
  const keptCandidates = (filter?: (item: ContextItem) => boolean): Generator<Ranked> => {
    const entries: Ranked[] = [];
    for (const item of items) {
      if (kept.has(item) && !isProtected(item) && (!filter || filter(item))) {
        const known = explanations.get(item);
        entries.push({
          item,
          explanation: known ?? (scoreOf ? { total: scoreOf(item), parts: NO_PARTS } : explain(item)),
        });
      }
    }
    return worstFirst(entries, heavy);
  };
  // In `protect` mode, the first round ranks only non-prefix items. A second
  // round runs only if the budget is still not met, so prefix items go last.
  const withPrefixRounds = (round: (includePrefix: boolean) => void): void => {
    if (!protectPrefix) {
      round(true);
      return;
    }
    round(false);
    round(true);
  };
  const matchesPrefixRound = (includePrefix: boolean, filter?: (item: ContextItem) => boolean) =>
    (item: ContextItem): boolean => {
      if (protectPrefix && protectPrefix(item) !== includePrefix) return false;
      return !filter || filter(item);
    };

  // 1. Expired.
  if (hasExpiry) {
    for (const item of items) {
      if (item.expiresAt !== undefined && item.expiresAt <= input.now && !isProtected(item)) {
        drop(item, "expired", `expired ${Math.max(0, Math.round(input.now - item.expiresAt))}ms ago`);
      }
    }
  }

  // 2. Kind sub-budgets. Per-kind totals are tracked incrementally so the
  // backfill pass never rescans the items.
  for (const [kind, budget] of kindBudgets) {
    if ((kindUsed.get(kind) ?? 0) <= budget) continue;
    withPrefixRounds((includePrefix) => {
      if ((kindUsed.get(kind) ?? 0) <= budget) return;
      for (const entry of keptCandidates(matchesPrefixRound(includePrefix, (item) => item.kind === kind))) {
        if ((kindUsed.get(kind) ?? 0) <= budget) break;
        drop(entry.item, "kind-budget", `${kind} items use more than their ${budget}-token sub-budget`);
      }
    });
  }

  // 2b. Section sub-budgets.
  for (const [section, budget] of sectionBudgets) {
    if ((sectionUsed.get(section) ?? 0) <= budget) continue;
    withPrefixRounds((includePrefix) => {
      if ((sectionUsed.get(section) ?? 0) <= budget) return;
      for (const entry of keptCandidates(matchesPrefixRound(includePrefix, (item) => item.section === section))) {
        if ((sectionUsed.get(section) ?? 0) <= budget) break;
        drop(entry.item, "section-budget", `section "${section}" uses more than its ${budget}-token sub-budget`);
      }
    });
  }

  // 3. Items that can never fit.
  if (usedTokens > maxTokens) {
    const protectedTokens = items.reduce(
      (sum, item) => (kept.has(item) && isProtected(item) ? sum + item.tokens : sum),
      0,
    );
    const room = Math.max(0, maxTokens - protectedTokens);
    for (const item of items) {
      if (kept.has(item) && !isProtected(item) && item.tokens > room) {
        drop(item, "token-budget", `needs ${item.tokens} tokens; only ${room} fit beside protected items`);
      }
    }
  }

  // 4. Global limits, worst first. In `protect` mode non-prefix items go in
  // round 1 and prefix items only in round 2, if still over budget.
  const globalDrops: ContextItem[] = [];
  if (usedTokens > maxTokens || usedCount > maxItems) {
    withPrefixRounds((includePrefix) => {
      if (usedTokens <= maxTokens && usedCount <= maxItems) return;
      for (const entry of keptCandidates(matchesPrefixRound(includePrefix))) {
        if (usedTokens <= maxTokens && usedCount <= maxItems) break;
        drop(entry.item, usedTokens > maxTokens ? "token-budget" : "item-limit");
        globalDrops.push(entry.item);
      }
    });
  }

  // 5. Backfill, best first.
  if (input.backfill !== false && globalDrops.length > 1) {
    const budgetFor = new Map(kindBudgets);
    const sectionBudgetFor = new Map(sectionBudgets);
    const restored = new Set<string>();
    let smallest = Number.POSITIVE_INFINITY;
    for (const item of globalDrops) if (item.tokens < smallest) smallest = item.tokens;
    for (let i = globalDrops.length - 1; i >= 0; i -= 1) {
      // Stop as soon as not even the smallest dropped item could come back.
      if (usedTokens + smallest > maxTokens || usedCount >= maxItems) break;
      const item = globalDrops[i]!;
      if (usedTokens + item.tokens > maxTokens) continue;
      const kindBudget = budgetFor.get(item.kind);
      if (kindBudget !== undefined && (kindUsed.get(item.kind) ?? 0) + item.tokens > kindBudget) continue;
      const sectionBudget = item.section !== undefined ? sectionBudgetFor.get(item.section) : undefined;
      if (sectionBudget !== undefined && (sectionUsed.get(item.section!) ?? 0) + item.tokens > sectionBudget) continue;
      restored.add(item.id);
      kept.add(item);
      usedTokens += item.tokens;
      usedCount += 1;
      if (cache?.isPrefix(item)) {
        keptPrefixItems += 1;
        keptPrefixTokens += item.tokens;
      }
      if (kindUsed.has(item.kind)) kindUsed.set(item.kind, kindUsed.get(item.kind)! + item.tokens);
      if (item.section !== undefined && sectionUsed.has(item.section)) {
        sectionUsed.set(item.section, sectionUsed.get(item.section)! + item.tokens);
      }
    }
    if (restored.size > 0) {
      return {
        keptIds: new KeptIds(items, removed),
        droppedItems: droppedItems.filter((item) => !restored.has(item.id)),
        dropped: dropped.filter((record) => !restored.has(record.id)),
        ...cacheReport(),
      };
    }
  }

  return { keptIds: new KeptIds(items, removed), droppedItems, dropped, ...cacheReport() };
}
