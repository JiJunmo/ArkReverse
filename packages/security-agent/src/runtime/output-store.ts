import { sha256Hex } from "../domain/identity.js";
import type { StateDatabase } from "../storage/state-database.js";

export interface StoredOutput {
  readonly ref: string;
  readonly hash: string;
  readonly bytes: number;
}

export interface OutputStore {
  put(content: string, metadata: Readonly<Record<string, unknown>>): Promise<StoredOutput>;
  get(ref: string): Promise<string | undefined>;
}

interface StoredEntry extends StoredOutput {
  readonly content: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

/** Uses the same durable database as the execution journal and domain receipts. */
export class DatabaseOutputStore implements OutputStore {
  constructor(private readonly database: StateDatabase) {}

  async put(content: string, metadata: Readonly<Record<string, unknown>>): Promise<StoredOutput> {
    const hash = `sha256:${sha256Hex(content)}`;
    const ref = `output:${hash}`;
    this.database.putOutput(ref, content, metadata);
    return { ref, hash, bytes: Buffer.byteLength(content, "utf8") };
  }

  async get(ref: string): Promise<string | undefined> {
    return this.database.getOutput(ref);
  }
}

export class MemoryOutputStore implements OutputStore {
  readonly #entries = new Map<string, StoredEntry>();

  async put(content: string, metadata: Readonly<Record<string, unknown>>): Promise<StoredOutput> {
    const hash = `sha256:${sha256Hex(content)}`;
    const bytes = Buffer.byteLength(content, "utf8");
    const existing = this.#entries.get(hash);
    if (existing !== undefined) return existing;
    const entry: StoredEntry = { ref: `output:${hash}`, hash, bytes, content, metadata: { ...metadata } };
    this.#entries.set(hash, entry);
    return entry;
  }

  async get(ref: string): Promise<string | undefined> {
    for (const entry of this.#entries.values()) if (entry.ref === ref) return entry.content;
    return undefined;
  }

  metadata(ref: string): Readonly<Record<string, unknown>> | undefined {
    for (const entry of this.#entries.values()) if (entry.ref === ref) return entry.metadata;
    return undefined;
  }
}
