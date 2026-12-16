/**
 * `freebuff-context-guard` public API.
 *
 * A budget-bounded context and memory buffer for AI coding agents. Zero runtime
 * dependencies, ESM first, Node.js 20+ and Deno compatible.
 *
 * @packageDocumentation
 */
export * from "./types.js";
export * from "./errors.js";
export * from "./tokens.js";
export * from "./scoring/utils.js";
export * from "./scoring/recency-role.js";
export * from "./scoring/importance.js";
export * from "./scoring/semantic.js";
export * from "./scoring/composite.js";
export * from "./scoring/priority-ttl.js";
export * from "./scoring/weighted.js";
export * from "./scoring/relevance.js";
export * from "./scoring/bm25.js";
export * from "./scoring/registry.js";
export * from "./buffer.js";
export * from "./store.js";
export { planTrim, compareWorstFirst, type Ranked, type TrimInput, type TrimPlan } from "./trim.js";
export * from "./summarize.js";
export * from "./explain.js";
export * from "./dedupe.js";
export * from "./serialization.js";
export * from "./ingest.js";
export * from "./format.js";
export * from "./device.js";
export * from "./config.js";
export * from "./models.js";
export * from "./messages.js";
