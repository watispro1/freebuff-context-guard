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
  CompositeWeights,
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

interface RankedItem {
  readonly item: ContextItem;
  readonly explanation: ScoreExplanation;
}

interface TrimResult {
  readonly keptIds: ReadonlySet<string>;
  readonly droppedItems: readonly ContextItem[];
  readonly dropped: readonly EvictionRecord[];
}

/** Validate a caller-supplied eviction priority. */
function assertPriority(priority: number): void {
  if (typeof priority !== "number" || !Number.isFinite(priority)) {
    throw new InvalidItemError("Item priority must be a finite number.");
  }
}

/**
 * Worst-first order: lower priority, then lower score, then older, then id.
 * Fully deterministic.
 */
function compareWorstFirst(a: RankedItem, b: RankedItem): number {
  const priorityA = a.item.priority ?? 0;
  const priorityB = b.item.priority ?? 0;
  if (priorityA !== priorityB) return priorityA - priorityB;
  if (a.explanation.total !== b.explanation.total) return a.explanation.total - b.explanation.total;
  if (a.item.seq !== b.item.seq) return a.item.seq - b.item.seq;
  if (a.item.id === b.item.id) return 0;
  return a.item.id < b.item.id ? -1 : 1;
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

  #maxTokens: number;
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

  #items: ContextItem[] = [];
  #tokenTotal = 0;
  #offload: ContextItem[] = [];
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

    this.#maxTokens = options.maxTokens;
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

    const builtIns = createBuiltInStrategies({
      weights: this.#weights,
      embedder: this.#embedder,
      semanticDimensions: typeof this.#strategyOptions.semanticDimensions === "number"
        ? this.#strategyOptions.semanticDimensions
        : undefined,
    });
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
  static fromJSON(json: string, overrides: Partial<ContextGuardOptions> = {}): ContextGuard {
    const state = parseState(json);
    const guard = new ContextGuard(stateToGuardOptions(state, overrides));
    guard.#restore(state);
    return guard;
  }

  #restore(state: SerializedGuardState): void {
    this.#items = state.items.map((item) => {
      const tokens = estimateItemTokens(this.#estimator, item);
      return { ...item, tokens } as ContextItem;
    });
    this.#clock = this.#items.reduce((max, item) => Math.max(max, item.seq), state.clock);
    this.#pending = state.pending.map((record) => ({ ...record, parts: { ...record.parts } }));
    this.#summaries = [...state.summaries];
    this.#extensions = state.extensions ? { ...state.extensions } : {};
    this.#tokenTotal = this.#items.reduce((sum, item) => sum + item.tokens, 0);
    this.#offload = [];
  }

  /** Resolved, read-only view of the active configuration. */
  get options(): ResolvedContextGuardOptions {
    return {
      maxTokens: this.#maxTokens,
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

  /** Summary statistics. */
  stats(): GuardStats {
    return {
      items: this.#items.length,
      tokens: this.tokens,
      pinned: this.#items.filter((item) => item.pinned).length,
      pendingEvictions: this.#pending.length,
      strategy: this.#strategy.name,
    };
  }

  /** Get one item by id. */
  get(id: string): ContextItem | undefined {
    return this.#items.find((item) => item.id === id);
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
    const base = this.#base(input.id, input.pinned, input.meta, input.priority);
    const item: MessageItem = {
      kind: "message",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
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
    const base = this.#base(input.id, input.pinned, limited.meta, input.priority);
    const item: FileChunkItem = {
      kind: "file",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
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
    const base = this.#base(input.id, input.pinned, limited.meta, input.priority);
    const item: ToolResultItem = {
      kind: "tool-result",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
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
    const base = this.#base(input.id, input.pinned, input.meta, input.priority);
    const item: ImageItem = {
      kind: "image",
      id: base.id,
      seq: base.seq,
      tokens: 0,
      pinned: base.pinned,
      priority: base.priority,
      meta: base.meta,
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
    const base = this.#base(input.id, input.pinned, input.meta, input.priority);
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
  ): {
    id: string;
    seq: number;
    pinned: boolean;
    priority: number;
    meta: Record<string, unknown>;
  } {
    if (id !== undefined && (typeof id !== "string" || id.trim().length === 0)) {
      throw new InvalidItemError("Item id must be a non-empty string when provided.");
    }
    if (id !== undefined && this.#items.some((item) => item.id === id)) {
      throw new InvalidItemError(`Duplicate item id "${id}".`);
    }
    if (priority !== undefined) assertPriority(priority);
    const seq = this.#now();
    if (!Number.isFinite(seq)) throw new InvalidItemError("Clock returned a non-finite sequence number.");
    this.#clock = Math.max(this.#clock, seq);
    return {
      id: id ?? this.#idFactory(),
      seq,
      pinned: pinned === true,
      priority: priority ?? 0,
      meta: meta ? { ...meta } : {},
    };
  }

  #insertWithTokens(item: ContextItem): ContextItem {
    const withTokens = { ...item, tokens: estimateItemTokens(this.#estimator, item) } as ContextItem;
    this.#items.push(withTokens);
    this.#tokenTotal += withTokens.tokens;
    if (!this.#summarizer) this.#pruneOnAdd();
    return withTokens;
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
    this.#items[this.#items.indexOf(item)] = { ...updated, tokens } as ContextItem;
    this.#tokenTotal += tokens - item.tokens;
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
    const index = this.#items.findIndex((item) => item.id === id);
    if (index === -1) return false;
    const [item] = this.#items.splice(index, 1);
    if (item) {
      this.#tokenTotal -= item.tokens;
      this.#pushOffload(item);
      this.#pending.push({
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

  /** Drop all items and reports. Keeps configuration and the strategy registry. */
  clear(): void {
    this.#items = [];
    this.#tokenTotal = 0;
    this.#offload = [];
    this.#pending = [];
    this.#summaries = [];
    this.#extensions = {};
    this.#warnings = [];
    this.#clock = 0;
  }

  /** Clear recorded evictions after the caller has reported them. */
  clearEvictionLog(): void {
    this.#pending = [];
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
    return [...this.#offload];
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
    const index = this.#offload.findIndex((item) => item.id === id);
    if (index === -1) return undefined;
    const [stored] = this.#offload.splice(index, 1);
    if (!stored) return undefined;
    const seq = this.#now();
    if (!Number.isFinite(seq)) throw new InvalidItemError("Clock returned a non-finite sequence number.");
    this.#clock = Math.max(this.#clock, seq);
    const item = { ...stored, seq, pinned: false, meta: { ...stored.meta, recalled: true } } as ContextItem;
    this.#items.push(item);
    this.#tokenTotal += item.tokens;
    if (!this.#summarizer) this.#pruneOnAdd();
    return this.get(id) ?? item;
  }

  /** Forget every offloaded item. */
  clearOffload(): void {
    this.#offload = [];
  }

  #pushOffload(item: ContextItem): void {
    if (this.#offloadLimit <= 0) return;
    if (this.#offload.some((candidate) => candidate.id === item.id)) return;
    this.#offload.push({ ...item, meta: { ...item.meta } } as ContextItem);
    while (this.#offload.length > this.#offloadLimit) this.#offload.shift();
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
  setBudget(budget: { maxTokens?: number; maxItems?: number }): void {
    if (budget.maxTokens !== undefined && (!Number.isFinite(budget.maxTokens) || budget.maxTokens <= 0)) {
      throw new InvalidBudgetError("maxTokens must be a positive finite number.");
    }
    if (budget.maxItems !== undefined && (!Number.isInteger(budget.maxItems) || budget.maxItems < 1)) {
      throw new InvalidBudgetError("maxItems must be a positive integer.");
    }
    if (budget.maxTokens !== undefined) this.#maxTokens = budget.maxTokens;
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
    this.#items = this.#items.map((item) => ({ ...item, tokens: estimateItemTokens(estimator, item) }) as ContextItem);
    this.#tokenTotal = this.#items.reduce((sum, item) => sum + item.tokens, 0);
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
    this.#warnings = [];
    const trim = this.#trim("export");
    const items = this.#items.filter((item) => trim.keptIds.has(item.id));
    const report = this.#buildReport(items, [...this.#pending, ...trim.dropped]);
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
    await this.#prepare();
    if (this.#summarizer) {
      const preparedWarnings = [...this.#warnings];
      const report = await this.compactAsync();
      if (options.consumeEvictions === true) this.#pending = [];
      return { ...report, warnings: [...new Set([...preparedWarnings, ...report.warnings])] };
    }
    return this.exportWithReport(options);
  }

  /**
   * Remove over-budget items from the buffer. Without a summarizer this is a
   * plain eviction. Synchronous by design.
   */
  compact(): void {
    if (this.#summarizer) {
      this.#warnings.push("compact() is synchronous and does not summarize; items were dropped.");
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
    this.#warnings = [];
    await this.#prepare();
    const trim = this.#trim("compact");
    if (trim.droppedItems.length === 0) {
      return this.#buildReport(this.#items, [...this.#pending]);
    }
    const summarizer = this.#summarizer;
    if (!summarizer) {
      this.#applyDrops(trim.droppedItems, trim.dropped);
      return this.#buildReport(this.#items, [...this.#pending]);
    }

    const request: SummarizeRequest = {
      items: trim.droppedItems,
      tokens: trim.droppedItems.reduce((sum, item) => sum + item.tokens, 0),
      budget: this.#maxTokens,
      goal: this.#goal,
    };
    let content: string | undefined;
    let pinned = true;
    let extraMeta: Record<string, unknown> = {};
    try {
      const result = await summarizer(request);
      if (typeof result === "string") {
        content = result;
      } else if (result && typeof result.content === "string") {
        content = result.content;
        if (result.pinned === false) pinned = false;
        if (result.meta) extraMeta = { ...result.meta };
      }
    } catch (error) {
      this.#warnings.push(
        `Summarizer failed (${error instanceof Error ? error.message : String(error)}); items were dropped.`,
      );
    }

    if (!content || content.trim().length === 0) {
      this.#applyDrops(trim.droppedItems, trim.dropped);
      return this.#buildReport(this.#items, [...this.#pending]);
    }

    const replaced = trim.dropped.map((record) => ({ ...record, reason: "replaced-by-summary" as const }));
    this.#applyDrops(trim.droppedItems, replaced);
    const summaryItem = this.#insertSummary(content, pinned, {
      ...extraMeta,
      summary: true,
      replacedItems: trim.droppedItems.length,
      replacedTokens: request.tokens,
    });
    const record: SummaryRecord = {
      id: summaryItem.id,
      tokens: summaryItem.tokens,
      replaced: trim.droppedItems.length,
      replacedTokens: request.tokens,
    };
    this.#summaries.push(record);

    // The summary is pinned, so it can push the buffer over budget. Trim again
    // and let other items go first.
    this.#trimAndApply("compact");
    if (this.#isOverBudget()) {
      const otherPins = this.#items.filter((item) => item.pinned && item.id !== summaryItem.id);
      const otherPinTokens = otherPins.reduce((sum, item) => sum + item.tokens, 0);
      // If the caller's own pins fit, the summary is the cause. Unpin it so a
      // trim can drop it, and the report stays inside the budget.
      if (otherPinTokens <= this.#maxTokens && otherPins.length <= this.#maxItems) {
        const current = this.get(summaryItem.id);
        if (current) current.pinned = false;
        this.#trimAndApply("compact");
        if (!this.get(summaryItem.id)) {
          this.#warnings.push("Summary was dropped because it did not fit the token budget.");
        }
      }
    }
    const keptSummary = this.get(summaryItem.id) ? record : undefined;
    return this.#buildReport(this.#items, [...this.#pending], keptSummary);
  }

  /** True when the buffer is above the token budget or the item limit. */
  #isOverBudget(): boolean {
    return this.#tokenTotal > this.#maxTokens || this.#items.length > this.#maxItems;
  }

  /** Trim, then remove the result from the buffer. */
  #trimAndApply(origin: EvictionRecord["origin"]): void {
    const trim = this.#trim(origin);
    this.#applyDrops(trim.droppedItems, trim.dropped);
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
    this.#items.push(withTokens);
    this.#tokenTotal += withTokens.tokens;
    return withTokens;
  }

  #applyDrops(items: readonly ContextItem[], records: readonly EvictionRecord[]): void {
    if (items.length === 0) return;
    const ids = new Set(items.map((item) => item.id));
    for (const item of items) {
      this.#tokenTotal -= item.tokens;
      this.#pushOffload(item);
    }
    this.#items = this.#items.filter((item) => !ids.has(item.id));
    this.#pending.push(...records);
  }

  #scoreContext(): ScoreContext {
    return {
      goal: this.#goal,
      now: this.#clock,
      totalTokens: this.tokens,
      importance: this.#importance,
      config: this.#strategyOptions,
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

  #warnOnce(message: string): void {
    if (this.#warnings.length < 50 && !this.#warnings.includes(message)) this.#warnings.push(message);
  }

  /**
   * Compute the trimmed view. Pure: it never mutates items.
   *
   * Algorithm:
   * 1. Pinned items are always kept.
   * 2. Non-pinned items are ranked worst-first by priority, then score, then
   *    age, then id.
   * 3. Items are removed from the worst end until both limits are satisfied.
   * 4. If pinned items alone exceed the budget, they stay and the report shows
   *    the overflow.
   */
  #trim(origin: EvictionRecord["origin"]): TrimResult {
    if (this.#tokenTotal <= this.#maxTokens && this.#items.length <= this.#maxItems) {
      return {
        keptIds: new Set(this.#items.map((item) => item.id)),
        droppedItems: [],
        dropped: [],
      };
    }
    const ctx = this.#scoreContext();
    let usedTokens = this.#tokenTotal;
    let usedCount = this.#items.length;
    const ranked: RankedItem[] = this.#items
      .filter((item) => !item.pinned)
      .map((item) => ({ item, explanation: this.#explain(item, ctx) }));
    ranked.sort(compareWorstFirst);

    const keptIds = new Set(this.#items.map((item) => item.id));
    const droppedItems: ContextItem[] = [];
    const dropped: EvictionRecord[] = [];
    for (const entry of ranked) {
      if (usedTokens <= this.#maxTokens && usedCount <= this.#maxItems) break;
      const reason: EvictionRecord["reason"] = usedTokens > this.#maxTokens ? "token-budget" : "item-limit";
      keptIds.delete(entry.item.id);
      usedTokens -= entry.item.tokens;
      usedCount -= 1;
      droppedItems.push(entry.item);
      dropped.push({
        id: entry.item.id,
        kind: entry.item.kind,
        label: itemLabel(entry.item),
        tokens: entry.item.tokens,
        score: entry.explanation.total,
        parts: entry.explanation.parts,
        reason,
        origin,
      });
    }
    return { keptIds, droppedItems, dropped };
  }

  #pruneOnAdd(): void {
    if (this.#deferTrim) return;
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
  ): ExportReport {
    const used = items.reduce((sum, item) => sum + item.tokens, 0);
    const pinnedTokens = items.reduce((sum, item) => (item.pinned ? sum + item.tokens : sum), 0);
    const droppedTokens = dropped.reduce((sum, record) => sum + record.tokens, 0);
    const droppedByReason: Record<EvictionRecord["reason"], number> = {
      "token-budget": 0,
      "item-limit": 0,
      manual: 0,
      "replaced-by-summary": 0,
    };
    for (const record of dropped) droppedByReason[record.reason] += 1;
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
      warnings: [...this.#warnings],
    };
  }

  /**
   * Serialize the guard to a versioned JSON string.
   *
   * @param pretty - Indent the JSON with two spaces.
   */
  serialize(pretty = false): string {
    return JSON.stringify(this.toJSON(), null, pretty ? 2 : 0);
  }

  /** The versioned state object, safe for `JSON.stringify`. */
  toJSON(): SerializedGuardState {
    return {
      version: STATE_VERSION,
      createdAt: this.#createdAt,
      options: {
        maxTokens: this.#maxTokens,
        maxItems: Number.isFinite(this.#maxItems) ? this.#maxItems : null,
        strategy: this.#strategy.name,
        model: this.#model,
        goal: this.#goal,
        importance: this.#importance,
        weights: this.#weights,
        strategyOptions: this.#strategyOptions,
        ...(Number.isFinite(this.#maxItemTokens) ? { maxItemTokens: this.#maxItemTokens } : {}),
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
export const ITEM_KIND_ORDER: readonly ItemKind[] = Object.freeze(["message", "file", "tool-result", "plan-step", "image"]);
