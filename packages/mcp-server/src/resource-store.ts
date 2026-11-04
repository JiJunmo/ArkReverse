export interface StoredTextResource {
  readonly uri: string;
  readonly mimeType: string;
  readonly text: string;
}

interface Entry { readonly value: StoredTextResource; readonly bytes: number }

/** Small process-local handoff cache between a tool result and the resource read that follows it. */
export class McpTextResourceStore {
  readonly #values = new Map<string, Entry>();
  #bytes = 0;

  constructor(private readonly maximumEntries = 32,
              private readonly maximumBytes = 128 * 1024 * 1024) {}

  put(value: StoredTextResource): boolean {
    const bytes = Buffer.byteLength(value.text, "utf8");
    if (bytes > this.maximumBytes) return false;
    const prior = this.#values.get(value.uri);
    if (prior !== undefined) { this.#values.delete(value.uri); this.#bytes -= prior.bytes; }
    this.#values.set(value.uri, { value, bytes });
    this.#bytes += bytes;
    while (this.#values.size > this.maximumEntries || this.#bytes > this.maximumBytes) {
      const oldest = this.#values.entries().next().value as [string, Entry] | undefined;
      if (oldest === undefined) break;
      this.#values.delete(oldest[0]); this.#bytes -= oldest[1].bytes;
    }
    return true;
  }

  get(uri: string): StoredTextResource | null {
    const entry = this.#values.get(uri);
    if (entry === undefined) return null;
    this.#values.delete(uri); this.#values.set(uri, entry);
    return entry.value;
  }

  clear(): void {
    this.#values.clear(); this.#bytes = 0;
  }
}

export function projectManifestUri(projectId: string): string {
  return `arkreverse://project/${encodeURIComponent(projectId)}/manifest`;
}

export function sourceUri(projectId: string, sourceUnitKey: string, mode?: string, sourceId?: string): string {
  const base = `arkreverse://project/${encodeURIComponent(projectId)}/source/${encodeURIComponent(sourceUnitKey)}`;
  return mode === undefined || sourceId === undefined ? base : `${base}/view/${mode}/${encodeURIComponent(sourceId)}`;
}

export function disassemblyUri(projectId: string, functionEntityKey: string, offset: number, limit: number): string {
  return `arkreverse://project/${encodeURIComponent(projectId)}/function/${encodeURIComponent(functionEntityKey)}` +
    `/disassembly/${offset}/${limit}`;
}

export function cfgUri(projectId: string, functionEntityKey: string, maxBlocks: number, maxEdges: number): string {
  return `arkreverse://project/${encodeURIComponent(projectId)}/function/${encodeURIComponent(functionEntityKey)}` +
    `/cfg/${maxBlocks}/${maxEdges}`;
}
