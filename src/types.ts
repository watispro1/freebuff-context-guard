/**
 * Shared types for `freebuff-context-guard`.
 *
 * The library is split into small modules: {@link ContextGuard} (buffer),
 * scoring strategies, token estimation, serialization and the CLI. Every
 * exported symbol in this file is part of the public API.
 */

/** Role of a chat message item. */
export type MessageRole = "system" | "user" | "assistant" | "tool";

/** Discriminator for every item kind the buffer can hold. */
export type ItemKind = "message" | "file" | "tool-result" | "plan-step" | "image";

/** Fields shared by all context items. */
export interface ItemBase {
  /** Stable unique id, unique inside one guard instance. */
  readonly id: string;
  /** Item kind discriminator. */
  readonly kind: ItemKind;
  /** Estimated token cost of this item, computed when the item was added. */
  readonly tokens: number;
  /** Monotonic insertion sequence number. Newer items have larger values. */
  readonly seq: number;
  /** Pinned items are never evicted and are always exported, in order. */
  pinned: boolean;
  /**
   * Eviction priority. Higher values are dropped later. Default `0`.
   * Pinned items ignore it because they are never evicted.
   */
  priority?: number;
  /** Free-form caller metadata (never interpreted by the library). */
  meta: Record<string, unknown>;
}

/** A chat message item: system, user, assistant or tool. */
export interface MessageItem extends ItemBase {
  readonly kind: "message";
  /** Message role. */
  role: MessageRole;
  /** Text content. */
  content: string;
  /** Optional tool or author name (for example a tool name). */
  name?: string;
}

/** A file excerpt item. */
export interface FileChunkItem extends ItemBase {
  readonly kind: "file";
  /** Repository-relative file path, for example `src/buffer.ts`. */
  path: string;
  /** Excerpt content. */
  content: string;
  /** First line of the excerpt (1-based), when known. */
  startLine?: number;
  /** Last line of the excerpt (1-based), when known. */
  endLine?: number;
  /** Symbol contained in the excerpt, for example `ContextGuard`. */
  symbol?: string;
}

/** A tool result item, for example a shell command or a test run. */
export interface ToolResultItem extends ItemBase {
  readonly kind: "tool-result";
  /** Tool name, for example `shell` or `read_file`. */
  tool: string;
  /** Tool output. */
  content: string;
  /** True when the tool reported a failure. */
  isError?: boolean;
}

/** How much image detail the provider should keep. */
export type ImageDetail = "low" | "high" | "auto";

/**
 * An image reference item: a screenshot, a diagram or a photo.
 *
 * The guard stores the link and a caption, not the pixels. The token cost is a
 * fixed estimate per detail level, so a binary never enters the buffer.
 */
export interface ImageItem extends ItemBase {
  readonly kind: "image";
  /** Image URL or repository-relative path. */
  url: string;
  /** MIME type, for example `image/png`. */
  mediaType?: string;
  /** Caption or alt text. Empty when there is none. */
  content: string;
  /** Detail hint used for the token estimate. Default `auto`. */
  detail?: ImageDetail;
}

/** Plan status for a single plan step. */
export type PlanStepStatus = "pending" | "active" | "done";

/** A plan step item. Plan items are good candidates for pinning. */
export interface PlanStepItem extends ItemBase {
  readonly kind: "plan-step";
  /** Step text. */
  content: string;
  /** 1-based step number. */
  step: number;
  /** Current status of the step. */
  status?: PlanStepStatus;
}

/** Any item the buffer can hold. */
export type ContextItem = MessageItem | FileChunkItem | ToolResultItem | PlanStepItem | ImageItem;

/** Accepted input for {@link ContextGuard.addMessage}. */
export interface AddMessageInput {
  /** Message role. */
  role: MessageRole;
  /** Text content. */
  content: string;
  /** Optional tool or author name. */
  name?: string;
  /** Pin the item at creation. */
  pinned?: boolean;
  /** Eviction priority. Higher is dropped later. Default `0`. */
  priority?: number;
  /** Custom id. Generated when omitted. */
  id?: string;
  /** Caller metadata. */
  meta?: Record<string, unknown>;
}

