import { createHash, randomUUID } from "node:crypto";
import { open, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, brotliDecompress, constants as zlibConstants } from "node:zlib";
import { syncDirectory } from "./atomic-file.js";
import { StorageError } from "./errors.js";

const compress = promisify(brotliCompress);
const decompress = promisify(brotliDecompress);
const CACHE_KEY = /^(?:code-cache|source-view-cache):v1:sha256:([0-9a-f]{64})$/;
const SOURCE_UNIT_KEY = /^source-unit:v1:sha256:[0-9a-f]{64}$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;

export interface CodeCacheValueV1 {
  readonly schemaVersion: 1;
  readonly kind: "final-source-cache-value";
  readonly cacheKey: string;
  readonly sourceUnitKey: string;
  readonly sourceId: string;
  readonly text: string;
  /** Compact source mapping, quality summary and diagnostics. Never Raw/CFG/SIR/AST. */
  readonly metadata: unknown;
}

export interface CodeCacheLookup {
  readonly tier: "memory" | "disk";
  readonly value: CodeCacheValueV1;
}

export interface CodeCacheTextLookup {
  readonly tier: "memory" | "disk";
  readonly cacheKey: string;
  readonly sourceUnitKey: string;
  readonly sourceId: string;
  readonly text: string;
}

export interface CodeCacheStoreOptions {
  readonly readOnly?: boolean;
  readonly memoryEntries?: number;
  readonly memoryBytes?: number;
  readonly maximumTextBytes?: number;
  readonly maximumMetadataBytes?: number;
}

interface CacheManifestV1 {
  readonly schemaVersion: 1;
  readonly kind: "final-source-cache-entry";
  readonly cacheKey: string;
  readonly sourceUnitKey: string;
  readonly sourceId: string;
  readonly createdAt: string;
  readonly text: CacheFile;
  readonly metadata: CacheFile & { readonly encoding: "br-json-v1"; readonly uncompressedBytes: number };
}

interface CacheFile { readonly name: string; readonly sha256: string; readonly byteSize: number }
interface MemoryEntry { readonly value: CodeCacheValueV1; readonly byteSize: number }

/** Immutable per-key disk cache plus a byte-bounded in-process LRU. */
export class CodeCacheStore {
  readonly cacheRoot: string;
  readonly temporaryRoot: string;
  private readonly memory = new Map<string, MemoryEntry>();
  private readonly memoryEntries: number;
  private readonly memoryBytesLimit: number;
  private readonly maximumTextBytes: number;
  private readonly maximumMetadataBytes: number;
  private readonly readOnly: boolean;
  private memoryBytes = 0;

  constructor(projectRoot: string, options: CodeCacheStoreOptions = {}) {
    const root = resolve(projectRoot);
    this.cacheRoot = join(root, "code-cache", "v1", "sha256");
    this.temporaryRoot = join(root, "tmp", "code-cache");
    this.memoryEntries = positive(options.memoryEntries ?? 16, "memoryEntries", 4096);
    this.memoryBytesLimit = positive(options.memoryBytes ?? 32 * 1024 * 1024, "memoryBytes", 1024 ** 3);
    this.maximumTextBytes = positive(options.maximumTextBytes ?? 128 * 1024 * 1024,
      "maximumTextBytes", 1024 ** 3);
    this.maximumMetadataBytes = positive(options.maximumMetadataBytes ?? 256 * 1024 * 1024,
      "maximumMetadataBytes", 1024 ** 3);
    this.readOnly = options.readOnly ?? false;
  }

  async initialize(): Promise<void> {
    if (this.readOnly) return;
    await mkdir(this.cacheRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.temporaryRoot, { recursive: true, mode: 0o700 });
  }

