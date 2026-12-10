/**
 * Context retention measurement.
 *
 * A trimming policy is only useful if the kept context still holds the facts a
 * later turn needs. This module measures that, cheaply and offline. It checks
 * whether terms, file paths and symbols survive a trim.
 *
 * It does **not** measure task success. A model can still fail with every gold
 * term in the context, and a short but well-chosen context can win without
 * them. Treat the numbers as a regression guard, not a scoreboard.
 *
 * ```ts
 * const gold = { terms: ["401"], paths: ["src/auth.ts"], symbols: ["parseToken"] };
 * const result = measureRetention(guard.export(), gold);
 * console.log(result.coverage, result.missed);
 * ```
 */
import type { AddItemInput, ContextItem, ModelFamily } from "./types.js";
import { InvalidItemError } from "./errors.js";
import { createWordMatcher, itemText, normalizePath } from "./scoring/utils.js";
import { ContextGuard } from "./buffer.js";

/** Facts that a later turn needs. Every entry is checked on its own. */
export interface RetentionGold {
  /** Free-text terms, for example `401` or `refresh token`. */
  readonly terms?: readonly string[];
  /** File paths. A path matches by equality or by suffix. */
  readonly paths?: readonly string[];
  /** Symbols, matched on a file item's `symbol` field or in its content. */
  readonly symbols?: readonly string[];
}

/** Result of {@link measureRetention}. */
export interface RetentionResult {
  /** Fraction of gold entries that the accepted items contain, in `[0, 1]`. */
  readonly coverage: number;
  /** Gold entries that were found, in gold order, prefixed with their kind. */
  readonly matched: readonly string[];
  /** Gold entries that were not found, in gold order. */
  readonly missed: readonly string[];
  /** Sum of the stored `tokens` field of the accepted items. */
  readonly tokens: number;
  /** Number of accepted items. */
  readonly items: number;
}

/** One budget in a {@link compareBudgets} table. */
export interface ReplayRow {
  /** Token budget that was applied. */
  readonly budget: number;
  /** Items kept by the export. */
  readonly kept: number;
  /** Items dropped by the export. */
  readonly dropped: number;
  /** Tokens of the kept items. */
  readonly tokens: number;
  /** Gold coverage of the kept items, in `[0, 1]`. */
  readonly coverage: number;
  /** Gold entries that the kept items do not hold. */
  readonly missed: readonly string[];
}

/** Options for {@link compareBudgets}. */
export interface CompareBudgetsOptions {
  /** Strategy name. Defaults to the guard default, `recency-role`. */
  readonly strategy?: string;
  /** Model family for the token estimate. Defaults to `generic`. */
  readonly model?: ModelFamily;
}

/** One gold entry plus the test that finds it. */
interface GoldCheck {
  readonly label: string;
  readonly found: (items: readonly ContextItem[]) => boolean;
}

/**
 * Check whether a file path matches a gold path.
 *
 * Both sides are normalized first, so `.\src\auth.ts` and `src/auth.ts/` are
 * equal. A gold path also matches a longer item path that ends with it, which
 * covers monorepo prefixes such as `packages/app/src/auth.ts`.
 */
function pathMatches(itemPath: string, goldPath: string): boolean {
  const item = normalizePath(itemPath).toLowerCase();
  const gold = normalizePath(goldPath).toLowerCase();
  if (gold.length === 0) return false;
  return item === gold || item.endsWith(`/${gold}`);
}

/** True when a file item names the symbol or its content mentions it. */
function fileHasSymbol(items: readonly ContextItem[], symbol: string): boolean {
  const matcher = createWordMatcher(symbol);
  const lowered = symbol.toLowerCase();
  return items.some(
    (item) =>
      item.kind === "file" &&
      ((item.symbol !== undefined && item.symbol.toLowerCase() === lowered) || matcher(item.content)),
  );
}

/** True when any accepted item contains the term as a whole word. */
function itemsHaveTerm(items: readonly ContextItem[], term: string): boolean {
  const matcher = createWordMatcher(term);
  return items.some((item) => matcher(itemText(item)));
}

/**
 * Build the ordered check list. Terms come first, then paths, then symbols;
 * within each list the caller's order is kept. The order is part of the
 * contract, so `matched` and `missed` are stable between runs.
 */
function buildChecks(gold: RetentionGold): GoldCheck[] {
  const checks: GoldCheck[] = [];
  for (const term of gold.terms ?? []) {
    checks.push({ label: `term:${term}`, found: (items) => itemsHaveTerm(items, term) });
  }
  for (const path of gold.paths ?? []) {
    checks.push({
      label: `path:${path}`,
      found: (items) => items.some((item) => item.kind === "file" && pathMatches(item.path, path)),
    });
  }
  for (const symbol of gold.symbols ?? []) {
    checks.push({ label: `symbol:${symbol}`, found: (items) => fileHasSymbol(items, symbol) });
  }
  return checks;
}

