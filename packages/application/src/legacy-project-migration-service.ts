import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { executeProjectCleanup, planProjectCleanup, type ProjectCleanupAction,
  type ProjectStorageMode, type StorageLayoutInput } from "./project-storage-policy.js";
import { ProjectAnalysisPipeline, type ProjectAnalysisManifest } from "./project-analysis-pipeline.js";
import type { ProjectService } from "./project-service.js";

export interface LegacyMigrationPipelinePlan {
  readonly pipelineId: string;
  readonly inputName: string;
  readonly state: ProjectAnalysisManifest["state"];
  readonly sourceReady: boolean;
  readonly indexReady: boolean;
  readonly reusable: boolean;
  readonly reason: string | null;
  readonly reclaimableBytes: number;
  readonly actions: readonly ProjectCleanupAction[];
  readonly recoveryArtifactPath: string | null;
}

export interface LegacyMigrationPlanV1 {
  readonly schemaVersion: 1;
  readonly kind: "legacy-project-migration-plan";
  readonly planId: string;
  readonly projectId: string;
  readonly mode: Exclude<ProjectStorageMode, "debug">;
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly pipelines: readonly LegacyMigrationPipelinePlan[];
  readonly reclaimableBytes: number;
  readonly preservedFiles: number;
  readonly preservedBytes: number;
  readonly preservedDigest: string;
  readonly createdAt: string;
}

export interface LegacyMigrationExecutionV1 {
  readonly schemaVersion: 1;
  readonly kind: "legacy-project-migration-execution";
  readonly migrationId: string;
  readonly planId: string;
  readonly projectId: string;
  readonly mode: Exclude<ProjectStorageMode, "debug">;
  readonly reclaimedBytes: number;
  readonly removedPaths: number;
  readonly preservedDigestBefore: string;
  readonly preservedDigestAfter: string;
  readonly verified: true;
  readonly reportPath: string;
  readonly metadataBackupPath: string;
  readonly recovery: "rebuild-from-stored-input";
  readonly completedAt: string;
}

interface Fingerprint {
  readonly files: number;
  readonly bytes: number;
  readonly digest: string;
}

/** Explicit preview/execute bridge for old full-materialization projects. */
export class LegacyProjectMigrationService {
  constructor(private readonly project: ProjectService) {}

  async plan(input: { readonly mode?: Exclude<ProjectStorageMode, "debug">;
    readonly pipelineId?: string } = {}): Promise<LegacyMigrationPlanV1> {
    const mode = input.mode ?? "standard";
    const manifests = (await ProjectAnalysisPipeline.list(this.project))
      .filter(item => input.pipelineId === undefined || item.pipelineId === input.pipelineId);
    if (input.pipelineId !== undefined && manifests.length === 0)
      throw new Error(`Pipeline not found: ${input.pipelineId}`);
    const pipelines: LegacyMigrationPipelinePlan[] = [];
    for (const manifest of manifests) pipelines.push(await this.pipelinePlan(manifest, mode));
    const selected = pipelines.filter(item => item.reusable);
    const fingerprint = await fingerprintPreserved(this.project.root,
      manifests.filter(manifest => selected.some(item => item.pipelineId === manifest.pipelineId)));
    const reason = pipelines.length === 0 ? "Project has no legacy analysis pipelines" :
      pipelines.some(item => !item.reusable) ? "One or more selected pipelines lack complete final source or index" : null;
    const unsigned = { projectId: this.project.manifest.projectId, mode,
      pipelines: pipelines.map(item => ({ pipelineId: item.pipelineId, state: item.state,
        reusable: item.reusable, reclaimableBytes: item.reclaimableBytes, actions: item.actions })),
      preservedDigest: fingerprint.digest };
    return { schemaVersion: 1, kind: "legacy-project-migration-plan", planId: hashJson(unsigned),
      projectId: this.project.manifest.projectId, mode, allowed: reason === null, reason, pipelines,
      reclaimableBytes: pipelines.reduce((sum, item) => sum + item.reclaimableBytes, 0),
      preservedFiles: fingerprint.files, preservedBytes: fingerprint.bytes,
      preservedDigest: fingerprint.digest, createdAt: new Date().toISOString() };
  }