  async get(cacheKey: string): Promise<CodeCacheLookup | null> {
    const digest = parseCacheKey(cacheKey);
    const cached = this.memory.get(cacheKey);
    if (cached !== undefined) {
      this.memory.delete(cacheKey); this.memory.set(cacheKey, cached);
      return { tier: "memory", value: cached.value };
    }
    const directory = this.entryPathFromDigest(digest);
    let manifestBytes: Buffer;
    try { manifestBytes = await readFile(join(directory, "manifest.json")); }
    catch (error) {
      if (isNodeError(error, "ENOENT")) return null;
      throw new StorageError("CODE_CACHE_READ_FAILED", `Cannot read code cache entry: ${cacheKey}`, { cause: error });
    }
    const manifest = validateManifest(parseJson(manifestBytes, "code cache manifest"), cacheKey);
    if (manifest.metadata.uncompressedBytes > this.maximumMetadataBytes) {
      throw new StorageError("CODE_CACHE_ENTRY_TOO_LARGE", `Cache metadata is too large: ${cacheKey}`);
    }
    const [textBytes, metadataCompressed] = await Promise.all([
      readVerifiedFile(directory, manifest.text, this.maximumTextBytes),
      readVerifiedFile(directory, manifest.metadata, this.maximumMetadataBytes),
    ]);
    let metadataBytes: Buffer;
    try { metadataBytes = await decompress(metadataCompressed, { maxOutputLength: this.maximumMetadataBytes }) as Buffer; }
    catch (error) { throw new StorageError("CODE_CACHE_METADATA_INVALID", `Cannot decompress ${cacheKey}`, { cause: error }); }
    if (metadataBytes.byteLength !== manifest.metadata.uncompressedBytes ||
        metadataBytes.byteLength > this.maximumMetadataBytes) {
      throw new StorageError("CODE_CACHE_METADATA_INVALID", `Metadata size differs for ${cacheKey}`);
    }
    const text = textBytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(textBytes)) {
      throw new StorageError("CODE_CACHE_FILE_INVALID", `Cached source is not valid UTF-8: ${cacheKey}`);
    }
    const value: CodeCacheValueV1 = { schemaVersion: 1, kind: "final-source-cache-value", cacheKey,
      sourceUnitKey: manifest.sourceUnitKey, sourceId: manifest.sourceId,
      text, metadata: parseJson(metadataBytes, "code cache metadata") };
    this.remember(value, textBytes.byteLength + metadataBytes.byteLength);
    return { tier: "disk", value };
  }

  /** Reads only the final UTF-8 source, avoiding metadata decompression during cached full-text search. */
  async getText(cacheKey: string): Promise<CodeCacheTextLookup | null> {
    const digest = parseCacheKey(cacheKey);
    const cached = this.memory.get(cacheKey);
    if (cached !== undefined) {
      this.memory.delete(cacheKey); this.memory.set(cacheKey, cached);
      return { tier: "memory", cacheKey, sourceUnitKey: cached.value.sourceUnitKey,
        sourceId: cached.value.sourceId, text: cached.value.text };
    }
    const directory = this.entryPathFromDigest(digest);
    let manifestBytes: Buffer;
    try { manifestBytes = await readFile(join(directory, "manifest.json")); }
    catch (error) {
      if (isNodeError(error, "ENOENT")) return null;
      throw new StorageError("CODE_CACHE_READ_FAILED", `Cannot read code cache entry: ${cacheKey}`, { cause: error });
    }
    const manifest = validateManifest(parseJson(manifestBytes, "code cache manifest"), cacheKey);
    const textBytes = await readVerifiedFile(directory, manifest.text, this.maximumTextBytes);
    const text = textBytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(textBytes)) {
      throw new StorageError("CODE_CACHE_FILE_INVALID", `Cached source is not valid UTF-8: ${cacheKey}`);
    }
    return { tier: "disk", cacheKey, sourceUnitKey: manifest.sourceUnitKey,
      sourceId: manifest.sourceId, text };
  }

  async put(value: CodeCacheValueV1): Promise<void> {
    if (this.readOnly) throw new StorageError("PROJECT_READ_ONLY", "Code cache is read-only");
    validateValue(value);
    const digest = parseCacheKey(value.cacheKey);
    const textBytes = Buffer.from(value.text, "utf8");
    const metadataBytes = Buffer.from(JSON.stringify(value.metadata), "utf8");
    if (textBytes.byteLength > this.maximumTextBytes || metadataBytes.byteLength > this.maximumMetadataBytes) {
      throw new StorageError("CODE_CACHE_ENTRY_TOO_LARGE", `Code cache entry exceeds its configured limit: ${value.cacheKey}`);
    }
    const metadataCompressed = await compress(metadataBytes, { params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: metadataBytes.byteLength,
    } }) as Buffer;
    await this.initialize();
    const temporary = join(this.temporaryRoot, `${randomUUID()}.partial`);
    const destination = this.entryPathFromDigest(digest);
    await mkdir(temporary, { mode: 0o700 });
    let published = false;
    try {
      const textFile = fileRecord("source.js", textBytes);
      const metadataFile = { ...fileRecord("metadata.json.br", metadataCompressed),
        encoding: "br-json-v1" as const, uncompressedBytes: metadataBytes.byteLength };
      const manifest: CacheManifestV1 = { schemaVersion: 1, kind: "final-source-cache-entry",
        cacheKey: value.cacheKey, sourceUnitKey: value.sourceUnitKey, sourceId: value.sourceId,
        createdAt: new Date().toISOString(), text: textFile, metadata: metadataFile };
      await Promise.all([writeDurable(join(temporary, textFile.name), textBytes),
        writeDurable(join(temporary, metadataFile.name), metadataCompressed)]);
      await writeDurable(join(temporary, "manifest.json"), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
      await syncDirectory(temporary);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      try { await rename(temporary, destination); published = true; await syncDirectory(dirname(destination)); }
      catch (error) {
        const isConflict = isNodeError(error, "EEXIST") || isNodeError(error, "ENOTEMPTY") ||
          (process.platform === "win32" && (isNodeError(error, "EPERM") || isNodeError(error, "EACCES")));
        if (!isConflict) throw error;
        const existing = await this.get(value.cacheKey);
        if (existing === null || existing.value.sourceId !== value.sourceId || existing.value.text !== value.text ||
            JSON.stringify(existing.value.metadata) !== JSON.stringify(value.metadata)) {
          throw new StorageError("CODE_CACHE_KEY_CONFLICT", `Cache key has different immutable content: ${value.cacheKey}`);
        }
      }
      this.remember(value, textBytes.byteLength + metadataBytes.byteLength);
    } finally {
      if (!published) await rm(temporary, { recursive: true, force: true });
    }
  }

  clearMemory(): void { this.memory.clear(); this.memoryBytes = 0; }

  private entryPathFromDigest(digest: string): string {
    return join(this.cacheRoot, digest.slice(0, 2), digest);
  }

  private remember(value: CodeCacheValueV1, byteSize: number): void {
    const previous = this.memory.get(value.cacheKey);
    if (previous !== undefined) { this.memoryBytes -= previous.byteSize; this.memory.delete(value.cacheKey); }
    if (byteSize > this.memoryBytesLimit) return;
    this.memory.set(value.cacheKey, { value, byteSize }); this.memoryBytes += byteSize;
    while (this.memory.size > this.memoryEntries || this.memoryBytes > this.memoryBytesLimit) {
      const oldest = this.memory.entries().next().value as [string, MemoryEntry] | undefined;
      if (oldest === undefined) break;
      this.memory.delete(oldest[0]); this.memoryBytes -= oldest[1].byteSize;
    }
  }
}

