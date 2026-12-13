/**
 * Plain-language explanations of eviction decisions.
 */
import type { BudgetPlan, EvictionReason, EvictionRecord, ItemExplanation } from "./types.js";

/**
 * Plain-language description of an eviction reason.
 *
 * @param reason - Eviction reason.
 */
export function describeReason(reason: EvictionReason): string {
  switch (reason) {
    case "token-budget":
      return "it ranked lowest while the buffer was over the token budget";
    case "item-limit":
      return "it ranked lowest while the buffer held too many items";
    case "kind-budget":
      return "its kind was over its sub-budget";
    case "section-budget":
      return "its section was over its sub-budget";
    case "expired":
      return "its TTL expired";
    case "duplicate":
      return "a newer duplicate replaced it";
    case "manual":
      return "it was removed explicitly";
    case "replaced-by-summary":
      return "a summary replaced it";
    default:
      return String(reason);
  }
}

/**
 * Merge the eviction history and a budget plan into readable explanations.
 * Used by {@link ContextGuard.explain}.
 *
 * @param history - Past evictions, oldest first.
 * @param plan - Dry-run plan for the held items.
 * @param id - Limit the answer to one item id.
 * @param isHeld - True when an id is currently held. A held item's older
 * history entries are skipped unless `id` asks for that item.
 */
export function buildExplanations(
  history: readonly EvictionRecord[],
  plan: BudgetPlan,
  id: string | undefined,
  isHeld: (id: string) => boolean,
): ItemExplanation[] {
  const result: ItemExplanation[] = [];
  for (const record of history) {
    if (id !== undefined && record.id !== id) continue;
    if (id === undefined && isHeld(record.id)) continue;
    const detail = record.detail ? ` (${record.detail})` : "";
    result.push({
      id: record.id,
      kind: record.kind,
      label: record.label,
      status: "dropped",
      reason: record.reason,
      tokens: record.tokens,
      score: record.score,
      parts: { ...record.parts },
      origin: record.origin,
      ...(record.detail !== undefined ? { detail: record.detail } : {}),
      message: `${record.label} [${record.id}] was dropped during ${record.origin}: ${describeReason(record.reason)}${detail}, score ${record.score.toFixed(3)}, ${record.tokens} tokens.`,
    });
  }
  for (const decision of plan.items) {
    if (id !== undefined && decision.id !== id) continue;
    const isProtected = decision.protected === true;
    const dropped = decision.decision === "drop";
    const reason: ItemExplanation["reason"] = dropped ? decision.reason : isProtected ? "protected" : "fits";
    const detail = decision.detail ? ` (${decision.detail})` : "";
    const message = dropped
      ? `${decision.label} [${decision.id}] would be dropped: ${describeReason(decision.reason as EvictionReason)}${detail}, priority ${decision.priority}, score ${decision.score.toFixed(3)}, ${decision.tokens} tokens.`
      : isProtected
        ? `${decision.label} [${decision.id}] is kept: it is ${decision.pinned ? "pinned" : "a protected system message"} and is never evicted.`
        : `${decision.label} [${decision.id}] is kept: it fits the budget (priority ${decision.priority}, score ${decision.score.toFixed(3)}).`;
    result.push({
      id: decision.id,
      kind: decision.kind,
      label: decision.label,
      status: dropped ? "would-drop" : "kept",
      reason,
      tokens: decision.tokens,
      score: decision.score,
      parts: { ...decision.parts },
      priority: decision.priority,
      ...(decision.detail !== undefined ? { detail: decision.detail } : {}),
      message,
    });
  }
  return result;
}