/** Accepted input for {@link ContextGuard.addFileChunk}. */
export interface AddFileChunkInput {
  /** File path, for example `src/index.ts`. */
  path: string;
  /** Excerpt content. */
  content: string;
  /** First line of the excerpt (1-based). */
  startLine?: number;
  /** Last line of the excerpt (1-based). */
  endLine?: number;
  /** Symbol contained in the excerpt. */
  symbol?: string;
  /** Pin the item at creation. */
  pinned?: boolean;
  /** Eviction priority. Higher is dropped later. Default `0`. */
  priority?: number;
  /** Custom id. Generated when omitted. */
  id?: string;
  /** Caller metadata. */
  meta?: Record<string, unknown>;
}

/** Accepted input for {@link ContextGuard.addToolResult}. */
export interface AddToolResultInput {
  /** Tool name. */
  tool: string;
  /** Tool output. */
  content: string;
  /** Mark the result as an error. */
  isError?: boolean;
  /** Pin the item at creation. */
  pinned?: boolean;
  /** Eviction priority. Higher is dropped later. Default `0`. */
  priority?: number;
  /** Custom id. Generated when omitted. */
  id?: string;
  /** Caller metadata. */
  meta?: Record<string, unknown>;
}

/** Accepted input for {@link ContextGuard.addImage}. */
export interface AddImageInput {
  /** Image URL or repository-relative path. */
  url: string;
  /** MIME type, for example `image/png`. */
  mediaType?: string;
  /** Caption or alt text. Default empty. */
  content?: string;
  /** Detail hint used for the token estimate. Default `auto`. */
  detail?: ImageDetail;
  /** Pin the item at creation. */
  pinned?: boolean;
  /** Eviction priority. Higher is dropped later. Default `0`. */
  priority?: number;
  /** Custom id. Generated when omitted. */
  id?: string;
  /** Caller metadata. */
  meta?: Record<string, unknown>;
}

/** Accepted input for {@link ContextGuard.addPlanStep}. */
export interface AddPlanStepInput {
  /** Step text. */
  content: string;
  /** Step number. Defaults to the current plan length + 1. */
  step?: number;
  /** Step status. */
  status?: PlanStepStatus;
  /** Pin the item at creation. */
  pinned?: boolean;
  /** Eviction priority. Higher is dropped later. Default `0`. */
  priority?: number;
  /** Custom id. Generated when omitted. */
  id?: string;
  /** Caller metadata. */
  meta?: Record<string, unknown>;
}

/** Options accepted by pin operations. */
export interface PinOptions {
  /** Priority to set while pinning. Pinned items are never evicted. */
  priority?: number;
}

/** Union of all add inputs, used by {@link ContextGuard.add}. */
export type AddItemInput =
  | ({ kind: "message" } & AddMessageInput)
  | ({ kind: "file" } & AddFileChunkInput)
  | ({ kind: "tool-result" } & AddToolResultInput)
  | ({ kind: "plan-step" } & AddPlanStepInput)
  | ({ kind: "image" } & AddImageInput);

/** Model families with built-in heuristic token profiles. */
export type ModelFamily =
  | "gpt"
  | "claude"
  | "deepseek"
  | "llama"
  | "gemini"
  | "mistral"
  | "qwen"
  | "generic";

/**
 * Token counter interface. Implement it to inject a real tokenizer.
 *
 * `count` must be monotonic: a longer text must never return a smaller
 * number. It should round up (conservative) rather than down.
 */
export interface TokenEstimator {
  /** Human-readable estimator name, reported in {@link ExportReport}. */
  readonly name: string;
  /** Count tokens for one text. */
  count(text: string): number;
}

