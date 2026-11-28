import { randomUUID } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { totalmem } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readArtifact, type ArtifactInfo, type PackageKind } from "@arkreverse/ingest";
import { type IndexService, type JobItemRecord } from "@arkreverse/index";
import { atomicWriteJson, readTextFileWithRetry, type ArtifactOccurrence, type Sha256Hash } from "@arkreverse/storage";
import { ProjectService } from "./project-service.js";
import {
  checkProjectDisk,
  executeProjectCleanup,
  measureAnalysisStageBytes,
  measureProjectStorage,
  normalizeProjectStoragePolicy,
  planProjectCleanup,
  type ProjectCleanupResult,
  type ProjectDiskCheck,
  type ProjectStorageMeasurement,
  type ProjectStorageMode,
  type ProjectStoragePolicy,
  type StorageLayoutInput,
} from "./project-storage-policy.js";
import { WorkerSupervisor, type SupervisorOptions, type WorkerDefinition } from "./worker-supervisor.js";

export const PROJECT_ANALYSIS_STAGES = [
  "inspect",
  "profile",
  "raw",
  "cfg",
  "application-cfg",
  "sir",
  "module-bindings",
  "recovery-context",
  "source",
  "index",
] as const;

export type ProjectAnalysisStageName = typeof PROJECT_ANALYSIS_STAGES[number];
export type ProjectAnalysisState = "pending" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
export type ProjectAnalysisStageState = "pending" | "queued" | "running" | "completed" | "failed" | "cancelled";

export interface ProjectAnalysisAbc {
  readonly occurrenceId: string;
  readonly occurrencePath: string;
  readonly artifactId: Sha256Hash;
  readonly byteSize: number;
  readonly abcVersion?: string;
  readonly profileId?: string;
}

export interface ProjectAnalysisStage {
  readonly name: ProjectAnalysisStageName;
  readonly state: ProjectAnalysisStageState;
  readonly jobId?: string;
  readonly resultObjectHashes?: readonly string[];
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly outputByteSize?: number;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface ProjectAnalysisStorageState {
  readonly policy: ProjectStoragePolicy;
  readonly lastDiskCheck?: ProjectDiskCheck;
  readonly lastMeasurement?: ProjectStorageMeasurement;
  readonly cleanupHistory?: readonly {
    readonly mode: ProjectStorageMode;
    readonly automatic: boolean;
    readonly reclaimedBytes: number;
    readonly actionCount: number;
    readonly completedAt: string;
  }[];
  readonly lastCleanupError?: string;
}

export interface ProjectAnalysisManifest {
  readonly schemaVersion: 1;
  readonly kind: "project-analysis-pipeline";
  readonly pipelineId: string;
  readonly projectId: string;
  readonly state: ProjectAnalysisState;
  readonly root: {
    readonly occurrenceId: string;
    readonly artifactId: Sha256Hash;
    readonly byteSize: number;
    readonly sourcePath: string;
    readonly sourceName: string;
    readonly inputKind: "abc" | Exclude<PackageKind, "directory">;
    readonly mediaKind: string;
  };
  readonly packageKind?: PackageKind | "abc";
  readonly packageSummaryObjectHash?: string;
  /** Content-addressed worker result describing the project-level CFG artifact. */
  readonly applicationCfgResultObjectHash?: string;
  readonly abcArtifacts: readonly ProjectAnalysisAbc[];
  readonly stages: readonly ProjectAnalysisStage[];
  readonly storage?: ProjectAnalysisStorageState;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateProjectAnalysisOptions {
  readonly supervisor?: SupervisorOptions;
  readonly workerDefinition?: WorkerDefinition;
  readonly storagePolicy?: Partial<ProjectStoragePolicy>;
}

export interface RunProjectAnalysisOptions {
  readonly throughStage?: ProjectAnalysisStageName;
}

interface ProjectInspectionResult {
  readonly schemaVersion: 1;
  readonly kind: "project-inspection";
  readonly inputKind: ProjectAnalysisManifest["root"]["inputKind"];
  readonly packageKind: PackageKind | "abc";
  readonly package: Readonly<Record<string, unknown>>;
  readonly abcArtifacts: readonly ({ readonly direct: true; readonly path: string; readonly size: number } | {
    readonly direct: false;
    readonly ordinal: number;
    readonly artifact: ArtifactInfo;
  })[];
}

interface ProfileWorkerResult {
  readonly schemaVersion: 1;
  readonly kind: "project-profile";
  readonly abcVersion: string;
  readonly profileId: string;
  readonly status: "ready";
}

export class ProjectAnalysisPipeline {
  private manifestValue: ProjectAnalysisManifest;

