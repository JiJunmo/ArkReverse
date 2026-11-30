import { createHash, randomUUID } from "node:crypto";
import { brotliCompress as brotliCompressCallback } from "node:zlib";
import { promisify } from "node:util";
import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { AbcRandomAccessSession } from "@arkreverse/abckit";
import type { RecoveryContextV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import type { SourceUnit, SourceUnitCatalogV1 } from "@arkreverse/source";
import { DecompilerCodeCacheService, type CachedDecompiledSourceUnit,
  type DecompilerCacheIdentity } from "./decompiler-code-cache-service.js";
import type { DecompilerSessionProgress, DecompiledSourceUnitV1 } from "./decompiler-session-service.js";
import { SourceViewService, SOURCE_VIEW_BUILD, type ViewedSource } from "./source-view-service.js";
import { createSourceViewId, type SourceViewIdentityV1, type SourceOutputMode, type SourceResultV1 } from "@arkreverse/protocol";

const brotliCompress = promisify(brotliCompressCallback);
const CHECKPOINT_SCHEMA = 1 as const;
const CHECKPOINT_UNIT_INTERVAL = 128;
const CHECKPOINT_TIME_INTERVAL_MS = 30_000;
const WORKER_RECYCLE_UNITS = 256;

export interface StreamingExportArtifactInput {
  readonly abcPath: string;
  readonly catalog: SourceUnitCatalogV1;
  /** Optional immutable object-store paths enable parallel batch workers without cloning large catalogs. */
  readonly catalogPath?: string;
  readonly cacheIdentity: DecompilerCacheIdentity;
  readonly recoveryContext?: RecoveryContextV1;
  readonly recoveryContextPath?: string;
  readonly workerPath?: string;
}

export interface StreamingSourceExportInput {
  readonly schedule?: import("./task-scheduler.js").WorkSchedule;
  readonly onSourceView?: (view: SourceResultV1) => Promise<void>;
  readonly mode?: SourceOutputMode;
  readonly overlayRevision?: number;
  readonly destination: string;
  readonly artifacts: readonly StreamingExportArtifactInput[];
  readonly concurrency?: number;
  readonly resume?: boolean;
  readonly writeProjectCache?: boolean;
  readonly nameOverlaysBySourceUnit?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly signal?: AbortSignal;
}

export interface StreamingSourceExportProgress {
  readonly exportId: string;
  readonly stage: "prepare" | "decompile" | "commit" | "complete";
  readonly completedUnits: number;
  readonly totalUnits: number;
  readonly sourceUnitKey: string | null;
  readonly logicalPath: string | null;
  readonly resumedUnits: number;
}

export interface StreamingSourceExportFailure {
  readonly sourceUnitKey: string;
  readonly logicalPath: string;
  readonly message: string;
}

export interface StreamingSourceExportResult {
  readonly schemaVersion: 1;
  readonly kind: "streaming-source-export-result";
  readonly exportId: string;
  readonly destination: string;
  readonly status: "complete" | "partial";
  readonly totalUnits: number;
  readonly completedUnits: number;
  readonly resumedUnits: number;
  readonly generatedUnits: number;
  readonly failures: readonly StreamingSourceExportFailure[];
  readonly coverage: {
    readonly functions: number;
    readonly emittedFunctions: number;
    readonly unsupportedFunctions: number;
    readonly failedFunctions: number;
    readonly operations: number;
    readonly representedOperations: number;
  };
  readonly manifestPath: string;
  readonly reportPath: string;
}

export interface StreamingSourceExportVerification {
  readonly schemaVersion: 1;
  readonly kind: "streaming-source-export-verification";
  readonly directory: string;
  readonly valid: boolean;
  readonly exportId: string | null;
  readonly checkedFiles: number;
  readonly checkedBytes: number;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

interface UnitPlan {
  readonly artifact: StreamingExportArtifactInput;
  readonly unit: SourceUnit;
  readonly sourcePath: string;
  readonly metadataPath: string;
}

interface WorkerInitialization {
  readonly abcPath: string;
  readonly catalog: Omit<SourceUnitCatalogV1, "units">;
  readonly functionNames: readonly (readonly [string, string])[];
  readonly classNames: readonly (readonly [string, string])[];
  readonly workerPath?: string;
}

interface CompletedUnit {
  readonly viewIdentity?: SourceViewIdentityV1;
  readonly sourceUnitKey: string;
  readonly logicalPath: string;
  readonly sourcePath: string;
  readonly metadataPath: string;
  readonly sourceId: string;
  readonly sourceBytes: number;
  readonly sourceSha256: string;
  readonly metadataBytes: number;
  readonly metadataSha256: string;
  readonly cacheStatus: CachedDecompiledSourceUnit["cacheStatus"];
  readonly coverage: DecompiledSourceUnitV1["coverage"];
}

interface ExportCheckpointV1 {
  readonly schemaVersion: typeof CHECKPOINT_SCHEMA;
  readonly kind: "streaming-source-export-checkpoint";
  readonly exportId: string;
  readonly status: "running" | "complete";
  readonly totalUnits: number;
  readonly completed: readonly CompletedUnit[];
  readonly updatedAt: string;
}

/** Streaming full-source export; no Raw, CFG, SIR or AST value crosses its source-unit transaction. */
export class StreamingSourceExportService {
  constructor(private readonly decompiler: DecompilerCodeCacheService) {}

  async export(input: StreamingSourceExportInput,
               onProgress?: (progress: StreamingSourceExportProgress) => void): Promise<StreamingSourceExportResult> {
    const concurrency = boundedConcurrency(input.concurrency);
    validateArtifacts(input.artifacts);
    const destination = resolve(input.destination);
    const exportId = exportIdentity(input);
    const plans = buildPlans(input.artifacts);
    const checkpointPath = join(destination, ".arkreverse-export", "checkpoint.json");
    await prepareDestination(destination, checkpointPath, input.resume === true);
    let checkpoint = await loadCheckpoint(checkpointPath, exportId, plans.length, input.resume === true);
    const completed = new Map(checkpoint.completed.map((item) => [item.sourceUnitKey, item] as const));
    await verifyCompleted(destination, completed);
    checkpoint = checkpointValue(exportId, plans.length, completed, "running");
    await atomicWriteJson(checkpointPath, checkpoint, true);
    const resumedUnits = completed.size;
    onProgress?.(progress(exportId, "prepare", completed.size, plans.length, null, null, resumedUnits));

    const failures: StreamingSourceExportFailure[] = [];
    const randomAccess = new ExportRandomAccessPool();
    const parallelDecompiler = new StreamingDecompilerWorkerPool(concurrency);
    let checkpointWrites = Promise.resolve();
    let checkpointedUnits = completed.size;
    let checkpointedAt = Date.now();
    const writeCheckpoint = (force = false): Promise<void> => {
      const now = Date.now();
      if (!force && completed.size - checkpointedUnits < CHECKPOINT_UNIT_INTERVAL &&
          now - checkpointedAt < CHECKPOINT_TIME_INTERVAL_MS) return checkpointWrites;
      const snapshot = checkpointValue(exportId, plans.length, completed, "running");
      checkpointedUnits = completed.size; checkpointedAt = now;
      checkpointWrites = checkpointWrites.then(() => atomicWriteJson(checkpointPath, snapshot, true));
      return checkpointWrites;
    };
    const byKey = new Map<string, UnitPlan>(plans.map((item) => [item.unit.sourceUnitKey, item] as const));
    const batches = planSourceUnitBatches(input.artifacts.map((item) => item.catalog));
    try {
      for (const batch of batches) {
        throwIfAborted(input.signal);
        const pending = batch.flatMap((key) => {
          const plan = byKey.get(key);
          return plan === undefined || completed.has(key) ? [] : [plan];
        });
        await runBounded(pending, concurrency, async (plan) => {
        throwIfAborted(input.signal);
        onProgress?.(progress(exportId, "decompile", completed.size, plans.length,
          plan.unit.sourceUnitKey, plan.unit.logicalPath, resumedUnits));
        try {
          const sourceInput = { abcPath: plan.artifact.abcPath, outputMode: input.mode ?? "readable-js" as const,
            catalog: plan.artifact.catalog, sourceUnitKey: plan.unit.sourceUnitKey,
            cacheIdentity: plan.artifact.cacheIdentity,
            ...(plan.artifact.recoveryContext === undefined ? {} : { recoveryContext: plan.artifact.recoveryContext }),
            ...(plan.artifact.workerPath === undefined ? {} : { workerPath: plan.artifact.workerPath }),
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            writeCache: input.writeProjectCache !== false,
            ...(input.nameOverlaysBySourceUnit?.[plan.unit.sourceUnitKey] === undefined ? {} :
              { nameOverlays: input.nameOverlaysBySourceUnit[plan.unit.sourceUnitKey] }),
          };
          const generate = async () => parallelDecompiler.supports(plan.artifact)
            ? await this.decompiler.getSourceWithGenerator(sourceInput, () => parallelDecompiler.decompile(
              plan.artifact, plan.unit,
              input.nameOverlaysBySourceUnit?.[plan.unit.sourceUnitKey], sourceInput.outputMode))
            : await this.decompiler.getSource({ ...sourceInput,
              randomAccessSession: await randomAccess.get(plan.artifact) },
              (item) => onProgress?.(sessionProgress(exportId, completed.size, plans.length,
                plan, resumedUnits, item)));
          const core = input.schedule === undefined ? await generate() : await input.schedule(plan.unit.sourceUnitKey, generate);
          throwIfAborted(input.signal);
          const generated = await new SourceViewService(this.decompiler.cacheStore).fromCore(core, { ...sourceInput,
            mode: input.mode ?? "readable-js", overlayRevision: input.overlayRevision ?? 0 });
          const receipt = await commitUnit(destination, plan, generated);
          await input.onSourceView?.(generated.view);
          completed.set(plan.unit.sourceUnitKey, receipt);
          await writeCheckpoint();
          onProgress?.(progress(exportId, "commit", completed.size, plans.length,
            plan.unit.sourceUnitKey, plan.unit.logicalPath, resumedUnits));
        } catch (error) {
          if (input.signal?.aborted === true) throw input.signal.reason ?? new Error("Streaming export cancelled");
          failures.push({ sourceUnitKey: plan.unit.sourceUnitKey, logicalPath: plan.unit.logicalPath,
            message: error instanceof Error ? error.message : String(error) });
        }
        });
      }
    } finally {
      try { await Promise.all([randomAccess.close(), parallelDecompiler.close()]); }
      finally { await writeCheckpoint(true); }
    }
    await checkpointWrites;
    throwIfAborted(input.signal);
    const records = [...completed.values()].sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
    const coverage = sumCoverage(records);
    const status = completed.size === plans.length && failures.length === 0 ? "complete" as const : "partial" as const;
    const manifestPath = join(destination, "manifest.json"); const reportPath = join(destination, "report.json");
    const result: StreamingSourceExportResult = { schemaVersion: 1, kind: "streaming-source-export-result",
      exportId, destination, status, totalUnits: plans.length, completedUnits: completed.size, resumedUnits,
      generatedUnits: completed.size - resumedUnits, failures: failures.sort((a, b) =>
        a.logicalPath.localeCompare(b.logicalPath)), coverage, manifestPath, reportPath };
    await atomicWriteJson(manifestPath, { schemaVersion: 1, kind: "streaming-source-export-manifest",
      exportId, status, files: records });
    await atomicWriteJson(reportPath, result);
    await atomicWriteJson(checkpointPath, checkpointValue(exportId, plans.length, completed,
      status === "complete" ? "complete" : "running"), true);
    onProgress?.(progress(exportId, "complete", completed.size, plans.length, null, null, resumedUnits));
    return result;
  }
}

/** Recomputes every source/metadata hash without regenerating or loading any analysis layer. */
export async function verifyStreamingSourceExport(directory: string): Promise<StreamingSourceExportVerification> {
  const root = resolve(directory); const errors: string[] = []; const warnings: string[] = [];
  let exportId: string | null = null; let checkedFiles = 0; let checkedBytes = 0;
  try {
    const value = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as Record<string, unknown>;
    if (value.schemaVersion !== 1 || value.kind !== "streaming-source-export-manifest" ||
        typeof value.exportId !== "string" || !Array.isArray(value.files)) {
      throw new Error("manifest.json is not a streaming source export manifest");
    }
    exportId = value.exportId;
    for (const entry of value.files) {
      if (!isRecord(entry) || typeof entry.sourcePath !== "string" || typeof entry.metadataPath !== "string" ||
          typeof entry.sourceBytes !== "number" || typeof entry.metadataBytes !== "number" ||
          typeof entry.sourceSha256 !== "string" || typeof entry.metadataSha256 !== "string" ||
          typeof entry.sourceId !== "string") {
        errors.push("manifest contains an invalid file record"); continue;
      }
      for (const [kind, relativePath, byteSize, hash] of [
        ["source", entry.sourcePath, entry.sourceBytes, entry.sourceSha256],
        ["metadata", entry.metadataPath, entry.metadataBytes, entry.metadataSha256],
      ] as const) {
        try {
          const path = containedPath(root, relativePath); const bytes = await readFile(path);
          checkedFiles += 1; checkedBytes += bytes.byteLength;
          if (bytes.byteLength !== byteSize) errors.push(`${relativePath}: byte size differs`);
          if (sha256(bytes) !== hash) errors.push(`${relativePath}: SHA-256 differs`);
          if (kind === "source" && exportedSourceId(bytes.toString("utf8"), entry.viewIdentity as SourceViewIdentityV1 | undefined)
              !== entry.sourceId) errors.push(`${relativePath}: source identity differs`);
        } catch (error) { errors.push(`${relativePath}: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
  } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  return { schemaVersion: 1, kind: "streaming-source-export-verification", directory: root,
    valid: errors.length === 0, exportId, checkedFiles, checkedBytes, errors, warnings };
}

/** Returns dependency levels; strongly connected units stay in the same batch. */
export function planSourceUnitBatches(catalogs: readonly SourceUnitCatalogV1[]): readonly (readonly string[])[] {
  const units = catalogs.flatMap((catalog) => catalog.units);
  const byKey = new Map(units.map((unit) => [unit.sourceUnitKey, unit] as const));
  if (byKey.size !== units.length) throw new Error("Source-unit keys must be unique across export artifacts");
  const byModule = new Map<string, string[]>(); const classOwner = new Map<string, string>();
  for (const unit of units) {
    const values = byModule.get(unit.moduleName) ?? []; values.push(unit.sourceUnitKey); byModule.set(unit.moduleName, values);
    for (const sourceClass of unit.classes) classOwner.set(sourceClass.classUnitKey, unit.sourceUnitKey);
  }
  const dependencies = new Map<string, Set<string>>();
  for (const unit of units) {
    const values = new Set<string>();
    for (const item of unit.imports) {
      const input = item as { readonly resolvedModuleName?: string | null; readonly moduleRequest?: string };
      const name = input.resolvedModuleName ?? input.moduleRequest;
      if (name !== undefined) for (const key of byModule.get(name) ?? []) if (key !== unit.sourceUnitKey) values.add(key);
    }
    for (const sourceClass of unit.classes) {
      const target = sourceClass.baseClass?.targetClassUnitKey;
      const owner = target === null || target === undefined ? undefined : classOwner.get(target);
      if (owner !== undefined && owner !== unit.sourceUnitKey) values.add(owner);
    }
    dependencies.set(unit.sourceUnitKey, values);
  }
  const components = stronglyConnected([...byKey.keys()].sort(), dependencies);
  const componentByKey = new Map<string, number>();
  components.forEach((component, index) => component.forEach((key) => componentByKey.set(key, index)));
  const remaining = new Map<number, Set<number>>(); const dependents = new Map<number, Set<number>>();
  components.forEach((_value, index) => remaining.set(index, new Set()));
  for (const [key, values] of dependencies) {
    const owner = componentByKey.get(key)!;
    for (const value of values) {
      const dependency = componentByKey.get(value);
      if (dependency === undefined || dependency === owner) continue;
      remaining.get(owner)!.add(dependency);
      const targets = dependents.get(dependency) ?? new Set<number>(); targets.add(owner); dependents.set(dependency, targets);
    }
  }
  const batches: string[][] = []; const emitted = new Set<number>();
  while (emitted.size < components.length) {
    const ready = [...remaining].filter(([index, values]) => !emitted.has(index) && values.size === 0)
      .map(([index]) => index).sort((a, b) => components[a]![0]!.localeCompare(components[b]![0]!));
    if (ready.length === 0) throw new Error("Source-unit dependency condensation graph contains a cycle");
    batches.push(ready.flatMap((index) => components[index]!).sort());
    for (const index of ready) {
      emitted.add(index);
      for (const target of dependents.get(index) ?? []) remaining.get(target)!.delete(index);
    }
  }
  return batches;
}

function stronglyConnected(keys: readonly string[], dependencies: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  let next = 0; const indexes = new Map<string, number>(); const low = new Map<string, number>();
  const stack: string[] = []; const onStack = new Set<string>(); const output: string[][] = [];
  const visit = (key: string): void => {
    indexes.set(key, next); low.set(key, next); next++; stack.push(key); onStack.add(key);
    for (const dependency of [...(dependencies.get(key) ?? [])].sort()) {
      if (!indexes.has(dependency)) { visit(dependency); low.set(key, Math.min(low.get(key)!, low.get(dependency)!)); }
      else if (onStack.has(dependency)) low.set(key, Math.min(low.get(key)!, indexes.get(dependency)!));
    }
    if (low.get(key) !== indexes.get(key)) return;
    const component: string[] = [];
    while (stack.length > 0) {
      const value = stack.pop()!; onStack.delete(value); component.push(value);
      if (value === key) break;
    }
    output.push(component.sort());
  };
  keys.forEach((key) => { if (!indexes.has(key)) visit(key); });
  return output;
}

function buildPlans(artifacts: readonly StreamingExportArtifactInput[]): UnitPlan[] {
  const used = new Set<string>(); const plans: UnitPlan[] = [];
  for (const artifact of artifacts) for (const unit of artifact.catalog.units) {
    let relativePath = sourceOutputPath(unit.logicalPath);
    if (used.has(relativePath)) relativePath = withStableSuffix(relativePath, unit.sourceUnitKey);
    if (used.has(relativePath)) throw new Error(`Source output path remains ambiguous: ${unit.logicalPath}`);
    used.add(relativePath);
    const token = unit.sourceUnitKey.split(":").at(-1)!;
    plans.push({ artifact, unit, sourcePath: join("sources", relativePath),
      metadataPath: join("metadata", `${token}.json.br`) });
  }
  return plans.sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
}

async function commitUnit(destination: string, plan: UnitPlan,
                          generated: ViewedSource): Promise<CompletedUnit> {
  const source = Buffer.from(generated.result.text, "utf8");
  const { text: _text, ...metadataValue } = generated.result;
  const { text: _viewText, ...viewMetadata } = generated.view;
  const metadata = await brotliCompress(Buffer.from(JSON.stringify({ ...metadataValue, view: viewMetadata }), "utf8"));
  await atomicWriteBytes(join(destination, plan.sourcePath), source);
  await atomicWriteBytes(join(destination, plan.metadataPath), metadata);
  return { sourceUnitKey: plan.unit.sourceUnitKey, logicalPath: plan.unit.logicalPath,
    sourcePath: plan.sourcePath, metadataPath: plan.metadataPath, sourceId: generated.result.sourceId,
    viewIdentity: generated.view.identity,
    sourceBytes: source.byteLength, sourceSha256: sha256(source), metadataBytes: metadata.byteLength,
    metadataSha256: sha256(metadata), cacheStatus: generated.cacheStatus, coverage: generated.result.coverage };
}

async function prepareDestination(destination: string, checkpointPath: string, resume: boolean): Promise<void> {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  const entries = await readdir(destination);
  if (entries.length > 0) {
    const checkpointExists = await stat(checkpointPath).then((item) => item.isFile()).catch(() => false);
    if (!resume || !checkpointExists) throw new Error(`Export destination is not empty: ${destination}`);
  }
  await Promise.all([mkdir(join(destination, ".arkreverse-export"), { recursive: true, mode: 0o700 }),
    mkdir(join(destination, "sources"), { recursive: true, mode: 0o700 }),
    mkdir(join(destination, "metadata"), { recursive: true, mode: 0o700 })]);
}

async function loadCheckpoint(path: string, exportId: string, totalUnits: number,
                              resume: boolean): Promise<ExportCheckpointV1> {
  if (!resume) return checkpointValue(exportId, totalUnits, new Map(), "running");
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (text === null) return checkpointValue(exportId, totalUnits, new Map(), "running");
  const value = JSON.parse(text) as Partial<ExportCheckpointV1>;
  if (value.schemaVersion !== CHECKPOINT_SCHEMA || value.kind !== "streaming-source-export-checkpoint" ||
      value.exportId !== exportId || value.totalUnits !== totalUnits || !Array.isArray(value.completed)) {
    throw new Error("Export checkpoint belongs to different inputs");
  }
  return value as ExportCheckpointV1;
}

async function verifyCompleted(destination: string, values: Map<string, CompletedUnit>): Promise<void> {
  for (const [key, value] of values) {
    try {
      const [source, metadata] = await Promise.all([readFile(join(destination, value.sourcePath)),
        readFile(join(destination, value.metadataPath))]);
      if (source.byteLength !== value.sourceBytes || metadata.byteLength !== value.metadataBytes ||
          sha256(source) !== value.sourceSha256 || sha256(metadata) !== value.metadataSha256 ||
          exportedSourceId(source.toString("utf8"), value.viewIdentity) !== value.sourceId) {
        values.delete(key);
      }
    } catch { values.delete(key); }
  }
}

function exportedSourceId(text: string, identity?: SourceViewIdentityV1): string {
  return identity === undefined ? canonicalHash({ kind: "decompiled-source-unit-text", version: 1, text })
    : createSourceViewId(identity, text);
}

function checkpointValue(exportId: string, totalUnits: number, completed: ReadonlyMap<string, CompletedUnit>,
                         status: ExportCheckpointV1["status"]): ExportCheckpointV1 {
  return { schemaVersion: CHECKPOINT_SCHEMA, kind: "streaming-source-export-checkpoint", exportId, status, totalUnits,
    completed: [...completed.values()].sort((a, b) => a.sourceUnitKey.localeCompare(b.sourceUnitKey)),
    updatedAt: new Date().toISOString() };
}

async function atomicWriteJson(path: string, value: unknown, compact = false): Promise<void> {
  await atomicWriteBytes(path, Buffer.from(`${JSON.stringify(value, null, compact ? 0 : 2)}\n`, "utf8"));
}

async function atomicWriteBytes(path: string, value: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${path.split(sep).at(-1)!}.${randomUUID()}.partial`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path);
    if (process.platform !== "win32") {
      const directory = await open(dirname(path), "r");
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } finally { await rm(temporary, { force: true }); }
}

async function runBounded<T>(values: readonly T[], concurrency: number,
                             action: (value: T) => Promise<void>): Promise<void> {
  let next = 0; let firstError: unknown;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (firstError === undefined) {
      const index = next++; if (index >= values.length) return;
      try { await action(values[index]!); } catch (error) { firstError ??= error; }
    }
  });
  await Promise.allSettled(workers);
  if (firstError !== undefined) throw firstError;
}

/** One native reader per ABC for the lifetime of a streaming export, never one reader per source file. */
class ExportRandomAccessPool {
  readonly #sessions = new Map<string, Promise<AbcRandomAccessSession>>();

  get(artifact: StreamingExportArtifactInput): Promise<AbcRandomAccessSession> {
    const key = `${resolve(artifact.abcPath)}\0${artifact.workerPath ?? ""}\0${artifact.catalog.artifactId}`;
    let pending = this.#sessions.get(key);
    if (pending === undefined) {
      pending = AbcRandomAccessSession.open(artifact.abcPath, {
        ...(artifact.workerPath === undefined ? {} : { workerPath: artifact.workerPath }),
        requestTimeoutMs: 120_000,
      }).then(async session => {
        if (session.artifactId === artifact.catalog.artifactId) return session;
        await session.close(); throw new Error("Streaming export catalog belongs to another ABC artifact");
      });
      this.#sessions.set(key, pending);
    }
    return pending;
  }

  async close(): Promise<void> {
    const sessions = await Promise.allSettled(this.#sessions.values()); this.#sessions.clear();
    await Promise.all(sessions.flatMap(item => item.status === "fulfilled" ? [item.value.close()] : []));
  }
}

/** CPU-parallel source-unit workers. Large immutable catalog/context values are loaded by path, not cloned per job. */
class StreamingDecompilerWorkerPool {
  readonly #artifacts = new Map<string, ArtifactDecompilerWorkers>();

  constructor(private readonly concurrency: number) {}

  supports(_artifact: StreamingExportArtifactInput): boolean { return true; }

  decompile(artifact: StreamingExportArtifactInput, sourceUnit: SourceUnit,
            nameOverlays?: Readonly<Record<string, string>>, outputMode: SourceOutputMode = "low-level-js"): Promise<DecompiledSourceUnitV1> {
    if (!this.supports(artifact)) throw new Error("Parallel export requires immutable catalog/context paths");
    const key = `${resolve(artifact.abcPath)}\0${artifact.catalog.catalogId}\0${artifact.recoveryContext?.contextId ?? ""}`;
    let pool = this.#artifacts.get(key);
    if (pool === undefined) {
      const usefulWorkers = Math.max(1, Math.ceil(artifact.catalog.counts.functions / 20_000));
      pool = new ArtifactDecompilerWorkers(artifact, Math.min(this.concurrency,
        usefulWorkers, Math.max(1, artifact.catalog.units.length)));
      this.#artifacts.set(key, pool);
    }
    return pool.decompile(sourceUnit, nameOverlays, outputMode);
  }

  async close(): Promise<void> {
    const pools = [...this.#artifacts.values()]; this.#artifacts.clear();
    await Promise.all(pools.map(pool => pool.close()));
  }
}

class ArtifactDecompilerWorkers {
  readonly #workers: DecompilerWorkerClient[];
  readonly #recovery: RecoveryContextSlicer;
  readonly #initialization: WorkerInitialization;

  constructor(artifact: StreamingExportArtifactInput, count: number) {
    const initialization = createWorkerInitialization(artifact);
    this.#initialization = initialization;
    this.#workers = Array.from({ length: count }, () => new DecompilerWorkerClient(initialization));
    this.#recovery = new RecoveryContextSlicer(artifact.recoveryContext);
  }

  async decompile(sourceUnit: SourceUnit,
                  nameOverlays?: Readonly<Record<string, string>>, outputMode: SourceOutputMode = "low-level-js"): Promise<DecompiledSourceUnitV1> {
    const available = this.#workers.filter((item) => !item.retiring);
    const candidates = available.length === 0 ? this.#workers : available;
    const target = candidates.reduce((best, item) => item.load < best.load ? item : best);
    const result = await target.decompile(sourceUnit, this.#recovery.slice(sourceUnit), nameOverlays, outputMode);
    if (target.retiring) await this.recycle(target);
    return result;
  }

  async close(): Promise<void> { await Promise.all(this.#workers.map(worker => worker.close())); }

  private async recycle(target: DecompilerWorkerClient): Promise<void> {
    const index = this.#workers.indexOf(target);
    if (index < 0 || target.load !== 0) return;
    await target.close();
    if (this.#workers[index] === target) {
      this.#workers[index] = new DecompilerWorkerClient(this.#initialization);
    }
  }
}

class DecompilerWorkerClient {
  readonly #worker: Worker;
  readonly #pending = new Map<number, { readonly resolve: (value: DecompiledSourceUnitV1) => void;
    readonly reject: (error: Error) => void }>();
  readonly #ready: Promise<void>;
  #acceptReady!: () => void;
  #rejectReady!: (error: Error) => void;
  #nextRequestId = 1;
  #completedJobs = 0;
  #closed = false;
  #retiring = false;
  #closePromise: Promise<void> | null = null;
  #acceptClosed: (() => void) | null = null;

  constructor(initialization: WorkerInitialization) {
    this.#ready = new Promise<void>((accept, reject) => {
      this.#acceptReady = accept; this.#rejectReady = reject;
    });
    this.#worker = new Worker(new URL("./streaming-decompiler-worker.js", import.meta.url), { workerData: initialization });
    this.#worker.on("message", (value: unknown) => this.receive(value));
    this.#worker.once("error", error => this.fail(error));
    this.#worker.once("exit", code => {
      if (!this.#closed && code !== 0) this.fail(new Error(`Streaming decompiler worker exited with ${code}`));
    });
  }

  get load(): number { return this.#pending.size; }
  get retiring(): boolean { return this.#retiring; }

  async decompile(sourceUnit: SourceUnit, recoveryContext: RecoveryContextV1 | undefined,
                  nameOverlays?: Readonly<Record<string, string>>, outputMode: SourceOutputMode = "low-level-js"): Promise<DecompiledSourceUnitV1> {
    if (this.#closed) throw new Error("Streaming decompiler worker is closed");
    await this.#ready;
    const requestId = this.#nextRequestId++;
    const result = new Promise<DecompiledSourceUnitV1>((accept, reject) => {
      this.#pending.set(requestId, { resolve: accept, reject });
    });
    this.#worker.postMessage({ type: "decompile", requestId, sourceUnit, outputMode,
      ...(recoveryContext === undefined ? {} : { recoveryContext }),
      ...(nameOverlays === undefined ? {} : { nameOverlays }) });
    return result;
  }

  async close(): Promise<void> {
    if (this.#closed) return this.#closePromise ?? Promise.resolve();
    this.#closed = true;
    try { await this.#ready; }
    catch { await this.#worker.terminate(); return; }
    this.#closePromise = new Promise<void>(accept => { this.#acceptClosed = accept; });
    this.#worker.postMessage({ type: "close" });
    await this.#closePromise;
    await this.#worker.terminate();
  }

  private receive(value: unknown): void {
    if (!isRecord(value) || typeof value.type !== "string") return;
    if (value.type === "ready") { this.#acceptReady(); return; }
    if (value.type === "closed") { this.#acceptClosed?.(); return; }
    if (!Number.isSafeInteger(value.requestId)) return;
    const pending = this.#pending.get(value.requestId as number);
    if (pending === undefined) return;
    this.#pending.delete(value.requestId as number);
    if (value.type === "result") {
      this.#completedJobs += 1;
      if (this.#completedJobs >= WORKER_RECYCLE_UNITS && this.#pending.size === 0) this.#retiring = true;
      pending.resolve(value.result as unknown as DecompiledSourceUnitV1);
    }
    else pending.reject(new Error(typeof value.message === "string" ? value.message : "Decompiler worker failed"));
  }

  private fail(error: Error): void {
    this.#rejectReady(error); this.#acceptClosed?.();
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}

/**
 * Worker threads receive a compact immutable dictionary and one source unit per request.
 * They never parse or retain the full source catalog/recovery context independently.
 */
function createWorkerInitialization(artifact: StreamingExportArtifactInput): WorkerInitialization {
  const { units: _units, ...catalog } = artifact.catalog;
  const functionNames = artifact.catalog.units.flatMap(unitFunctions)
    .map((fn) => [fn.originalEntityId, fn.originalName] as const);
  const classNames = new Map<string, string>();
  for (const unit of artifact.catalog.units) {
    for (const recordId of unit.originalRecordEntityIds) classNames.set(recordId, unit.moduleName);
    for (const sourceClass of unit.classes) {
      classNames.set(functionRecordEntityId(sourceClass.constructor, unit), sourceClass.displayName);
    }
  }
  return { abcPath: artifact.abcPath, catalog, functionNames, classNames: [...classNames],
    ...(artifact.workerPath === undefined ? {} : { workerPath: artifact.workerPath }) };
}

/** Builds a canonical per-source-unit recovery view while preserving every fact the unit can consume. */
class RecoveryContextSlicer {
  readonly #functionsByKey: ReadonlyMap<string, RecoveryContextV1["functions"][number]>;

  constructor(private readonly context?: RecoveryContextV1) {
    this.#functionsByKey = new Map((context?.functions ?? []).map((item) => [item.rawEntityKey, item] as const));
  }

  slice(unit: SourceUnit): RecoveryContextV1 | undefined {
    const context = this.context;
    if (context === undefined) return undefined;
    const keys = new Set(unitFunctions(unit).map((item) => item.entityKey));
    let changed = true;
    while (changed) {
      changed = false;
      for (const buffer of context.classBuffers) {
        if (!buffer.methods.some((method) => keys.has(method.rawFunctionEntityKey))) continue;
        for (const method of buffer.methods) if (!keys.has(method.rawFunctionEntityKey)) {
          keys.add(method.rawFunctionEntityKey); changed = true;
        }
      }
      for (const key of [...keys]) {
        const summary = this.#functionsByKey.get(key);
        if (summary === undefined) continue;
        for (const site of summary.definitionSites) {
          if (!keys.has(site.ownerRawEntityKey)) { keys.add(site.ownerRawEntityKey); changed = true; }
          const base = site.baseClass?.rawFunctionEntityKey;
          if (base !== null && base !== undefined && !keys.has(base)) { keys.add(base); changed = true; }
        }
      }
    }
    const classBuffers = context.classBuffers.filter((buffer) =>
      buffer.methods.some((method) => keys.has(method.rawFunctionEntityKey)));
    const literalKeys = new Set(classBuffers.map((item) => item.rawEntityKey));
    const unsigned = { schemaVersion: 1 as const, kind: "recovery-context" as const,
      canonicalization: "canonical-json-v1" as const, artifactId: context.artifactId,
      literalArrays: context.literalArrays.filter((item) => literalKeys.has(item.rawEntityKey)),
      classBuffers, functions: context.functions.filter((item) => keys.has(item.rawEntityKey)),
      modules: context.modules.filter((item) => item.moduleName === unit.moduleName) };
    return { ...unsigned, contextId: canonicalHash(unsigned) };
  }
}

function unitFunctions(unit: SourceUnit): SourceUnit["functions"][number][] {
  return [...unit.classes.flatMap((sourceClass) => [sourceClass.constructor, ...sourceClass.methods]),
    ...unit.functions, ...unit.internalFunctions];
}

function functionRecordEntityId(fn: SourceUnit["functions"][number], unit: SourceUnit): string {
  if (typeof fn.originalRecordEntityId === "string" && /^(0|[1-9][0-9]*)$/.test(fn.originalRecordEntityId)) {
    return fn.originalRecordEntityId;
  }
  if (unit.originalRecordEntityIds.length === 1) return unit.originalRecordEntityIds[0]!;
  throw new Error(`Source function lacks an unambiguous record locator: ${fn.entityKey}`);
}

function validateArtifacts(artifacts: readonly StreamingExportArtifactInput[]): void {
  if (artifacts.length === 0) throw new Error("Streaming export requires at least one ABC artifact");
  for (const item of artifacts) if (item.catalog.schemaVersion !== 1 ||
      item.catalog.kind !== "source-unit-catalog" || !item.catalog.enumerationComplete) {
    throw new Error("Streaming export requires complete source-unit catalogs");
  }
}

function exportIdentity(input: StreamingSourceExportInput): string {
  return canonicalHash({ kind: "streaming-source-export", version: 1,
    artifacts: input.artifacts.map((item) => ({ artifactId: item.catalog.artifactId,
      catalogId: item.catalog.catalogId, cacheIdentity: item.cacheIdentity })),
    overlays: input.nameOverlaysBySourceUnit ?? {}, mode: input.mode ?? "readable-js",
    overlayRevision: input.overlayRevision ?? 0, viewBuildId: SOURCE_VIEW_BUILD });
}

function sourceOutputPath(logicalPath: string): string {
  if (logicalPath.includes("\0")) throw new Error("Source logical path contains NUL");
  const parts = logicalPath.replaceAll("\\", "/").split("/").filter((item) => item.length > 0);
  if (logicalPath.startsWith("/") || parts.length === 0 || parts.some((item) => item === "." || item === "..")) {
    throw new Error(`Unsafe source logical path: ${logicalPath}`);
  }
  const name = parts.at(-1)!; const extension = extname(name);
  parts[parts.length - 1] = extension.length === 0 ? `${name}.js` : `${name.slice(0, -extension.length)}.js`;
  return parts.join("/");
}

function withStableSuffix(path: string, sourceUnitKey: string): string {
  const extension = extname(path); const suffix = sourceUnitKey.split(":").at(-1)!.slice(0, 12);
  return `${path.slice(0, -extension.length)}~${suffix}${extension}`;
}

function boundedConcurrency(value?: number): number {
  const actual = value ?? 4;
  if (!Number.isSafeInteger(actual) || actual < 1 || actual > 16) {
    throw new Error("concurrency must be an integer between 1 and 16");
  }
  return actual;
}

function sumCoverage(records: readonly CompletedUnit[]): StreamingSourceExportResult["coverage"] {
  return records.reduce((sum, item) => ({ functions: sum.functions + item.coverage.functions,
    emittedFunctions: sum.emittedFunctions + item.coverage.emittedFunctions,
    unsupportedFunctions: sum.unsupportedFunctions + item.coverage.unsupportedFunctions,
    failedFunctions: sum.failedFunctions + item.coverage.failedFunctions,
    operations: sum.operations + item.coverage.operations,
    representedOperations: sum.representedOperations + item.coverage.representedOperations }),
  { functions: 0, emittedFunctions: 0, unsupportedFunctions: 0, failedFunctions: 0,
    operations: 0, representedOperations: 0 });
}

function progress(exportId: string, stage: StreamingSourceExportProgress["stage"], completedUnits: number,
                  totalUnits: number, sourceUnitKey: string | null, logicalPath: string | null,
                  resumedUnits: number): StreamingSourceExportProgress {
  return { exportId, stage, completedUnits, totalUnits, sourceUnitKey, logicalPath, resumedUnits };
}

function sessionProgress(exportId: string, completedUnits: number, totalUnits: number, plan: UnitPlan,
                         resumedUnits: number, _item: DecompilerSessionProgress): StreamingSourceExportProgress {
  return progress(exportId, "decompile", completedUnits, totalUnits,
    plan.unit.sourceUnitKey, plan.unit.logicalPath, resumedUnits);
}

function sha256(value: Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function containedPath(root: string, relativePath: string): string {
  if (relativePath.length === 0 || relativePath.includes("\0")) throw new Error("invalid relative path");
  const path = resolve(root, relativePath);
  if (path !== root && !path.startsWith(`${root}${sep}`)) throw new Error("path escapes export directory");
  return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw signal.reason ?? new Error("Streaming export cancelled");
}
