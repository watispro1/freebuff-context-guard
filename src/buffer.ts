/**
 * The bounded context buffer.
 */
import type {
  AddFileChunkInput,
  AddImageInput,
  AddItemInput,
  AddMessageInput,
  AddPlanStepInput,
  AddToolResultInput,
  BudgetDecision,
  BudgetPlan,
  CachePrefixOptions,
  CachePrefixReport,
  CompositeWeights,
  DedupeOptions,
  EvictionReason,
  GuardEventMap,
  GuardListener,
  ItemExplanation,
  SummarizeResult,
  Summarizer,
  ContextGuardOptions,
  ContextItem,
  EmbeddingProvider,
  EvictionRecord,
  ExportOptions,
  ExportReport,
  FileChunkItem,
  GuardStats,
  ImageItem,
  ImportanceSpec,
  ItemKind,
  MessageItem,
  MessageRole,
  ModelFamily,
  PinOptions,
  PlanStepItem,
  PlanStepStatus,
  ResolvedCachePrefixOptions,
  ResolvedContextGuardOptions,
  ScoreContext,
  ScoreExplanation,
  ScoringStrategy,
  SummarizeRequest,
  SummaryRecord,
  TokenEstimator,
  ToolResultItem,
} from "./types.js";
import { InvalidBudgetError, InvalidItemError, StrategyConfigurationError } from "./errors.js";
import { MODEL_FAMILIES, createHeuristicEstimator, estimateItemTokens, truncateContent } from "./tokens.js";
import {
  DEFAULT_STRATEGY_NAME,
  StrategyRegistry,
  createBuiltInStrategies,
} from "./scoring/registry.js";
import { DEFAULT_COMPOSITE_WEIGHTS } from "./scoring/composite.js";
import { clamp01, createWordMatcher, itemLabel, normalizePath } from "./scoring/utils.js";
import { planTrim, type TrimPlan } from "./trim.js";
import { GuardEmitter } from "./events.js";
import { identityKey, jaccard, normalizeForDedupe, shingles } from "./dedupe.js";
import { callSummarizer } from "./summarize.js";
import { buildExplanations } from "./explain.js";
import { resolveModelPreset } from "./models.js";
import {
  STATE_VERSION,
  migrateState,
  parseState,
  stateToGuardOptions,
  type SerializedGuardState,
} from "./serialization.js";

/** Roles accepted for message items. */
const MESSAGE_ROLES: ReadonlySet<MessageRole> = new Set(["system", "user", "assistant", "tool"]);
/** Plan statuses accepted for plan items. */
const PLAN_STATUSES: ReadonlySet<PlanStepStatus> = new Set(["pending", "active", "done"]);

let idCounter = 0;