  private constructor(
    private readonly service: ProjectService,
    private readonly index: IndexService,
    private readonly supervisor: WorkerSupervisor,
    manifest: ProjectAnalysisManifest,
  ) {
    this.manifestValue = manifest;
  }

  static async create(
    service: ProjectService,
    index: IndexService,
    inputPath: string,
    options: CreateProjectAnalysisOptions = {},
  ): Promise<ProjectAnalysisPipeline> {
    const sourcePath = resolve(inputPath);
    const details = await stat(sourcePath);
    if (!details.isFile()) throw new Error("Project analysis currently accepts ABC, HAP, APP, HSP, or ZIP files");
    const pipelineId = randomUUID();
    const policy = normalizeProjectStoragePolicy(options.storagePolicy);
    const initialCheck = await checkProjectDisk({ projectRoot: service.root, pipelineId, occurrenceIds: [],
      completed: false }, policy, "inspect", details.size);
    if (!initialCheck.allowed) throw new Error(`PROJECT_DISK_SPACE: ${initialCheck.reason}`);
    const inputKind = inputKindForPath(sourcePath);
    const mediaKind = mediaKindForInput(inputKind);
    const imported = await service.importFile(sourcePath, { mediaKind });
    index.upsertArtifact({ artifactId: imported.artifact.artifactId, objectHash: imported.artifact.objectHash,
      byteSize: imported.artifact.byteSize, mediaKind: imported.artifact.mediaKind });
    index.upsertOccurrence(occurrenceRecord(imported.occurrence));
    const now = new Date().toISOString();
    const manifest: ProjectAnalysisManifest = {
      schemaVersion: 1,
      kind: "project-analysis-pipeline",
      pipelineId,
      projectId: service.manifest.projectId,
      state: "pending",
      root: {
        occurrenceId: imported.occurrence.occurrenceId,
        artifactId: imported.artifact.artifactId,
        byteSize: imported.artifact.byteSize,
        sourcePath,
        sourceName: basename(sourcePath),
        inputKind,
        mediaKind,
      },
      abcArtifacts: [],
      stages: PROJECT_ANALYSIS_STAGES.map((name) => ({ name, state: "pending" })),
      storage: { policy, lastDiskCheck: initialCheck },
      createdAt: now,
      updatedAt: now,
    };
    const supervisor = createSupervisor(index, service, options);
    const pipeline = new ProjectAnalysisPipeline(service, index, supervisor, manifest);
    await pipeline.writeManifest();
    return pipeline;
  }

  static async open(
    service: ProjectService,
    index: IndexService,
    pipelineId: string,
    options: CreateProjectAnalysisOptions = {},
  ): Promise<ProjectAnalysisPipeline> {
    const path = pipelineManifestPath(service.root, pipelineId);
    const manifest = validateManifest(JSON.parse(await readTextFileWithRetry(path)), service.manifest.projectId);
    return new ProjectAnalysisPipeline(service, index, createSupervisor(index, service, options), manifest);
  }

