/**
 * Node.js-only helpers, exported as `freebuff-context-guard/node`.
 *
 * @packageDocumentation
 */
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { GuardStore } from "./store.js";

/** Options for {@link JsonFileStore}. */
export interface JsonFileStoreOptions {
  /** Indent saved JSON with two spaces. Default `false`. */
  pretty?: boolean;
}

/**
 * A {@link GuardStore} that keeps one JSON file per key in a directory.
 * Writes are atomic (temp file + rename), so a crash never leaves a
 * half-written state file. Keys are encoded into safe file names.
 */
export class JsonFileStore implements GuardStore {
  /** Absolute directory path. */
  readonly dir: string;
  readonly #pretty: boolean;

  constructor(dir: string, options: JsonFileStoreOptions = {}) {
    this.dir = resolve(dir);
    this.#pretty = options.pretty === true;
  }

  /** File path used for `key`. */
  pathFor(key: string): string {
    if (typeof key !== "string" || key.length === 0) throw new TypeError("Store key must be a non-empty string.");
    return join(this.dir, `${encodeURIComponent(key).replace(/\./g, "%2E")}.json`);
  }

  async load(key: string): Promise<string | undefined> {
    try {
      return await readFile(this.pathFor(key), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async save(key: string, json: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.pathFor(key);
    const body = this.#pretty ? `${JSON.stringify(JSON.parse(json), null, 2)}\n` : json;
    const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(temp, body, "utf8");
    await rename(temp, target);
  }

  async delete(key: string): Promise<boolean> {
    try {
      await rm(this.pathFor(key));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async keys(): Promise<string[]> {
    try {
      const files = await readdir(this.dir);
      return files.filter((file) => file.endsWith(".json")).map((file) => decodeURIComponent(file.slice(0, -5)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
}

export type { GuardStore } from "./store.js";