/** Default id generator: unique per process without any dependency. */
function defaultIdFactory(): string {
  idCounter += 1;
  return `cg_${idCounter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

type TrimResult = TrimPlan;

/** Every eviction reason, for zeroed counters. */
function emptyReasonCounts(): Record<EvictionReason, number> {
  return {
    "token-budget": 0,
    "item-limit": 0,
    "kind-budget": 0,
    "section-budget": 0,
    expired: 0,
    duplicate: 0,
    manual: 0,
    "replaced-by-summary": 0,
  };
}

const ITEM_KINDS: readonly ItemKind[] = ["message", "file", "tool-result", "plan-step", "image"];

/** Validate and resolve the `dedupe` option. */
function resolveDedupe(value: boolean | DedupeOptions | undefined): false | Required<DedupeOptions> {
  if (value === undefined || value === false) return false;
  const options: DedupeOptions = value === true ? {} : value;
  if (typeof options !== "object" || options === null) {
    throw new InvalidBudgetError("dedupe must be a boolean or an options object.");
  }
  const threshold = options.threshold ?? 0.9;
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new InvalidBudgetError(`dedupe.threshold must be in (0, 1], got ${String(options.threshold)}.`);
  }
  const minLength = options.minLength ?? 40;
  if (!Number.isFinite(minLength) || minLength < 0) {
    throw new InvalidBudgetError(`dedupe.minLength must be a non-negative number, got ${String(options.minLength)}.`);
  }
  return { nearDuplicates: options.nearDuplicates !== false, threshold, minLength };
}

/** Validate and resolve the `cachePrefix` option. */
function resolveCachePrefix(
  value: boolean | CachePrefixOptions | undefined,
): false | ResolvedCachePrefixOptions {
  if (value === undefined || value === false) return false;
  if (value !== true && (typeof value !== "object" || value === null)) {
    throw new InvalidBudgetError("cachePrefix must be a boolean or an options object.");
  }
  const options: CachePrefixOptions = value === true ? {} : value;
  const mode = options.mode ?? "protect";
  if (mode !== "protect" && mode !== "penalize") {
    throw new InvalidBudgetError(`cachePrefix.mode must be "protect" or "penalize", got "${String(options.mode)}".`);
  }
  let items: number | null = null;
  if (options.items !== undefined) {
    if (!Number.isInteger(options.items) || options.items < 1) {
      throw new InvalidBudgetError(`cachePrefix.items must be a positive integer, got ${String(options.items)}.`);
    }
    items = options.items;
  }
  let tokens: number | null = null;
  if (options.tokens !== undefined) {
    if (!Number.isFinite(options.tokens) || options.tokens <= 0) {
      throw new InvalidBudgetError(`cachePrefix.tokens must be a positive finite number, got ${String(options.tokens)}.`);
    }
    tokens = options.tokens;
  }
  let ratio = options.ratio;
  if (ratio !== undefined && (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1)) {
    throw new InvalidBudgetError(`cachePrefix.ratio must be in (0, 1], got ${String(options.ratio)}.`);
  }
  if (ratio === undefined) ratio = items === null && tokens === null ? 0.5 : 0;
  const penalty = options.penalty ?? 0.25;
  if (!Number.isFinite(penalty) || penalty < 0 || penalty > 1) {
    throw new InvalidBudgetError(`cachePrefix.penalty must be in [0, 1], got ${String(options.penalty)}.`);
  }
  return { mode, items, tokens, ratio, penalty };
}

/** Validate the `kindBudgets` option. */
function resolveKindBudgets(value: Partial<Record<ItemKind, number>> | undefined): Partial<Record<ItemKind, number>> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null) throw new InvalidBudgetError("kindBudgets must be an object.");
  const result: Partial<Record<ItemKind, number>> = {};
  for (const [kind, budget] of Object.entries(value)) {
    if (!ITEM_KINDS.includes(kind as ItemKind)) {
      throw new InvalidBudgetError(`kindBudgets has an unknown kind "${kind}".`);
    }
    if (budget === undefined) continue;
    if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0) {
      throw new InvalidBudgetError(`kindBudgets.${kind} must be a non-negative finite number, got ${String(budget)}.`);
    }
    result[kind as ItemKind] = budget;
  }
  return result;
}

/** Validate the `sectionBudgets` option. */
function resolveSectionBudgets(value: Record<string, number> | undefined): Record<string, number> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null) throw new InvalidBudgetError("sectionBudgets must be an object.");
  const result: Record<string, number> = {};
  for (const [section, budget] of Object.entries(value)) {
    if (budget === undefined) continue;
    if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0) {
      throw new InvalidBudgetError(`sectionBudgets.${section} must be a non-negative finite number, got ${String(budget)}.`);
    }
    result[section] = budget;
  }
  return result;
}

/** Validate a section name. */
function assertSection(section: unknown): asserts section is string | undefined {
  if (section !== undefined && (typeof section !== "string" || section.trim().length === 0)) {
    throw new InvalidItemError("Item section must be a non-empty string when provided.");
  }
}

/** Validate TTL input fields and turn them into an absolute expiry. */
function resolveExpiry(
  input: { ttlMs?: number; expiresAt?: number },
  now: () => number,
): { expiresAt?: number; addedAt?: number } {
  if (input.expiresAt !== undefined) {
    if (typeof input.expiresAt !== "number" || !Number.isFinite(input.expiresAt)) {
      throw new InvalidItemError("expiresAt must be a finite number (ms since the epoch).");
    }
    return { expiresAt: input.expiresAt, addedAt: now() };
  }
  if (input.ttlMs !== undefined) {
    if (typeof input.ttlMs !== "number" || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new InvalidItemError("ttlMs must be a positive finite number.");
    }
    const addedAt = now();
    return { expiresAt: addedAt + input.ttlMs, addedAt };
  }
  return {};
}

/** Validate a caller-supplied eviction priority. */
function assertPriority(priority: number): void {
  if (typeof priority !== "number" || !Number.isFinite(priority)) {
    throw new InvalidItemError("Item priority must be a finite number.");
  }
}

/**
 * Budget-bounded working context for AI coding agents.
 *
 * The guard holds four kinds of typed items, keeps them inside a token budget
 * and an item limit, and evicts the lowest-scoring items first. Pinned items
 * are never evicted.
 *
 * ```ts
 * const guard = new ContextGuard({ maxTokens: 4000, strategy: "recency-role" });
 * guard.addMessage({ role: "system", content: "You are a coding agent.", pinned: true });
 * guard.addMessage({ role: "user", content: "Fix the failing test." });
 * const messages = toChatMessages(guard.export());
 * ```
 *
 * Trimming is deterministic and synchronous. Only summarization and embedding
 * providers are async.
 */
export class ContextGuard {
  /** Strategy registry for this guard. Add custom strategies here. */
  readonly strategies: StrategyRegistry;

  /** Input budget: the configured `maxTokens` minus the response reserve. */
  #maxTokens: number;
  /** Tokens reserved for the response (`maxOutputTokens`). */
  #reserve = 0;
  #sectionBudgets: Record<string, number> = {};
  /** Ids of items being streamed; protected until their stream ends. */
  readonly #streaming = new Set<string>();
  #maxItems: number;
  #maxItemTokens: number;
  #offloadLimit: number;
  #estimator: TokenEstimator;
  readonly #model: ModelFamily;
  readonly #idFactory: () => string;
  readonly #now: () => number;
  readonly #weights: Required<CompositeWeights>;
  readonly #deferTrim: boolean;
  readonly #strategyOptions: Readonly<Record<string, unknown>>;
  readonly #summarizer: ContextGuardOptions["summarizer"];
  readonly #embedder: EmbeddingProvider | undefined;
  readonly #createdAt: string;
  readonly #protectSystem: boolean;
  readonly #dedupe: false | Required<DedupeOptions>;
  readonly #cachePrefix: false | ResolvedCachePrefixOptions;
  readonly #kindBudgets: Partial<Record<ItemKind, number>>;
  readonly #wallClock: () => number;
  readonly #fallbackSummarizer: Summarizer | undefined;
  readonly #summarizerTimeoutMs: number | undefined;
  readonly #historyLimit: number;
  readonly #emitter: GuardEmitter;
  /** Built-in strategy instances, whose `score()` always equals `explain().total`. */
  #builtIns: WeakSet<ScoringStrategy> = new WeakSet();
  readonly #shingleCache = new WeakMap<ContextItem, Set<string>>();
  #history: EvictionRecord[] = [];
  #lifetime: Record<EvictionReason, number> = emptyReasonCounts();
  #lock: Promise<unknown> = Promise.resolve();

  #items: ContextItem[] = [];
  #tokenTotal = 0;
  /**
   * Lazy id index and expiring-item count over `#items`. `null` means stale:
   * bulk rewrites of `#items` drop it and the next lookup rebuilds it in one
   * pass, while pushes and removals keep it current in O(1).
   */
  #index: {
    byId: Map<string, ContextItem>;
    byKey: Map<string, ContextItem[]>;
    expiring: number;
  } | null = null;
  /** Offloaded items by id, oldest first (a Map keeps insertion order). */
  #offload = new Map<string, ContextItem>();
  #pending: EvictionRecord[] = [];
  #summaries: SummaryRecord[] = [];
  #extensions: Record<string, unknown> = {};
  #warnings: string[] = [];
  #clock = 0;
  #goal: string;
  #importance: ImportanceSpec;
  #strategy: ScoringStrategy;

  /**
   * Create a guard.
   *
   * @param options - Budget, strategy, tokenizer and optional callbacks.
   * @throws {@link InvalidBudgetError} for a non-positive or non-finite budget.
   * @throws {@link StrategyConfigurationError} for an invalid strategy.
   */
  constructor(options: ContextGuardOptions) {
    if (!options || typeof options !== "object") {
      throw new InvalidBudgetError("ContextGuard needs an options object with `maxTokens`.");
    }
    if (!Number.isFinite(options.maxTokens) || options.maxTokens <= 0) {
      throw new InvalidBudgetError(`maxTokens must be a positive finite number, got ${String(options.maxTokens)}.`);
    }
    const maxItems = options.maxItems ?? Number.POSITIVE_INFINITY;
    if (maxItems !== Number.POSITIVE_INFINITY && (!Number.isFinite(maxItems) || maxItems < 1 || !Number.isInteger(maxItems))) {
      throw new InvalidBudgetError(`maxItems must be a positive integer or omitted, got ${String(options.maxItems)}.`);
    }
    const model = options.model ?? "generic";
    if (!MODEL_FAMILIES.includes(model)) {
      throw new InvalidItemError(`Unknown model family "${String(options.model)}".`);
    }
    const maxItemTokens = options.maxItemTokens ?? Number.POSITIVE_INFINITY;
    if (maxItemTokens !== Number.POSITIVE_INFINITY && (!Number.isFinite(maxItemTokens) || maxItemTokens <= 0)) {
      throw new InvalidBudgetError(`maxItemTokens must be a positive finite number or omitted, got ${String(options.maxItemTokens)}.`);
    }
    const offload = options.offload ?? 0;
    if (!Number.isInteger(offload) || offload < 0) {
      throw new InvalidBudgetError(`offload must be a non-negative integer, got ${String(options.offload)}.`);
    }
    const historyLimit = options.historyLimit ?? 200;
    if (!Number.isInteger(historyLimit) || historyLimit < 0) {
      throw new InvalidBudgetError(`historyLimit must be a non-negative integer, got ${String(options.historyLimit)}.`);
    }
    const timeout = options.summarizerTimeoutMs;
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
      throw new InvalidBudgetError(`summarizerTimeoutMs must be a positive finite number, got ${String(timeout)}.`);
    }
    if (options.clock !== undefined && typeof options.clock !== "function") {
      throw new InvalidBudgetError("clock must be a function that returns milliseconds.");
    }
    const reserve = options.maxOutputTokens ?? 0;
    if (!Number.isFinite(reserve) || reserve < 0 || reserve >= options.maxTokens) {
      throw new InvalidBudgetError(
        `maxOutputTokens must be at least 0 and below maxTokens (${options.maxTokens}), got ${String(options.maxOutputTokens)}.`,
      );
    }

    this.#reserve = reserve;
    this.#maxTokens = options.maxTokens - reserve;
    this.#sectionBudgets = resolveSectionBudgets(options.sectionBudgets);
    this.#maxItems = maxItems;
    this.#maxItemTokens = maxItemTokens;
    this.#offloadLimit = offload;
    this.#deferTrim = options.deferTrim === true;
    this.#model = model;
    this.#estimator = options.tokenizer ?? createHeuristicEstimator({ model });
    this.#idFactory = options.idFactory ?? defaultIdFactory;
    this.#now = options.now ?? (() => {
      this.#clock += 1;
      return this.#clock;
    });
    this.#goal = options.goal ?? "";
    this.#importance = options.importance ?? {};
    this.#weights = { ...DEFAULT_COMPOSITE_WEIGHTS, ...options.weights };
    this.#strategyOptions = options.strategyOptions ?? {};
    this.#summarizer = options.summarizer;
    this.#embedder = options.embedder;
    this.#createdAt = new Date().toISOString();
    this.#protectSystem = options.protectSystem === true;
    this.#dedupe = resolveDedupe(options.dedupe);
    this.#cachePrefix = resolveCachePrefix(options.cachePrefix);
    this.#kindBudgets = resolveKindBudgets(options.kindBudgets);
    this.#wallClock = options.clock ?? Date.now;
    this.#fallbackSummarizer = options.fallbackSummarizer;
    this.#summarizerTimeoutMs = timeout;
    this.#historyLimit = historyLimit;
    this.#emitter = new GuardEmitter((event, error) => {
      this.#warnOnce(`A "${event}" listener threw: ${error instanceof Error ? error.message : String(error)}.`, false);
    });

    const builtIns = createBuiltInStrategies({
      weights: this.#weights,
      embedder: this.#embedder,
      semanticDimensions: typeof this.#strategyOptions.semanticDimensions === "number"
        ? this.#strategyOptions.semanticDimensions
        : undefined,
    });
    this.#builtIns = new WeakSet(builtIns);
    this.strategies = new StrategyRegistry([...builtIns, ...(options.strategies ?? [])]);
    this.#strategy = this.strategies.resolve(options.strategy ?? DEFAULT_STRATEGY_NAME);
  }

  /**
   * Restore a guard from parsed or serialized state.
   *
   * Function options (summarizer, embedder, id factory) cannot be persisted,
   * so pass them in `overrides`. Stored token counts are recomputed with the
   * active estimator so that the budget stays consistent.
   *
   * @param input - State object or JSON string.
   * @param overrides - Options that win over the persisted values.
   * @throws {@link StateMigrationError} when the state cannot be migrated.
   */
  static fromState(input: unknown, overrides: Partial<ContextGuardOptions> = {}): ContextGuard {
    const state = migrateState(input);
    const guard = new ContextGuard(stateToGuardOptions(state, overrides));
    guard.#restore(state);
    return guard;
  }

  /**
   * Restore a guard from a JSON string produced by {@link ContextGuard.serialize}.
   *
   * @param json - Serialized state.
   * @param overrides - Options that win over the persisted values.
   */
  /**
   * Create a guard sized for a known model: `maxTokens` is its context
   * window, `maxOutputTokens` its output limit and `model` its token family
   * (see {@link MODEL_PRESETS}). Any option in `overrides` wins.
   *
   * @example
   * ```ts
   * const guard = ContextGuard.forModel("claude-sonnet-4", { maxOutputTokens: 8000 });
   * ```
   *
   * @param model - Model id, for example `gpt-4o` or `claude-sonnet-4-20250514`.
   * @throws {@link InvalidBudgetError} for an unknown model.
   */
  static forModel(model: string, overrides: Partial<ContextGuardOptions> = {}): ContextGuard {
    const preset = resolveModelPreset(model);
    if (!preset) throw new InvalidBudgetError(`Unknown model "${model}"; pass maxTokens to the constructor instead.`);
    return new ContextGuard({
      maxTokens: preset.contextWindow,
      maxOutputTokens: overrides.maxTokens !== undefined ? 0 : preset.maxOutputTokens,
      model: preset.family,
      ...overrides,
    });
  }

  /**
   * Restore a guard from a JSON string written by `serialize()` / `toJSON()`.
   *
   * @param json - Saved state.
   * @param overrides - Options that win over the persisted values (for
   *   example a tokenizer or summarizer, which are never saved).
   * @throws {@link StateParseError} when the text is not valid JSON.
   * @throws {@link StateMigrationError} when the state cannot be migrated.
   */
  static fromJSON(json: string, overrides: Partial<ContextGuardOptions> = {}): ContextGuard {
    const state = parseState(json);
    const guard = new ContextGuard(stateToGuardOptions(state, overrides));
    guard.#restore(state);
    return guard;
  }

  #restore(state: SerializedGuardState): void {
    // Ids must be unique: get(), remove() and pin() address items by id. A
    // hand-edited or merged state file can repeat one, so later copies get a
    // suffix instead of silently shadowing the first.
    const seen = new Set<string>();
    const restored = state.items.map((item) => {
      let id = item.id;
      for (let n = 2; seen.has(id); n += 1) id = `${item.id}~${n}`;
      seen.add(id);
      const tokens = estimateItemTokens(this.#estimator, item);
      return { ...item, id, tokens } as ContextItem;
    });
    this.#setItems(restored);
    this.#clock = this.#items.reduce((max, item) => Math.max(max, item.seq), state.clock);
    this.#pending = state.pending.map((record) => ({ ...record, parts: { ...record.parts } }));
    this.#summaries = [...state.summaries];
    this.#extensions = state.extensions ? { ...state.extensions } : {};
    this.#offload = new Map();
    this.#history = [];
  }

  /** Resolved, read-only view of the active configuration. */
  get options(): ResolvedContextGuardOptions {
    return {
      maxTokens: this.#maxTokens + this.#reserve,
      maxOutputTokens: this.#reserve,
      inputBudget: this.#maxTokens,
      sectionBudgets: { ...this.#sectionBudgets },
      maxItems: this.#maxItems,
      deferTrim: this.#deferTrim,
      strategy: this.#strategy.name,
      model: this.#model,
      estimator: this.#estimator.name,
      goal: this.#goal,
      importance: this.#importance,
      weights: this.#weights,
      strategyOptions: this.#strategyOptions,
      hasSummarizer: this.#summarizer !== undefined,
      hasEmbedder: this.#embedder !== undefined,
      maxItemTokens: this.#maxItemTokens,
      offload: this.#offloadLimit,
      protectSystem: this.#protectSystem,
      dedupe: this.#dedupe === false ? false : { ...this.#dedupe },
      kindBudgets: { ...this.#kindBudgets },
      hasFallbackSummarizer: this.#fallbackSummarizer !== undefined,
      cachePrefix: this.#cachePrefix === false ? false : { ...this.#cachePrefix },
    };
  }

  /** Number of items currently held. */
  get size(): number {
    return this.#items.length;
  }

  /** Estimated tokens currently held, pinned included. */
  get tokens(): number {
    return this.#tokenTotal;
  }

  /** Items in insertion order. The array is a copy; items are still mutable by design. */
  get items(): readonly ContextItem[] {
    return [...this.#items];
  }

  /** Summary statistics: size, budget use, per-kind totals and lifetime evictions. */
  stats(): GuardStats {
    const byKind = Object.fromEntries(ITEM_KINDS.map((kind) => [kind, { items: 0, tokens: 0 }])) as Record<
      ItemKind,
      { items: number; tokens: number }
    >;
    const bySection: Record<string, { items: number; tokens: number }> = {};
    let pinned = 0;
    let protectedCount = 0;
    let protectedTokens = 0;
    let expiring = 0;
    for (const item of this.#items) {
      byKind[item.kind].items += 1;
      byKind[item.kind].tokens += item.tokens;
      if (item.section !== undefined) {
        const entry = (bySection[item.section] ??= { items: 0, tokens: 0 });
        entry.items += 1;
        entry.tokens += item.tokens;
      }
      if (item.pinned) pinned += 1;
      if (this.#isProtected(item)) {
        protectedCount += 1;
        protectedTokens += item.tokens;
      }
      if (item.expiresAt !== undefined) expiring += 1;
    }
    return {
      items: this.#items.length,
      tokens: this.tokens,
      pinned,
      pendingEvictions: this.#pending.length,
      strategy: this.#strategy.name,
      budget: this.#maxTokens,
      maxItems: this.#maxItems,
      remaining: Math.max(0, this.#maxTokens - this.#tokenTotal),
      utilization: this.#tokenTotal / this.#maxTokens,
      overBudget: this.#isOverBudget(),
      protected: protectedCount,
      protectedTokens,
      byKind,
      bySection,
      reserved: this.#reserve,
      streaming: this.#streaming.size,
      evictions: { ...this.#lifetime },
      summaries: this.#summaries.length,
      offloaded: this.#offload.size,
      expiring,
      estimator: this.#estimator.name,
    };
  }

  /**
   * Subscribe to guard events: `add`, `evict`, `summarize` and `warning`.
   * Listener errors are caught and turned into report warnings.
   *
   * @returns A function that removes the listener.
   */
  on<K extends keyof GuardEventMap>(event: K, listener: GuardListener<K>): () => void {
    if (typeof listener !== "function") throw new InvalidItemError("Listener must be a function.");
    return this.#emitter.on(event, listener);
  }

  /** Remove a listener added with {@link ContextGuard.on}. */
  off<K extends keyof GuardEventMap>(event: K, listener: GuardListener<K>): void {
    this.#emitter.off(event, listener);
  }

  /**
   * The most recent evictions, oldest first, up to `historyLimit`. Unlike
   * the report's `dropped` list, the history survives `consumeEvictions` and
   * `clearEvictionLog()`. It is not persisted.
   */
  evictionHistory(): readonly EvictionRecord[] {
    return this.#history.map((record) => ({ ...record, parts: { ...record.parts } }));
  }

  /** True when the item is never evicted: pinned, or a protected system message. */
  isProtected(id: string): boolean {
    const item = this.get(id);
    return item ? this.#isProtected(item) : false;
  }

  #isProtected(item: ContextItem): boolean {
    return (
      item.pinned ||
      (this.#protectSystem && item.kind === "message" && item.role === "system") ||
      (this.#streaming.size > 0 && this.#streaming.has(item.id))
    );
  }

  #ensureIndex(): {
    byId: Map<string, ContextItem>;
    byKey: Map<string, ContextItem[]>;
    expiring: number;
  } {
    if (this.#index) return this.#index;
    const byId = new Map<string, ContextItem>();
    const byKey = new Map<string, ContextItem[]>();
    let expiring = 0;
    for (const item of this.#items) {
      byId.set(item.id, item);
      const key = identityKey(item);
      const bucket = byKey.get(key);
      if (bucket) bucket.push(item);
      else byKey.set(key, [item]);
      if (item.expiresAt !== undefined) expiring += 1;
    }
    this.#index = { byId, byKey, expiring };
    return this.#index;
  }

  /** Add one held item to the live index, when built. */
  #indexAdd(item: ContextItem): void {
    const index = this.#index;
    if (!index) return;
    index.byId.set(item.id, item);
    const key = identityKey(item);
    const bucket = index.byKey.get(key);
    if (bucket) bucket.push(item);
    else index.byKey.set(key, [item]);
    if (item.expiresAt !== undefined) index.expiring += 1;
  }

  /** Remove one held item from the live index, when built. */
  #indexRemove(item: ContextItem): void {
    const index = this.#index;
    if (!index) return;
    index.byId.delete(item.id);
    const key = identityKey(item);
    const bucket = index.byKey.get(key);
    if (bucket) {
      const position = bucket.indexOf(item);
      if (position !== -1) bucket.splice(position, 1);
      if (bucket.length === 0) index.byKey.delete(key);
    }
    if (item.expiresAt !== undefined) index.expiring -= 1;
  }

  /** Replace the held items wholesale and recompute the token total. */
  #setItems(items: ContextItem[]): void {
    this.#items = items;
    this.#index = null;
    let total = 0;
    for (const item of items) total += item.tokens;
    this.#tokenTotal = total;
  }

  /** Append one item, keeping the total and the index current. */
  #pushItem(item: ContextItem): void {
    this.#items.push(item);
    this.#tokenTotal += item.tokens;
    this.#indexAdd(item);
  }

  /** Swap a held item for an updated copy (same id), keeping the total current. */
  #replaceItem(previous: ContextItem, next: ContextItem): void {
    const position = this.#items.indexOf(previous);
    if (position === -1) return;
    this.#items[position] = next;
    this.#tokenTotal += next.tokens - previous.tokens;
    const index = this.#index;
    if (!index) return;
    index.byId.set(next.id, next);
    index.expiring += (next.expiresAt !== undefined ? 1 : 0) - (previous.expiresAt !== undefined ? 1 : 0);
    const oldKey = identityKey(previous);
    const newKey = identityKey(next);
    if (oldKey === newKey) {
      const bucket = index.byKey.get(oldKey);
      if (bucket) {
        const bucketPosition = bucket.indexOf(previous);
        if (bucketPosition === -1) bucket.push(next);
        else bucket[bucketPosition] = next;
      } else index.byKey.set(oldKey, [next]);
      return;
    }
    const oldBucket = index.byKey.get(oldKey);
    if (oldBucket) {
      const bucketPosition = oldBucket.indexOf(previous);
      if (bucketPosition !== -1) oldBucket.splice(bucketPosition, 1);
      if (oldBucket.length === 0) index.byKey.delete(oldKey);
    }
    const newBucket = index.byKey.get(newKey);
    if (newBucket) newBucket.push(next);
    else index.byKey.set(newKey, [next]);
  }

  /** Get one item by id. O(1). */
  get(id: string): ContextItem | undefined {
    return this.#ensureIndex().byId.get(id);
  }

  /**
   * Add a typed item.
   *
   * @param input - Discriminated item input.
   * @throws {@link InvalidItemError} for missing or invalid fields.
   */
  add(input: AddItemInput): ContextItem {
    switch (input.kind) {
      case "message":
        return this.addMessage(input);
      case "file":
        return this.addFileChunk(input);
      case "tool-result":
        return this.addToolResult(input);
      case "plan-step":
        return this.addPlanStep(input);
      case "image":
        return this.addImage(input);
      default:
        throw new InvalidItemError(`Unknown item kind "${String((input as { kind?: unknown }).kind)}".`);
    }
  }

  /**
   * Add a chat message.
   *
   * @param input - Role, content and optional pin.
   */
  addMessage(input: AddMessageInput): MessageItem {
    if (!input || typeof input !== "object") throw new InvalidItemError("Message input must be an object.");
    if (typeof input.content !== "string") throw new InvalidItemError("Message content must be a string.");
    if (!MESSAGE_ROLES.has(input.role)) {
      throw new InvalidItemError(`Message role must be system, user, assistant or tool, got "${String(input.role)}".`);
    }
    const base = this.#base(input.id, input.pinned, input.meta, input.priority, input);
    const item: MessageItem = {
      kind: "message",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
      ...base.expiry,
      role: input.role,
      content: input.content,
      ...(input.name !== undefined ? { name: input.name } : {}),
    };
    return this.#insertWithTokens(item) as MessageItem;
  }

  /**
   * Add a file excerpt.
   *
   * @param input - Path, excerpt and optional pin.
   */
  addFileChunk(input: AddFileChunkInput): FileChunkItem {
    if (!input || typeof input !== "object") throw new InvalidItemError("File input must be an object.");
    if (typeof input.path !== "string" || input.path.trim().length === 0) {
      throw new InvalidItemError("File path must be a non-empty string.");
    }
    if (typeof input.content !== "string") throw new InvalidItemError("File content must be a string.");
    const limited = this.#limitContent(input.content, input.meta);
    const base = this.#base(input.id, input.pinned, limited.meta, input.priority, input);
    const item: FileChunkItem = {
      kind: "file",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
      ...base.expiry,
      path: input.path,
      content: limited.content,
      ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
      ...(input.endLine !== undefined ? { endLine: input.endLine } : {}),
      ...(input.symbol !== undefined ? { symbol: input.symbol } : {}),
    };
    return this.#insertWithTokens(item) as FileChunkItem;
  }

  /**
   * Add a tool result.
   *
   * @param input - Tool name, output and optional pin.
   */
  addToolResult(input: AddToolResultInput): ToolResultItem {
    if (!input || typeof input !== "object") throw new InvalidItemError("Tool result input must be an object.");
    if (typeof input.tool !== "string" || input.tool.trim().length === 0) {
      throw new InvalidItemError("Tool name must be a non-empty string.");
    }
    if (typeof input.content !== "string") throw new InvalidItemError("Tool result content must be a string.");
    const limited = this.#limitContent(input.content, input.meta);
    const base = this.#base(input.id, input.pinned, limited.meta, input.priority, input);
    const item: ToolResultItem = {
      kind: "tool-result",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
      ...base.expiry,
      tool: input.tool,
      content: limited.content,
      ...(input.isError !== undefined ? { isError: input.isError } : {}),
    };
    return this.#insertWithTokens(item) as ToolResultItem;
  }

  /**
   * Add an image reference. The guard stores the link, not the pixels.
   *
   * @param input - Image URL, optional caption and detail hint.
   */
  addImage(input: AddImageInput): ImageItem {
    if (!input || typeof input !== "object") throw new InvalidItemError("Image input must be an object.");
    if (typeof input.url !== "string" || input.url.trim().length === 0) {
      throw new InvalidItemError("Image url must be a non-empty string.");
    }
    if (input.content !== undefined && typeof input.content !== "string") {
      throw new InvalidItemError("Image content must be a string.");
    }
    if (input.mediaType !== undefined && typeof input.mediaType !== "string") {
      throw new InvalidItemError("Image mediaType must be a string.");
    }
    if (input.detail !== undefined && input.detail !== "low" && input.detail !== "high" && input.detail !== "auto") {
      throw new InvalidItemError(`Image detail must be low, high or auto, got "${String(input.detail)}".`);
    }
    const base = this.#base(input.id, input.pinned, input.meta, input.priority, input);
    const item: ImageItem = {
      kind: "image",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
      ...base.expiry,
      url: input.url,
      ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {}),
      content: input.content ?? "",
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
    };
    return this.#insertWithTokens(item) as ImageItem;
  }

  /**
   * Add a plan step. The step number defaults to the current plan length + 1.
   *
   * @param input - Step text and optional status.
   */
  addPlanStep(input: AddPlanStepInput): PlanStepItem {
    if (!input || typeof input !== "object") throw new InvalidItemError("Plan step input must be an object.");
    if (typeof input.content !== "string") throw new InvalidItemError("Plan step content must be a string.");
    if (input.status !== undefined && !PLAN_STATUSES.has(input.status)) {
      throw new InvalidItemError(`Plan status must be pending, active or done, got "${String(input.status)}".`);
    }
    const base = this.#base(input.id, input.pinned, input.meta, input.priority, input);
    const step = input.step ?? this.#items.filter((item) => item.kind === "plan-step").length + 1;
    if (!Number.isInteger(step) || step < 1) {
      throw new InvalidItemError("Plan step number must be a positive integer.");
    }
    const item: PlanStepItem = {
      kind: "plan-step",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
      ...base.expiry,
      step,
      content: input.content,
      ...(input.status !== undefined ? { status: input.status } : {}),
    };
    return this.#insertWithTokens(item) as PlanStepItem;
  }

  #base(
    id: string | undefined,
    pinned: boolean | undefined,
    meta: Record<string, unknown> | undefined,
    priority: number | undefined,
    ttl: { ttlMs?: number; expiresAt?: number; section?: string } = {},
  ): {
    id: string;
    seq: number;
    pinned: boolean;
    priority: number;
    meta: Record<string, unknown>;
    expiry: { expiresAt?: number; addedAt?: number; section?: string };
  } {
    assertSection(ttl.section);
    if (id !== undefined && (typeof id !== "string" || id.trim().length === 0)) {
      throw new InvalidItemError("Item id must be a non-empty string when provided.");
    }
    if (id !== undefined && this.#ensureIndex().byId.has(id)) {
      throw new InvalidItemError(`Duplicate item id "${id}".`);
    }
    if (priority !== undefined) assertPriority(priority);
    const expiry: { expiresAt?: number; addedAt?: number; section?: string } = resolveExpiry(ttl, this.#wallClock);
    if (ttl.section !== undefined) expiry.section = ttl.section;
    const seq = this.#now();
    if (!Number.isFinite(seq)) throw new InvalidItemError("Clock returned a non-finite sequence number.");
    this.#clock = Math.max(this.#clock, seq);
    return {
      id: id ?? this.#idFactory(),
      seq,
      pinned: pinned === true,
      priority: priority ?? 0,
      meta: meta ? { ...meta } : {},
      expiry,
    };
  }

  #insertWithTokens(item: ContextItem): ContextItem {
    let withTokens = { ...item, tokens: estimateItemTokens(this.#estimator, item) } as ContextItem;
    if (this.#dedupe !== false) withTokens = this.#mergeDuplicates(withTokens, "add");
    this.#pushItem(withTokens);
    this.#emitter.emit("add", withTokens);
    if (!this.#summarizer) this.#pruneOnAdd();
    return withTokens;
  }

  #shingles(item: ContextItem): Set<string> {
    let cached = this.#shingleCache.get(item);
    if (!cached) {
      cached = shingles(item.content);
      this.#shingleCache.set(item, cached);
    }
    return cached;
  }

  /**
   * Find held items that duplicate `incoming`, remove them, and return
   * `incoming` with the pin, the higher priority and a duplicate count
   * carried over. The newest copy wins because it is the freshest.
   */
  #mergeDuplicates(
    incoming: ContextItem,
    origin: EvictionRecord["origin"],
    options: false | Required<DedupeOptions> = this.#dedupe,
  ): ContextItem {
    if (options === false) return incoming;
    const key = identityKey(incoming);
    const exact = normalizeForDedupe(incoming.content);
    const near = options.nearDuplicates && incoming.content.length >= options.minLength;
    const victims: { item: ContextItem; detail: string }[] = [];
    // Only items with the same identity key can be duplicates. The bucket is
    // in insertion order, so the scan order and every result stay identical
    // to the old full-buffer scan, while the cost no longer scales with size.
    const candidates = this.#ensureIndex().byKey.get(key) ?? [];
    for (const held of candidates) {
      if (held.id === incoming.id || held.kind !== incoming.kind) continue;
      if (incoming.kind === "image" && held.kind === "image" && held.detail !== incoming.detail) continue;
      if (normalizeForDedupe(held.content) === exact) {
        victims.push({ item: held, detail: `exact duplicate of ${incoming.id}` });
        continue;
      }
      if (!near || held.content.length < options.minLength) continue;
      const similarity = jaccard(this.#shingles(held), this.#shingles(incoming));
      if (similarity >= options.threshold) {
        victims.push({ item: held, detail: `near duplicate of ${incoming.id} (similarity ${similarity.toFixed(2)})` });
      }
    }
    if (victims.length === 0) return incoming;
    let pinned = incoming.pinned;
    let priority = incoming.priority ?? 0;
    let count = typeof incoming.meta.duplicates === "number" ? incoming.meta.duplicates : 0;
    for (const victim of victims) {
      pinned = pinned || victim.item.pinned;
      priority = Math.max(priority, victim.item.priority ?? 0);
      count += 1 + (typeof victim.item.meta.duplicates === "number" ? victim.item.meta.duplicates : 0);
    }
    const ids = new Set(victims.map((victim) => victim.item.id));
    const before = this.#items.length;
    this.#items = this.#items.filter((item) => !ids.has(item.id));
    if (this.#items.length !== before) {
      let removedTokens = 0;
      for (const victim of victims) removedTokens += victim.item.tokens;
      this.#tokenTotal -= removedTokens;
    }
    for (const victim of victims) this.#indexRemove(victim.item);
    for (const victim of victims) {
      this.#pushOffload(victim.item);
      this.#record({
        id: victim.item.id,
        kind: victim.item.kind,
        label: itemLabel(victim.item),
        tokens: victim.item.tokens,
        score: 0,
        parts: {},
        reason: "duplicate",
        origin,
        detail: victim.detail,
      });
    }
    return { ...incoming, pinned, priority, meta: { ...incoming.meta, duplicates: count } } as ContextItem;
  }

  /**
   * Merge duplicates already in the buffer. Within each group of duplicates
   * the newest item stays and inherits the pin and the highest priority.
   * Works even when the `dedupe` option is off, with its defaults.
   *
   * @param options - Override the guard's dedupe options for this call.
   * @returns Number of items removed.
   */
  dedupe(options?: DedupeOptions): number {
    const resolved = resolveDedupe(options ?? (this.#dedupe === false ? true : this.#dedupe));
    if (resolved === false) return 0;
    const before = this.#items.length;
    for (const item of [...this.#items].reverse()) {
      const current = this.get(item.id);
      if (!current) continue;
      const merged = this.#mergeDuplicates(current, "manual", resolved);
      if (merged !== current) this.#replaceItem(current, merged);
    }
    return before - this.#items.length;
  }

  /**
   * Apply the `maxItemTokens` cut to file and tool content. Returns the input
   * unchanged when no limit is set or the content fits.
   */
  #limitContent(
    content: string,
    meta: Record<string, unknown> | undefined,
  ): { content: string; meta: Record<string, unknown> | undefined } {
    if (!Number.isFinite(this.#maxItemTokens)) return { content, meta };
    const result = truncateContent(content, this.#estimator, this.#maxItemTokens);
    if (!result.truncated) return { content, meta };
    return {
      content: result.content,
      meta: { ...(meta ?? {}), truncated: true, originalTokens: result.originalTokens },
    };
  }

  /**
   * Pin an item. Pinned items are never evicted and are always exported, in
   * insertion order.
   *
   * @param id - Item id.
   * @returns `true` when an item was pinned.
   */
  pin(id: string, options: PinOptions = {}): boolean {
    const item = this.get(id);
    if (!item) return false;
    if (options.priority !== undefined) {
      assertPriority(options.priority);
      item.priority = options.priority;
    }
    item.pinned = true;
    return true;
  }

  /**
   * Change the eviction priority of an item.
   *
   * Higher priority means the item is dropped later. Pinned items are never
   * evicted, so priority has no effect on them.
   *
   * @param id - Item id.
   * @param priority - Finite number. Default priority is `0`.
   * @returns `true` when an item was updated.
   */
  setPriority(id: string, priority: number): boolean {
    assertPriority(priority);
    const item = this.get(id);
    if (!item) return false;
    item.priority = priority;
    return true;
  }

  /**
   * Append text to a message, file excerpt or tool result, and recount tokens.
   *
   * This is the streaming-friendly helper: call it for each delta instead of
   * rebuilding the item. When a summarizer is configured, trimming waits for
   * the next compaction; otherwise the item is trimmed immediately.
   *
   * @param id - Item id.
   * @param delta - Text to append. Empty text is a no-op.
   * @returns The updated item, or `undefined` when the id is unknown or the
   * item was evicted by the append.
   */
  appendText(id: string, delta: string): ContextItem | undefined {
    if (typeof delta !== "string") throw new InvalidItemError("Appended text must be a string.");
    const item = this.get(id);
    if (!item) return undefined;
    if (item.kind === "plan-step" || item.kind === "image") {
      throw new InvalidItemError("Plan steps and images do not support appendText; add a new item instead.");
    }
    if (delta.length === 0) return item;
    const content = item.content + delta;
    const limited = item.kind === "message"
      ? { content, meta: item.meta }
      : this.#limitContent(content, item.meta);
    const updated = { ...item, content: limited.content, meta: limited.meta ?? item.meta } as ContextItem;
    const tokens = estimateItemTokens(this.#estimator, updated);
    this.#replaceItem(item, { ...updated, tokens } as ContextItem);
    if (!this.#summarizer) this.#pruneOnAdd();
    return this.get(id);
  }

  /**
   * Unpin an item.
   *
   * @param id - Item id.
   * @returns `true` when an item was unpinned.
   */
  unpin(id: string): boolean {
    const item = this.get(id);
    if (!item) return false;
    item.pinned = false;
    // The item is evictable again: trim now so the buffer is never left over
    // budget until the next add.
    if (!this.#summarizer) this.#pruneOnAdd();
    return true;
  }

  /**
   * Pin every item that matches a path, symbol or term.
   *
   * Path matches compare the item path; symbols and terms match item text with
   * word boundaries. Matching is case-insensitive.
   *
   * @param query - One or more matchers. All supplied matchers must match.
   * @returns Number of newly pinned items.
   */
  pinMatching(
    query: { path?: string; symbol?: string; term?: string } | ((item: ContextItem) => boolean),
    options: PinOptions = {},
  ): number {
    if (options.priority !== undefined) assertPriority(options.priority);
    const predicate = typeof query === "function" ? query : this.#matcher(query);
    let pinned = 0;
    for (const item of this.#items) {
      if (!item.pinned && predicate(item)) {
        item.pinned = true;
        if (options.priority !== undefined) item.priority = options.priority;
        pinned += 1;
      }
    }
    return pinned;
  }

  #matcher(query: { path?: string; symbol?: string; term?: string }): (item: ContextItem) => boolean {
    const path = query.path?.replace(/\\/g, "/").replace(/^\.?\//, "").toLowerCase();
    const symbolMatcher = query.symbol ? createWordMatcher(query.symbol) : undefined;
    const termMatcher = query.term ? createWordMatcher(query.term) : undefined;
    return (item: ContextItem) => {
      const body = item.kind === "image" ? `${item.url}\n${item.content}` : item.content;
      const text = `${item.kind === "file" ? item.path : ""}\n${body}\n${
        item.kind === "file" ? (item.symbol ?? "") : ""
      }\n${item.kind === "tool-result" ? item.tool : ""}`;
      if (path) {
        const itemPath = item.kind === "file" ? item.path.replace(/\\/g, "/").replace(/^\.?\//, "").toLowerCase() : "";
        if (!itemPath || !(itemPath === path || itemPath.endsWith(`/${path}`))) return false;
      }
      if (symbolMatcher && !symbolMatcher(text)) return false;
      if (termMatcher && !termMatcher(text)) return false;
      return Boolean(path || symbolMatcher || termMatcher);
    };
  }

  /**
   * Remove an item. Removal is recorded in the next report as `manual`.
   *
   * @param id - Item id.
   * @returns `true` when an item was removed.
   */
  remove(id: string): boolean {
    const position = this.#items.findIndex((item) => item.id === id);
    if (position === -1) return false;
    const [item] = this.#items.splice(position, 1);
    if (item) {
      this.#streaming.delete(item.id);
      this.#tokenTotal -= item.tokens;
      this.#indexRemove(item);
      this.#pushOffload(item);
      this.#record({
        id: item.id,
        kind: item.kind,
        label: itemLabel(item),
        tokens: item.tokens,
        score: 0,
        parts: {},
        reason: "manual",
        origin: "manual",
      });
    }
    return true;
  }

  /**
   * Record one eviction: the pending log for the next report, the bounded
   * history, the lifetime counters and the `evict` event.
   */
  #record(record: EvictionRecord): void {
    const stamped: EvictionRecord = record.at !== undefined ? record : { ...record, at: this.#wallClock() };
    this.#pending.push(stamped);
    this.#lifetime[stamped.reason] = (this.#lifetime[stamped.reason] ?? 0) + 1;
    if (this.#historyLimit > 0) {
      this.#history.push(stamped);
      if (this.#history.length > this.#historyLimit) this.#history.splice(0, this.#history.length - this.#historyLimit);
    }
    this.#emitter.emit("evict", stamped);
  }

  /** Drop all items and reports. Keeps configuration and the strategy registry. */
  clear(): void {
    this.#setItems([]);
    this.#streaming.clear();
    this.#offload = new Map();
    this.#pending = [];
    this.#summaries = [];
    this.#extensions = {};
    this.#warnings = [];
    this.#clock = 0;
    this.#history = [];
    this.#lifetime = emptyReasonCounts();
  }

  /** Clear recorded evictions after the caller has reported them. */
  clearEvictionLog(): void {
    this.#pending = [];
  }

  /**
   * Items in a named section, in insertion order.
   *
   * @param name - Section name.
   */
  section(name: string): ContextItem[] {
    return this.#items.filter((item) => item.section === name);
  }

  /**
   * Remove every item in a section, pinned ones included. Removals are
   * recorded as `manual` drops.
   *
   * @param name - Section name.
   * @returns Number of items removed.
   */
  clearSection(name: string): number {
    let removed = 0;
    for (const item of this.section(name)) if (this.remove(item.id)) removed += 1;
    return removed;
  }

  /**
   * Set or clear (`undefined`) the token sub-budget of one section, then trim.
   *
   * @param name - Section name.
   * @param budget - Non-negative token budget, or `undefined` to remove it.
   */
  setSectionBudget(name: string, budget: number | undefined): void {
    assertSection(name);
    const next = { ...this.#sectionBudgets };
    if (budget === undefined) delete next[name];
    else next[name] = budget;
    this.#sectionBudgets = resolveSectionBudgets(next);
    if (!this.#summarizer) this.#pruneOnAdd();
  }

  /**
   * Start a streamed item: add it empty (or with initial content), then grow
   * it chunk by chunk as a model or tool streams output. While the stream is
   * open the item is protected, so other items are evicted to make room for
   * it; when it ends it is scored and trimmed like any other item.
   *
   * @example
   * ```ts
   * const stream = guard.stream({ kind: "message", role: "assistant", content: "" });
   * for await (const chunk of response) stream.append(chunk.text);
   * stream.end();
   * // or: await guard.stream({ kind: "tool-result", tool: "shell", content: "" }).consume(child.stdout);
   * ```
   *
   * @param input - A message, tool result or file excerpt.
   * @returns A handle to append to, end or abort the stream.
   */
  stream(input: Extract<AddItemInput, { kind: "message" | "tool-result" | "file" }>): ContextStream {
    if (!input || typeof input !== "object" || !["message", "tool-result", "file"].includes(input.kind)) {
      throw new InvalidItemError("stream() accepts a message, tool-result or file input.");
    }
    const item = this.add({ ...input, content: input.content ?? "" } as AddItemInput);
    const id = item.id;
    if (!this.get(id)) return new ContextStream(this, id, () => undefined, () => false);
    this.#streaming.add(id);
    let open = true;
    const end = (): ContextItem | undefined => {
      if (!open) return this.get(id);
      open = false;
      this.#streaming.delete(id);
      if (!this.#summarizer) this.#pruneOnAdd();
      return this.get(id);
    };
    const abort = (): boolean => {
      if (!open) return false;
      open = false;
      this.#streaming.delete(id);
      return this.remove(id);
    };
    return new ContextStream(this, id, end, abort);
  }

  /**
   * Replace every file excerpt with the same path, then add the new excerpt.
   * Use it when an agent re-reads a file, so the buffer does not hold many
   * copies of it. Replaced items are recorded as `manual` drops.
   *
   * @param input - Path, excerpt and optional pin.
   */
  replaceFileChunk(input: AddFileChunkInput): FileChunkItem {
    if (!input || typeof input !== "object" || typeof input.path !== "string") {
      throw new InvalidItemError("File input must be an object with a path.");
    }
    const target = normalizePath(input.path).toLowerCase();
    for (const item of [...this.#items]) {
      if (item.kind === "file" && normalizePath(item.path).toLowerCase() === target) {
        this.remove(item.id);
      }
    }
    return this.addFileChunk(input);
  }

  /**
   * Items removed from the buffer that are still available for `recall()`.
   * Only filled when the `offload` option is greater than `0`.
   */
  droppedItems(): readonly ContextItem[] {
    return [...this.#offload.values()];
  }

  /**
   * Put a dropped item back into the buffer with a new sequence number.
   * The item keeps its id and content and is not pinned.
   *
   * @param id - Item id from {@link ContextGuard.droppedItems}.
   * @returns The restored item, or `undefined` when it is not offloaded or the
   * id is already in the buffer.
   */
  recall(id: string): ContextItem | undefined {
    if (this.get(id)) return undefined;
    const stored = this.#offload.get(id);
    if (!stored) return undefined;
    this.#offload.delete(id);
    const seq = this.#now();
    if (!Number.isFinite(seq)) throw new InvalidItemError("Clock returned a non-finite sequence number.");
    this.#clock = Math.max(this.#clock, seq);
    const restored = { ...stored, seq, pinned: false, meta: { ...stored.meta, recalled: true } } as ContextItem;
    // The tokenizer may have changed since the drop; never trust a stale count.
    const item = { ...restored, tokens: estimateItemTokens(this.#estimator, restored) } as ContextItem;
    this.#pushItem(item);
    this.#emitter.emit("add", item);
    if (!this.#summarizer) this.#pruneOnAdd();
    return this.get(id) ?? item;
  }

  /** Forget every offloaded item. */
  clearOffload(): void {
    this.#offload = new Map();
  }

  #pushOffload(item: ContextItem): void {
    if (this.#offloadLimit <= 0) return;
    if (this.#offload.has(item.id)) return;
    this.#offload.set(item.id, { ...item, meta: { ...item.meta } } as ContextItem);
    while (this.#offload.size > this.#offloadLimit) {
      const oldest = this.#offload.keys().next().value;
      if (oldest === undefined) break;
      this.#offload.delete(oldest);
    }
  }

  /**
   * Change the goal string used by the semantic strategy.
   *
   * @param goal - New goal. An empty string makes the semantic score neutral.
   */
  setGoal(goal: string): void {
    if (typeof goal !== "string") throw new InvalidItemError("Goal must be a string.");
    this.#goal = goal;
  }

  /**
   * Replace the importance spec.
   *
   * @param importance - Paths, symbols and terms.
   */
  setImportance(importance: ImportanceSpec): void {
    this.#importance = importance ?? {};
  }

  /**
   * Change the budget. Trimming happens immediately unless a summarizer is
   * configured, in which case it is deferred to the next compaction.
   *
   * @param budget - New token budget and/or item limit.
   * @throws {@link InvalidBudgetError} for invalid values.
   */
  setBudget(budget: { maxTokens?: number; maxItems?: number; maxOutputTokens?: number }): void {
    if (budget.maxTokens !== undefined && (!Number.isFinite(budget.maxTokens) || budget.maxTokens <= 0)) {
      throw new InvalidBudgetError("maxTokens must be a positive finite number.");
    }
    if (budget.maxItems !== undefined && (!Number.isInteger(budget.maxItems) || budget.maxItems < 1)) {
      throw new InvalidBudgetError("maxItems must be a positive integer.");
    }
    const window = budget.maxTokens ?? this.#maxTokens + this.#reserve;
    const reserve = budget.maxOutputTokens ?? this.#reserve;
    if (!Number.isFinite(reserve) || reserve < 0 || reserve >= window) {
      throw new InvalidBudgetError(`maxOutputTokens must be at least 0 and below maxTokens (${window}), got ${String(reserve)}.`);
    }
    this.#reserve = reserve;
    this.#maxTokens = window - reserve;
    if (budget.maxItems !== undefined) this.#maxItems = budget.maxItems;
    if (!this.#summarizer) this.#pruneOnAdd();
  }

  /**
   * Select a strategy at runtime by name or instance.
   *
   * @param strategy - Registered name or strategy instance.
   */
  setStrategy(strategy: string | ScoringStrategy): void {
    this.#strategy = this.strategies.resolve(strategy);
  }

  /**
   * Change the token estimator.
   *
   * @param estimator - Custom estimator, or a model family name.
   */
  setTokenizer(estimator: TokenEstimator | ModelFamily): void {
    const next = typeof estimator === "string" ? createHeuristicEstimator({ model: estimator }) : estimator;
    if (!next || typeof next.count !== "function") {
      throw new StrategyConfigurationError("Tokenizer must implement count(text).");
    }
    this.#recount(next);
  }

  #recount(estimator: TokenEstimator): void {
    this.#estimator = estimator;
    this.#setItems(this.#items.map((item) => ({ ...item, tokens: estimateItemTokens(estimator, item) }) as ContextItem));
    if (!this.#summarizer) this.#pruneOnAdd();
  }

  /** Active strategy instance. */
  get strategy(): ScoringStrategy {
    return this.#strategy;
  }

  /**
   * Export the trimmed context without changing the buffer.
   *
   * @returns Items to send to the model, in insertion order.
   */
  export(): ContextItem[] {
    const trim = this.#trim("export");
    return this.#items.filter((item) => trim.keptIds.has(item.id));
  }

  /**
   * Export with a full, explainable report of what was dropped and why.
   *
   * Export-time drops are not applied to the buffer. Use
   * {@link ContextGuard.compact} for that. The report includes every eviction
   * recorded since {@link ContextGuard.clearEvictionLog}.
   */
  exportWithReport(options: ExportOptions = {}): ExportReport {
    const trim = this.#trim("export");
    const items = this.#items.filter((item) => trim.keptIds.has(item.id));
    const report = this.#buildReport(items, [...this.#pending, ...trim.dropped], undefined, trim.cachePrefix);
    if (options.consumeEvictions === true) this.#pending = [];
    return report;
  }

  /**
   * Dry-run the budget: show what an export would keep and drop, and why.
   * The buffer and the eviction log do not change.
   *
   * @returns One decision per held item plus token and item accounting.
   */
  explainBudget(): BudgetPlan {
    const trim = this.#trim("export");
    const ctx = this.#scoreContext();
    const droppedById = new Map(trim.dropped.map((record) => [record.id, record]));
    let keptTokens = 0;
    let pinnedTokens = 0;
    const decisions: BudgetDecision[] = this.#items.map((item) => {
      const explanation = this.#explain(item, ctx);
      const record = droppedById.get(item.id);
      if (!record) {
        keptTokens += item.tokens;
        if (item.pinned) pinnedTokens += item.tokens;
      }
      return {
        id: item.id,
        kind: item.kind,
        label: itemLabel(item),
        tokens: item.tokens,
        score: record?.score ?? explanation.total,
        parts: record?.parts ?? explanation.parts,
        priority: item.priority ?? 0,
        pinned: item.pinned,
        decision: record ? "drop" : "keep",
        reason: record?.reason ?? "fits",
        protected: this.#isProtected(item),
        ...(record?.detail !== undefined ? { detail: record.detail } : {}),
      };
    });
    const included = decisions.length - trim.dropped.length;
    return {
      items: decisions,
      keep: decisions.filter((decision) => decision.decision === "keep").map((decision) => decision.id),
      drop: decisions.filter((decision) => decision.decision === "drop").map((decision) => decision.id),
      tokens: {
        budget: this.#maxTokens,
        used: keptTokens,
        pinned: pinnedTokens,
        dropped: trim.dropped.reduce((sum, record) => sum + record.tokens, 0),
        overflow: Math.max(0, keptTokens - this.#maxTokens),
        estimator: this.#estimator.name,
      },
      itemCount: {
        limit: Number.isFinite(this.#maxItems) ? this.#maxItems : included,
        included,
        dropped: trim.dropped.length,
      },
      strategy: this.#strategy.name,
      model: this.#model,
    };
  }

  /**
   * Explain, in plain terms, why items were dropped or kept.
   *
   * The result lists every item the eviction history remembers as `dropped`
   * (oldest first), then every held item as `kept` or `would-drop` for the
   * current budget. Nothing changes.
   *
   * @param id - Limit the answer to one item id.
   */
  explain(id?: string): ItemExplanation[] {
    return buildExplanations(this.#history, this.explainBudget(), id, (itemId) => this.get(itemId) !== undefined);
  }

  /**
   * Async export: prepares embeddings, then exports.
   *
   * @returns Items to send to the model.
   */
  async exportAsync(): Promise<ContextItem[]> {
    await this.#prepare();
    return this.export();
  }

  /**
   * Async export with report. When a summarizer is configured, the buffer is
   * compacted first, so dropped items are replaced by one summary item.
   */
  async exportWithReportAsync(options: ExportOptions = {}): Promise<ExportReport> {
    return this.#exclusive(async () => {
      await this.#prepare();
      if (this.#summarizer) {
        const report = await this.#compactAsyncUnlocked();
        if (options.consumeEvictions === true) this.#pending = [];
        return report;
      }
      return this.exportWithReport(options);
    });
  }

  /**
   * Run async work one call at a time. Two overlapping `compactAsync()` calls
   * would otherwise plan against the same items and apply the drops twice.
   */
  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#lock.then(work, work);
    this.#lock = run.catch(() => undefined);
    return run;
  }

  /**
   * Remove over-budget items from the buffer. Without a summarizer this is a
   * plain eviction. Synchronous by design.
   */
  compact(): void {
    if (this.#summarizer) {
      this.#warn("compact() is synchronous and does not summarize; items were dropped.");
    }
    const trim = this.#trim("compact");
    this.#applyDrops(trim.droppedItems, trim.dropped);
  }

  /**
   * Remove over-budget items from the buffer, summarizing them first when a
   * summarizer is configured. The summary is pinned and replaces the dropped
   * items.
   *
   * @returns A report for the compacted context.
   */
  async compactAsync(): Promise<ExportReport> {
    return this.#exclusive(() => this.#compactAsyncUnlocked());
  }

  async #compactAsyncUnlocked(): Promise<ExportReport> {
    await this.#prepare();
    const trim = this.#trim("compact");
    let cachePrefix: CachePrefixReport | undefined = trim.cachePrefix;
    if (trim.droppedItems.length === 0) {
      return this.#buildReport(this.#items, [...this.#pending], undefined, cachePrefix);
    }
    if (!this.#summarizer) {
      this.#applyDrops(trim.droppedItems, trim.dropped);
      return this.#buildReport(this.#items, [...this.#pending], undefined, cachePrefix);
    }

    // Expired and duplicate items are dropped, never summarized.
    const summarizable = trim.droppedItems.filter((_, index) => {
      const reason = trim.dropped[index]?.reason;
      return reason !== "expired" && reason !== "duplicate";
    });
    // A rolling summarizer (createRollingSummarizer) folds the summaries the
    // buffer already holds into the new one, so there is only ever one.
    const folds = summarizable.length > 0 && (this.#summarizer as { foldsSummaries?: unknown }).foldsSummaries === true;
    const summarizableIds = new Set(summarizable.map((item) => item.id));
    const prior = folds
      ? this.#items.filter((item) => item.meta.summary === true && !summarizableIds.has(item.id))
      : [];
    const inputs = [...prior, ...summarizable];
    const request: SummarizeRequest = {
      items: inputs,
      tokens: inputs.reduce((sum, item) => sum + item.tokens, 0),
      budget: this.#maxTokens,
      goal: this.#goal,
    };
    const accepted = summarizable.length > 0 ? await this.#summarize(request) : undefined;

    // Items added or removed while the summarizer ran are not touched: only
    // items that are still held are dropped.
    if (!accepted) {
      this.#applyDrops(trim.droppedItems, trim.dropped);
      return this.#buildReport(this.#items, [...this.#pending], undefined, cachePrefix);
    }
    const summarizedIds = new Set(summarizable.map((item) => item.id));
    const replaced = trim.dropped.map((record) =>
      summarizedIds.has(record.id) ? { ...record, reason: "replaced-by-summary" as const } : record,
    );
    const priorRecords: EvictionRecord[] = prior.map((item) => ({
      id: item.id,
      kind: item.kind,
      label: itemLabel(item),
      tokens: item.tokens,
      score: 0,
      parts: {},
      reason: "replaced-by-summary",
      origin: "compact",
      detail: "folded into the next rolling summary",
    }));
    this.#applyDrops([...trim.droppedItems, ...prior], [...replaced, ...priorRecords]);
    const summaryItem = this.#insertSummary(accepted.content, accepted.pinned, {
      ...accepted.meta,
      summary: true,
      replacedItems: inputs.length,
      replacedTokens: request.tokens,
    });
    const record: SummaryRecord = {
      id: summaryItem.id,
      tokens: summaryItem.tokens,
      replaced: inputs.length,
      replacedTokens: request.tokens,
    };
    this.#summaries.push(record);
    this.#emitter.emit("summarize", record);

    // The summary is pinned, so it can push the buffer over budget. Trim again
    // and let other items go first.
    const second = this.#trimAndApply("compact");
    cachePrefix = second.cachePrefix ?? cachePrefix;
    if (this.#isOverBudget()) {
      const otherPins = this.#items.filter((item) => this.#isProtected(item) && item.id !== summaryItem.id);
      const otherPinTokens = otherPins.reduce((sum, item) => sum + item.tokens, 0);
      // If the caller's own pins fit, the summary is the cause. Unpin it so a
      // trim can drop it, and the report stays inside the budget.
      if (otherPinTokens <= this.#maxTokens && otherPins.length <= this.#maxItems) {
        const current = this.get(summaryItem.id);
        if (current) current.pinned = false;
        const third = this.#trimAndApply("compact");
        cachePrefix = third.cachePrefix ?? cachePrefix;
        if (!this.get(summaryItem.id)) {
          this.#warn("Summary was dropped because it did not fit the token budget.");
        }
      }
    }
    const keptSummary = this.get(summaryItem.id) ? record : undefined;
    return this.#buildReport(this.#items, [...this.#pending], keptSummary, cachePrefix);
  }

  /**
   * Ask the summarizer, then the fallback, for a summary that is smaller than
   * what it replaces. Returns `undefined` when neither produces one; the
   * caller then drops the items.
   */
  async #summarize(
    request: SummarizeRequest,
  ): Promise<{ content: string; pinned: boolean; meta: Record<string, unknown> } | undefined> {
    const candidates: [string, Summarizer][] = [];
    if (this.#summarizer) candidates.push(["Summarizer", this.#summarizer]);
    if (this.#fallbackSummarizer) candidates.push(["Fallback summarizer", this.#fallbackSummarizer]);
    for (const [label, summarizer] of candidates) {
      let result: string | SummarizeResult | undefined;
      try {
        result = await callSummarizer(summarizer, request, this.#summarizerTimeoutMs);
      } catch (error) {
        this.#warn(`${label} failed (${error instanceof Error ? error.message : String(error)}); ${this.#fallbackNote(label)}`);
        continue;
      }
      const content = typeof result === "string" ? result : result && typeof result.content === "string" ? result.content : "";
      if (content.trim().length === 0) {
        this.#warn(`${label} returned no text; ${this.#fallbackNote(label)}`);
        continue;
      }
      const pinned = typeof result === "object" && result !== null && result.pinned === false ? false : true;
      const meta = typeof result === "object" && result !== null && result.meta ? { ...result.meta } : {};
      const probe: MessageItem = {
        kind: "message",
        id: "probe",
        seq: 0,
        tokens: 0,
        pinned,
        meta: {},
        role: "system",
        content: `Conversation summary:\n${content}`,
      };
      const tokens = estimateItemTokens(this.#estimator, probe);
      if (tokens >= request.tokens) {
        this.#warn(
          `${label} returned ${tokens} tokens for ${request.items.length} items of ${request.tokens} tokens; a summary must be smaller, so ${this.#fallbackNote(label)}`,
        );
        continue;
      }
      if (label !== "Summarizer") meta.fallback = true;
      return { content, pinned, meta };
    }
    return undefined;
  }

  #fallbackNote(label: string): string {
    return label === "Summarizer" && this.#fallbackSummarizer ? "trying the fallback." : "items were dropped.";
  }

  /** True when the buffer is above the token budget or the item limit. */
  #isOverBudget(): boolean {
    return this.#tokenTotal > this.#maxTokens || this.#items.length > this.#maxItems;
  }

  /** Trim, then remove the result from the buffer. */
  #trimAndApply(origin: EvictionRecord["origin"]): TrimResult {
    const trim = this.#trim(origin);
    this.#applyDrops(trim.droppedItems, trim.dropped);
    return trim;
  }

  #insertSummary(content: string, pinned: boolean, meta: Record<string, unknown>): MessageItem {
    const base = this.#base(undefined, pinned, meta, 0);
    const item: MessageItem = {
      kind: "message",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
      role: "system",
      content: `Conversation summary:\n${content}`,
    };
    const withTokens = { ...item, tokens: estimateItemTokens(this.#estimator, item) } as MessageItem;
    this.#pushItem(withTokens);
    this.#emitter.emit("add", withTokens);
    return withTokens;
  }

  /**
   * Remove planned drops from the buffer. Only items that are still held are
   * removed and recorded, so a plan made before an `await` cannot subtract
   * tokens twice for an item that was removed in the meantime.
   */
  #applyDrops(items: readonly ContextItem[], records: readonly EvictionRecord[]): void {
    if (items.length === 0) return;
    const held = this.#ensureIndex().byId;
    const ids = new Set<string>();
    for (const item of items) {
      const current = held.get(item.id);
      if (!current || ids.has(item.id)) continue;
      ids.add(item.id);
      this.#pushOffload(current);
    }
    if (ids.size === 0) return;
    // Keep the index current instead of dropping it, so the next add does
    // not rebuild it from scratch. Id buckets are updated in step with byId.
    const index = this.#index;
    this.#index = null;
    this.#setItems(this.#items.filter((item) => !ids.has(item.id)));
    if (index) {
      for (const id of ids) {
        const item = index.byId.get(id);
        if (!item) continue;
        index.byId.delete(id);
        const key = identityKey(item);
        const bucket = index.byKey.get(key);
        if (bucket) {
          const position = bucket.indexOf(item);
          if (position !== -1) bucket.splice(position, 1);
          if (bucket.length === 0) index.byKey.delete(key);
        }
        if (item.expiresAt !== undefined) index.expiring -= 1;
      }
      this.#index = index;
    }
    for (const record of records) if (ids.has(record.id)) this.#record(record);
  }

  #scoreContext(): ScoreContext {
    return {
      goal: this.#goal,
      now: this.#clock,
      totalTokens: this.tokens,
      importance: this.#importance,
      config: this.#strategyOptions,
      wallClock: this.#wallClock(),
      items: this.#items,
    };
  }

  #explain(item: ContextItem, ctx: ScoreContext): ScoreExplanation {
    const strategy = this.#strategy;
    try {
      if (strategy.explain) {
        const explanation = strategy.explain(item, ctx);
        const total = Number.isFinite(explanation.total) ? clamp01(explanation.total) : 0;
        return { ...explanation, total, parts: { ...explanation.parts } };
      }
      const total = strategy.score(item, ctx);
      return { total: Number.isFinite(total) ? clamp01(total) : 0, parts: {} };
    } catch (error) {
      this.#warnOnce(
        `Strategy "${strategy.name}" failed to score item ${item.id}: ${
          error instanceof Error ? error.message : String(error)
        }.`,
      );
      return { total: 0, parts: {}, notes: ["scoring failed; treated as least important"] };
    }
  }

  /**
   * Rank with `score()` when it is known to agree with `explain().total`:
   * built-in strategies, and strategies with no `explain`. A custom
   * `explain` stays the ranking source, as before.
   */
  #rankByScore(): boolean {
    return !this.#strategy.explain || this.#builtIns.has(this.#strategy);
  }

  #score(item: ContextItem, ctx: ScoreContext): number {
    try {
      const total = this.#strategy.score(item, ctx);
      return Number.isFinite(total) ? clamp01(total) : 0;
    } catch {
      // Same fallback as #explain, which records the warning when the item is dropped.
      return this.#explain(item, ctx).total;
    }
  }

  #warnOnce(message: string, emit = true): void {
    if (this.#warnings.length < 50 && !this.#warnings.includes(message)) {
      this.#warnings.push(message);
      if (emit) this.#emitter.emit("warning", message);
    }
  }

  #warn(message: string): void {
    if (this.#warnings.length < 50) this.#warnings.push(message);
    this.#emitter.emit("warning", message);
  }

  /**
   * Compute the trimmed view. Pure: it never mutates items. See
   * {@link planTrim} for the passes.
   */
  /** Longest leading run of held items inside the configured cache prefix. */
  #prefixBoundary(): Set<ContextItem> | null {
    const options = this.#cachePrefix;
    if (options === false) return null;
    const tokenLimit = options.tokens !== null
      ? options.tokens
      : options.ratio > 0
        ? options.ratio * this.#maxTokens
        : Number.POSITIVE_INFINITY;
    const itemLimit = options.items ?? Number.POSITIVE_INFINITY;
    const boundary = new Set<ContextItem>();
    let tokens = 0;
    let count = 0;
    for (const item of this.#items) {
      if (count >= itemLimit) break;
      if (tokens + item.tokens > tokenLimit) break;
      boundary.add(item);
      tokens += item.tokens;
      count += 1;
    }
    return boundary;
  }

  #trim(origin: EvictionRecord["origin"]): TrimResult {
    const ctx = this.#scoreContext();
    const options = this.#cachePrefix;
    const boundary = this.#prefixBoundary();
    const cachePrefix = options !== false && boundary ? {
      isPrefix: (item: ContextItem) => boundary.has(item),
      mode: options.mode,
      penalty: options.penalty,
    } : undefined;
    return planTrim({
      items: this.#items,
      totalTokens: this.#tokenTotal,
      maxTokens: this.#maxTokens,
      maxItems: this.#maxItems,
      kindBudgets: this.#kindBudgets,
      sectionBudgets: this.#sectionBudgets,
      isProtected: (item) => this.#isProtected(item),
      now: ctx.wallClock ?? this.#wallClock(),
      explain: (item) => this.#explain(item, ctx),
      ...(this.#rankByScore() ? { score: (item: ContextItem) => this.#score(item, ctx) } : {}),
      origin,
      ...(cachePrefix ? { cachePrefix } : {}),
    });
  }

  /**
   * True when a trim could drop something: over a global limit, a kind
   * sub-budget set, or an item with an expiry held. O(1) on the common path,
   * so adding to a buffer with room left does not scan it.
   */
  #mayNeedTrim(): boolean {
    if (this.#isOverBudget()) return true;
    if (Object.keys(this.#kindBudgets).length > 0 || Object.keys(this.#sectionBudgets).length > 0) return true;
    return this.#ensureIndex().expiring > 0;
  }

  #pruneOnAdd(): void {
    if (this.#deferTrim) return;
    if (!this.#mayNeedTrim()) return;
    const trim = this.#trim("add");
    this.#applyDrops(trim.droppedItems, trim.dropped);
  }

  async #prepare(): Promise<void> {
    if (!this.#strategy.prepare) return;
    try {
      await this.#strategy.prepare(this.#items, this.#scoreContext());
    } catch (error) {
      this.#warnOnce(
        `Strategy "${this.#strategy.name}" preparation failed (${
          error instanceof Error ? error.message : String(error)
        }); using fallback scores.`,
      );
    }
  }

  #buildReport(
    items: ContextItem[],
    dropped: EvictionRecord[],
    summary?: SummaryRecord,
    cachePrefix?: CachePrefixReport,
  ): ExportReport {
    const used = items.reduce((sum, item) => sum + item.tokens, 0);
    const pinnedTokens = items.reduce((sum, item) => (item.pinned ? sum + item.tokens : sum), 0);
    const droppedTokens = dropped.reduce((sum, record) => sum + record.tokens, 0);
    const droppedByReason = emptyReasonCounts();
    for (const record of dropped) {
      if (record.reason in droppedByReason) droppedByReason[record.reason] += 1;
    }
    return {
      items,
      dropped,
      tokens: {
        budget: this.#maxTokens,
        used,
        pinned: pinnedTokens,
        dropped: droppedTokens,
        overflow: Math.max(0, used - this.#maxTokens),
        estimator: this.#estimator.name,
      },
      itemCount: {
        limit: Number.isFinite(this.#maxItems) ? this.#maxItems : items.length,
        included: items.length,
        dropped: dropped.length,
      },
      strategy: this.#strategy.name,
      model: this.#model,
      goal: this.#goal,
      ...(summary ? { summary } : {}),
      droppedByReason,
      warnings: this.#takeWarnings(),
      ...(cachePrefix ? { cachePrefix } : {}),
    };
  }

  /**
   * Warnings collected since the last report, deduplicated. Reading them
   * clears them, so warnings raised while adding items (a throwing hook, a
   * failing strategy) reach the next report instead of being lost.
   */
  #takeWarnings(): string[] {
    const warnings = [...new Set(this.#warnings)];
    this.#warnings = [];
    return warnings;
  }

  /**
   * Serialize the guard to a versioned JSON string.
   *
   * @param pretty - Indent the JSON with two spaces.
   */
  serialize(pretty = false): string {
    return JSON.stringify(this.toJSON(), null, pretty ? 2 : 0);
  }

  /**
   * A deep copy of the current state, safe to keep while the guard changes.
   * Pass it to {@link ContextGuard.restore} to roll back.
   */
  snapshot(): SerializedGuardState {
    return JSON.parse(JSON.stringify(this.toJSON())) as SerializedGuardState;
  }

  /**
   * Replace the buffer with a snapshot (or any state accepted by
   * `fromState`/`fromJSON`). Items, pending evictions, summaries, the clock,
   * the budget, the item limit, the goal and the importance spec come from the
   * snapshot. The tokenizer, the callbacks, the hooks and the registered
   * strategies stay. Token counts are recomputed.
   *
   * @param snapshot - State object or JSON string.
   * @throws {@link StateMigrationError} or {@link StateParseError} for unusable state.
   */
  restore(snapshot: SerializedGuardState | string): void {
    const state = typeof snapshot === "string" ? parseState(snapshot) : migrateState(snapshot);
    const { maxTokens, maxItems } = state.options;
    if (!Number.isFinite(maxTokens) || maxTokens <= 0) throw new InvalidBudgetError("Snapshot has an invalid maxTokens.");
    const reserve = state.options.maxOutputTokens ?? 0;
    this.#reserve = reserve > 0 && reserve < maxTokens ? reserve : 0;
    this.#maxTokens = maxTokens - this.#reserve;
    if (state.options.sectionBudgets) this.#sectionBudgets = resolveSectionBudgets(state.options.sectionBudgets);
    this.#streaming.clear();
    this.#maxItems = maxItems ?? Number.POSITIVE_INFINITY;
    this.#goal = state.options.goal;
    this.#importance = state.options.importance;
    if (this.strategies.has(state.options.strategy)) this.#strategy = this.strategies.resolve(state.options.strategy);
    this.#warnings = [];
    this.#restore(state);
  }

  /** The versioned state object, safe for `JSON.stringify`. */
  toJSON(): SerializedGuardState {
    return {
      version: STATE_VERSION,
      createdAt: this.#createdAt,
      options: {
        maxTokens: this.#maxTokens + this.#reserve,
        ...(this.#reserve > 0 ? { maxOutputTokens: this.#reserve } : {}),
        ...(Object.keys(this.#sectionBudgets).length > 0 ? { sectionBudgets: { ...this.#sectionBudgets } } : {}),
        maxItems: Number.isFinite(this.#maxItems) ? this.#maxItems : null,
        strategy: this.#strategy.name,
        model: this.#model,
        goal: this.#goal,
        importance: this.#importance,
        weights: this.#weights,
        strategyOptions: this.#strategyOptions,
        ...(Number.isFinite(this.#maxItemTokens) ? { maxItemTokens: this.#maxItemTokens } : {}),
        ...(this.#protectSystem ? { protectSystem: true } : {}),
        ...(this.#dedupe !== false ? { dedupe: { ...this.#dedupe } } : {}),
        ...(this.#cachePrefix !== false
          ? {
              cachePrefix: {
                mode: this.#cachePrefix.mode,
                ...(this.#cachePrefix.items !== null ? { items: this.#cachePrefix.items } : {}),
                ...(this.#cachePrefix.tokens !== null ? { tokens: this.#cachePrefix.tokens } : {}),
                ...(this.#cachePrefix.ratio > 0 ? { ratio: this.#cachePrefix.ratio } : {}),
                penalty: this.#cachePrefix.penalty,
              },
            }
          : {}),
        ...(Object.keys(this.#kindBudgets).length > 0 ? { kindBudgets: { ...this.#kindBudgets } } : {}),
      },
      clock: this.#clock,
      items: this.#items.map((item) => ({ ...item, meta: { ...item.meta } }) as ContextItem),
      pending: this.#pending.map((record) => ({ ...record, parts: { ...record.parts } })),
      summaries: [...this.#summaries],
      ...(Object.keys(this.#extensions).length > 0 ? { extensions: { ...this.#extensions } } : {}),
    };
  }
}

/**
 * Restore a guard from a state object or JSON string.
 *
 * @param input - State object from `toJSON()` or a JSON string.
 * @param overrides - Options that win over the persisted values.
 */
export function deserialize(input: unknown, overrides: Partial<ContextGuardOptions> = {}): ContextGuard {
  return typeof input === "string" ? ContextGuard.fromJSON(input, overrides) : ContextGuard.fromState(input, overrides);
}

/** Item kind helpers used by reports and tests. */
/**
 * Handle for an item being streamed into a guard; see
 * {@link ContextGuard.stream}.
 */
export class ContextStream {
  /** Id of the streamed item. */
  readonly id: string;
  readonly #guard: ContextGuard;
  readonly #end: () => ContextItem | undefined;
  readonly #abort: () => boolean;
  #closed = false;

  /** @internal */
  constructor(guard: ContextGuard, id: string, end: () => ContextItem | undefined, abort: () => boolean) {
    this.#guard = guard;
    this.id = id;
    this.#end = end;
    this.#abort = abort;
  }

  /** True until {@link ContextStream.end} or {@link ContextStream.abort} is called. */
  get open(): boolean {
    return !this.#closed && this.#guard.get(this.id) !== undefined;
  }

  /** The item as it is now, or `undefined` once it left the buffer. */
  get item(): ContextItem | undefined {
    return this.#guard.get(this.id);
  }

  /** Current token estimate of the item (0 once it left the buffer). */
  get tokens(): number {
    return this.item?.tokens ?? 0;
  }

  /**
   * Append a chunk. Strings and `Uint8Array`s are accepted; bytes are decoded
   * as UTF-8 with a streaming decoder, so a character split across chunks is
   * never mangled.
   *
   * @returns The updated item, or `undefined` when the stream is closed.
   */
  append(chunk: string | Uint8Array): ContextItem | undefined {
    if (this.#closed) return undefined;
    const text = typeof chunk === "string" ? chunk : this.#decoder.decode(chunk, { stream: true });
    return text.length > 0 ? this.#guard.appendText(this.id, text) : this.item;
  }

  readonly #decoder = new TextDecoder();

  /** Close the stream; the item becomes evictable and the guard trims. */
  end(): ContextItem | undefined {
    if (this.#closed) return this.item;
    const tail = this.#decoder.decode();
    if (tail.length > 0) this.#guard.appendText(this.id, tail);
    this.#closed = true;
    return this.#end();
  }

  /** Close the stream and remove the item (recorded as a `manual` drop). */
  abort(): boolean {
    if (this.#closed) return false;
    this.#closed = true;
    return this.#abort();
  }

  /**
   * Append every chunk of an (async) iterable, then end the stream. On an
   * error the stream is ended with what arrived and the error is rethrown.
   */
  async consume(source: AsyncIterable<string | Uint8Array> | Iterable<string | Uint8Array>): Promise<ContextItem | undefined> {
    try {
      for await (const chunk of source as AsyncIterable<string | Uint8Array>) this.append(chunk);
    } finally {
      this.end();
    }
    return this.item;
  }
}

/** Every item kind, in the order stats and reports list them. */
export const ITEM_KIND_ORDER: readonly ItemKind[] = Object.freeze(["message", "file", "tool-result", "plan-step", "image"]);