  async execute(input: { readonly planId: string; readonly mode?: Exclude<ProjectStorageMode, "debug">;
    readonly pipelineId?: string }): Promise<LegacyMigrationExecutionV1> {
    const plan = await this.plan(input);
    if (plan.planId !== input.planId) throw new Error("MIGRATION_PLAN_STALE: project contents changed; create a new preview");
    if (!plan.allowed) throw new Error(`MIGRATION_NOT_ALLOWED: ${plan.reason ?? "preview was rejected"}`);
    const manifests = (await ProjectAnalysisPipeline.list(this.project))
      .filter(item => plan.pipelines.some(selected => selected.pipelineId === item.pipelineId));
    const before = await fingerprintPreserved(this.project.root, manifests);
    const migrationId = randomUUID();
    const backupRoot = join(this.project.root, "migration-backups", migrationId);
    const reportPath = join(backupRoot, "report.json");
    const metadataBackupPath = join(backupRoot, "metadata.json");
    const startedAt = new Date().toISOString();
    const recovery = "rebuild-from-stored-input" as const;
    await atomicWriteJson(metadataBackupPath, { schemaVersion: 1, kind: "legacy-migration-metadata-backup",
      migrationId, project: this.project.manifest, plan, pipelines: manifests, preservation: before,
      recovery, createdAt: startedAt });
    await atomicWriteJson(reportPath, { schemaVersion: 1, kind: "legacy-migration-journal", status: "executing",
      migrationId, planId: plan.planId, projectId: plan.projectId, mode: plan.mode, startedAt,
      metadataBackupPath, recovery });
    let reclaimedBytes = 0; let removedPaths = 0;
    try {
      for (const manifest of manifests) {
        const result = await executeProjectCleanup(layout(this.project.root, manifest), plan.mode);
        if (!result.allowed) throw new Error(`MIGRATION_NOT_ALLOWED: ${result.reason ?? manifest.pipelineId}`);
        reclaimedBytes += result.reclaimedBytes; removedPaths += result.actions.length;
      }
      const after = await fingerprintPreserved(this.project.root, manifests);
      if (after.digest !== before.digest || after.files !== before.files || after.bytes !== before.bytes) {
        throw new Error("MIGRATION_INTEGRITY_FAILURE: preserved source or index changed during cleanup");
      }
      const completedAt = new Date().toISOString();
      const result: LegacyMigrationExecutionV1 = { schemaVersion: 1, kind: "legacy-project-migration-execution",
        migrationId, planId: plan.planId, projectId: plan.projectId, mode: plan.mode,
        reclaimedBytes, removedPaths, preservedDigestBefore: before.digest, preservedDigestAfter: after.digest,
        verified: true, reportPath, metadataBackupPath, recovery, completedAt };
      await atomicWriteJson(reportPath, { ...result, status: "completed", startedAt,
        pipelines: plan.pipelines.map(item => ({ pipelineId: item.pipelineId, inputName: item.inputName,
          recoveryArtifactPath: item.recoveryArtifactPath, actions: item.actions })) });
      return result;
    } catch (error) {
      await atomicWriteJson(reportPath, { schemaVersion: 1, kind: "legacy-migration-journal", status: "failed",
        migrationId, planId: plan.planId, projectId: plan.projectId, mode: plan.mode, startedAt,
        failedAt: new Date().toISOString(), metadataBackupPath, recovery,
        error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  private async pipelinePlan(manifest: ProjectAnalysisManifest,
                             mode: Exclude<ProjectStorageMode, "debug">): Promise<LegacyMigrationPipelinePlan> {
    const sourceReady = manifest.state === "completed" && stageComplete(manifest, "source") &&
      await everyPath(manifest.abcArtifacts.map(abc => join(this.project.root, "analyses", manifest.pipelineId,
        "abc", abc.occurrenceId, "source-project", "manifest.json")));
    const indexReady = stageComplete(manifest, "index") && await isFile(join(this.project.root, "index.sqlite"));
    const recoveryPath = this.project.artifacts.objectPath(manifest.root.artifactId as `sha256:${string}`);
    const recoveryAvailable = await isFile(recoveryPath);
    const reusable = sourceReady && indexReady && recoveryAvailable;
    const cleanup = await planProjectCleanup(layout(this.project.root, manifest), mode);
    const reason = !sourceReady ? "Final source project is missing or incomplete" :
      !indexReady ? "Completed global index is missing" :
        !recoveryAvailable ? "Stored input artifact needed for recovery is missing" :
          !cleanup.allowed ? cleanup.reason : null;
    return { pipelineId: manifest.pipelineId, inputName: manifest.root.sourceName, state: manifest.state,
      sourceReady, indexReady, reusable: reusable && cleanup.allowed, reason,
      reclaimableBytes: cleanup.reclaimableBytes, actions: cleanup.actions,
      recoveryArtifactPath: recoveryAvailable ? relative(this.project.root, recoveryPath).split(sep).join("/") : null };
  }
}

function layout(projectRoot: string, manifest: ProjectAnalysisManifest): StorageLayoutInput {
  return { projectRoot, pipelineId: manifest.pipelineId,
    occurrenceIds: manifest.abcArtifacts.map(item => item.occurrenceId), completed: manifest.state === "completed" };
}

function stageComplete(manifest: ProjectAnalysisManifest, name: string): boolean {
  return manifest.stages.some(stage => stage.name === name && stage.state === "completed");
}

async function fingerprintPreserved(root: string,
                                    manifests: readonly ProjectAnalysisManifest[]): Promise<Fingerprint> {
  const paths = [join(root, "project.json"), join(root, "index.sqlite"), join(root, "index.sqlite-wal")];
  for (const manifest of manifests) {
    const analysis = join(root, "analyses", manifest.pipelineId); paths.push(join(analysis, "pipeline.json"));
    for (const abc of manifest.abcArtifacts) {
      const abcRoot = join(analysis, "abc", abc.occurrenceId);
      paths.push(join(abcRoot, "source-units.json"), join(abcRoot, "source-project"));
    }
  }
  const records: Array<{ path: string; bytes: number; sha256: string }> = [];
  for (const path of paths) await fingerprintPath(resolve(root), path, records);
  records.sort((left, right) => left.path.localeCompare(right.path));
  return { files: records.length, bytes: records.reduce((sum, item) => sum + item.bytes, 0),
    digest: hashJson(records) };
}

async function fingerprintPath(root: string, path: string,
                               output: Array<{ path: string; bytes: number; sha256: string }>): Promise<void> {
  const target = contained(root, path); let info;
  try { info = await lstat(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (info.isSymbolicLink()) throw new Error(`Migration refuses symbolic links: ${target}`);
  if (info.isDirectory()) {
    for (const name of (await readdir(target)).sort()) await fingerprintPath(root, join(target, name), output);
    return;
  }
  if (!info.isFile()) throw new Error(`Migration refuses non-file input: ${target}`);
  output.push({ path: relative(root, target).split(sep).join("/"), bytes: info.size,
    sha256: await hashFile(target) });
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((accept, reject) => {
    const input = createReadStream(path); input.on("data", chunk => hash.update(chunk));
    input.once("error", reject); input.once("end", accept);
  });
  return `sha256:${hash.digest("hex")}`;
}

function hashJson(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

function contained(root: string, path: string): string {
  const target = resolve(path); const relation = relative(resolve(root), target);
  if (relation === ".." || relation.startsWith(`..${sep}`) || resolve(root) === target)
    throw new Error(`Migration path escapes project: ${path}`);
  return target;
}

async function isFile(path: string): Promise<boolean> {
  try { return (await lstat(path)).isFile(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error;
  }
}

async function everyPath(paths: readonly string[]): Promise<boolean> {
  return (await Promise.all(paths.map(isFile))).every(Boolean);
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(`${JSON.stringify(value, null, 2)}\n`); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}
