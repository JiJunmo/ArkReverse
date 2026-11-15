import { execFile } from "node:child_process";
import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";
import { createEntityKey } from "./entity-key.js";
import { readAbcHeader, requireAbcProfile } from "./abc-header.js";
import type { RawAbcMethod } from "./raw-model.js";
import { canonicalJson } from "./raw-snapshot.js";
import { sha256File } from "./file-digest.js";
import { indexBytecodeSemantics, loadBytecodeSemanticsCatalog,
  loadBytecodeSemanticsCatalogForVersion } from "./semantics.js";
import {
  nativeExecutableName,
  nativeSubprocessEnv,
  resolveNativeExecutablePath,
  resolveNativeInvocation,
  resolveRuntimeRoot,
} from "./runtime-root.js";

const execFileAsync = promisify(execFile);
const zstdDecompressAsync = promisify(zstdDecompress);
const workspace = resolveRuntimeRoot(import.meta.url);
const defaultRawWorker = resolve(workspace, nativeExecutableName("build/dev/native/arkr-raw-inspect"));
const toolchainManifestPath = resolve(workspace, "toolchains/manifest.lock.xml");

export interface RawShardWorkerOptions {
  readonly workerPath?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Reuse a native shard set left behind after the supervising worker stopped. */
  readonly reuseExisting?: boolean;
}

export interface RawFunctionShardDescriptor {
  readonly entityId: string;
  readonly entityKey: string;
  readonly classEntityId: string;
  readonly name: string;
  readonly path: string;
  /** Byte offset inside a packed NDJSON shard. Absent for legacy one-file-per-function snapshots. */
  readonly offset?: string;
  readonly byteSize: string;
  readonly sha256: string;
  readonly hasBody: boolean;
  readonly decodeStatus: "complete" | "partial" | "absent";
  readonly instructionCount: number;
  readonly decodedCodeBytes: string;
  readonly totalCodeBytes: string;
  readonly debugStatus: "present" | "absent" | "partial" | "failed";
}

export interface FunctionShardStorageDescriptor {
  readonly path: string;
  readonly offset?: string;
  /** Uncompressed canonical payload size. */
  readonly byteSize: string;
  readonly compression?: "zstd";
  /** Stored record size when compression is used. */
  readonly storedByteSize?: string;
  /** Digest of the stored bytes, before decompression. */
  readonly storedSha256?: string;
}

export interface RawShardSetManifestV1 {
  readonly schemaVersion: 1;
  readonly kind: "raw-snapshot-shard-set";
  readonly canonicalization: "canonical-json-v1";
  readonly snapshotId: string;
  readonly artifact: { readonly artifactId: string; readonly size: string; readonly abcVersion: readonly number[] };
  readonly producer: { readonly profileId: string; readonly parserBuildId: string;
    readonly manifestHash: string; readonly isaHash: string };
  readonly status: { readonly execution: "completed"; readonly result: "complete" | "partial" };
  readonly storage: { readonly root: "."; readonly nativeManifest: string;
    readonly strings: FileShardDescriptor; readonly literalArrays: FileShardDescriptor };
  readonly classes: readonly { readonly entityId: string; readonly name: string; readonly module: boolean;
    readonly declaredFieldCount: number; readonly enumeratedFieldCount: number;
    readonly declaredMethodCount: number; readonly methodEntityIds: readonly string[] }[];
  readonly functions: readonly RawFunctionShardDescriptor[];
  readonly diagnostics: readonly { readonly code: string; readonly message: string; readonly fileOffset?: string }[];
  readonly coverage: { readonly declaredClasses: number; readonly enumeratedClasses: number;
    readonly declaredFields: number; readonly enumeratedFields: number; readonly declaredFunctions: number;
    readonly enumeratedFunctions: number; readonly functionsWithBody: number;
    readonly functionsDecodedComplete: number; readonly functionsDecodedPartial: number;
    readonly instructions: number; readonly decodedCodeBytes: string; readonly totalCodeBytes: string;
    readonly referencedStrings: number; readonly decodedStrings: number;
    readonly referencedLiteralArrays: number; readonly decodedLiteralArrays: number;
    readonly enumerationComplete: boolean };
}

