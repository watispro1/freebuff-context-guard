import type {
  ContextItem,
  ImportanceSpec,
  MessageItem,
  ScoreContext,
  ScoringStrategy,
  TokenEstimator,
} from "../src/index.js";

/** Deterministic estimator: 4 characters per token, rounded up. */
export class CharEstimator implements TokenEstimator {
  readonly name = "test:chars4";

  count(text: string): number {
    return text.length === 0 ? 0 : Math.ceil(text.length / 4);
  }
}

/** Build a message item for strategy unit tests. */
export function message(
  content: string,
  overrides: Partial<Omit<MessageItem, "kind" | "content">> = {},
): MessageItem {
  return {
    kind: "message",
    id: overrides.id ?? `m_${Math.random().toString(36).slice(2, 8)}`,
    seq: overrides.seq ?? 0,
    tokens: overrides.tokens ?? 1,
    pinned: overrides.pinned ?? false,
    meta: overrides.meta ?? {},
    role: overrides.role ?? "user",
    content,
    ...(overrides.name !== undefined ? { name: overrides.name } : {}),
  };
}

/** Build a scoring context. */
export function ctx(overrides: Partial<ScoreContext> = {}): ScoreContext {
  return {
    goal: "",
    now: 10,
    totalTokens: 0,
    importance: {},
    config: {},
    ...overrides,
  };
}

/** Configurable strategy that returns a fixed score. */
export function constantStrategy(score = 0.5): ScoringStrategy {
  return {
    name: "constant",
    score: () => score,
    explain: () => ({ total: score, parts: { constant: score } }),
  };
}

/** Importance spec helper. */
export function importance(spec: ImportanceSpec): ImportanceSpec {
  return spec;
}
