import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { buildBytecodeCfg, validateBytecodeCfg } from "./bytecode-cfg.js";
import type { BytecodeCfgFunctionV1 } from "./bytecode-cfg-model.js";
import { createEntityKey } from "./entity-key.js";
import { createRawMethodEnricher } from "./raw.js";
import type { RawAbcMethod } from "./raw-model.js";
import { canonicalJson, toRawSnapshotFunction } from "./raw-snapshot.js";
import { PackedFunctionShardWriter, RawFunctionShardReader, type RawShardSetManifestV1 } from "./raw-shards.js";
import { loadBytecodeSemanticsCatalogForVersion } from "./semantics.js";

export interface BytecodeCfgShardOptions {
  readonly concurrency?: number;
  readonly onProgress?: (progress: { readonly completed: number; readonly total: number }) => void;
}

export interface BytecodeCfgFunctionShardDescriptor {
  readonly functionEntityId: string;
  readonly functionEntityKey: string;
  readonly rawFunctionPath: string;
  readonly path: string;
  readonly offset?: string;
  readonly byteSize: string;
  readonly sha256: string;
  readonly status: BytecodeCfgFunctionV1["status"];
  readonly blocks: number;
  readonly reachableBlocks: number;
  readonly unreachableBlocks: number;
  readonly normalEdges: number;
  readonly exceptionEdges: number;
  readonly decodedInstructions: number;
  readonly assignedInstructions: number;
  readonly diagnostics: number;
}

export interface BytecodeCfgShardSetManifestV1 {
  readonly schemaVersion: 1;
  readonly kind: "bytecode-cfg-shard-set";
  readonly canonicalization: "canonical-json-v1";
  readonly snapshotId: string;
  readonly artifact: RawShardSetManifestV1["artifact"];
  readonly rawSnapshotId: string;
  readonly producer: {
    readonly profileId: string;
    readonly builder: "raw-bytecode-cfg-v1";
  };
  readonly status: { readonly execution: "completed"; readonly result: "complete" | "partial" | "failed" };
  readonly storage: { readonly root: "."; readonly functions: "functions" };
  readonly functions: readonly BytecodeCfgFunctionShardDescriptor[];
  readonly coverage: {
    readonly enumeratedFunctions: number;
    readonly functionsWithBody: number;
    readonly completeFunctions: number;
    readonly partialFunctions: number;
    readonly absentFunctions: number;
    readonly failedFunctions: number;
    readonly decodedInstructions: number;
    readonly assignedInstructions: number;
    readonly decodedCodeBytes: string;
    readonly totalCodeBytes: string;
    readonly blocks: number;
    readonly reachableBlocks: number;
    readonly unreachableBlocks: number;
    readonly normalEdges: number;
    readonly exceptionEdges: number;
    readonly functionsWithDiagnostics: number;
    readonly structurallyValid: boolean;
  };
}