/** Paths, symbols and terms that make an item important for eviction. */
export interface ImportanceSpec {
  /** Important file paths. Exact or path-suffix matches score highest. */
  paths?: readonly string[];
  /** Function, class or symbol names. Word-boundary matches. */
  symbols?: readonly string[];
  /** Free-text terms. Word-boundary matches. */
  terms?: readonly string[];
}

/** Weights for the `composite` strategy. The three values are normalized. */
export interface CompositeWeights {
  /** Weight of the `recency-role` score. */
  recencyRole?: number;
  /** Weight of the `importance` score. */
  importance?: number;
  /** Weight of the `semantic` score. */
  semantic?: number;
}

/** One named score value inside an explanation. */
export interface ScoreExplanation {
  /** Final score. Strategies must return values in `[0, 1]`. */
  readonly total: number;
  /** Named parts of the score, normalized by weight where applicable. */
  readonly parts: Readonly<Record<string, number>>;
  /** Optional human-readable notes. */
  readonly notes?: readonly string[];
}

/** Context passed to every scoring call. */
export interface ScoreContext {
  /** Goal / query string used by the semantic strategy. */
  readonly goal: string;
  /** Logical clock. Equals the sequence number of the newest item. */
  readonly now: number;
  /** Total estimated tokens in the buffer, including pinned items. */
  readonly totalTokens: number;
  /** Importance spec supplied by the caller. */
  readonly importance: ImportanceSpec;
  /** Strategy-specific options, passed through from the guard. */
  readonly config: Readonly<Record<string, unknown>>;
}

/**
 * Pluggable eviction scoring policy.
 *
 * Strategies are synchronous. A strategy that needs async work (for example
 * embeddings) implements {@link ScoringStrategy.prepare}; the guard calls it
 * from `exportAsync()` / `compactAsync()`. Synchronous calls use whatever
 * scores were prepared last, or the strategy's fallback.
 */
export interface ScoringStrategy {
  /** Unique strategy name, used for runtime selection and serialization. */
  readonly name: string;
  /** Score one item. Higher means "keep longer". Values must be in `[0, 1]`. */
  score(item: ContextItem, ctx: ScoreContext): number;
  /** Optional per-score breakdown for explainable eviction. */
  explain?(item: ContextItem, ctx: ScoreContext): ScoreExplanation;
  /** Optional async preparation (embeddings and similar). */
  prepare?(items: readonly ContextItem[], ctx: ScoreContext): Promise<ReadonlyMap<string, number>>;
}

/** Optional local embedding provider for the `semantic` strategy. */
export interface EmbeddingProvider {
  /** Provider name, used in reports and explanations. */
  readonly name?: string;
  /** Embed a batch of texts. Must return one vector per text, same order. */
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
}

/** Request passed to a summarizer callback. */
export interface SummarizeRequest {
  /** Items that would otherwise be dropped, in buffer order. */
  readonly items: readonly ContextItem[];
  /** Estimated tokens of those items. */
  readonly tokens: number;
  /** Current token budget. */
  readonly budget: number;
  /** Goal string, when configured. */
  readonly goal: string;
}

/** Result of a summarization callback. */
export interface SummarizeResult {
  /** Replacement text. */
  readonly content: string;
  /** Pin the summary. Defaults to `true`. */
  readonly pinned?: boolean;
  /** Optional metadata merged into the summary item. */
  readonly meta?: Record<string, unknown>;
}

/**
 * Summarizer callback. It receives the items that would be dropped and
 * returns a compact replacement. Errors are caught and reported, never thrown
 * through eviction paths.
 */
export type Summarizer = (request: SummarizeRequest) => Promise<string | SummarizeResult>;

/** Why an item left the exported context. */
export type EvictionReason = "token-budget" | "item-limit" | "manual" | "replaced-by-summary";

