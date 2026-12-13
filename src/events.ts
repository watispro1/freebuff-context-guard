/**
 * A tiny typed event emitter. Listener errors are caught and handed to an
 * error callback, so a broken hook never breaks eviction.
 */
import type { GuardEventMap, GuardListener } from "./types.js";

/** Typed emitter for {@link GuardEventMap}. */
export class GuardEmitter {
  readonly #listeners: { [K in keyof GuardEventMap]?: Set<GuardListener<K>> } = {};
  readonly #onError: (event: keyof GuardEventMap, error: unknown) => void;

  /** @param onError - Called when a listener throws. */
  constructor(onError: (event: keyof GuardEventMap, error: unknown) => void) {
    this.#onError = onError;
  }

  /** Add a listener. Returns a function that removes it. */
  on<K extends keyof GuardEventMap>(event: K, listener: GuardListener<K>): () => void {
    let set = this.#listeners[event] as Set<GuardListener<K>> | undefined;
    if (!set) {
      set = new Set();
      (this.#listeners as Record<string, unknown>)[event] = set;
    }
    set.add(listener);
    return () => this.off(event, listener);
  }

  /** Remove a listener. */
  off<K extends keyof GuardEventMap>(event: K, listener: GuardListener<K>): void {
    (this.#listeners[event] as Set<GuardListener<K>> | undefined)?.delete(listener);
  }

  /** True when the event has at least one listener. */
  has(event: keyof GuardEventMap): boolean {
    return (this.#listeners[event]?.size ?? 0) > 0;
  }

  /** Call every listener of an event with the payload. */
  emit<K extends keyof GuardEventMap>(event: K, payload: GuardEventMap[K]): void {
    const set = this.#listeners[event] as Set<GuardListener<K>> | undefined;
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(payload);
      } catch (error) {
        this.#onError(event, error);
      }
    }
  }
}
