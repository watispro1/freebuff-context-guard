/**
 * Versioned JSON state for the guard.
 *
 * The schema is additive: unknown fields are preserved under `extensions`, and
 * a future version that still contains a compatible `items` array is accepted.
 * Version `0` (the early flat `messages` shape) is migrated automatically.
 */
import type {
  ContextItem,
  ContextGuardOptions,
  DedupeOptions,
  EvictionReason,
  EvictionRecord,
  ImportanceSpec,
  ItemKind,
  MessageRole,
  ModelFamily,
  PlanStepStatus,
  SummaryRecord,
} from "./types.js";
import { StateMigrationError, StateParseError } from "./errors.js";
import { MODEL_FAMILIES, createHeuristicEstimator } from "./tokens.js";

/** Current state schema version. */
export const STATE_VERSION = 1;

/** Options that are persisted. Functions (strategies, callbacks) are not. */
export interface SerializedGuardOptions {
  /** Token budget. */
  maxTokens: number;
  /** Item limit, or `null` for unlimited. */
  maxItems: number | null;
  /** Active strategy name at save time. */
  strategy: string;
  /** Model family of the token estimator. */
  model: ModelFamily;
  /** Goal string. */
  goal: string;
  /** Importance spec. */
  importance: ImportanceSpec;
  /** Composite weights. */
  weights: Record<string, number>;
  /** Strategy options. */
  strategyOptions: Record<string, unknown>;
  /** Content token limit for file excerpts and tool results, when set. */
  maxItemTokens?: number;
  /** True when system messages are protected. */
  protectSystem?: boolean;
  /** Duplicate merging options, when enabled. */
  dedupe?: DedupeOptions;
  /** Per-kind sub-budgets, when set. */
  kindBudgets?: Partial<Record<ItemKind, number>>;
  /** Tokens reserved for the response, when set. */
  maxOutputTokens?: number;
  /** Per-section sub-budgets, when set. */
  sectionBudgets?: Record<string, number>;
  /** Utilization ratio in `(0, 1]` that triggers `budget-warning`, when set. */
  utilizationWarningThreshold?: number;
}

/** Persisted guard state, schema version 1. */
export interface SerializedGuardState {
  /** Schema version. */
  version: number;
  /** ISO timestamp of the save. */
  createdAt: string;
  /** Persisted options. */
  options: SerializedGuardOptions;
  /** Logical clock at save time. */
  clock: number;
  /** All held items, in insertion order. */
  items: ContextItem[];
  /** Evictions that were not yet reported. */
  pending: EvictionRecord[];
  /** Summaries created during this session. */
  summaries: SummaryRecord[];
  /** Unknown fields from future versions, kept verbatim. */
  extensions?: Record<string, unknown>;
}

/** Options for {@link migrateState}. */
export interface MigrateOptions {
  /** Accept a version greater than {@link STATE_VERSION} when the shape fits. */
  allowFutureVersions?: boolean;
  /** Token estimator used for legacy items that have no token count. */
  estimatorName?: string;
}