/** Record describing one evicted item. */
export interface EvictionRecord {
  /** Item id. */
  readonly id: string;
  /** Item kind. */
  readonly kind: ItemKind;
  /** Short human-readable label, for example a file path. */
  readonly label: string;
  /** Estimated tokens. */
  readonly tokens: number;
  /** Strategy score at eviction time, or `0` when scoring failed. */
  readonly score: number;
  /** Named score parts when the strategy supports explanations. */
  readonly parts: Readonly<Record<string, number>>;
  /** Eviction cause. */
  readonly reason: EvictionReason;
  /** The evicting operation: add-time pruning, export, compaction or explicit removal. */
  readonly origin: "add" | "export" | "compact" | "manual";
}

/** Record describing a summary item that replaced dropped items. */
export interface SummaryRecord {
  /** Item id of the summary. */
  readonly id: string;
  /** Estimated summary tokens. */
  readonly tokens: number;
  /** How many items were replaced. */
  readonly replaced: number;
  /** Tokens of the replaced items. */
  readonly replacedTokens: number;
}

/** Token accounting in an {@link ExportReport}. */
export interface TokenAccounting {
  /** Configured token budget. */
  readonly budget: number;
  /** Tokens of exported items. */
  readonly used: number;
  /** Tokens of pinned items inside `used`. */
  readonly pinned: number;
  /** Tokens of items dropped from the export. */
  readonly dropped: number;
  /** Tokens above the budget that could not be removed (pinned overflow). */
  readonly overflow: number;
  /** Which tokenizer produced the numbers. */
  readonly estimator: string;
}

/** Item count accounting in an {@link ExportReport}. */
export interface ItemAccounting {
  /** Configured item limit. */
  readonly limit: number;
  /** Exported item count. */
  readonly included: number;
  /** Dropped item count. */
  readonly dropped: number;
}

/** Full result of {@link ContextGuard.exportWithReport}. */
export interface ExportReport {
  /** Items to send to the model, in insertion order, pinned included. */
  readonly items: ContextItem[];
  /** Every item removed since the last report, plus export-time removals. */
  readonly dropped: EvictionRecord[];
  /** Token accounting. */
  readonly tokens: TokenAccounting;
  /** Item accounting. */
  readonly itemCount: ItemAccounting;
  /** Strategy name used for this export. */
  readonly strategy: string;
  /** Model family used by the token estimator. */
  readonly model: ModelFamily;
  /** Goal string, empty when not configured. */
  readonly goal: string;
  /** Summary item created during this export, when any. */
  readonly summary?: SummaryRecord;
  /** Number of dropped items per reason. */
  readonly droppedByReason: Readonly<Record<EvictionReason, number>>;
  /** Non-fatal problems, for example a failed summarizer or embedder. */
  readonly warnings: readonly string[];
}

/** One per-item decision in a {@link BudgetPlan}. */
export interface BudgetDecision {
  /** Item id. */
  readonly id: string;
  /** Item kind. */
  readonly kind: ItemKind;
  /** Short human-readable label. */
  readonly label: string;
  /** Estimated tokens. */
  readonly tokens: number;
  /** Strategy score at planning time. */
  readonly score: number;
  /** Named score parts when the strategy supports explanations. */
  readonly parts: Readonly<Record<string, number>>;
  /** Eviction priority. */
  readonly priority: number;
  /** True when the item is pinned. */
  readonly pinned: boolean;
  /** What this plan does with the item. */
  readonly decision: "keep" | "drop";
  /** Why the item is dropped, or `fits` when it is kept. */
  readonly reason: EvictionReason | "fits";
}

/**
 * Dry-run result from {@link ContextGuard.explainBudget}. It shows what an
 * export would keep, drop and why, without changing the buffer.
 */
export interface BudgetPlan {
  /** One decision per held item, in insertion order. */
  readonly items: readonly BudgetDecision[];
  /** Ids that would be exported. */
  readonly keep: readonly string[];
  /** Ids that would be dropped. */
  readonly drop: readonly string[];
  /** Token accounting for this plan. */
  readonly tokens: TokenAccounting;
  /** Item accounting for this plan. */
  readonly itemCount: ItemAccounting;
  /** Strategy name used for the plan. */
  readonly strategy: string;
  /** Model family used by the estimator. */
  readonly model: ModelFamily;
}

