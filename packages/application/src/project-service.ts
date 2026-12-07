import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { IndexService } from "@arkreverse/index";
import { projectInputIdentities } from "./project-import-service.js";
import {
  ArtifactStore,
  CodeCacheStore,
  ProjectStore,
  type AnalysisRunRecord,
  type ArtifactOccurrence,
  type ArtifactRef,
  type CreateProjectOptions,
  type OpenProjectOptions,
  type ProjectManifest,
  type ProjectState,
  type Sha256Hash,
  type StoredArtifact,
} from "@arkreverse/storage";

export interface ImportArtifactOptions {
  readonly mediaKind?: string;
  readonly sourcePath?: string;
  readonly parentOccurrenceId?: string;
  readonly entryOrdinal?: number;
}

export interface ImportedArtifact {
  readonly artifact: StoredArtifact;
  readonly occurrence: ArtifactOccurrence;
  readonly deduplicated: boolean;
}

export class ProjectService {
  private mutation: string | null = null;
  readonly artifacts: ArtifactStore;
  readonly codeCache: CodeCacheStore;

  private constructor(private readonly project: ProjectStore) {
    this.artifacts = new ArtifactStore(project.layout.root, project.readOnly);
    this.codeCache = new CodeCacheStore(project.layout.root, { readOnly: project.readOnly });
  }

  static async create(directory: string, options: CreateProjectOptions = {}): Promise<ProjectService> {
    const project = await ProjectStore.create(directory, options);
    const service = new ProjectService(project);
    await service.artifacts.initialize();
    await service.codeCache.initialize();
    return service;
  }

  static async open(directory: string, options: OpenProjectOptions = {}): Promise<ProjectService> {
    const project = await ProjectStore.open(directory, options);
    const service = new ProjectService(project);
    await service.artifacts.initialize();
    await service.codeCache.initialize();
    if (!service.readOnly) {
      try { const { recoverProjectCleanup } = await import("./project-cleanup-service.js"); await recoverProjectCleanup(service.root); }
      catch (error) { await project.close(); throw error; }
    }
    return service;
  }
  static async openForAnalysis(directory: string, options: OpenProjectOptions = {}): Promise<ProjectService> {
    if (options.readOnly === true) return this.open(directory, options);
    const probe = await this.open(directory, { readOnly: true });
    let legacyMixed = false;
    try {
      const inputs = projectInputIdentities(await probe.state());
      if (inputs.length > 1) {
        legacyMixed = !(await isManagedMultiPackageProject(probe.root));
      }
    } finally { await probe.close(); }
    return this.open(directory, { ...options, readOnly: legacyMixed });
  }

  get manifest(): ProjectManifest {
    return this.project.manifest;
  }

  get root(): string {
    return this.project.layout.root;
  }

  get readOnly(): boolean {
    return this.project.readOnly;
  }

  beginMutation(kind: string): () => void {
    this.assertWritable();
    if (this.mutation !== null) throw Object.assign(new Error(`PROJECT_BUSY: ${this.mutation} is active`), { code: "PROJECT_BUSY" });
    this.mutation = kind; let released = false;
    return () => { if (!released) { released = true; this.mutation = null; } };
  }

  async importFile(path: string, options: ImportArtifactOptions = {}): Promise<ImportedArtifact> {
    this.assertWritable();
    const sourcePath = resolve(options.sourcePath ?? path);
    const ref = await this.artifacts.putFile(path);
    return this.commitImport(ref, sourcePath, options);
  }

  async importBytes(contents: Uint8Array, sourcePath: string, options: Omit<ImportArtifactOptions, "sourcePath"> = {}): Promise<ImportedArtifact> {
    this.assertWritable();
    const ref = await this.artifacts.putBytes(contents);
    return this.commitImport(ref, sourcePath, options);
  }
  /** Register a ref returned by this project's ArtifactStore after staging an immutable input. */
  async registerStoredArtifact(ref: ArtifactRef, sourcePath: string,
    options: Omit<ImportArtifactOptions, "sourcePath"> = {}): Promise<ImportedArtifact> {
    this.assertWritable(); return this.commitImport(ref, sourcePath, options);
  }

  async state(): Promise<ProjectState> {
    return this.project.readState();
  }

  async beginRun(input: {
    readonly kind: string;
    readonly artifactIds?: readonly Sha256Hash[];
    readonly config?: Readonly<Record<string, unknown>>;
  }): Promise<AnalysisRunRecord> {
    this.assertWritable();
    return this.project.beginRun(input);
  }

  async completeRun(runId: string, resultArtifactIds: readonly Sha256Hash[] = []): Promise<AnalysisRunRecord> {
    this.assertWritable();
    return this.project.finishRun(runId, "completed", { resultArtifactIds });
  }

  async failRun(runId: string, code: string, message: string): Promise<AnalysisRunRecord> {
    this.assertWritable();
    return this.project.finishRun(runId, "failed", { failure: { code, message } });
  }

  async cancelRun(runId: string): Promise<AnalysisRunRecord> {
    this.assertWritable();
    return this.project.finishRun(runId, "cancelled");
  }

  async runs(): Promise<readonly AnalysisRunRecord[]> {
    return this.project.listRuns();
  }

  async pruneUnreferencedArtifacts(expectedRevision: number, ids: readonly Sha256Hash[]): Promise<void> {
    await this.project.pruneUnreferencedArtifacts(expectedRevision, ids);
  }

  async openIndex(): Promise<IndexService> {
    return IndexService.open(join(this.root, "index.sqlite"), {
      projectId: this.manifest.projectId,
      readOnly: this.readOnly,
      allowMissing: this.readOnly,
      migrationBackupDirectory: this.project.layout.migrationBackups,
    });
  }

  async exportArtifact(ref: ArtifactRef, destination: string, overwrite = false): Promise<void> {
    await this.artifacts.export(ref, destination, overwrite);
  }

  async close(): Promise<void> {
    await this.project.close();
  }

  private async commitImport(
    ref: ArtifactRef,
    sourcePath: string,
    options: Omit<ImportArtifactOptions, "sourcePath">,
  ): Promise<ImportedArtifact> {
    const before = await this.project.readState();
    const createdAt = new Date().toISOString();
    const artifact: StoredArtifact = {
      ...ref,
      mediaKind: options.mediaKind ?? "application/octet-stream",
      createdAt: before.artifacts[ref.artifactId]?.createdAt ?? createdAt,
    };
    const occurrence: ArtifactOccurrence = {
      occurrenceId: randomUUID(),
      artifactId: ref.artifactId,
      sourcePath,
      importedAt: createdAt,
      ...(options.parentOccurrenceId === undefined ? {} : { parentOccurrenceId: options.parentOccurrenceId }),
      ...(options.entryOrdinal === undefined ? {} : { entryOrdinal: options.entryOrdinal }),
    };
    await this.project.recordArtifact(artifact, occurrence);
    return { artifact, occurrence, deduplicated: before.artifacts[ref.artifactId] !== undefined };
  }

  private assertWritable(): void {
    if (this.readOnly) throw new Error("PROJECT_READ_ONLY: Project session is read-only");
  }
}

async function isManagedMultiPackageProject(root: string): Promise<boolean> {
  try {
    const raw = JSON.parse(await readFile(join(root, ".arkreverse", "headless-context.json"), "utf8")) as {
      readonly workspaceLink?: unknown;
      readonly artifacts?: readonly { readonly packageMeta?: unknown }[];
    };
    return raw.workspaceLink !== undefined || (Array.isArray(raw.artifacts) && raw.artifacts.some(item => item.packageMeta !== undefined));
  } catch {
    return false;
  }
}