  static async list(service: ProjectService): Promise<readonly ProjectAnalysisManifest[]> {
    const directory = join(service.root, "analyses");
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const manifests: ProjectAnalysisManifest[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        manifests.push(validateManifest(JSON.parse(await readTextFileWithRetry(
          pipelineManifestPath(service.root, entry.name))), service.manifest.projectId));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return manifests.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  get manifest(): ProjectAnalysisManifest {
    return this.manifestValue;
  }

  async prepare(): Promise<ProjectAnalysisManifest> {
    return this.run({ throughStage: "inspect" });
  }

  async run(options: RunProjectAnalysisOptions = {}): Promise<ProjectAnalysisManifest> {
    this.supervisor.start();
    await this.updateManifest({ state: "running" });
    const stopAt = options.throughStage === undefined ? PROJECT_ANALYSIS_STAGES.length - 1 :
      PROJECT_ANALYSIS_STAGES.indexOf(options.throughStage);
    if (stopAt < 0) throw new Error(`Unknown pipeline stage: ${options.throughStage}`);
    try {
      for (let position = 0; position <= stopAt; position += 1) {
        const stageName = PROJECT_ANALYSIS_STAGES[position]!;
        const stage = this.stage(stageName);
        if (stage.state === "completed") continue;
        await this.runStage(stageName);
      }
      const completed = this.manifestValue.stages.every((stage) => stage.state === "completed");
      await this.updateManifest({ state: completed ? "completed" : "pending" });
      if (completed) await this.applyAutomaticCleanup();
      return this.manifestValue;
    } catch (error) {
      const cancelled = this.manifestValue.state === "cancelling" || this.manifestValue.state === "cancelled";
      const current = this.manifestValue.stages.find((stage) =>
        stage.state === "running" || stage.state === "queued");
      if (current !== undefined) await this.replaceStage(current.name, { ...current,
        state: cancelled ? "cancelled" : "failed", completedAt: new Date().toISOString(),
        error: { code: cancelled ? "PIPELINE_CANCELLED" : "PIPELINE_STAGE_FAILED",
          message: error instanceof Error ? error.message : String(error) } });
      await this.updateManifest({ state: cancelled ? "cancelled" : "failed" });
      throw error;
    }
  }

  async cancel(): Promise<boolean> {
    this.supervisor.start();
    const active = this.manifestValue.stages.find((stage) =>
      stage.state === "queued" || stage.state === "running");
    if (active?.jobId === undefined || !this.supervisor.cancel(active.jobId)) return false;
    await this.updateManifest({ state: "cancelling" });
    const job = await this.supervisor.waitForJob(active.jobId, 10_000);
    await this.replaceStage(active.name, { ...active, state: job.state === "cancelled" ? "cancelled" : "failed",
      completedAt: new Date().toISOString(), error: job.state === "cancelled"
        ? { code: "PIPELINE_CANCELLED", message: "Analysis was cancelled" }
        : { code: "PIPELINE_CANCEL_FAILED", message: `Job ended as ${job.state}` } });
    await this.updateManifest({ state: job.state === "cancelled" ? "cancelled" : "failed" });
    return job.state === "cancelled";
  }

  async close(): Promise<void> {
    await this.supervisor.stop();
  }

  async storageReport(): Promise<ProjectStorageMeasurement> {
    const measurement = await measureProjectStorage(this.storageLayout());
    await this.updateStorage({ lastMeasurement: measurement });
    return measurement;
  }

  async setStorageMode(mode: ProjectStorageMode): Promise<void> {
    await this.updateStorage({ policy: normalizeProjectStoragePolicy({ ...this.storagePolicy(), mode }) });
  }

  async cleanup(mode: ProjectStorageMode = this.storagePolicy().mode, execute = false): Promise<ProjectCleanupResult> {
    const result = execute ? await executeProjectCleanup(this.storageLayout(), mode)
      : await planProjectCleanup(this.storageLayout(), mode);
    if (execute && result.allowed) {
      const history = [...(this.manifestValue.storage?.cleanupHistory ?? []), {
        mode, automatic: false, reclaimedBytes: result.reclaimedBytes,
        actionCount: result.actions.length, completedAt: new Date().toISOString(),
      }].slice(-20);
      await this.updateStorage({ cleanupHistory: history,
        lastMeasurement: await measureProjectStorage(this.storageLayout()) }, true);
    }
    return result;
  }

  private async runStage(name: ProjectAnalysisStageName): Promise<void> {
    const diskCheck = await checkProjectDisk(this.storageLayout(), this.storagePolicy(), name,
      this.analysisByteSize());
    await this.updateStorage({ lastDiskCheck: diskCheck });
    if (!diskCheck.allowed) throw new Error(`PROJECT_DISK_SPACE: ${diskCheck.reason}`);
    let stage = this.stage(name);
    let job = stage.jobId === undefined ? null : this.index.job(stage.jobId);
    const priorItems = job === null ? [] : this.index.jobItems(job.jobId);
    const priorFailed = priorItems.some((item) => terminalItemState(item.state) && item.state !== "completed");
    if (job === null || job.state === "failed" || job.state === "cancelled" || priorFailed) {
      const items = this.stageItems(name);
      if (items.length === 0) throw new Error(`Pipeline stage ${name} has no work items`);
      job = this.supervisor.submit({ kind: "project-analysis-stage", priority: stagePriority(name),
        timeoutMs: stageTimeout(name), maxAttempts: stageAttempts(name), items });
      stage = { name, state: "queued", jobId: job.jobId, startedAt: new Date().toISOString() };
      await this.replaceStage(name, stage);
    }
    await this.replaceStage(name, { ...stage, state: "running" });
    job = await this.supervisor.waitForJob(job.jobId, stageTimeout(name) * 2 + 60_000);
    const items = this.index.jobItems(job.jobId);
    const unsuccessful = items.filter((item) => item.state !== "completed");
    if (unsuccessful.length > 0) {
      throw new Error(`${name} failed for ${unsuccessful.map((item) =>
        `${this.itemLabel(item.itemKey)}:${jobItemFailure(item)}`).join(", ")}`);
    }
    const resultHashes = items.map((item) => requiredResultKey(item));
    if (name === "inspect") await this.acceptInspection(resultHashes[0]!);
    else if (name === "profile") await this.acceptProfiles(items);
    else if (name === "application-cfg") {
      await this.updateManifest({ applicationCfgResultObjectHash: resultHashes[0]! });
    }
    const { error: _error, ...completedStage } = this.stage(name);
    const outputByteSize = await measureAnalysisStageBytes(this.storageLayout(), name);
    await this.replaceStage(name, { ...completedStage, state: "completed", resultObjectHashes: resultHashes,
      outputByteSize, completedAt: new Date().toISOString() });
  }

  private stageItems(name: ProjectAnalysisStageName): readonly {
    readonly itemKey: string; readonly request: Readonly<Record<string, unknown>> }[] {
    const common = { schemaVersion: 1, projectRoot: this.service.root,
      pipelineId: this.manifestValue.pipelineId, stage: name };
    if (name === "inspect") return [{ itemKey: "package", request: { ...common,
      inputPath: this.service.artifacts.objectPath(this.manifestValue.root.artifactId),
      inputKind: this.manifestValue.root.inputKind, sourceName: this.manifestValue.root.sourceName } }];
    const perAbc = this.manifestValue.abcArtifacts.map((abc) => ({ itemKey: abc.occurrenceId,
      request: { ...common, ...this.abcRequest(abc) } }));
    if (name === "application-cfg") return [{ itemKey: "application", request: { ...common,
      package: { artifactId: this.manifestValue.root.artifactId, byteSize: this.manifestValue.root.byteSize,
        kind: this.manifestValue.packageKind ?? this.manifestValue.root.inputKind },
      abcs: this.manifestValue.abcArtifacts.map((abc) => this.abcRequest(abc)) } }];
    if (name === "index") return [{ itemKey: "project-index", request: { ...common,
      databasePath: this.index.path, abcs: this.manifestValue.abcArtifacts.map((abc) => this.abcRequest(abc)) } }];
    return perAbc;
  }

  private abcRequest(abc: ProjectAnalysisAbc): Readonly<Record<string, unknown>> {
    const root = join(this.analysisRoot(), "abc", abc.occurrenceId);
    return {
      occurrenceId: abc.occurrenceId,
      occurrencePath: abc.occurrencePath,
      artifactId: abc.artifactId,
      inputPath: this.service.artifacts.objectPath(abc.artifactId),
      abcRoot: root,
      rawDirectory: join(root, "raw"),
      cfgDirectory: join(root, "cfg"),
      sirDirectory: join(root, "sir"),
      moduleBindingsPath: join(root, "module-bindings.json"),
      recoveryContextPath: join(root, "recovery-context.json"),
      sourceUnitCatalogPath: join(root, "source-units.json"),
      sourceDirectory: join(root, "source-project"),
      ...(abc.profileId === undefined ? {} : { profileId: abc.profileId }),
    };
  }

  private async acceptInspection(resultHash: string): Promise<void> {
    const result = await this.readResult<ProjectInspectionResult>(resultHash);
    if (result.schemaVersion !== 1 || result.kind !== "project-inspection" || !Array.isArray(result.abcArtifacts)) {
      throw new Error("Inspection worker returned an invalid project-inspection result");
    }
    const state = await this.service.state();
    const existing = state.occurrences.filter((item) => item.parentOccurrenceId === this.manifestValue.root.occurrenceId);
    const abcs: ProjectAnalysisAbc[] = [];
    for (const descriptor of result.abcArtifacts) {
      if (descriptor.direct) {
        abcs.push({ occurrenceId: this.manifestValue.root.occurrenceId,
          occurrencePath: descriptor.path, artifactId: this.manifestValue.root.artifactId,
          byteSize: this.manifestValue.root.byteSize });
        continue;
      }
      const prior = existing.find((item) => item.entryOrdinal === descriptor.ordinal &&
        item.sourcePath === descriptor.artifact.path);
      if (prior !== undefined) {
        const artifact = state.artifacts[prior.artifactId];
        if (artifact === undefined) throw new Error(`Imported ABC artifact is missing: ${prior.artifactId}`);
        abcs.push({ occurrenceId: prior.occurrenceId, occurrencePath: descriptor.artifact.path,
          artifactId: artifact.artifactId, byteSize: artifact.byteSize });
        continue;
      }
      const bytes = await readArtifact(this.service.artifacts.objectPath(this.manifestValue.root.artifactId),
        descriptor.artifact);
      const imported = await this.service.importBytes(bytes, descriptor.artifact.path, {
        parentOccurrenceId: this.manifestValue.root.occurrenceId, entryOrdinal: descriptor.ordinal,
        mediaKind: "application/vnd.ark.abc",
      });
      this.index.upsertArtifact({ artifactId: imported.artifact.artifactId, objectHash: imported.artifact.objectHash,
        byteSize: imported.artifact.byteSize, mediaKind: imported.artifact.mediaKind });
      this.index.upsertOccurrence(occurrenceRecord(imported.occurrence));
      abcs.push({ occurrenceId: imported.occurrence.occurrenceId, occurrencePath: descriptor.artifact.path,
        artifactId: imported.artifact.artifactId, byteSize: imported.artifact.byteSize });
    }
    if (abcs.length === 0) throw new Error("Imported package contains no ABC artifacts");
    await this.updateManifest({ packageKind: result.packageKind, packageSummaryObjectHash: resultHash,
      abcArtifacts: abcs });
  }

  private async acceptProfiles(items: readonly JobItemRecord[]): Promise<void> {
    const byOccurrence = new Map<string, ProfileWorkerResult>();
    for (const item of items) {
      const result = await this.readResult<ProfileWorkerResult>(requiredResultKey(item));
      if (result.schemaVersion !== 1 || result.kind !== "project-profile" || result.status !== "ready") {
        throw new Error(`Profile worker returned an invalid result for ${item.itemKey}`);
      }
      byOccurrence.set(item.itemKey, result);
    }
    await this.updateManifest({ abcArtifacts: this.manifestValue.abcArtifacts.map((abc) => {
      const profile = byOccurrence.get(abc.occurrenceId);
      if (profile === undefined) throw new Error(`Profile result is missing for ${abc.occurrenceId}`);
      return { ...abc, abcVersion: profile.abcVersion, profileId: profile.profileId };
    }) });
  }

  private async readResult<T>(hash: string): Promise<T> {
    return JSON.parse(await readFile(this.service.artifacts.objectPath(hash as Sha256Hash), "utf8")) as T;
  }

  private analysisRoot(): string {
    return join(this.service.root, "analyses", this.manifestValue.pipelineId);
  }

  private itemLabel(itemKey: string): string {
    return this.manifestValue.abcArtifacts.find((abc) => abc.occurrenceId === itemKey)?.occurrencePath ?? itemKey;
  }

  private storagePolicy(): ProjectStoragePolicy {
    return normalizeProjectStoragePolicy(this.manifestValue.storage?.policy,
      this.manifestValue.storage === undefined ? "debug" : "standard");
  }

  private storageLayout(): StorageLayoutInput {
    return { projectRoot: this.service.root, pipelineId: this.manifestValue.pipelineId,
      occurrenceIds: this.manifestValue.abcArtifacts.map((abc) => abc.occurrenceId),
      completed: this.manifestValue.state === "completed" &&
        this.manifestValue.stages.every((stage) => stage.state === "completed") };
  }

  private analysisByteSize(): number {
    const total = this.manifestValue.abcArtifacts.reduce((sum, abc) => sum + abc.byteSize, 0);
    return total === 0 ? this.manifestValue.root.byteSize : total;
  }

  private async applyAutomaticCleanup(): Promise<void> {
    const mode = this.storagePolicy().mode;
    try {
      const result = await executeProjectCleanup(this.storageLayout(), mode);
      if (!result.allowed || result.actions.length === 0) return;
      const history = [...(this.manifestValue.storage?.cleanupHistory ?? []), {
        mode, automatic: true, reclaimedBytes: result.reclaimedBytes,
        actionCount: result.actions.length, completedAt: new Date().toISOString(),
      }].slice(-20);
      await this.updateStorage({ cleanupHistory: history,
        lastMeasurement: await measureProjectStorage(this.storageLayout()) }, true);
    } catch (error) {
      await this.updateStorage({ lastCleanupError: error instanceof Error ? error.message : String(error) });
    }
  }

  private stage(name: ProjectAnalysisStageName): ProjectAnalysisStage {
    const stage = this.manifestValue.stages.find((item) => item.name === name);
    if (stage === undefined) throw new Error(`Pipeline stage is missing: ${name}`);
    return stage;
  }

  private async replaceStage(name: ProjectAnalysisStageName, replacement: ProjectAnalysisStage): Promise<void> {
    await this.updateManifest({ stages: this.manifestValue.stages.map((stage) =>
      stage.name === name ? replacement : stage) });
  }

  private async updateManifest(changes: Partial<ProjectAnalysisManifest>): Promise<void> {
    this.manifestValue = { ...this.manifestValue, ...changes, updatedAt: new Date().toISOString() };
    await this.writeManifest();
  }

  private async updateStorage(changes: Partial<ProjectAnalysisStorageState>, clearCleanupError = false): Promise<void> {
    const current = this.manifestValue.storage ?? { policy: this.storagePolicy() };
    const storage = { ...current, ...changes };
    if (clearCleanupError) delete (storage as { lastCleanupError?: string }).lastCleanupError;
    await this.updateManifest({ storage });
  }

  private async writeManifest(): Promise<void> {
    await atomicWriteJson(pipelineManifestPath(this.service.root, this.manifestValue.pipelineId), this.manifestValue);
  }
}

function createSupervisor(index: IndexService, service: ProjectService,
                          options: CreateProjectAnalysisOptions): WorkerSupervisor {
  const definition = options.workerDefinition ?? defaultWorkerDefinition();
  return new WorkerSupervisor(index, service.artifacts, [definition], {
    maxConcurrency: 2,
    defaultTimeoutMs: 30 * 60_000,
    defaultMaxAttempts: 2,
    ...projectAnalysisMemoryLimits(),
    ...options.supervisor,
  });
}

export function projectAnalysisMemoryLimits(systemMemoryBytes = totalmem()): {
  readonly perWorkerRssLimitBytes: number;
  readonly totalRssLimitBytes: number;
} {
  const gibibyte = 1024 ** 3;
  const usable = Number.isSafeInteger(systemMemoryBytes) && systemMemoryBytes > 0 ? systemMemoryBytes : 8 * gibibyte;
  const perWorkerRssLimitBytes = Math.max(Math.floor(1.5 * gibibyte),
    Math.min(4 * gibibyte, Math.floor(usable * 0.25)));
  const totalRssLimitBytes = Math.max(perWorkerRssLimitBytes,
    Math.min(8 * gibibyte, Math.floor(usable * 0.5)));
  return { perWorkerRssLimitBytes, totalRssLimitBytes };
}

export function defaultProjectAnalysisWorkerDefinition(): WorkerDefinition {
  return defaultWorkerDefinition();
}

function defaultWorkerDefinition(): WorkerDefinition {
  const environment: Record<string, string> = {};
  for (const key of ["ARKREVERSE_RUNTIME_ROOT", "ARKREVERSE_RAW_INSPECTOR", "ARKREVERSE_ABCKIT_INSPECTOR",
    "ARKREVERSE_ARK_DISASSEMBLER"] as const) {
    const value = process.env[key]; if (value !== undefined) environment[key] = value;
  }
  if (process.versions.electron !== undefined) environment.ELECTRON_RUN_AS_NODE = "1";
  const workerPath = process.env.ARKREVERSE_ANALYSIS_STAGE_WORKER ??
    fileURLToPath(new URL("../../../../scripts/workers/project-analysis-stage-worker.mjs", import.meta.url));
  return {
    kind: "project-analysis-stage",
    executable: process.execPath,
    arguments: (request, context) => [workerPath, JSON.stringify(request), context.attemptId],
    environment,
  };
}

function pipelineManifestPath(projectRoot: string, pipelineId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(pipelineId)) throw new Error(`Invalid pipeline ID: ${pipelineId}`);
  return join(projectRoot, "analyses", pipelineId, "pipeline.json");
}

function validateManifest(value: unknown, projectId: string): ProjectAnalysisManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Pipeline manifest is not an object");
  const source = value as ProjectAnalysisManifest;
  const manifest = normalizeLegacyStages(source);
  if (manifest.schemaVersion !== 1 || manifest.kind !== "project-analysis-pipeline" ||
      manifest.projectId !== projectId || !/^[0-9a-f-]{36}$/.test(manifest.pipelineId) ||
      !Array.isArray(manifest.stages) || !Array.isArray(manifest.abcArtifacts) ||
      PROJECT_ANALYSIS_STAGES.some((name, index) => manifest.stages[index]?.name !== name)) {
    throw new Error("Pipeline manifest identity or stage order is invalid");
  }
  return manifest;
}

function normalizeLegacyStages(manifest: ProjectAnalysisManifest): ProjectAnalysisManifest {
  if (!Array.isArray(manifest.stages)) return manifest;
  const legacyStages = ["inspect", "profile", "raw-graph", "cfg", "application-cfg", "sir",
    "module-bindings", "recovery-context", "source", "index"];
  const legacy = legacyStages.every((name, index) => manifest.stages[index]?.name === name);
  if (!legacy) return manifest;
  return { ...manifest, stages: manifest.stages.map((stage) => (stage.name as string) === "raw-graph"
    ? { ...stage, name: "raw" as const } : stage) };
}

function occurrenceRecord(occurrence: ArtifactOccurrence): {
  readonly occurrenceId: string; readonly parentId: string | null; readonly artifactId: string;
  readonly entryOrdinal: number | null; readonly rawPath: string; readonly importedAt: string } {
  return { occurrenceId: occurrence.occurrenceId, parentId: occurrence.parentOccurrenceId ?? null,
    artifactId: occurrence.artifactId, entryOrdinal: occurrence.entryOrdinal ?? null,
    rawPath: occurrence.sourcePath, importedAt: occurrence.importedAt };
}

function requiredResultKey(item: JobItemRecord): string {
  if (item.resultKey === null) throw new Error(`Completed job item has no result object: ${item.itemKey}`);
  return item.resultKey;
}

function inputKindForPath(path: string): ProjectAnalysisManifest["root"]["inputKind"] {
  const extension = extname(path).toLowerCase();
  if (extension === ".abc") return "abc";
  if (extension === ".hap") return "hap";
  if (extension === ".app") return "app";
  if (extension === ".hsp") return "hsp";
  if (extension === ".zip") return "zip";
  throw new Error(`Unsupported project input extension: ${extension || "<none>"}`);
}

function mediaKindForInput(kind: ProjectAnalysisManifest["root"]["inputKind"]): string {
  return kind === "abc" ? "application/vnd.ark.abc" :
    kind === "hap" ? "application/vnd.harmony.hap" :
    kind === "app" ? "application/vnd.harmony.app" :
    kind === "hsp" ? "application/vnd.harmony.hsp" : "application/zip";
}

function stagePriority(name: ProjectAnalysisStageName): number {
  return PROJECT_ANALYSIS_STAGES.length - PROJECT_ANALYSIS_STAGES.indexOf(name);
}

function stageTimeout(name: ProjectAnalysisStageName): number {
  if (name === "inspect" || name === "profile") return 5 * 60_000;
  if (name === "application-cfg") return 15 * 60_000;
  if (name === "module-bindings") return 30 * 60_000;
  if (name === "recovery-context") return 60 * 60_000;
  return 6 * 60 * 60_000;
}

function stageAttempts(name: ProjectAnalysisStageName): number {
  return name === "inspect" || name === "profile" ? 1 : 2;
}

function terminalItemState(state: string): boolean {
  return state === "completed" || state === "failed" || state === "cancelled" || state === "timed_out";
}

function jobItemFailure(item: JobItemRecord): string {
  const message = item.error?.message;
  if (typeof message === "string" && message.length > 0) return message;
  const code = item.error?.code;
  return typeof code === "string" && code.length > 0 ? code : item.state;
}