const KINDS: ReadonlySet<ItemKind> = new Set(["message", "file", "tool-result", "plan-step", "image"]);
const ROLES: ReadonlySet<MessageRole> = new Set(["system", "user", "assistant", "tool"]);
const STATUSES: ReadonlySet<PlanStepStatus> = new Set(["pending", "active", "done"]);
const REASONS: ReadonlySet<EvictionReason> = new Set([
  "token-budget",
  "item-limit",
  "kind-budget",
  "section-budget",
  "expired",
  "duplicate",
  "manual",
  "replaced-by-summary",
]);
const ORIGINS: ReadonlySet<EvictionRecord["origin"]> = new Set(["add", "export", "compact", "manual"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return fallback;
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asMeta(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {};
}

function normalizeKind(raw: Record<string, unknown>): ItemKind {
  const kind = raw.kind ?? raw.type;
  if (typeof kind === "string" && KINDS.has(kind as ItemKind)) return kind as ItemKind;
  if (typeof kind === "string") {
    if (kind === "file" || kind === "file_chunk" || kind === "file-chunk") return "file";
    if (kind === "tool" || kind === "tool_result" || kind === "tool-result" || kind === "toolResult") return "tool-result";
    if (kind === "plan" || kind === "plan_step" || kind === "plan-step" || kind === "planStep") return "plan-step";
    if (kind === "image" || kind === "image_ref" || kind === "image-ref") return "image";
    if (ROLES.has(kind as MessageRole) || kind === "message") return "message";
  }
  if (typeof raw.url === "string" || typeof raw.image === "string") return "image";
  if (isRecord(raw.args) && typeof raw.args.path === "string") return "file";
  if (typeof raw.path === "string" && typeof raw.content === "string") return "file";
  if (typeof raw.tool === "string") return "tool-result";
  return "message";
}

function normalizeRole(raw: Record<string, unknown>, kind: ItemKind): MessageRole {
  const role = raw.role ?? raw.type ?? (kind === "tool-result" ? "tool" : "user");
  if (typeof role === "string" && ROLES.has(role as MessageRole)) return role as MessageRole;
  return "user";
}

/**
 * Normalize one persisted item of any supported version into a
 * {@link ContextItem}. Missing token counts are estimated with the generic
 * heuristic so that the value is always a usable number.
 *
 * @param raw - Untrusted item value.
 * @param index - Position, used for ids and sequence numbers.
 * @throws {@link StateMigrationError} when the value is not a usable object.
 */
export function normalizePersistedItem(raw: unknown, index: number): ContextItem {
  if (!isRecord(raw)) {
    throw new StateMigrationError(`Item at index ${index} is not an object.`);
  }
  const kind = normalizeKind(raw);
  const estimator = createHeuristicEstimator({ model: "generic" });
  const content = Array.isArray(raw.content)
    ? raw.content
        .map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : asString(block)))
        .join("\n")
    : asString(raw.content ?? raw.text ?? raw.output ?? raw.result ?? "");
  const tokens = asNumber(raw.tokens) ?? Math.max(1, estimator.count(content) + 4);
  const seq = asNumber(raw.seq) ?? index;
  const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : `restored-${index + 1}`;
  const pinned = raw.pinned === true;
  const priority = asNumber(raw.priority) ?? 0;
  const meta = asMeta(raw.meta);
  const expiresAt = asNumber(raw.expiresAt);
  const addedAt = asNumber(raw.addedAt);
  const section = typeof raw.section === "string" && raw.section.trim().length > 0 ? raw.section : undefined;
  const group = typeof raw.group === "string" && raw.group.trim().length > 0 ? raw.group : undefined;
  const expiry = {
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(addedAt !== undefined ? { addedAt } : {}),
    ...(section !== undefined ? { section } : {}),
    ...(group !== undefined ? { group } : {}),
  };

  switch (kind) {
    case "file": {
      const startLine = asNumber(raw.startLine);
      const endLine = asNumber(raw.endLine);
      const symbol = typeof raw.symbol === "string" ? raw.symbol : undefined;
      return {
        kind: "file",
        id,
        tokens,
        seq,
        pinned,
        priority,
        meta,
        ...expiry,
        path: typeof raw.path === "string" ? raw.path : asString(raw.file) || "unknown",
        content,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(symbol !== undefined ? { symbol } : {}),
      };
    }
    case "tool-result": {
      const isError = typeof raw.isError === "boolean" ? raw.isError : undefined;
      return {
        kind: "tool-result",
        id,
        tokens,
        seq,
        pinned,
        priority,
        meta,
        ...expiry,
        tool: typeof raw.tool === "string" ? raw.tool : asString(raw.name) || "tool",
        content,
        ...(isError !== undefined ? { isError } : {}),
      };
    }
    case "image": {
      const detail = raw.detail === "low" || raw.detail === "high" || raw.detail === "auto" ? raw.detail : undefined;
      const url = typeof raw.url === "string"
        ? raw.url
        : asString(raw.image) || asString(raw.path) || "unknown";
      return {
        kind: "image",
        id,
        tokens,
        seq,
        pinned,
        priority,
        meta,
        ...expiry,
        url,
        ...(typeof raw.mediaType === "string" ? { mediaType: raw.mediaType } : {}),
        content: typeof raw.caption === "string" ? raw.caption : content,
        ...(detail !== undefined ? { detail } : {}),
      };
    }
    case "plan-step": {
      const status = typeof raw.status === "string" && STATUSES.has(raw.status as PlanStepStatus)
        ? (raw.status as PlanStepStatus)
        : undefined;
      return {
        kind: "plan-step",
        id,
        tokens,
        seq,
        pinned,
        priority,
        meta,
        ...expiry,
        step: asNumber(raw.step) ?? index + 1,
        content,
        ...(status !== undefined ? { status } : {}),
      };
    }
    default: {
      const name = typeof raw.name === "string" ? raw.name : undefined;
      return {
        kind: "message",
        id,
        tokens,
        seq,
        pinned,
        priority,
        meta,
        ...expiry,
        role: normalizeRole(raw, kind),
        content,
        ...(name !== undefined ? { name } : {}),
      };
    }
  }
}