export async function analyzeBytecodeCfgShardSet(
  rawDirectory: string,
  outputDirectory: string,
  raw: RawShardSetManifestV1,
  options: BytecodeCfgShardOptions = {},
): Promise<BytecodeCfgShardSetManifestV1> {
  validateRawManifestEnvelope(raw);
  const rawRoot = await realpath(resolve(rawDirectory));
  const output = resolve(outputDirectory);
  if (output === rawRoot) throw new Error("CFG output directory must differ from the Raw shard directory");
  await prepareEmptyDirectory(output);
  await mkdir(resolve(output, "functions"), { recursive: true, mode: 0o700 });

  const version = raw.artifact.abcVersion.join(".");
  const catalog = await loadBytecodeSemanticsCatalogForVersion(version);
  if (catalog === undefined || catalog.profileId !== raw.producer.profileId) {
    throw new Error(`Raw shard profile ${raw.producer.profileId} does not match registered ABC ${version} semantics`);
  }
  const enrichMethod = createRawMethodEnricher(catalog, raw.artifact.artifactId);
  const formatNamespace = `panda-abc:dynamic:${version}`;
  const classById = new Map(raw.classes.map((klass) => [klass.entityId, klass]));
  const concurrency = options.concurrency ?? 8;
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0 || concurrency > 64) {
    throw new Error("CFG shard concurrency must be an integer from 1 to 64");
  }

  const functions: BytecodeCfgFunctionShardDescriptor[] = [];
  const rawReader = new RawFunctionShardReader(rawRoot);
  const cfgWriter = new PackedFunctionShardWriter(output);
  try {
    for (let start = 0; start < raw.functions.length; start += concurrency) {
      const descriptors = await Promise.all(raw.functions.slice(start, start + concurrency).map(async (source) => {
      const expectedRawPath = source.offset === undefined
        ? functionShardPath(source.entityId) : packedFunctionShardPath(source.entityId);
      if (source.path !== expectedRawPath) {
        throw new Error(`Raw function ${source.entityId} has a non-canonical shard path`);
      }
      const rawBytes = await rawReader.read(source);
      if (hashBytes(rawBytes) !== source.sha256 || rawBytes.length.toString() !== source.byteSize) {
        throw new Error(`Raw function shard ${source.entityId} differs from its manifest descriptor`);
      }
      const method = parseMethod(rawBytes, source.entityId);
      if (method.entityId !== source.entityId || method.classEntityId !== source.classEntityId) {
        throw new Error(`Raw function shard ${source.entityId} identity differs from its manifest descriptor`);
      }
      const klass = classById.get(source.classEntityId);
      if (klass === undefined) throw new Error(`Raw function ${source.entityId} has no parent class descriptor`);
      const parentEntityKey = createEntityKey({ artifactId: raw.artifact.artifactId, formatNamespace,
        entityKind: klass.module ? "module" : "class", rawEntityId: klass.entityId });

      let cfg: BytecodeCfgFunctionV1;
      try {
        const enriched = enrichMethod(method);
        if (enriched.entityKey !== source.entityKey) {
          throw new Error("derived function EntityKey differs from the Raw manifest");
        }
        cfg = buildBytecodeCfg(toRawSnapshotFunction(enriched, parentEntityKey));
      } catch (error) {
        cfg = failedCfg(method, source.entityKey, error instanceof Error ? error.message : String(error));
      }
      const validationErrors = validateBytecodeCfg(cfg);
      if (validationErrors.length > 0) {
        throw new Error(`CFG function ${source.entityId} failed structural validation: ${validationErrors.join("; ")}`);
      }
      const bytes = Buffer.from(`${canonicalJson(cfg)}\n`);
      return { source, cfg, bytes };
      }));
      for (const { source, cfg, bytes } of descriptors) {
        const storage = await cfgWriter.write(source.entityId, bytes);
        functions.push({ functionEntityId: source.entityId, functionEntityKey: source.entityKey,
        rawFunctionPath: source.path, path: storage.path, offset: storage.offset,
        byteSize: storage.byteSize, sha256: hashBytes(bytes),
        status: cfg.status, blocks: cfg.coverage.blocks, reachableBlocks: cfg.coverage.reachableBlocks,
        unreachableBlocks: cfg.coverage.unreachableBlocks, normalEdges: cfg.coverage.normalEdges,
        exceptionEdges: cfg.coverage.exceptionEdges, decodedInstructions: cfg.coverage.decodedInstructions,
        assignedInstructions: cfg.coverage.assignedInstructions, diagnostics: cfg.diagnostics.length });
      }
      options.onProgress?.({ completed: functions.length, total: raw.functions.length });
    }
  } finally {
    await Promise.all([rawReader.close(), cfgWriter.close()]);
  }
  functions.sort((left, right) => compareDecimal(left.functionEntityId, right.functionEntityId));

  const coverage = {
    enumeratedFunctions: functions.length,
    functionsWithBody: raw.functions.filter((item) => item.hasBody).length,
    completeFunctions: countStatus(functions, "complete"),
    partialFunctions: countStatus(functions, "partial"),
    absentFunctions: countStatus(functions, "absent"),
    failedFunctions: countStatus(functions, "failed"),
    decodedInstructions: sum(functions, "decodedInstructions"),
    assignedInstructions: sum(functions, "assignedInstructions"),
    decodedCodeBytes: raw.coverage.decodedCodeBytes,
    totalCodeBytes: raw.coverage.totalCodeBytes,
    blocks: sum(functions, "blocks"),
    reachableBlocks: sum(functions, "reachableBlocks"),
    unreachableBlocks: sum(functions, "unreachableBlocks"),
    normalEdges: sum(functions, "normalEdges"),
    exceptionEdges: sum(functions, "exceptionEdges"),
    functionsWithDiagnostics: functions.filter((item) => item.diagnostics > 0).length,
    structurallyValid: true,
  };
  const result = coverage.failedFunctions === coverage.enumeratedFunctions && coverage.enumeratedFunctions > 0
    ? "failed" as const
    : coverage.partialFunctions === 0 && coverage.failedFunctions === 0 &&
      coverage.decodedInstructions === coverage.assignedInstructions ? "complete" as const : "partial" as const;
  const unsigned = {
    schemaVersion: 1 as const,
    kind: "bytecode-cfg-shard-set" as const,
    canonicalization: "canonical-json-v1" as const,
    artifact: raw.artifact,
    rawSnapshotId: raw.snapshotId,
    producer: { profileId: raw.producer.profileId, builder: "raw-bytecode-cfg-v1" as const },
    status: { execution: "completed" as const, result },
    storage: { root: "." as const, functions: "functions" as const },
    functions,
    coverage,
  };
  const manifest: BytecodeCfgShardSetManifestV1 = { ...unsigned, snapshotId: hashCanonical(unsigned) };
  const manifestErrors = validateBytecodeCfgShardSet(manifest);
  if (manifestErrors.length > 0) throw new Error(`CFG shard manifest is invalid: ${manifestErrors.join("; ")}`);
  await writeAtomic(resolve(output, "manifest.json"), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  return manifest;
}