interface FileShardDescriptor { readonly path: string; readonly byteSize: string; readonly sha256: string;
  readonly entries: number }

export async function analyzeRawAbcShardSet(inputPath: string, outputDirectory: string,
                                            options: RawShardWorkerOptions = {}): Promise<RawShardSetManifestV1> {
  const input = await realpath(resolve(inputPath));
  const output = resolve(outputDirectory);
  if (!options.reuseExisting) await prepareEmptyDirectory(output);
  const [header, artifactId, inputMetadata] = await Promise.all([
    readAbcHeader(input),
    sha256File(input),
    stat(input),
  ]);
  if (!inputMetadata.isFile()) throw new Error(`ABC input is not a regular file: ${input}`);
  const catalog = await loadBytecodeSemanticsCatalogForVersion(header.versionText);
  if (catalog === undefined) {
    const active = await loadBytecodeSemanticsCatalog(); requireAbcProfile(header, active.profileId, active.isaVersion);
    throw new Error(`No semantics catalog is registered for ABC ${header.versionText}`);
  }
  const worker = resolveNativeExecutablePath(options.workerPath ?? process.env.ARKREVERSE_RAW_INSPECTOR ?? defaultRawWorker);
  const invocation = resolveNativeInvocation(worker, ["--sharded", input, output]);
  const stdout = options.reuseExisting
    ? JSON.stringify({ schemaVersion: 1, kind: "raw-shard-set-result", functionShards: 0 })
    : (await execFileAsync(invocation.file, invocation.args, {
      encoding: "utf8", timeout: options.timeoutMs ?? 30 * 60_000, maxBuffer: 1024 * 1024,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      env: nativeSubprocessEnv(),
    })).stdout;
  const result = parseRecord(stdout, "raw shard worker result");
  if (result.kind !== "raw-shard-set-result" || result.schemaVersion !== 1) {
    throw new Error("Raw shard worker response does not match raw-shard-set-result version 1");
  }
  const nativePath = resolveContained(output, "native-manifest.json");
  const nativeBytes = await readRegularFile(nativePath);
  const native = parseRecord(nativeBytes.toString("utf8"), "native raw shard manifest");
  if (native.kind !== "raw-shard-set-native" || native.schemaVersion !== 1 || !Array.isArray(native.classes) ||
      !Array.isArray(native.functionShards) || !Array.isArray(native.diagnostics)) {
    throw new Error("Native raw shard manifest is invalid");
  }
  const nativeHeader = record(native.header, "native header");
  if (!Array.isArray(nativeHeader.version) || nativeHeader.version.join(".") !== header.versionText) {
    throw new Error("Native raw shard version differs from the input header");
  }
  const formatNamespace = `panda-abc:dynamic:${header.versionText}`;
  const semantics = indexBytecodeSemantics(catalog);
  const descriptors: RawFunctionShardDescriptor[] = [];
  const nativeUsesLegacyFiles = native.functionShards.some((item) =>
    record(item, "native function shard descriptor").offset === undefined);
  if (nativeUsesLegacyFiles) await removeIncompleteFunctionPacks(output);
  const shardReader = new RawFunctionShardReader(output);
  const packWriter = nativeUsesLegacyFiles ? new PackedFunctionShardWriter(output) : null;
  try {
    for (let start = 0; start < native.functionShards.length; start += 64) {
      const values = await Promise.all(native.functionShards.slice(start, start + 64).map(async (item) => {
        const source = record(item, "native function shard descriptor");
        const entityId = decimal(source.entityId, "function entityId");
        const classEntityId = decimal(source.classEntityId, "function classEntityId");
        const offset = optionalDecimal(source.offset, "function offset");
        const nativePath = offset === undefined ? functionShardPath(entityId) : packedFunctionShardPath(entityId);
        if (source.path !== nativePath) throw new Error(`Function ${entityId} has a non-canonical shard path`);
        const declaredByteSize = decimal(source.byteSize, "function byteSize");
        const bytes = await shardReader.read({ path: nativePath, byteSize: declaredByteSize,
          ...(offset === undefined ? {} : { offset }) });
        const method = parseRecord(bytes.toString("utf8"), `function shard ${entityId}`) as unknown as RawAbcMethod;
        if (method.entityId !== entityId || method.classEntityId !== classEntityId) {
          throw new Error(`Function shard ${entityId} identity differs from its descriptor`);
        }
        const summary = validateMethod(method, semantics);
        return { entityId, classEntityId, method, bytes, offset, nativePath, summary };
      }));
      for (const value of values) {
        const storage = value.offset === undefined
          ? await packWriter!.write(value.entityId, value.bytes)
          : { path: value.nativePath, offset: value.offset, byteSize: value.bytes.length.toString() };
        descriptors.push({ entityId: value.entityId, classEntityId: value.classEntityId, name: value.method.name,
          path: storage.path, offset: storage.offset, byteSize: storage.byteSize, sha256: hashBytes(value.bytes),
          entityKey: createEntityKey({ artifactId, formatNamespace,
            entityKind: "function", rawEntityId: value.entityId }), ...value.summary });
      }
    }
  } finally {
    await Promise.all([shardReader.close(), packWriter?.close()]);
  }
  descriptors.sort((a, b) => compareDecimal(a.entityId, b.entityId));
  const strings = await inspectArrayShard(output, decimalPath(native.stringsPath, "stringsPath"));
  const literals = await inspectArrayShard(output, decimalPath(native.literalArraysPath, "literalArraysPath"));
  const classes = native.classes.map((item) => {
    const value = record(item, "class descriptor");
    const fields = array(value.fields, "class fields");
    const methodEntityIds = array(value.methodEntityIds, "class methods").map((id) => decimal(id, "method entityId"));
    return { entityId: decimal(value.entityId, "class entityId"), name: text(value.name, "class name"),
      module: Boolean(value.module), declaredFieldCount: integer(value.declaredFieldCount, "declared fields"),
      enumeratedFieldCount: fields.length, declaredMethodCount: integer(value.declaredMethodCount, "declared methods"),
      methodEntityIds };
  }).sort((a, b) => compareDecimal(a.entityId, b.entityId));
  const declaredFields = classes.reduce((count, item) => count + item.declaredFieldCount, 0);
  const enumeratedFields = classes.reduce((count, item) => count + item.enumeratedFieldCount, 0);
  const declaredFunctions = classes.reduce((count, item) => count + item.declaredMethodCount, 0);
  const functionsWithBody = descriptors.filter((item) => item.hasBody).length;
  const completeFunctions = descriptors.filter((item) => item.decodeStatus === "complete").length;
  const partialFunctions = descriptors.filter((item) => item.decodeStatus === "partial").length;
  const instructions = descriptors.reduce((count, item) => count + item.instructionCount, 0);
  const decodedCodeBytes = descriptors.reduce((count, item) => count + BigInt(item.decodedCodeBytes), 0n).toString();
  const totalCodeBytes = descriptors.reduce((count, item) => count + BigInt(item.totalCodeBytes), 0n).toString();
  const declaredClasses = integer(nativeHeader.classIndex && record(nativeHeader.classIndex, "class index").count,
    "declared classes");
  const enumerationComplete = declaredClasses === classes.length && declaredFields === enumeratedFields &&
    declaredFunctions === descriptors.length && partialFunctions === 0 && decodedCodeBytes === totalCodeBytes &&
    descriptors.every((item) => item.debugStatus === "present" || item.debugStatus === "absent");
  const diagnostics = native.diagnostics.map((item) => {
    const value = record(item, "raw diagnostic");
    return { code: text(value.code, "diagnostic code"), message: text(value.message, "diagnostic message"),
      ...(typeof value.fileOffset === "string" ? { fileOffset: value.fileOffset } : {}) };
  });
  const coverage = { declaredClasses, enumeratedClasses: classes.length, declaredFields, enumeratedFields,
    declaredFunctions, enumeratedFunctions: descriptors.length, functionsWithBody,
    functionsDecodedComplete: completeFunctions, functionsDecodedPartial: partialFunctions, instructions,
    decodedCodeBytes, totalCodeBytes, referencedStrings: strings.entries, decodedStrings: strings.entries,
    referencedLiteralArrays: literals.entries, decodedLiteralArrays: literals.entries, enumerationComplete };
  const [parserBuildId, manifestHash] = await Promise.all([
    sha256File(worker),
    sha256File(toolchainManifestPath),
  ]);
  const unsigned = { schemaVersion: 1 as const, kind: "raw-snapshot-shard-set" as const,
    canonicalization: "canonical-json-v1" as const,
    artifact: { artifactId, size: inputMetadata.size.toString(), abcVersion: [...header.version] },
    producer: { profileId: catalog.profileId, parserBuildId,
      manifestHash, isaHash: hashCanonical(catalog) },
    status: { execution: "completed" as const,
      result: enumerationComplete && diagnostics.length === 0 ? "complete" as const : "partial" as const },
    storage: { root: "." as const, nativeManifest: "native-manifest.json", strings, literalArrays: literals },
    classes, functions: descriptors, diagnostics, coverage };
  const manifest: RawShardSetManifestV1 = { ...unsigned, snapshotId: hashCanonical(unsigned) };
  await writeFile(resolve(output, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  if (nativeUsesLegacyFiles) await removeLegacyFunctionDirectories(output);
  return manifest;
}

function validateMethod(method: RawAbcMethod, semantics: ReturnType<typeof indexBytecodeSemantics>) {
  if (typeof method.name !== "string" || !["present", "absent", "partial", "failed"].includes(method.debug?.status)) {
    throw new Error(`Function shard ${method.entityId} metadata is invalid`);
  }
  if (method.code === null) return { hasBody: false, decodeStatus: "absent" as const, instructionCount: 0,
    decodedCodeBytes: "0", totalCodeBytes: "0", debugStatus: method.debug.status };
  const instructions = method.code.decode?.instructions;
  if (!Array.isArray(instructions) || !["complete", "partial"].includes(method.code.decode.status)) {
    throw new Error(`Function shard ${method.entityId} code decode is invalid`);
  }
  let nextPc = 0n;
  for (const instruction of instructions) {
    if (BigInt(instruction.pc) !== nextPc || !Number.isInteger(instruction.size) || instruction.size <= 0) {
      throw new Error(`Function ${method.entityId} has a non-contiguous instruction stream`);
    }
    const entry = semantics.get(instruction.opcode.value);
    if (entry === undefined || entry.opcodeName !== instruction.opcode.name ||
        entry.format.displayName !== instruction.format || entry.format.byteSize !== instruction.size ||
        entry.mayThrow !== instruction.canThrow || (entry.controlFlow !== "fallthrough") !== instruction.terminator) {
      throw new Error(`Function ${method.entityId} opcode ${instruction.opcode.name} differs from locked semantics`);
    }
    nextPc += BigInt(instruction.size);
  }
  if (nextPc.toString() !== method.code.decode.decodedByteLength ||
      Buffer.from(method.code.bytesBase64, "base64").length.toString() !== method.code.byteLength) {
    throw new Error(`Function ${method.entityId} code byte accounting is inconsistent`);
  }
  return { hasBody: true, decodeStatus: method.code.decode.status, instructionCount: instructions.length,
    decodedCodeBytes: method.code.decode.decodedByteLength, totalCodeBytes: method.code.byteLength,
    debugStatus: method.debug.status };
}

async function inspectArrayShard(root: string, path: string): Promise<FileShardDescriptor> {
  const canonical = path === "strings.json" || path === "literal-arrays.json" ? path : (() => {
    throw new Error(`Unexpected shared shard path ${path}`);
  })();
  const bytes = await readRegularFile(resolveContained(root, canonical));
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(value)) throw new Error(`${canonical} is not a JSON array`);
  return { path: canonical, byteSize: bytes.length.toString(), sha256: hashBytes(bytes), entries: value.length };
}

async function prepareEmptyDirectory(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new Error(`Shard output is not a directory: ${path}`);
    if ((await readdir(path)).length > 0) throw new Error(`Shard output directory is not empty: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
}
async function removeIncompleteFunctionPacks(root: string): Promise<void> {
  const directory = resolveContained(root, "functions");
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  await Promise.all(entries.filter((entry) => entry.isFile() && /^\d{3}\.ndjson$/.test(entry.name))
    .map((entry) => rm(resolveContained(root, `functions/${entry.name}`), { force: true })));
}
async function removeLegacyFunctionDirectories(root: string): Promise<void> {
  const directory = resolveContained(root, "functions");
  const entries = await readdir(directory, { withFileTypes: true });
  await Promise.all(entries.filter((entry) => entry.isDirectory() && /^\d{3}$/.test(entry.name))
    .map((entry) => rm(resolveContained(root, `functions/${entry.name}`), { recursive: true, force: true })));
}
async function readRegularFile(path: string): Promise<Buffer> {
  const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular shard: ${path}`);
  return readFile(path);
}

export class RawFunctionShardReader {
  private readonly handles = new Map<string, Promise<FileHandle>>();
  private readonly root: string;

  constructor(root: string) { this.root = resolve(root); }

  async read(descriptor: FunctionShardStorageDescriptor): Promise<Buffer> {
    const path = resolveContained(this.root, descriptor.path);
    let bytes: Buffer;
    if (descriptor.offset === undefined) {
      bytes = await readRegularFile(path);
      if (descriptor.storedByteSize !== undefined && bytes.length.toString() !== descriptor.storedByteSize) {
        throw new Error(`Function shard stored size differs from its descriptor: ${descriptor.path}`);
      }
    } else {
      const storedSize = descriptor.storedByteSize ?? descriptor.byteSize;
      const length = safeDecimalInteger(storedSize, "stored function byteSize", bufferConstants.MAX_LENGTH);
      const position = safeDecimalInteger(descriptor.offset, "function offset", Number.MAX_SAFE_INTEGER);
      const handle = await this.handle(path);
      bytes = Buffer.allocUnsafe(length);
      let completed = 0;
      while (completed < length) {
        const result = await handle.read(bytes, completed, length - completed, position + completed);
        if (result.bytesRead === 0) throw new Error(`Packed function shard ended early: ${descriptor.path}`);
        completed += result.bytesRead;
      }
    }
    if (descriptor.storedSha256 !== undefined && hashBytes(bytes) !== descriptor.storedSha256) {
      throw new Error(`Function shard stored digest differs from its descriptor: ${descriptor.path}`);
    }
    const result = descriptor.compression === "zstd" ? await zstdDecompressAsync(bytes) : bytes;
    if (result.length.toString() !== descriptor.byteSize) {
      throw new Error(`Function shard decompressed size differs from its descriptor: ${descriptor.path}`);
    }
    return result;
  }

  async close(): Promise<void> {
    const handles = [...this.handles.values()];
    this.handles.clear();
    await Promise.all(handles.map(async (handle) => (await handle).close()));
  }

  private handle(path: string): Promise<FileHandle> {
    const existing = this.handles.get(path);
    if (existing !== undefined) return existing;
    const created = (async () => {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular function pack: ${path}`);
      return open(path, "r");
    })();
    this.handles.set(path, created);
    return created;
  }
}

/** Deterministic append-only storage shared by Raw, CFG, and later function-oriented layers. */
export class PackedFunctionShardWriter {
  private readonly packs = new Map<string, { readonly handle: Promise<FileHandle>; offset: number }>();
  private readonly root: string;
  private readonly extension: "ndjson" | "pack";
  private readonly resumeOffsets: ReadonlyMap<string, number>;

  constructor(root: string, options: { readonly extension?: "ndjson" | "pack";
    readonly resumeOffsets?: ReadonlyMap<string, number> } = {}) {
    this.root = resolve(root);
    this.extension = options.extension ?? "ndjson";
    this.resumeOffsets = options.resumeOffsets ?? new Map();
    for (const [path, offset] of this.resumeOffsets) this.packs.set(path, this.createPack(path, offset));
  }

  async write(entityId: string, bytes: Buffer): Promise<{ readonly path: string; readonly offset: string;
    readonly byteSize: string }> {
    const path = packedFunctionShardPath(entityId, this.extension);
    let pack = this.packs.get(path);
    if (pack === undefined) {
      pack = this.createPack(path, 0); this.packs.set(path, pack);
    }
    const offset = pack.offset;
    pack.offset += bytes.length;
    const handle = await pack.handle;
    let completed = 0;
    while (completed < bytes.length) {
      const result = await handle.write(bytes, completed, bytes.length - completed, offset + completed);
      if (result.bytesWritten === 0) throw new Error(`Unable to append packed function shard: ${path}`);
      completed += result.bytesWritten;
    }
    return { path, offset: offset.toString(), byteSize: bytes.length.toString() };
  }

  async close(): Promise<void> {
    const packs = [...this.packs.values()]; this.packs.clear();
    await Promise.all(packs.map(async (pack) => { const handle = await pack.handle;
      await handle.truncate(pack.offset); await handle.close(); }));
  }

  private createPack(path: string, offset: number): { readonly handle: Promise<FileHandle>; offset: number } {
    const absolute = resolveContained(this.root, path);
    const handle = (async () => {
      await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
      const value = await open(absolute, offset === 0 ? "w+" : "r+", 0o600);
      if (offset > 0) await value.truncate(offset);
      return value;
    })();
    return { handle, offset };
  }
}
function resolveContained(root: string, path: string): string {
  const result = resolve(root, path); const rel = relative(root, result);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Shard path escapes output root: ${path}`);
  return result;
}
function parseRecord(textValue: string, context: string): Record<string, unknown> {
  let value: unknown; try { value = JSON.parse(textValue); } catch { throw new Error(`${context} is not valid JSON`); }
  return record(value, context);
}
function record(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${context} is not an object`);
  return value as Record<string, unknown>;
}
function array(value: unknown, context: string): unknown[] { if (!Array.isArray(value)) throw new Error(`${context} is not an array`); return value; }
function text(value: unknown, context: string): string { if (typeof value !== "string") throw new Error(`${context} is not text`); return value; }
function decimalPath(value: unknown, context: string): string { return text(value, context); }
function decimal(value: unknown, context: string): string {
  const result = text(value, context); if (!/^(0|[1-9][0-9]*)$/.test(result)) throw new Error(`${context} is not decimal`); return result;
}
function optionalDecimal(value: unknown, context: string): string | undefined {
  return value === undefined ? undefined : decimal(value, context);
}
function safeDecimalInteger(value: string, context: string, maximum: number): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`${context} is not decimal`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > maximum) {
    throw new Error(`${context} is outside the supported range`);
  }
  return result;
}
function integer(value: unknown, context: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${context} is not a non-negative integer`);
  return value as number;
}
function compareDecimal(a: string, b: string): number { const left = BigInt(a); const right = BigInt(b); return left < right ? -1 : left > right ? 1 : 0; }
function functionShardPath(entityId: string): string {
  return `functions/${(BigInt(entityId) / 1_000_000n).toString().padStart(3, "0")}/${entityId}.json`;
}
function packedFunctionShardPath(entityId: string, extension: "ndjson" | "pack" = "ndjson"): string {
  return `functions/${(BigInt(entityId) / 1_000_000n).toString().padStart(3, "0")}.${extension}`;
}
function hashBytes(value: Uint8Array): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
function hashCanonical(value: unknown): string { return hashBytes(Buffer.from(canonicalJson(value))); }
