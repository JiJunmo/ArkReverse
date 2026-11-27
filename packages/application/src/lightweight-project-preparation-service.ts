import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, mkdir, readFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, extname, join, resolve } from "node:path";
import { AbcHeaderError, assertAbcFileNotEncrypted, assertAbcNotEncrypted, doctorAbcProfile,
  resolveNativeExecutablePath } from "@arkreverse/abckit";
import { inspectPackage, readArtifact, type PackageKind } from "@arkreverse/ingest";
import { INDEX_SCHEMA_VERSION } from "@arkreverse/index";
import { createBaselineKey } from "@arkreverse/protocol";
import { restoreRecoveryContextOrderV1, type RecoveryContextV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import type { Sha256Hash } from "@arkreverse/storage";
import { BASELINE_POLICY_VERSION, indexBaselineV2, type BaselineIndexSummary } from "./baseline-indexer.js";
import { publishHeadlessProjectContext, type HeadlessProjectArtifactV1,
  type HeadlessProjectContextV1 } from "./headless-application-service.js";
import { LightweightCatalogService } from "./lightweight-catalog-service.js";
import type { ImportedArtifact, ProjectService } from "./project-service.js";
import { ProjectImportError, ProjectImportService } from "./project-import-service.js";

const CORE_BUILD_ID = "arkreverse-core@0.4-t68";
const PARSER_PROTOCOL_ID = "raw-random-access-catalog@3";
const PRINTER_BUILD_ID = "arkreverse-printer@0.4-t68";
const PASS_CONFIG_HASH = canonicalHash({ kind: "on-demand-pass-config", version: 1, mode: "readable-js" });
const preparing = new WeakSet<ProjectService>();

export type LightweightPreparationStage = "inspect" | "import" | "catalog" | "ready" | "index" | "complete";

export interface LightweightProjectPreparationInput {
  readonly inputPath: string;
  readonly workerPath: string;
  readonly buildIndex?: boolean;
  readonly signal?: AbortSignal;
  readonly taskId?: string;
  readonly retryOf?: string;
  readonly inputArtifactId?: Sha256Hash;
  readonly recordedInputPath?: string;
  readonly inputSourcePath?: string;
}

export interface LightweightProjectPreparationProgress {
  readonly stage: LightweightPreparationStage;
  readonly artifact: number;
  readonly artifacts: number;
  readonly completed: number;
  readonly total: number;
  readonly message: string;
}

export interface LightweightPreparedArtifact {
  readonly occurrencePath: string;
  readonly abcArtifactId: Sha256Hash;
  readonly catalogArtifactId: Sha256Hash;
  readonly recoveryContextArtifactId: Sha256Hash;
  readonly sourceUnits: number;
  readonly classes: number;
  readonly functions: number;
  readonly baseline: BaselineIndexSummary | null;
}

export interface LightweightProjectPreparationResult {
  readonly schemaVersion: 1;
  readonly kind: "lightweight-project-preparation";
  readonly projectId: string;
  readonly context: HeadlessProjectContextV1;
  readonly artifacts: readonly LightweightPreparedArtifact[];
  readonly directoryReadyBeforeIndex: true;
  readonly completedAt: string;
}

interface AbcInput {
  readonly occurrencePath: string;
  readonly imported: ImportedArtifact;
}

interface PendingArtifact {
  readonly input: AbcInput;
  readonly descriptor: HeadlessProjectArtifactV1;
  readonly catalogArtifactId: Sha256Hash;
  readonly recoveryContextArtifactId: Sha256Hash;
  readonly sourceUnits: number;
  readonly classes: number;
  readonly functions: number;
  readonly catalog: Awaited<ReturnType<LightweightCatalogService["build"]>>["catalog"];
  readonly recoveryContext: RecoveryContextV1;
  readonly profileBuildId: string;
  readonly parserBuildId: string;
}

/** Creates the default baseline/on-demand project without materializing legacy analysis layers. */
export class LightweightProjectPreparationService {
  constructor(private readonly project: ProjectService,
              private readonly catalogService = new LightweightCatalogService()) {}

  async prepare(input: LightweightProjectPreparationInput,
                onProgress?: (value: LightweightProjectPreparationProgress) => void):
  Promise<LightweightProjectPreparationResult> {
    if (this.project.readOnly) throw new Error("PROJECT_READ_ONLY: Cannot prepare a read-only project");
    if (preparing.has(this.project)) throw new ProjectImportError("IMPORT_BUSY", "Project preparation is already running");
    const release = this.project.beginMutation("project preparation");
    preparing.add(this.project);
    let temporary: string | undefined;
    try {
      if (input.inputArtifactId !== undefined) {
        const state = await this.project.state();
        const occurrence = state.occurrences.find(item => item.artifactId === input.inputArtifactId && item.parentOccurrenceId === undefined);
        const artifact = state.artifacts[input.inputArtifactId];
        if (occurrence === undefined || artifact === undefined) throw new Error("Stored input artifact is missing");
        await this.project.artifacts.verify(artifact);
        temporary = join(this.project.root, "tmp", `retry-${randomUUID()}`); await mkdir(temporary, { recursive: true });
        const path = join(temporary, basename(occurrence.sourcePath));
        const sourceObjectPath = this.project.artifacts.objectPath(input.inputArtifactId);
        try { await link(sourceObjectPath, path); } catch { await copyFile(sourceObjectPath, path); }
        input = { ...input, inputPath: path, recordedInputPath: input.inputPath };
      }
      return await this.prepareExclusive(input, onProgress);
    } finally { preparing.delete(this.project); release(); if (temporary !== undefined) await rm(temporary, { recursive: true, force: true }); }
  }

  async reindex(input: { readonly workerPath: string; readonly signal?: AbortSignal },
                onProgress?: (value: LightweightProjectPreparationProgress) => void):
  Promise<{ readonly projectId: string; readonly baselines: readonly BaselineIndexSummary[] }> {
    if (this.project.readOnly) throw new Error("PROJECT_READ_ONLY: Cannot index a read-only project");
    if (preparing.has(this.project)) throw new ProjectImportError("IMPORT_BUSY", "Project preparation is already running");
    const release = this.project.beginMutation("project reindex");
    preparing.add(this.project);
    try {
      const workerPath = resolveNativeExecutablePath(resolve(input.workerPath));
      const parserBuildId = await hashParser(workerPath);
      const context = JSON.parse(await readFile(join(this.project.root, ".arkreverse", "headless-context.json"), "utf8")) as HeadlessProjectContextV1;
      const database = await this.project.openIndex();
      const summaries: BaselineIndexSummary[] = [];
      const nextDescriptors: HeadlessProjectArtifactV1[] = [];
      try {
        for (let index = 0; index < context.artifacts.length; index += 1) {
          const descriptor = context.artifacts[index]!;
          throwIfAborted(input.signal);
          const abcPath = this.project.artifacts.objectPath(descriptor.abcArtifactId);
          const catalog = JSON.parse(await readFile(this.project.artifacts.objectPath(descriptor.catalogArtifactId), "utf8")) as PendingArtifact["catalog"];
          const recoveryContext = descriptor.recoveryContextArtifactId === undefined
            ? undefined
            : restoreRecoveryContextOrderV1(
              JSON.parse(await readFile(this.project.artifacts.objectPath(descriptor.recoveryContextArtifactId), "utf8")) as RecoveryContextV1,
            );
          const profileBuildId = descriptor.cacheIdentity.semanticsBuildId;
          const summary = await indexBaselineV2(database, {
            abcPath,
            catalog,
            ...(recoveryContext === undefined ? {} : { recoveryContext }),
            profileBuildId,
            parserBuildId,
            workerPath,
            resume: true,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          }, value => onProgress?.(progress("index", index + 1, context.artifacts.length,
            value.completedFunctions, value.totalFunctions, `Indexing artifact ${index + 1}/${context.artifacts.length}`)));
          summaries.push(summary);
          nextDescriptors.push({
            ...descriptor,
            baselinePolicyVersion: BASELINE_POLICY_VERSION,
            cacheIdentity: { ...descriptor.cacheIdentity, baselineKey: summary.baselineKey },
          });
        }
      } finally { database.close(); }
      await publishHeadlessProjectContext(this.project, nextDescriptors);
      onProgress?.(progress("complete", context.artifacts.length, context.artifacts.length,
        context.artifacts.length, context.artifacts.length, "Baseline index complete"));
      return { projectId: this.project.manifest.projectId, baselines: summaries };
    } finally { preparing.delete(this.project); release(); }
  }

  private async prepareExclusive(input: LightweightProjectPreparationInput,
    onProgress?: (value: LightweightProjectPreparationProgress) => void): Promise<LightweightProjectPreparationResult> {
    const inputPath = resolve(input.inputPath); const workerPath = resolveNativeExecutablePath(resolve(input.workerPath));
    const decision = await new ProjectImportService(this.project).assertInput(inputPath, input.signal);
    const run = await this.project.beginRun({ kind: "lightweight-baseline-v1",
      config: { inputPath: input.recordedInputPath ?? inputPath, inputSourcePath: input.inputSourcePath ?? input.recordedInputPath ?? inputPath,
        inputIdentity: decision.inputIdentity, buildIndex: input.buildIndex !== false,
        retryKind: "restart-preparation-with-index-checkpoints", taskId: input.taskId ?? null, retryOf: input.retryOf ?? null } });
    try {
      onProgress?.(progress("inspect", 0, 0, 0, 1, "Inspecting package"));
      throwIfAborted(input.signal);
      const abcs = await this.importAbcs(inputPath, decision.inputIdentity,
        input.inputSourcePath ?? input.recordedInputPath ?? inputPath, input.signal, onProgress);
      if (abcs.length === 0) throw new Error("Imported package contains no ABC artifacts");
      const parserBuildId = await hashParser(workerPath);
      const pending: PendingArtifact[] = [];
      for (let index = 0; index < abcs.length; index += 1) {
        const abc = abcs[index]!; throwIfAborted(input.signal);
        const abcPath = this.project.artifacts.objectPath(abc.imported.artifact.artifactId);
        const doctor = await doctorAbcProfile(abcPath, { rawBackendPath: workerPath, requiredBackends: ["raw"] });
        if (doctor.status !== "ready" || doctor.profileBuildId === null) {
          throw new Error(`ABC profile is not ready for ${abc.occurrencePath}: ${doctor.diagnostics
            .map(item => item.message).join("; ")}`);
        }
        const built = await this.catalogService.build(abcPath, { workerPath,
          ...(input.signal === undefined ? {} : { signal: input.signal }) }, value => onProgress?.(progress(
            "catalog", index + 1, abcs.length, value.recovery?.completedSourceUnits ?? value.completedRecords,
            value.recovery?.totalSourceUnits ?? value.totalRecords,
            `${value.recovery === undefined ? "Cataloguing" : "Recovering initializer facts for"} ${abc.occurrencePath} (${value.functions} functions)`)));
        if (built.catalog.artifactId !== abc.imported.artifact.artifactId) {
          throw new Error(`Imported ABC identity changed: ${abc.occurrencePath}`);
        }
        const [catalogImport, recoveryImport] = [
          await this.project.importBytes(jsonBytes(built.catalog), `arkreverse:catalog:${built.catalog.catalogId}`,
            { mediaKind: "application/vnd.arkreverse.source-unit-catalog+json" }),
          await this.project.importBytes(jsonBytes(built.recoveryContext),
            `arkreverse:recovery-context:${built.recoveryContext.contextId}`,
            { mediaKind: "application/vnd.arkreverse.recovery-context+json" }),
        ];
        const baselineKey = createBaselineKey({ artifactId: built.catalog.artifactId,
          profileBuildId: doctor.profileBuildId, parserBuildId, catalogSchemaVersion: built.catalog.schemaVersion,
          indexSchemaVersion: INDEX_SCHEMA_VERSION, baselinePolicyVersion: BASELINE_POLICY_VERSION });
        pending.push({ input: abc, catalog: built.catalog, recoveryContext: built.recoveryContext,
          catalogArtifactId: catalogImport.artifact.artifactId,
          recoveryContextArtifactId: recoveryImport.artifact.artifactId,
          sourceUnits: built.catalog.counts.sourceUnits, classes: built.catalog.counts.classes,
          functions: built.catalog.counts.functions, profileBuildId: doctor.profileBuildId, parserBuildId,
          descriptor: { abcArtifactId: abc.imported.artifact.artifactId,
            baselinePolicyVersion: BASELINE_POLICY_VERSION,
            recoveryEvidence: built.recoveryEvidence,
            catalogArtifactId: catalogImport.artifact.artifactId,
            recoveryContextArtifactId: recoveryImport.artifact.artifactId,
            cacheIdentity: { baselineKey,
              packageContextHash: "sha256:" + "0".repeat(64), coreBuildId: CORE_BUILD_ID,
              semanticsBuildId: doctor.profileBuildId, recoveryRulesBuildId: doctor.profileBuildId,
              passConfigHash: PASS_CONFIG_HASH, printerBuildId: PRINTER_BUILD_ID, sourceMode: "readable-js" } } });
      }
      const packageContextHash = canonicalHash({ kind: "headless-package-context", version: 1,
        artifacts: pending.map(item => ({ artifactId: item.descriptor.abcArtifactId,
          catalogId: item.catalog.catalogId, recoveryContextArtifactId: item.recoveryContextArtifactId })) });
      const descriptors = pending.map(item => ({ ...item.descriptor,
        cacheIdentity: { ...item.descriptor.cacheIdentity, packageContextHash } }));
      const context = await publishHeadlessProjectContext(this.project, descriptors);
      onProgress?.(progress("ready", pending.length, pending.length, pending.length, pending.length,
        "Source directory is ready; global index can continue independently"));

      const baselines = new Map<string, BaselineIndexSummary>();
      if (input.buildIndex !== false) {
        const database = await this.project.openIndex();
        try {
          for (let index = 0; index < pending.length; index += 1) {
            const item = pending[index]!; throwIfAborted(input.signal);
            const summary = await indexBaselineV2(database, {
              abcPath: this.project.artifacts.objectPath(item.input.imported.artifact.artifactId),
              catalog: item.catalog, recoveryContext: item.recoveryContext,
              profileBuildId: item.profileBuildId, parserBuildId: item.parserBuildId,
              workerPath, resume: true, ...(input.signal === undefined ? {} : { signal: input.signal }),
            }, value => onProgress?.(progress("index", index + 1, pending.length,
              value.completedFunctions, value.totalFunctions, `Indexing ${item.input.occurrencePath}`)));
            baselines.set(item.descriptor.abcArtifactId, summary);
          }
        } finally { database.close(); }
      }
      const artifacts = pending.map((item): LightweightPreparedArtifact => ({
        occurrencePath: item.input.occurrencePath, abcArtifactId: item.descriptor.abcArtifactId,
        catalogArtifactId: item.catalogArtifactId, recoveryContextArtifactId: item.recoveryContextArtifactId,
        sourceUnits: item.sourceUnits, classes: item.classes, functions: item.functions,
        baseline: baselines.get(item.descriptor.abcArtifactId) ?? null,
      }));
      await this.project.completeRun(run.runId, artifacts.flatMap(item =>
        [item.catalogArtifactId, item.recoveryContextArtifactId]));
      onProgress?.(progress("complete", artifacts.length, artifacts.length, artifacts.length, artifacts.length,
        "Lightweight preparation complete"));
      return { schemaVersion: 1, kind: "lightweight-project-preparation",
        projectId: this.project.manifest.projectId, context, artifacts,
        directoryReadyBeforeIndex: true, completedAt: new Date().toISOString() };
    } catch (error) {
      if (input.signal?.aborted === true) await this.project.cancelRun(run.runId);
      else await this.project.failRun(run.runId,
        error instanceof AbcHeaderError && error.code === "ABC_ENCRYPTED" ? error.code : "LIGHTWEIGHT_PREPARATION_FAILED",
        error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async importAbcs(inputPath: string, expectedIdentity: Sha256Hash, sourcePath: string, signal: AbortSignal | undefined,
                           onProgress?: (value: LightweightProjectPreparationProgress) => void): Promise<AbcInput[]> {
    const extension = extname(inputPath).toLowerCase();
    const staged = await this.project.artifacts.putFile(inputPath);
    throwIfAborted(signal);
    if (staged.artifactId !== expectedIdentity) throw Object.assign(new Error("INPUT_CHANGED: 输入在导入过程中发生变化，请重新导入；已有项目结果保持不变。"), { code: "INPUT_CHANGED" });
    const immutablePath = this.project.artifacts.objectPath(staged.artifactId);
    if (extension === ".abc") {
      throwIfAborted(signal);
      await assertAbcFileNotEncrypted(immutablePath, basename(sourcePath));
      const imported = await this.project.registerStoredArtifact(staged, sourcePath, { mediaKind: "application/vnd.ark.abc" });
      onProgress?.(progress("import", 1, 1, 1, 1, "Imported ABC"));
      return [{ occurrencePath: basename(sourcePath), imported }];
    }
    const packageKind = inputPackageKind(extension);
    const inspection = await inspectPackage(immutablePath, { packageKind });
    const descriptors = inspection.package.artifacts.filter(item => item.kind === "abc");
    const bytecodePaths = new Set(inspection.package.artifacts
      .filter(item => item.kind === "abc" || item.kind === "nested-package").map(item => item.path));
    const protectedEntry = inspection.package.diagnostics.find(item => item.code === "ARCHIVE_PROTECTED_BYTECODE" ||
      (item.code === "ARCHIVE_ENCRYPTED_ENTRY" && item.path !== undefined && bytecodePaths.has(item.path)));
    if (protectedEntry !== undefined) {
      const reason = protectedEntry.code === "ARCHIVE_PROTECTED_BYTECODE"
        ? `检测到应用字节码已加密（加密标记：${protectedEntry.path}）`
        : `分析所需的条目已加密（${protectedEntry.path}）`;
      throw new AbcHeaderError("ABC_ENCRYPTED", `${reason}，已停止逆向分析。请使用未加密的安装包。`);
    }
    const root = await this.project.registerStoredArtifact(staged, sourcePath, { mediaKind: mediaKind(packageKind) });
    const output: AbcInput[] = [];
    for (let index = 0; index < descriptors.length; index += 1) {
      throwIfAborted(signal); const descriptor = descriptors[index]!;
      const bytes = await readArtifact(immutablePath, descriptor);
      assertAbcNotEncrypted(bytes, descriptor.path);
      const imported = await this.project.importBytes(bytes, descriptor.path, {
        parentOccurrenceId: root.occurrence.occurrenceId, entryOrdinal: index,
        mediaKind: "application/vnd.ark.abc",
      });
      output.push({ occurrencePath: descriptor.path, imported });
      onProgress?.(progress("import", index + 1, descriptors.length, index + 1, descriptors.length,
        `Imported ${descriptor.path}`));
    }
    return output;
  }
}

function inputPackageKind(extension: string): Exclude<PackageKind, "directory"> {
  if (extension === ".hap") return "hap";
  if (extension === ".app") return "app";
  if (extension === ".hsp") return "hsp";
  if (extension === ".zip") return "zip";
  throw new Error(`Unsupported project input extension: ${extension || "<none>"}`);
}

function mediaKind(kind: PackageKind): string {
  return kind === "hap" ? "application/vnd.harmony.hap" : kind === "app" ? "application/vnd.harmony.app" :
    kind === "hsp" ? "application/vnd.harmony.hsp" : "application/zip";
}

function jsonBytes(value: unknown): Buffer { return Buffer.from(`${JSON.stringify(value)}\n`, "utf8"); }

async function hashParser(path: string): Promise<string> {
  const hash = createHash("sha256"); hash.update(PARSER_PROTOCOL_ID);
  await new Promise<void>((resolveHash, rejectHash) => {
    const input = createReadStream(path);
    input.on("data", chunk => hash.update(chunk)); input.once("error", rejectHash); input.once("end", resolveHash);
  });
  return `sha256:${hash.digest("hex")}`;
}

function progress(stage: LightweightPreparationStage, artifact: number, artifacts: number,
                  completed: number, total: number, message: string): LightweightProjectPreparationProgress {
  return { stage, artifact, artifacts, completed, total, message };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw signal.reason ?? new Error("Lightweight project preparation cancelled");
}