function normalizeOptions(raw: Record<string, unknown>): SerializedGuardOptions {
  const options = isRecord(raw.options) ? raw.options : isRecord(raw.guard) ? raw.guard : raw;
  const maxTokens = asNumber(options.maxTokens) ?? asNumber(options.budget) ?? asNumber(raw.maxTokens);
  if (maxTokens === undefined) {
    throw new StateMigrationError("State has no usable `options.maxTokens`.");
  }
  const modelCandidate = typeof options.model === "string" && MODEL_FAMILIES.includes(options.model as ModelFamily)
    ? (options.model as ModelFamily)
    : "generic";
  if (!(maxTokens > 0)) {
    throw new StateMigrationError(`State has a non-positive \`options.maxTokens\` (${maxTokens}).`);
  }
  const maxItemsRaw = asNumber(options.maxItems ?? raw.maxItems);
  // An unusable item limit (0, negative, fractional) means "unlimited" rather
  // than a constructor error on restore.
  const maxItems = maxItemsRaw !== undefined && Number.isInteger(maxItemsRaw) && maxItemsRaw >= 1 ? maxItemsRaw : null;
  const maxItemTokens = asNumber(options.maxItemTokens);
  const kindBudgets: Partial<Record<ItemKind, number>> = {};
  if (isRecord(options.kindBudgets)) {
    for (const [kind, value] of Object.entries(options.kindBudgets)) {
      const budget = asNumber(value);
      if (KINDS.has(kind as ItemKind) && budget !== undefined && budget >= 0) kindBudgets[kind as ItemKind] = budget;
    }
  }
  const dedupe = options.dedupe === true ? {} : isRecord(options.dedupe) ? (options.dedupe as DedupeOptions) : undefined;
  const reserve = asNumber(options.maxOutputTokens);
  const warningThreshold = asNumber(options.utilizationWarningThreshold);
  const sectionBudgets: Record<string, number> = {};
  if (isRecord(options.sectionBudgets)) {
    for (const [section, value] of Object.entries(options.sectionBudgets)) {
      const budget = asNumber(value);
      if (section.trim().length > 0 && budget !== undefined && budget >= 0) sectionBudgets[section] = budget;
    }
  }
  return {
    maxTokens,
    maxItems,
    strategy: typeof options.strategy === "string" ? options.strategy : "recency-role",
    model: modelCandidate,
    goal: typeof options.goal === "string" ? options.goal : "",
    importance: isRecord(options.importance) ? (options.importance as ImportanceSpec) : {},
    weights: isRecord(options.weights) ? (options.weights as Record<string, number>) : {},
    strategyOptions: isRecord(options.strategyOptions)
      ? options.strategyOptions
      : isRecord(options.strategyConfig)
        ? options.strategyConfig
        : {},
    ...(maxItemTokens !== undefined && maxItemTokens > 0 ? { maxItemTokens } : {}),
    ...(options.protectSystem === true ? { protectSystem: true } : {}),
    ...(dedupe !== undefined ? { dedupe } : {}),
    ...(Object.keys(kindBudgets).length > 0 ? { kindBudgets } : {}),
    ...(reserve !== undefined && reserve > 0 && reserve < maxTokens ? { maxOutputTokens: reserve } : {}),
    ...(Object.keys(sectionBudgets).length > 0 ? { sectionBudgets } : {}),
    ...(warningThreshold !== undefined && warningThreshold > 0 && warningThreshold <= 1
      ? { utilizationWarningThreshold: warningThreshold }
      : {}),
  };
}

/**
 * Migrate any supported persisted shape to {@link STATE_VERSION}.
 *
 * Supported inputs:
 * - Version `1`: the documented state.
 * - Version `0`, or no version: `{ messages: [...] }`, `{ items: [...] }` of
 *   `{ role, content }` messages, or the same with `type` fields.
 * - A future version that still carries `items` and options is accepted when
 *   `allowFutureVersions` is true (the default).
 *
 * @param input - Parsed JSON value.
 * @param migrateOptions - Migration switches.
 * @throws {@link StateMigrationError} for unusable state.
 */