/**
 * Measure how much of a gold set the accepted items hold.
 *
 * Matching is case-insensitive. Terms and symbols use word boundaries, so
 * `render` does not match `prerendered`. A path matches a file item by
 * equality or by suffix. An empty gold set gives `coverage: 0`, because there
 * is nothing to cover.
 *
 * @param items - Accepted items, usually the result of `guard.export()`.
 * @param gold - Terms, paths and symbols that the next turn needs.
 * @returns Coverage plus the matched and missed labels, in gold order.
 */
export function measureRetention(
  items: readonly ContextItem[],
  gold: RetentionGold,
): RetentionResult {
  const checks = buildChecks(gold);
  const matched: string[] = [];
  const missed: string[] = [];
  for (const check of checks) {
    if (check.found(items)) matched.push(check.label);
    else missed.push(check.label);
  }
  const tokens = items.reduce((sum, item) => sum + (Number.isFinite(item.tokens) ? item.tokens : 0), 0);
  return {
    coverage: checks.length === 0 ? 0 : matched.length / checks.length,
    matched,
    missed,
    tokens,
    items: items.length,
  };
}

/**
 * Rebuild an add input from an item, so a new guard can hold the same content.
 *
 * The guard has no "add an item" method, so this keeps the mapping in one
 * place. Fields the guard computes (`tokens`, `seq`) are left out on purpose.
 */
function toInput(item: ContextItem): AddItemInput {
  const common = {
    id: item.id,
    pinned: item.pinned,
    ...(item.priority !== undefined ? { priority: item.priority } : {}),
    meta: { ...item.meta },
  };
  switch (item.kind) {
    case "message":
      return {
        kind: "message",
        role: item.role,
        content: item.content,
        ...(item.name !== undefined ? { name: item.name } : {}),
        ...common,
      };
    case "file":
      return {
        kind: "file",
        path: item.path,
        content: item.content,
        ...(item.startLine !== undefined ? { startLine: item.startLine } : {}),
        ...(item.endLine !== undefined ? { endLine: item.endLine } : {}),
        ...(item.symbol !== undefined ? { symbol: item.symbol } : {}),
        ...common,
      };
    case "tool-result":
      return {
        kind: "tool-result",
        tool: item.tool,
        content: item.content,
        ...(item.isError !== undefined ? { isError: item.isError } : {}),
        ...common,
      };
    case "plan-step":
      return {
        kind: "plan-step",
        content: item.content,
        step: item.step,
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...common,
      };
    case "image":
      return {
        kind: "image",
        url: item.url,
        content: item.content,
        ...(item.mediaType !== undefined ? { mediaType: item.mediaType } : {}),
        ...(item.detail !== undefined ? { detail: item.detail } : {}),
        ...common,
      };
    default:
      throw new InvalidItemError(`Unknown item kind "${String((item as { kind?: unknown }).kind)}".`);
  }
}

/**
 * Replay the same items at several budgets and measure retention.
 *
 * Each budget builds a fresh guard, adds the items in order and exports. The
 * rows keep the order of `budgets`, so a caller can chart them directly. A
 * call is deterministic: same items, same budgets, same rows.
 *
 * Every budget must be a positive finite number; the guard throws
 * {@link InvalidBudgetError} otherwise. The items must be valid inputs, which
 * items from `guard.items` always are.
 *
 * @param items - Untrimmed items, usually `guard.items` of a probe guard.
 * @param gold - Terms, paths and symbols that the next turn needs.
 * @param budgets - Token budgets to try, in the order to report.
 * @param options - Strategy and model family. Both are optional.
 * @returns One row per budget, in the given order.
 */
export function compareBudgets(
  items: readonly ContextItem[],
  gold: RetentionGold,
  budgets: readonly number[],
  options: CompareBudgetsOptions = {},
): ReplayRow[] {
  return budgets.map((budget) => {
    // Ingest first, trim once: add-time pruning would evict items before the
    // whole trace is in, which would make the budget rows incomparable.
    const guard = new ContextGuard({
      maxTokens: budget,
      deferTrim: true,
      ...(options.strategy !== undefined ? { strategy: options.strategy } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
    });
    for (const item of items) guard.add(toInput(item));
    const exported = guard.export();
    const retention = measureRetention(exported, gold);
    return {
      budget,
      kept: exported.length,
      dropped: items.length - exported.length,
      tokens: retention.tokens,
      coverage: retention.coverage,
      missed: retention.missed,
    };
  });
}