function validateValue(value: CodeCacheValueV1): void {
  parseCacheKey(value.cacheKey);
  if (value.schemaVersion !== 1 || value.kind !== "final-source-cache-value" ||
      !SOURCE_UNIT_KEY.test(value.sourceUnitKey) || !SHA256.test(value.sourceId) || typeof value.text !== "string") {
    throw new StorageError("CODE_CACHE_VALUE_INVALID", "Invalid final source cache value");
  }
}

function validateManifest(value: unknown, expectedKey: string): CacheManifestV1 {
  const record = object(value, "code cache manifest");
  if (record.schemaVersion !== 1 || record.kind !== "final-source-cache-entry" || record.cacheKey !== expectedKey ||
      typeof record.sourceUnitKey !== "string" || !SOURCE_UNIT_KEY.test(record.sourceUnitKey) ||
      typeof record.sourceId !== "string" || !SHA256.test(record.sourceId) || typeof record.createdAt !== "string") {
    throw new StorageError("CODE_CACHE_MANIFEST_INVALID", `Invalid code cache manifest: ${expectedKey}`);
  }
  const text = validateFile(record.text, "source.js");
  const metadataRecord = object(record.metadata, "code cache metadata file");
  const metadata = { ...validateFile(metadataRecord, "metadata.json.br"), encoding: metadataRecord.encoding,
    uncompressedBytes: metadataRecord.uncompressedBytes };
  if (metadata.encoding !== "br-json-v1" || !Number.isSafeInteger(metadata.uncompressedBytes) ||
      Number(metadata.uncompressedBytes) < 0) throw new StorageError("CODE_CACHE_MANIFEST_INVALID", "Invalid metadata codec");
  return { schemaVersion: 1, kind: "final-source-cache-entry", cacheKey: expectedKey,
    sourceUnitKey: record.sourceUnitKey, sourceId: record.sourceId, createdAt: record.createdAt,
    text, metadata: metadata as CacheManifestV1["metadata"] };
}

