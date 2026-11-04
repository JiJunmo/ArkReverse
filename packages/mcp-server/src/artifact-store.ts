import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { McpAdapterError } from "./errors.js";

export interface UploadedArtifact {
  readonly artifactId: string; readonly name: string; readonly size: number;
  readonly sha256: string; readonly createdAt: string; readonly extension: string;
}

/** Content-addressed, streamed uploads. Clients never choose a server filesystem destination. */
export class McpArtifactStore {
  constructor(readonly root: string, readonly maximumBytes = 2 * 1024 ** 3) {}
  async initialize(): Promise<void> {
    await mkdir(join(this.root, "objects"), { recursive: true });
    await mkdir(join(this.root, "temporary"), { recursive: true });
    for (const name of await readdir(join(this.root, "temporary")))
      if (/^[0-9a-f-]{36}\.partial$/.test(name)) await rm(join(this.root, "temporary", name), { force: true });
  }
  async upload(name: string, chunks: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<UploadedArtifact> {
    name = basename(name.replaceAll("\\", "/"));
    const extension = extname(name).toLowerCase();
    if (!name || name.length > 256 || /[\x00-\x1f]/.test(name) || ![".abc", ".hap", ".app", ".hsp", ".zip"].includes(extension))
      throw new McpAdapterError("INVALID_ARGUMENT", "Upload requires an ABC/HAP/APP/HSP/ZIP filename");
    const partial = join(this.root, "temporary", `${randomUUID()}.partial`);
    const output = await open(partial, "wx", 0o600); const hash = createHash("sha256"); let size = 0;
    try {
      for await (const chunk of chunks) {
        signal?.throwIfAborted(); size += chunk.byteLength;
        if (size > this.maximumBytes) throw new McpAdapterError("INVALID_ARGUMENT", "Upload exceeds server size limit");
        hash.update(chunk); await output.writeFile(chunk);
      }
      signal?.throwIfAborted(); if (!size) throw new McpAdapterError("INVALID_ARGUMENT", "Upload is empty");
      await output.sync(); await output.close();
      const hex = hash.digest("hex"); const artifactId = `sha256:${hex}`;
      const existing = await this.get(artifactId).catch(error => {
        if (error instanceof McpAdapterError && error.code === "NOT_FOUND") return null; throw error;
      });
      if (existing !== null) { await rm(partial, { force: true }); return existing; }
      const record: UploadedArtifact = { artifactId, name, size, sha256: artifactId, extension, createdAt: new Date().toISOString() };
      await rename(partial, join(this.root, "objects", `${hex}${extension}`));
      const metadata = join(this.root, "objects", `${hex}.json`), temp = `${metadata}.${randomUUID()}.partial`;
      await writeFile(temp, JSON.stringify(record), { mode: 0o600 }); await rename(temp, metadata);
      return record;
    } catch (error) { await output.close().catch(() => undefined); await rm(partial, { force: true }); throw error; }
  }
  async get(artifactId: string): Promise<UploadedArtifact> {
    const hex = digest(artifactId);
    try {
      const record = JSON.parse(await readFile(join(this.root, "objects", `${hex}.json`), "utf8")) as UploadedArtifact;
      if (record.artifactId !== artifactId || ![".abc", ".hap", ".app", ".hsp", ".zip"].includes(record.extension)) throw new Error("Invalid upload metadata");
      const info = await stat(join(this.root, "objects", `${hex}${record.extension}`));
      if (!info.isFile() || info.size !== record.size) throw new Error("Upload content is incomplete");
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new McpAdapterError("NOT_FOUND", "Upload artifact not found");
      throw error;
    }
  }
  async path(artifactId: string): Promise<string> {
    const record = await this.get(artifactId); return join(this.root, "objects", `${digest(artifactId)}${record.extension}`);
  }
  async importLocal(path: string, name = basename(path)): Promise<UploadedArtifact> {
    return this.upload(name, createReadStream(path));
  }
}
function digest(value: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) throw new McpAdapterError("INVALID_ARGUMENT", "Invalid artifact identity");
  return value.slice(7);
}