export function validateBytecodeCfgShardSet(manifest: BytecodeCfgShardSetManifestV1): readonly string[] {
  const errors: string[] = [];
  if (manifest.schemaVersion !== 1 || manifest.kind !== "bytecode-cfg-shard-set" ||
      manifest.canonicalization !== "canonical-json-v1") errors.push("CFG shard manifest envelope is invalid");
  const { snapshotId: _snapshotId, ...unsigned } = manifest;
  if (manifest.snapshotId !== hashCanonical(unsigned)) errors.push("CFG shard snapshotId differs from its canonical content");
  if (new Set(manifest.functions.map((item) => item.functionEntityId)).size !== manifest.functions.length ||
      new Set(manifest.functions.map((item) => item.functionEntityKey)).size !== manifest.functions.length) {
    errors.push("CFG shard functions are not unique");
  }
  if (manifest.functions.some((item, index) => index > 0 &&
      compareDecimal(manifest.functions[index - 1]!.functionEntityId, item.functionEntityId) >= 0)) {
    errors.push("CFG shard functions are not sorted by entity id");
  }
  if (manifest.coverage.enumeratedFunctions !== manifest.functions.length) errors.push("function coverage differs");
  if (manifest.coverage.completeFunctions !== countStatus(manifest.functions, "complete") ||
      manifest.coverage.partialFunctions !== countStatus(manifest.functions, "partial") ||
      manifest.coverage.absentFunctions !== countStatus(manifest.functions, "absent") ||
      manifest.coverage.failedFunctions !== countStatus(manifest.functions, "failed")) errors.push("status coverage differs");
  if (manifest.coverage.decodedInstructions !== sum(manifest.functions, "decodedInstructions") ||
      manifest.coverage.assignedInstructions !== sum(manifest.functions, "assignedInstructions") ||
      manifest.coverage.blocks !== sum(manifest.functions, "blocks") ||
      manifest.coverage.reachableBlocks !== sum(manifest.functions, "reachableBlocks") ||
      manifest.coverage.unreachableBlocks !== sum(manifest.functions, "unreachableBlocks") ||
      manifest.coverage.normalEdges !== sum(manifest.functions, "normalEdges") ||
      manifest.coverage.exceptionEdges !== sum(manifest.functions, "exceptionEdges")) errors.push("graph coverage differs");
  return errors;
}

/** Re-open every persisted CFG function shard and verify it against the manifest. */
export async function validateBytecodeCfgShardFiles(
  directory: string,
  manifest: BytecodeCfgShardSetManifestV1,
  options: BytecodeCfgShardOptions = {},
): Promise<readonly string[]> {
  const errors = [...validateBytecodeCfgShardSet(manifest)];
  const root = await realpath(resolve(directory));
  const concurrency = options.concurrency ?? 8;
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0 || concurrency > 64) {
    throw new Error("CFG shard validation concurrency must be an integer from 1 to 64");
  }
  let completed = 0;
  const reader = new RawFunctionShardReader(root);
  try {
    for (let start = 0; start < manifest.functions.length; start += concurrency) {
      const batch = await Promise.all(manifest.functions.slice(start, start + concurrency).map(async (descriptor) => {
      try {
        const expectedPath = descriptor.offset === undefined
          ? functionShardPath(descriptor.functionEntityId) : packedFunctionShardPath(descriptor.functionEntityId);
        if (descriptor.path !== expectedPath) throw new Error("path is not canonical");
        const bytes = await reader.read(descriptor);
        if (bytes.length.toString() !== descriptor.byteSize || hashBytes(bytes) !== descriptor.sha256) {
          throw new Error("size or SHA-256 differs from the manifest");
        }
        const value: unknown = JSON.parse(bytes.toString("utf8"));
        if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("payload is not an object");
        const cfg = value as BytecodeCfgFunctionV1;
        if (cfg.functionEntityId !== descriptor.functionEntityId ||
            cfg.functionEntityKey !== descriptor.functionEntityKey || cfg.status !== descriptor.status) {
          throw new Error("identity or status differs from the manifest");
        }
        const cfgErrors = validateBytecodeCfg(cfg);
        if (cfgErrors.length > 0) throw new Error(cfgErrors.join("; "));
        if (cfg.coverage.blocks !== descriptor.blocks ||
            cfg.coverage.reachableBlocks !== descriptor.reachableBlocks ||
            cfg.coverage.unreachableBlocks !== descriptor.unreachableBlocks ||
            cfg.coverage.normalEdges !== descriptor.normalEdges ||
            cfg.coverage.exceptionEdges !== descriptor.exceptionEdges ||
            cfg.coverage.decodedInstructions !== descriptor.decodedInstructions ||
            cfg.coverage.assignedInstructions !== descriptor.assignedInstructions ||
            cfg.diagnostics.length !== descriptor.diagnostics) throw new Error("coverage differs from the manifest");
        return null;
      } catch (error) {
        return `CFG shard ${descriptor.functionEntityId}: ${error instanceof Error ? error.message : String(error)}`;
      }
      }));
      errors.push(...batch.filter((item): item is string => item !== null));
      completed += batch.length;
      options.onProgress?.({ completed, total: manifest.functions.length });
    }
  } finally {
    await reader.close();
  }
  return errors;
}