export function migrateState(input: unknown, migrateOptions: MigrateOptions = {}): SerializedGuardState {
  if (!isRecord(input)) throw new StateMigrationError("State must be a JSON object.");
  const allowFuture = migrateOptions.allowFutureVersions ?? true;
  const version = asNumber(input.version) ?? 0;
  if (version > STATE_VERSION && !allowFuture) {
    throw new StateMigrationError(
      `State version ${version} is newer than supported version ${STATE_VERSION}.`,
    );
  }
  const itemsRaw = input.items ?? input.messages ?? input.context;
  if (!Array.isArray(itemsRaw)) {
    throw new StateMigrationError("State has no `items` (or legacy `messages`) array.");
  }
  const items = itemsRaw.map((item, index) => normalizePersistedItem(item, index));
  const pendingRaw = Array.isArray(input.pending) ? input.pending : [];
  const pending = pendingRaw.filter(isRecord).map((record, index) => ({
    id: asString(record.id) || `evicted-${index + 1}`,
    kind: (typeof record.kind === "string" && KINDS.has(record.kind as ItemKind) ? record.kind : "message") as ItemKind,
    label: asString(record.label),
    tokens: asNumber(record.tokens) ?? 0,
    score: asNumber(record.score) ?? 0,
    parts: isRecord(record.parts) ? (record.parts as Record<string, number>) : {},
    reason: (typeof record.reason === "string" && REASONS.has(record.reason as EvictionReason)
      ? record.reason
      : "token-budget") as EvictionReason,
    origin: (typeof record.origin === "string" && ORIGINS.has(record.origin as EvictionRecord["origin"])
      ? record.origin
      : "export") as EvictionRecord["origin"],
    ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
    ...(asNumber(record.at) !== undefined ? { at: asNumber(record.at) as number } : {}),
  }));
  const summariesRaw = Array.isArray(input.summaries) ? input.summaries : [];
  const summaries = summariesRaw.filter(isRecord).map((record) => ({
    id: asString(record.id),
    tokens: asNumber(record.tokens) ?? 0,
    replaced: asNumber(record.replaced) ?? 0,
    replacedTokens: asNumber(record.replacedTokens) ?? 0,
  }));

  const known = new Set(["version", "createdAt", "options", "clock", "items", "messages", "context", "pending", "summaries"]);
  const extensions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!known.has(key)) extensions[key] = value;
  }
  const createdAt = typeof input.createdAt === "string" ? input.createdAt : new Date(0).toISOString();
  const clock = asNumber(input.clock) ?? items.reduce((max, item) => Math.max(max, item.seq), -1);

  return {
    version: STATE_VERSION,
    createdAt,
    options: normalizeOptions(input),
    clock,
    items,
    pending,
    summaries,
    ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
  };
}

/**
 * Parse a JSON string into a migrated state.
 *
 * @param json - Serialized state text.
 * @param migrateOptions - Migration switches.
 * @throws {@link StateParseError} when the text is not valid JSON.
 * @throws {@link StateMigrationError} when the shape is unusable.
 */
export function parseState(json: string, migrateOptions: MigrateOptions = {}): SerializedGuardState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new StateParseError("State is not valid JSON.", { cause: error });
  }
  return migrateState(parsed, migrateOptions);
}

/**
 * Check that a state can be restored with the given overrides.
 * Returns a merged options object for the guard constructor.
 *
 * @param state - Migrated state.
 * @param overrides - Caller overrides that win over persisted options.
 */
export function stateToGuardOptions(
  state: SerializedGuardState,
  overrides: Partial<ContextGuardOptions> = {},
): ContextGuardOptions {
  return {
    maxTokens: state.options.maxTokens,
    ...(state.options.maxItems !== null ? { maxItems: state.options.maxItems } : {}),
    strategy: state.options.strategy,
    model: state.options.model,
    goal: state.options.goal,
    importance: state.options.importance,
    weights: state.options.weights,
    strategyOptions: state.options.strategyOptions,
    ...(state.options.maxItemTokens !== undefined ? { maxItemTokens: state.options.maxItemTokens } : {}),
    ...(state.options.protectSystem ? { protectSystem: true } : {}),
    ...(state.options.dedupe ? { dedupe: state.options.dedupe } : {}),
    ...(state.options.kindBudgets ? { kindBudgets: state.options.kindBudgets } : {}),
    // A persisted response reserve is kept unless an overriding budget is too small for it.
    ...(state.options.maxOutputTokens !== undefined && state.options.maxOutputTokens < (overrides.maxTokens ?? state.options.maxTokens)
      ? { maxOutputTokens: state.options.maxOutputTokens }
      : {}),
    ...(state.options.sectionBudgets ? { sectionBudgets: state.options.sectionBudgets } : {}),
    ...(state.options.utilizationWarningThreshold !== undefined
      ? { utilizationWarningThreshold: state.options.utilizationWarningThreshold }
      : {}),
    ...overrides,
  };
}
