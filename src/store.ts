/**
 * Persistence adapters: a tiny key-value interface the guard state can be
 * saved to, with an in-memory store built in. A JSON-file store for Node.js
 * lives in the `freebuff-context-guard/node` entry so this module stays free
 * of `node:` imports (browsers, workers, edge runtimes).
 */
import type { ContextGuardOptions } from "./types.js";
import { ContextGuard } from "./buffer.js";

/**
 * A key-value store for serialized guard state. Implement it over Redis,
 * SQLite, a KV service or `localStorage`; every method may be sync or async.
 */
export interface GuardStore {
  /** Read the JSON saved under `key`, or `undefined` when there is none. */
  load(key: string): Promise<string | undefined> | string | undefined;
  /** Save JSON under `key`, replacing any previous value. */
  save(key: string, json: string): Promise<void> | void;
  /** Remove `key`. Optional. */
  delete?(key: string): Promise<boolean> | boolean;
  /** List saved keys. Optional. */
  keys?(): Promise<string[]> | string[];
}

/** A {@link GuardStore} kept in a `Map`. Useful for tests and short-lived processes. */
export class MemoryStore implements GuardStore {
  readonly #data = new Map<string, string>();

  load(key: string): string | undefined {
    return this.#data.get(key);
  }

  save(key: string, json: string): void {
    this.#data.set(key, json);
  }

  delete(key: string): boolean {
    return this.#data.delete(key);
  }

  keys(): string[] {
    return [...this.#data.keys()];
  }
}

/**
 * Save a guard's state under `key`.
 *
 * @param guard - Guard to save.
 * @param store - Target store.
 * @param key - Key, for example a session id.
 * @param pretty - Indent the JSON.
 */
export async function saveGuard(guard: ContextGuard, store: GuardStore, key: string, pretty = false): Promise<void> {
  await store.save(key, guard.serialize(pretty));
}

/**
 * Load a guard saved with {@link saveGuard}. Function options (summarizer,
 * tokenizer, clock) are not persisted; pass them in `overrides`.
 *
 * @returns The guard, or `undefined` when nothing is saved under `key`.
 * @throws {@link StateParseError} / {@link StateMigrationError} for unusable state.
 */
export async function loadGuard(
  store: GuardStore,
  key: string,
  overrides: Partial<ContextGuardOptions> = {},
): Promise<ContextGuard | undefined> {
  const json = await store.load(key);
  if (json === undefined || json === null) return undefined;
  return ContextGuard.fromJSON(json, overrides);
}