function failedCfg(method: RawAbcMethod, entityKey: string, message: string): BytecodeCfgFunctionV1 {
  const code = method.code;
  const decodedInstructions = code?.decode.instructions.length ?? 0;
  return { schemaVersion: 1, kind: "bytecode-cfg-function", functionEntityKey: entityKey,
    functionEntityId: method.entityId, status: "failed", entryBlockKey: null, blocks: [], edges: [],
    unreachableBlockKeys: [], diagnostics: [{ code: "FUNCTION_BUILD_FAILED", message, pc: null }],
    coverage: { decodedInstructions, assignedInstructions: 0,
      decodedCodeBytes: code?.decode.decodedByteLength ?? "0", totalCodeBytes: code?.byteLength ?? "0",
      blocks: 0, reachableBlocks: 0, unreachableBlocks: 0, normalEdges: 0, exceptionEdges: 0 } };
}

function validateRawManifestEnvelope(raw: RawShardSetManifestV1): void {
  if (raw.schemaVersion !== 1 || raw.kind !== "raw-snapshot-shard-set" ||
      !/^sha256:[0-9a-f]{64}$/.test(raw.snapshotId) || !Array.isArray(raw.functions) || !Array.isArray(raw.classes)) {
    throw new Error("Raw shard manifest envelope is invalid");
  }
  if (new Set(raw.functions.map((item) => item.entityId)).size !== raw.functions.length) {
    throw new Error("Raw shard manifest contains duplicate function ids");
  }
}

async function prepareEmptyDirectory(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new Error(`CFG shard output is not a directory: ${path}`);
    if ((await readdir(path)).length > 0) throw new Error(`CFG shard output directory is not empty: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
}

async function readRegularFile(path: string): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular Raw function shard: ${path}`);
  return readFile(path);
}

async function writeAtomic(path: string, bytes: Buffer): Promise<void> {
  await mkdir(resolve(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
  await rename(temporary, path);
}

function resolveContained(root: string, path: string): string {
  const result = resolve(root, path); const rel = relative(root, result);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Shard path escapes root: ${path}`);
  return result;
}

function parseMethod(bytes: Buffer, entityId: string): RawAbcMethod {
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error(`Raw function shard ${entityId} is not valid JSON`); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Raw function shard ${entityId} is not an object`);
  }
  return value as RawAbcMethod;
}

function functionShardPath(entityId: string): string {
  if (!/^(0|[1-9][0-9]*)$/.test(entityId)) throw new Error(`Function entity id is not canonical: ${entityId}`);
  return `functions/${(BigInt(entityId) / 1_000_000n).toString().padStart(3, "0")}/${entityId}.json`;
}
function packedFunctionShardPath(entityId: string): string {
  return `functions/${(BigInt(entityId) / 1_000_000n).toString().padStart(3, "0")}.ndjson`;
}

function countStatus(functions: readonly BytecodeCfgFunctionShardDescriptor[],
                     status: BytecodeCfgFunctionV1["status"]): number {
  return functions.filter((item) => item.status === status).length;
}

type NumericKey = "blocks" | "reachableBlocks" | "unreachableBlocks" | "normalEdges" |
  "exceptionEdges" | "decodedInstructions" | "assignedInstructions";
function sum(functions: readonly BytecodeCfgFunctionShardDescriptor[], key: NumericKey): number {
  return functions.reduce((total, item) => total + item[key], 0);
}

function compareDecimal(left: string, right: string): number {
  const a = BigInt(left); const b = BigInt(right); return a < b ? -1 : a > b ? 1 : 0;
}

function hashBytes(value: Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function hashCanonical(value: unknown): string { return hashBytes(Buffer.from(canonicalJson(value))); }