/** Options for {@link ContextGuard.exportWithReport}. */
export interface ExportOptions {
  /**
   * Clear the eviction log after this report. Default `false`.
   * Set it when the report is the only reader of the log.
   */
  consumeEvictions?: boolean;
}

/** Options accepted by the {@link ContextGuard} constructor. */
export interface ContextGuardOptions {
  /** Hard token budget for exported context. */
  maxTokens: number;
  /** Maximum number of exported items. Defaults to `Infinity`. */
  maxItems?: number;
  /**
   * Do not trim while items are added or the budget changes. Trimming then
   * happens in `export*()` and `compact*()`. Use this when items must be
   * pinned after ingestion. Not persisted by `serialize()`. Default `false`.
   */
  deferTrim?: boolean;
  /** Strategy name or instance. Defaults to `recency-role`. */
  strategy?: string | ScoringStrategy;
  /** Model family for the built-in token profile. Defaults to `generic`. */
  model?: ModelFamily;
  /** Custom token estimator. Overrides `model`. */
  tokenizer?: TokenEstimator;
  /** Goal / query string used by the semantic strategy. */
  goal?: string;
  /** Important paths, symbols and terms. */
  importance?: ImportanceSpec;
  /** Weights for the `composite` strategy. */
  weights?: CompositeWeights;
  /** Extra options for the built-in strategy factories. */
  strategyOptions?: Record<string, unknown>;
  /** Optional summarizer used instead of dropping. */
  summarizer?: Summarizer;
  /** Optional embedding provider for the semantic strategy. */
  embedder?: EmbeddingProvider;
  /** Extra named strategies available to this guard. */
  strategies?: readonly ScoringStrategy[];
  /** Id generator, defaults to a counter with a random prefix. */
  idFactory?: () => string;
  /** Clock used for `seq` bookkeeping. Defaults to an internal counter. */
  now?: () => number;
  /**
   * Cut file excerpts and tool results above this content token size, keeping
   * the head and the tail. Default: no limit.
   */
  maxItemTokens?: number;
  /**
   * Keep this many dropped items available to `recall()`. Default `0`, which
   * keeps none. Not persisted by `serialize()`.
   */
  offload?: number;
}

/** Resolved options exposed by {@link ContextGuard.options}. */
export interface ResolvedContextGuardOptions {
  /** Token budget. */
  readonly maxTokens: number;
  /** Item limit. */
  readonly maxItems: number;
  /** True when add-time trimming is disabled. */
  readonly deferTrim: boolean;
  /** Active strategy name. */
  readonly strategy: string;
  /** Active model family. */
  readonly model: ModelFamily;
  /** Active estimator name. */
  readonly estimator: string;
  /** Goal string. */
  readonly goal: string;
  /** Importance spec. */
  readonly importance: ImportanceSpec;
  /** Composite weights, when the composite strategy is active. */
  readonly weights: Required<CompositeWeights>;
  /** Strategy options. */
  readonly strategyOptions: Readonly<Record<string, unknown>>;
  /** True when a summarizer is configured. */
  readonly hasSummarizer: boolean;
  /** True when an embedding provider is configured. */
  readonly hasEmbedder: boolean;
  /** Content token limit for file excerpts and tool results, or `Infinity`. */
  readonly maxItemTokens: number;
  /** Number of dropped items kept for `recall()`. */
  readonly offload: number;
}

/** Summary statistics from {@link ContextGuard.stats}. */
export interface GuardStats {
  /** Items currently held. */
  readonly items: number;
  /** Estimated tokens currently held. */
  readonly tokens: number;
  /** Pinned items currently held. */
  readonly pinned: number;
  /** Items evicted by add-time pruning since the last export report. */
  readonly pendingEvictions: number;
  /** Active strategy name. */
  readonly strategy: string;
}
