import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { appendFile, lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import {
  createEntityKey,
  loadBytecodeSemanticsCatalogForVersion,
  PackedFunctionShardWriter,
  RawFunctionShardReader,
  type BytecodeCfgShardSetManifestV1,
  type RawShardSetManifestV1,
} from "@arkreverse/abckit";
import { canonicalJson } from "./canonical.js";
import type { SirProgramV1 } from "./model.js";
import type { RawSirBuildWorkerData, RawSirBuildWorkerResult,
  RawSirBuildWorkerTask } from "./raw-sir-build-worker.js";
import { validateSirProgram } from "./validate.js";

export interface RawSirShardOptions {
  readonly concurrency?: number;
  /** Continue a previously interrupted build from progress.ndjson. */
  readonly resume?: boolean;
  readonly onProgress?: (progress: { readonly completed: number; readonly total: number }) => void;
}

interface RawSirProgressHeaderV1 {
  readonly schemaVersion: 1;
  readonly kind: "raw-sir-build-progress";
  readonly rawSnapshotId: string;
  readonly bytecodeCfgSnapshotId: string;
  readonly artifactId: string;
}

export interface RawSirFunctionShardDescriptor {
  readonly functionEntityId: string;
  readonly functionEntityKey: string;
  readonly path: string;
  readonly offset?: string;
  readonly byteSize: string;
  readonly sha256: string;
  readonly compression?: "zstd";
  readonly storedByteSize?: string;
  readonly storedSha256?: string;
  readonly sirId: string;
  readonly importStatus: "complete" | "partial";
  readonly semantics: "complete" | "partial" | "unlowered";
  readonly blocks: number;
  readonly edges: number;
  readonly operations: number;
  readonly values: number;
  readonly phiOperations: number;
  readonly boundPhiOperands: number;
  readonly loweredOperations: number;
  readonly opaqueOperations: number;
}

export interface RawSirShardSetManifestV1 {
  readonly schemaVersion: 1;
  readonly kind: "raw-sir-shard-set";
  readonly canonicalization: "canonical-json-v1";
  readonly snapshotId: string;
  readonly artifact: RawShardSetManifestV1["artifact"];
  readonly rawSnapshotId: string;
  readonly bytecodeCfgSnapshotId: string;
  readonly producer: { readonly profileId: string; readonly builder: "raw-cfg-to-sir-v1" };
  readonly status: { readonly execution: "completed"; readonly result: "complete" | "partial" | "failed" };
  readonly storage: { readonly root: "."; readonly functions: "functions";
    /** Present on packed manifests; omitted by legacy one-file-per-function manifests. */
    readonly format?: "packed-zstd-v1";
    readonly packFiles?: number;
    readonly logicalByteSize?: string;
    readonly storedByteSize?: string };
  readonly functions: readonly RawSirFunctionShardDescriptor[];
  readonly coverage: {
    readonly enumeratedFunctions: number;
    readonly completeFunctions: number;
    readonly partialFunctions: number;
    readonly blocks: number;
    readonly edges: number;
    readonly operations: number;
    readonly values: number;
    readonly phiOperations: number;
    readonly boundPhiOperands: number;
    readonly loweredOperations: number;
    readonly opaqueOperations: number;
    readonly structurallyValid: boolean;
  };
}

export async function buildRawSirShardSet(
  rawDirectory: string,
  cfgDirectory: string,
  outputDirectory: string,
  raw: RawShardSetManifestV1,
  cfg: BytecodeCfgShardSetManifestV1,
  options: RawSirShardOptions = {},
): Promise<RawSirShardSetManifestV1> {
  validateSourceManifests(raw, cfg);
  const rawRoot = await realpath(resolve(rawDirectory));
  const cfgRoot = await realpath(resolve(cfgDirectory));
  const output = resolve(outputDirectory);
  if (output === rawRoot || output === cfgRoot) throw new Error("SIR output must differ from its input directories");
  await prepareOutputDirectory(output, options.resume === true);
  await mkdir(resolve(output, "functions"), { recursive: true, mode: 0o700 });

  const catalog = await loadBytecodeSemanticsCatalogForVersion(raw.artifact.abcVersion.join("."));
  if (catalog === undefined || catalog.profileId !== raw.producer.profileId || catalog.profileId !== cfg.producer.profileId) {
    throw new Error("Raw/CFG manifests do not match a registered bytecode semantics catalog");
  }
  const formatNamespace = `panda-abc:dynamic:${raw.artifact.abcVersion.join(".")}`;
  const classById = new Map(raw.classes.map((item) => [item.entityId, item] as const));
  const cfgById = new Map(cfg.functions.map((item) => [item.functionEntityId, item] as const));
  const strings = parseArray(await readRegularFile(resolveContained(rawRoot, raw.storage.strings.path)), "Raw strings")
    .map((item) => record(item, "Raw string"));
  const stringsByEntityId = new Map(strings.map((item) => [text(item.entityId, "string entityId"), {
    ...(typeof item.entityKey === "string" ? { entityKey: item.entityKey } : {}),
    displayText: text(item.displayText, "string displayText"),
  }] as const));
  const functionNamesByEntityId = new Map(raw.functions.map((item) => [item.entityId, item.name] as const));
  const classNamesByEntityId = new Map(raw.classes.map((item) => [item.entityId, item.name] as const));
  const concurrency = options.concurrency ?? 8;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64) {
    throw new Error("SIR shard concurrency must be an integer from 1 to 64");
  }
  if (options.resume === true) {
    const completed = await readCompletedManifest(output, raw, cfg);
    if (completed !== undefined) {
      options.onProgress?.({ completed: completed.functions.length, total: raw.functions.length });
      return completed;
    }
  }

  const progressPath = resolve(output, "progress.ndjson");
  const progressHeader: RawSirProgressHeaderV1 = { schemaVersion: 1, kind: "raw-sir-build-progress",
    rawSnapshotId: raw.snapshotId, bytecodeCfgSnapshotId: cfg.snapshotId, artifactId: raw.artifact.artifactId };
  const resumed = options.resume === true
    ? await readProgress(progressPath, progressHeader, raw)
    : [];
  const completedById = new Map(resumed.map((item) => [item.functionEntityId, item] as const));
  const functions: RawSirFunctionShardDescriptor[] = [...resumed];
  if (options.resume === true) {
    await writeAtomic(progressPath, Buffer.from(`${JSON.stringify(progressHeader)}\n${resumed
      .map((item) => JSON.stringify(item)).join("\n")}${resumed.length === 0 ? "" : "\n"}`));
  }
  options.onProgress?.({ completed: functions.length, total: raw.functions.length });
  const rawReader = new RawFunctionShardReader(rawRoot);
  const cfgReader = new RawFunctionShardReader(cfgRoot);
  const workerData: RawSirBuildWorkerData = {
    abcVersion: raw.artifact.abcVersion.join("."), artifactId: raw.artifact.artifactId,
    rawSnapshotId: raw.snapshotId, bytecodeCfgSnapshotId: cfg.snapshotId, profileId: catalog.profileId,
    stringsByEntityId, functionNamesByEntityId, classNamesByEntityId,
  };
  const workerCount = Math.min(concurrency, raw.functions.length,
    Math.max(1, Math.min(4, availableParallelism() - 1)));
  const workerPool = new RawSirBuildWorkerPool(workerData, workerCount);
  const sirWriter = new PackedFunctionShardWriter(output,
    { extension: "pack", resumeOffsets: packedResumeOffsets(resumed) });
  try {
    for (let start = 0; start < raw.functions.length; start += concurrency) {
      const pending = raw.functions.slice(start, start + concurrency)
        .filter((descriptor) => !completedById.has(descriptor.entityId));
      if (pending.length === 0) continue;
      const batch = await Promise.all(pending.map(async (descriptor) => {
      const cfgDescriptor = cfgById.get(descriptor.entityId);
      if (cfgDescriptor === undefined || cfgDescriptor.functionEntityKey !== descriptor.entityKey) {
        throw new Error(`Function ${descriptor.entityId} is absent from the CFG manifest`);
      }
      const [rawBytes, cfgBytes] = await Promise.all([
        rawReader.read(descriptor),
        cfgReader.read(cfgDescriptor),
      ]);
      verifyBytes(rawBytes, descriptor.byteSize, descriptor.sha256, `Raw function ${descriptor.entityId}`);
      verifyBytes(cfgBytes, cfgDescriptor.byteSize, cfgDescriptor.sha256, `CFG function ${descriptor.entityId}`);
      const klass = classById.get(descriptor.classEntityId);
      if (klass === undefined) throw new Error(`Function ${descriptor.entityId} has no class descriptor`);
      const parentEntityKey = createEntityKey({ artifactId: raw.artifact.artifactId, formatNamespace,
        entityKind: klass.module ? "module" : "class", rawEntityId: klass.entityId });
      const result = await workerPool.run({ functionEntityId: descriptor.entityId,
        functionEntityKey: descriptor.entityKey, parentEntityKey, moduleName: klass.name,
        role: klass.module && descriptor.name.includes("#*#") ? "top-level" : "method",
        rawBytes: exactBytes(rawBytes), cfgBytes: exactBytes(cfgBytes) });
      return { descriptor, ...result, outputBytes: Buffer.from(result.outputBytes),
        storedBytes: Buffer.from(result.storedBytes) };
      }));
      const stored: RawSirFunctionShardDescriptor[] = [];
      for (const item of batch) {
        const storage = await sirWriter.write(item.descriptor.entityId, item.storedBytes);
        stored.push({ functionEntityId: item.descriptor.entityId,
          functionEntityKey: item.descriptor.entityKey, path: storage.path, offset: storage.offset,
          byteSize: item.outputBytes.length.toString(), sha256: hashBytes(item.outputBytes),
          compression: "zstd", storedByteSize: storage.byteSize, storedSha256: hashBytes(item.storedBytes),
          sirId: item.sirId, importStatus: item.importStatus, semantics: item.semantics,
          blocks: item.blocks, edges: item.edges, operations: item.operations, values: item.values,
          phiOperations: item.phiOperations, boundPhiOperands: item.boundPhiOperands,
          loweredOperations: item.loweredOperations, opaqueOperations: item.opaqueOperations });
      }
      functions.push(...stored);
      if (options.resume === true) {
        await appendFile(progressPath, `${stored.map((item) => JSON.stringify(item)).join("\n")}\n`, { encoding: "utf8" });
      }
      options.onProgress?.({ completed: functions.length, total: raw.functions.length });
    }
  } finally {
    await Promise.all([rawReader.close(), cfgReader.close(), sirWriter.close(), workerPool.close()]);
  }
  functions.sort((a, b) => compareDecimal(a.functionEntityId, b.functionEntityId));
  const coverage = {
    enumeratedFunctions: functions.length,
    completeFunctions: functions.filter((item) => item.importStatus === "complete").length,
    partialFunctions: functions.filter((item) => item.importStatus === "partial").length,
    blocks: sum(functions, "blocks"),
    edges: sum(functions, "edges"),
    operations: sum(functions, "operations"),
    values: sum(functions, "values"),
    phiOperations: sum(functions, "phiOperations"),
    boundPhiOperands: sum(functions, "boundPhiOperands"),
    loweredOperations: sum(functions, "loweredOperations"),
    opaqueOperations: sum(functions, "opaqueOperations"),
    structurallyValid: true,
  };
  const result = coverage.completeFunctions === functions.length ? "complete" as const
    : coverage.completeFunctions === 0 && functions.length > 0 ? "failed" as const : "partial" as const;
  const logicalByteSize = functions.reduce((total, item) => total + BigInt(item.byteSize), 0n).toString();
  const storedByteSize = functions.reduce((total, item) =>
    total + BigInt(item.storedByteSize ?? item.byteSize), 0n).toString();
  const unsigned = {
    schemaVersion: 1 as const,
    kind: "raw-sir-shard-set" as const,
    canonicalization: "canonical-json-v1" as const,
    artifact: raw.artifact,
    rawSnapshotId: raw.snapshotId,
    bytecodeCfgSnapshotId: cfg.snapshotId,
    producer: { profileId: catalog.profileId, builder: "raw-cfg-to-sir-v1" as const },
    status: { execution: "completed" as const, result },
    storage: { root: "." as const, functions: "functions" as const, format: "packed-zstd-v1" as const,
      packFiles: new Set(functions.map((item) => item.path)).size, logicalByteSize, storedByteSize },
    functions,
    coverage,
  };
  const manifest: RawSirShardSetManifestV1 = { ...unsigned, snapshotId: hashCanonical(unsigned) };
  const errors = validateRawSirShardSet(manifest);
  if (errors.length > 0) throw new Error(`SIR shard manifest is invalid: ${errors.join("; ")}`);
  await writeAtomic(resolve(output, "manifest.json"), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  if (options.resume === true) await unlink(progressPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  return manifest;
}

export function validateRawSirShardSet(manifest: RawSirShardSetManifestV1): readonly string[] {
  const errors: string[] = [];
  const { snapshotId: _id, ...unsigned } = manifest;
  if (manifest.schemaVersion !== 1 || manifest.kind !== "raw-sir-shard-set" ||
      manifest.canonicalization !== "canonical-json-v1") errors.push("SIR shard manifest envelope is invalid");
  if (manifest.snapshotId !== hashCanonical(unsigned)) errors.push("SIR shard snapshotId differs from canonical content");
  if (new Set(manifest.functions.map((item) => item.functionEntityId)).size !== manifest.functions.length ||
      new Set(manifest.functions.map((item) => item.functionEntityKey)).size !== manifest.functions.length) {
    errors.push("SIR shard functions are not unique");
  }
  if (manifest.functions.some((item, index) => index > 0 &&
      compareDecimal(manifest.functions[index - 1]!.functionEntityId, item.functionEntityId) >= 0)) {
    errors.push("SIR shard functions are not sorted by entity id");
  }
  if (manifest.coverage.enumeratedFunctions !== manifest.functions.length ||
      manifest.coverage.completeFunctions !== manifest.functions.filter((item) => item.importStatus === "complete").length ||
      manifest.coverage.partialFunctions !== manifest.functions.filter((item) => item.importStatus === "partial").length) {
    errors.push("SIR function coverage differs");
  }
  for (const key of ["blocks", "edges", "operations", "values", "phiOperations", "boundPhiOperands",
    "loweredOperations", "opaqueOperations"] as const) {
    if (manifest.coverage[key] !== sum(manifest.functions, key)) errors.push(`SIR ${key} coverage differs`);
  }
  if (manifest.storage.format === "packed-zstd-v1") {
    const logical = manifest.functions.reduce((total, item) => total + BigInt(item.byteSize), 0n).toString();
    const stored = manifest.functions.reduce((total, item) =>
      total + BigInt(item.storedByteSize ?? item.byteSize), 0n).toString();
    if (manifest.storage.packFiles !== new Set(manifest.functions.map((item) => item.path)).size ||
        manifest.storage.logicalByteSize !== logical || manifest.storage.storedByteSize !== stored ||
        manifest.functions.some((item) => item.offset === undefined || item.compression !== "zstd" ||
          item.storedByteSize === undefined || item.storedSha256 === undefined)) {
      errors.push("SIR packed storage summary differs from function descriptors");
    }
  }
  return errors;
}

export async function validateRawSirShardFiles(directory: string, manifest: RawSirShardSetManifestV1,
                                               options: RawSirShardOptions = {}): Promise<readonly string[]> {
  const errors = [...validateRawSirShardSet(manifest)];
  const root = await realpath(resolve(directory));
  const concurrency = options.concurrency ?? 8;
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
        verifyBytes(bytes, descriptor.byteSize, descriptor.sha256, `SIR function ${descriptor.functionEntityId}`);
        const program = parseRecord(bytes, `SIR function ${descriptor.functionEntityId}`) as unknown as SirProgramV1;
        const validation = validateSirProgram(program);
        if (validation.length > 0) throw new Error(validation.join("; "));
        const fn = program.functions[0];
        if (program.sirId !== descriptor.sirId || fn === undefined ||
            fn.functionId !== descriptor.functionEntityKey || fn.importStatus !== descriptor.importStatus ||
            fn.semantics !== descriptor.semantics || fn.blocks.length !== descriptor.blocks ||
            fn.edges.length !== descriptor.edges || fn.operations.length !== descriptor.operations ||
            fn.values.length !== descriptor.values) throw new Error("identity or coverage differs from manifest");
        return null;
      } catch (error) {
        return `SIR shard ${descriptor.functionEntityId}: ${error instanceof Error ? error.message : String(error)}`;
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

function validateSourceManifests(raw: RawShardSetManifestV1, cfg: BytecodeCfgShardSetManifestV1): void {
  if (cfg.rawSnapshotId !== raw.snapshotId || cfg.artifact.artifactId !== raw.artifact.artifactId ||
      cfg.functions.length !== raw.functions.length) throw new Error("Raw and CFG shard manifests describe different inputs");
}

async function prepareOutputDirectory(path: string, resume: boolean): Promise<void> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new Error(`SIR output is not a directory: ${path}`);
    if (!resume && (await readdir(path)).length > 0) throw new Error(`SIR output directory is not empty: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
}

async function readProgress(path: string, expected: RawSirProgressHeaderV1,
                            raw: RawShardSetManifestV1): Promise<RawSirFunctionShardDescriptor[]> {
  let bytes: Buffer;
  try { bytes = await readFile(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = bytes.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return [];
  const header = parseRecord(Buffer.from(lines[0]!), "SIR progress header") as unknown as RawSirProgressHeaderV1;
  if (header.schemaVersion !== expected.schemaVersion || header.kind !== expected.kind ||
      header.rawSnapshotId !== expected.rawSnapshotId ||
      header.bytecodeCfgSnapshotId !== expected.bytecodeCfgSnapshotId || header.artifactId !== expected.artifactId) {
    throw new Error("SIR progress belongs to different raw/CFG inputs");
  }
  const rawById = new Map(raw.functions.map((item) => [item.entityId, item] as const));
  const result: RawSirFunctionShardDescriptor[] = [];
  for (let index = 1; index < lines.length; index++) {
    let descriptor: RawSirFunctionShardDescriptor;
    try { descriptor = JSON.parse(lines[index]!) as RawSirFunctionShardDescriptor; }
    catch (error) {
      if (index === lines.length - 1) break;
      throw new Error(`SIR progress line ${index + 1} is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
    const source = rawById.get(descriptor.functionEntityId);
    const expectedPath = descriptor.offset === undefined
      ? functionShardPath(descriptor.functionEntityId) : packedFunctionShardPath(descriptor.functionEntityId);
    if (source === undefined || source.entityKey !== descriptor.functionEntityKey ||
        descriptor.path !== expectedPath) {
      throw new Error(`SIR progress function ${descriptor.functionEntityId} differs from the raw manifest`);
    }
    result.push(descriptor);
  }
  if (new Set(result.map((item) => item.functionEntityId)).size !== result.length) {
    throw new Error("SIR progress contains duplicate functions");
  }
  return result;
}

async function readCompletedManifest(output: string, raw: RawShardSetManifestV1,
                                     cfg: BytecodeCfgShardSetManifestV1): Promise<RawSirShardSetManifestV1 | undefined> {
  let bytes: Buffer;
  try { bytes = await readFile(resolve(output, "manifest.json")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const manifest = parseRecord(bytes, "SIR manifest") as unknown as RawSirShardSetManifestV1;
  const errors = validateRawSirShardSet(manifest);
  if (errors.length > 0 || manifest.rawSnapshotId !== raw.snapshotId ||
      manifest.bytecodeCfgSnapshotId !== cfg.snapshotId || manifest.artifact.artifactId !== raw.artifact.artifactId ||
      manifest.functions.length !== raw.functions.length) {
    throw new Error(`Completed SIR manifest cannot be resumed: ${errors.join("; ") || "input identity differs"}`);
  }
  return manifest;
}

async function readRegularFile(path: string): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular shard file: ${path}`);
  return readFile(path);
}

async function writeAtomic(path: string, bytes: Buffer): Promise<void> {
  await mkdir(resolve(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
  await rename(temporary, path);
}

function resolveContained(root: string, path: string): string {
  const result = resolve(root, path);
  const rel = relative(root, result);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Shard path escapes root: ${path}`);
  return result;
}

function functionShardPath(entityId: string): string {
  if (!/^(0|[1-9][0-9]*)$/.test(entityId)) throw new Error(`Function entity id is not canonical: ${entityId}`);
  return `functions/${(BigInt(entityId) / 1_000_000n).toString().padStart(3, "0")}/${entityId}.json`;
}
function packedFunctionShardPath(entityId: string): string {
  if (!/^(0|[1-9][0-9]*)$/.test(entityId)) throw new Error(`Function entity id is not canonical: ${entityId}`);
  return `functions/${(BigInt(entityId) / 1_000_000n).toString().padStart(3, "0")}.pack`;
}

function packedResumeOffsets(functions: readonly RawSirFunctionShardDescriptor[]): ReadonlyMap<string, number> {
  const offsets = new Map<string, number>();
  for (const descriptor of functions) {
    if (descriptor.offset === undefined) continue;
    const offset = Number(descriptor.offset);
    const size = Number(descriptor.storedByteSize ?? descriptor.byteSize);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size < 0) {
      throw new Error(`SIR function ${descriptor.functionEntityId} has an invalid packed range`);
    }
    offsets.set(descriptor.path, Math.max(offsets.get(descriptor.path) ?? 0, offset + size));
  }
  return offsets;
}

type WorkerTaskInput = Omit<RawSirBuildWorkerTask, "taskId">;
interface PendingWorkerTask {
  readonly task: RawSirBuildWorkerTask;
  readonly resolve: (result: RawSirBuildWorkerResult) => void;
  readonly reject: (error: Error) => void;
}

class RawSirBuildWorkerPool {
  private readonly idle: Worker[] = [];
  private readonly active = new Map<Worker, PendingWorkerTask>();
  private readonly queued: PendingWorkerTask[] = [];
  private readonly workers: Worker[] = [];
  private nextTaskId = 1;
  private stopped = false;
  private failure: Error | undefined;

  constructor(data: RawSirBuildWorkerData, count: number) {
    for (let index = 0; index < count; index++) {
      const worker = new Worker(new URL("./raw-sir-build-worker.js", import.meta.url), { workerData: data });
      worker.on("message", (message: { readonly taskId: number; readonly result?: RawSirBuildWorkerResult;
        readonly error?: string }) => this.completed(worker, message));
      worker.on("error", (error) => this.failed(worker, error));
      worker.on("exit", (code) => {
        if (!this.stopped && code !== 0) this.failed(worker, new Error(`SIR worker exited with code ${code}`));
      });
      this.workers.push(worker); this.idle.push(worker);
    }
  }

  run(input: WorkerTaskInput): Promise<RawSirBuildWorkerResult> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    if (this.stopped) return Promise.reject(new Error("SIR worker pool is closed"));
    return new Promise((resolvePromise, rejectPromise) => {
      this.queued.push({ task: { ...input, taskId: this.nextTaskId++ },
        resolve: resolvePromise, reject: rejectPromise });
      this.dispatch();
    });
  }

  async close(): Promise<void> {
    this.stopped = true;
    const error = this.failure ?? new Error("SIR worker pool closed before the task completed");
    for (const pending of this.queued.splice(0)) pending.reject(error);
    for (const pending of this.active.values()) pending.reject(error);
    this.active.clear(); this.idle.length = 0;
    await Promise.all(this.workers.map((worker) => worker.terminate()));
  }

  private dispatch(): void {
    while (!this.stopped && this.failure === undefined && this.idle.length > 0 && this.queued.length > 0) {
      const worker = this.idle.pop()!; const pending = this.queued.shift()!;
      this.active.set(worker, pending);
      worker.postMessage(pending.task, [pending.task.rawBytes.buffer, pending.task.cfgBytes.buffer]);
    }
  }

  private completed(worker: Worker, message: { readonly taskId: number;
    readonly result?: RawSirBuildWorkerResult; readonly error?: string }): void {
    const pending = this.active.get(worker);
    if (pending === undefined || pending.task.taskId !== message.taskId) {
      this.failed(worker, new Error(`SIR worker returned unexpected task ${message.taskId}`)); return;
    }
    this.active.delete(worker); this.idle.push(worker);
    if (message.error !== undefined) pending.reject(new Error(message.error));
    else if (message.result === undefined) pending.reject(new Error(`SIR worker task ${message.taskId} has no result`));
    else pending.resolve(message.result);
    this.dispatch();
  }

  private failed(worker: Worker, error: Error): void {
    if (this.failure !== undefined || this.stopped) return;
    this.failure = error;
    const active = this.active.get(worker); if (active !== undefined) active.reject(error);
    this.active.delete(worker);
    for (const pending of this.queued.splice(0)) pending.reject(error);
  }
}

function exactBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(bytes.byteLength); result.set(bytes); return result;
}

function parseRecord(bytes: Buffer, context: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error(`${context} is not valid JSON`); }
  return record(value, context);
}
function parseArray(bytes: Buffer, context: string): unknown[] {
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error(`${context} is not valid JSON`); }
  if (!Array.isArray(value)) throw new Error(`${context} is not an array`);
  return value;
}
function record(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${context} is not an object`);
  return value as Record<string, unknown>;
}
function text(value: unknown, context: string): string {
  if (typeof value !== "string") throw new Error(`${context} is not text`);
  return value;
}
function verifyBytes(bytes: Buffer, size: string, sha256: string, context: string): void {
  if (bytes.length.toString() !== size || hashBytes(bytes) !== sha256) throw new Error(`${context} differs from its manifest`);
}
type NumericKey = "blocks" | "edges" | "operations" | "values" | "phiOperations" |
  "boundPhiOperands" | "loweredOperations" | "opaqueOperations";
function sum(functions: readonly RawSirFunctionShardDescriptor[], key: NumericKey): number {
  return functions.reduce((total, item) => total + item[key], 0);
}
function compareDecimal(a: string, b: string): number {
  const left = BigInt(a); const right = BigInt(b); return left < right ? -1 : left > right ? 1 : 0;
}
function hashBytes(value: Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}
function hashCanonical(value: unknown): string { return hashBytes(Buffer.from(canonicalJson(value))); }