function validateFile(value: unknown, name: string): CacheFile {
  const record = object(value, `cache file ${name}`);
  if (record.name !== name || typeof record.sha256 !== "string" || !SHA256.test(record.sha256) ||
      !Number.isSafeInteger(record.byteSize) || Number(record.byteSize) < 0) {
    throw new StorageError("CODE_CACHE_MANIFEST_INVALID", `Invalid cache file record: ${name}`);
  }
  return { name, sha256: record.sha256, byteSize: Number(record.byteSize) };
}

async function readVerifiedFile(directory: string, file: CacheFile, maximum: number): Promise<Buffer> {
  if (file.byteSize > maximum) throw new StorageError("CODE_CACHE_ENTRY_TOO_LARGE", `Cache file is too large: ${file.name}`);
  const path = join(directory, file.name); const details = await stat(path);
  if (!details.isFile() || details.size !== file.byteSize) throw new StorageError("CODE_CACHE_FILE_INVALID", `Cache size differs: ${path}`);
  const bytes = await readFile(path);
  if (digest(bytes) !== file.sha256) throw new StorageError("CODE_CACHE_FILE_INVALID", `Cache hash differs: ${path}`);
  return bytes;
}

async function writeDurable(path: string, bytes: Uint8Array): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
}

function fileRecord(name: string, bytes: Uint8Array): CacheFile {
  return { name, sha256: digest(bytes), byteSize: bytes.byteLength };
}
function digest(bytes: Uint8Array): string { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
function parseCacheKey(value: string): string {
  const match = CACHE_KEY.exec(value);
  if (match?.[1] === undefined) throw new StorageError("CODE_CACHE_KEY_INVALID", `Invalid code cache key: ${value}`);
  return match[1];
}
function parseJson(bytes: Uint8Array, label: string): unknown {
  try { return JSON.parse(Buffer.from(bytes).toString("utf8")); }
  catch (error) { throw new StorageError("CODE_CACHE_JSON_INVALID", `Invalid ${label}`, { cause: error }); }
}
function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new StorageError("CODE_CACHE_MANIFEST_INVALID", `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}
function positive(value: number, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${name} must be between 1 and ${maximum}`);
  return value;
}
function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
