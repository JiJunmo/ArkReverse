import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, mkdir, readFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, extname, join, resolve } from "node:path";
import { AbcHeaderError, assertAbcFileNotEncrypted, assertAbcNotEncrypted, doctorAbcProfile,
  resolveNativeExecutablePath } from "@arkreverse/abckit";
import { inspectPackage, readArtifact, type PackageKind } from "@arkreverse/ingest";
import { BASELINE_INDEX_SCHEMA_VERSION } from "@arkreverse/index";
import { createBaselineKey } from "@arkreverse/protocol";
import { restoreRecoveryContextOrderV1, type RecoveryContextV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import type { SourcePackageDependency } from "@arkreverse/source";
import type { Sha256Hash } from "@arkreverse/storage";
import { BASELINE_POLICY_VERSION, indexBaselineV2, type BaselineIndexSummary } from "./baseline-indexer.js";
import { publishHeadlessProjectContext, type HeadlessPackageMetaV1, type HeadlessProjectArtifactV1,
  type HeadlessProjectContextV1, type HeadlessWorkspaceLinkV1 } from "./headless-application-service.js";
import { LightweightCatalogService } from "./lightweight-catalog-service.js";
import type { ImportedArtifact, ProjectService } from "./project-service.js";
import { ProjectImportError, ProjectImportService } from "./project-import-service.js";
import { linkWorkspacePackages, type WorkspaceLinkArtifactInput } from "./workspace-link-service.js";

const CORE_BUILD_ID = "arkreverse-core@0.4-t68";
const PARSER_PROTOCOL_ID = "raw-random-access-catalog@3";
const PRINTER_BUILD_ID = "arkreverse-printer@0.4-t68";
const PASS_CONFIG_HASH = canonicalHash({ kind: "on-demand-pass-config", version: 1, mode: "readable-js" });
const preparing = new WeakSet<ProjectService>();

export type LightweightPreparationStage = "inspect" | "import" | "catalog" | "ready" | "index" | "link" | "complete";

export interface LightweightProjectPreparationInput {
  readonly inputPath: string;
  readonly inputPaths?: readonly string[];
  readonly append?: boolean;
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
  readonly packageMeta: HeadlessPackageMetaV1;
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
      const workspaceLink = await this.relinkWorkspace(nextDescriptors, workerPath, input.signal, onProgress);
      await publishHeadlessProjectContext(this.project, nextDescriptors,
        workspaceLink === undefined ? {} : { workspaceLink });
      onProgress?.(progress("complete", context.artifacts.length, context.artifacts.length,
        context.artifacts.length, context.artifacts.length, "Baseline index complete"));
      return { projectId: this.project.manifest.projectId, baselines: summaries };
    } finally { preparing.delete(this.project); release(); }
  }

  async removePackage(input: {
    readonly rootArtifactId: string;
    readonly workerPath: string;
    readonly signal?: AbortSignal;
  }, onProgress?: (value: LightweightProjectPreparationProgress) => void): Promise<HeadlessProjectContextV1> {
    if (this.project.readOnly) throw new Error("PROJECT_READ_ONLY: Cannot modify a read-only project");
    if (preparing.has(this.project)) throw new ProjectImportError("IMPORT_BUSY", "Project preparation is already running");
    const release = this.project.beginMutation("remove package");
    preparing.add(this.project);
    try {
      const workerPath = resolveNativeExecutablePath(resolve(input.workerPath));
      const existing = await this.readExistingContext();
      if (existing === null) throw new Error("Project headless context is missing");
      const remaining = existing.artifacts.filter(item =>
        (item.packageMeta?.rootArtifactId ?? item.abcArtifactId) !== input.rootArtifactId,
      );
      if (remaining.length === existing.artifacts.length) {
        throw new Error(`PACKAGE_NOT_FOUND: 当前项目中不存在该包 (${input.rootArtifactId})`);
      }
      if (remaining.length === 0) {
        throw new Error("PACKAGE_REMOVE_LAST: 项目中至少需要保留一个包；如需清空整个项目，请删除项目。");
      }
      const workspaceLink = await this.relinkWorkspace(remaining, workerPath, input.signal, onProgress);
      const published = await publishHeadlessProjectContext(this.project, remaining,
        workspaceLink === undefined ? {} : { workspaceLink });
      onProgress?.(progress("complete", remaining.length, remaining.length, remaining.length, remaining.length, "Package removed and workspace relinked"));
      return published;
    } finally { preparing.delete(this.project); release(); }
  }

  private async readExistingContext(): Promise<HeadlessProjectContextV1 | null> {
    try {
      const raw = JSON.parse(await readFile(join(this.project.root, ".arkreverse", "headless-context.json"), "utf8")) as HeadlessProjectContextV1;
      if (raw.projectId === this.project.manifest.projectId && Array.isArray(raw.artifacts) && raw.artifacts.length > 0) {
        return raw;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async relinkWorkspace(
    descriptors: readonly HeadlessProjectArtifactV1[],
    workerPath: string,
    signal: AbortSignal | undefined,
    onProgress?: (value: LightweightProjectPreparationProgress) => void,
  ): Promise<HeadlessWorkspaceLinkV1 | undefined> {
    const workspaceContextHash = canonicalHash({
      kind: "headless-workspace-context",
      version: 1,
      artifacts: descriptors.map(item => ({
        artifactId: item.abcArtifactId,
        catalogId: item.catalogArtifactId,
        recoveryContextArtifactId: item.recoveryContextArtifactId ?? null,
      })),
    });
    const linkInputs: WorkspaceLinkArtifactInput[] = await Promise.all(descriptors.map(async descriptor => {
      const catalog = JSON.parse(await readFile(this.project.artifacts.objectPath(descriptor.catalogArtifactId), "utf8")) as PendingArtifact["catalog"];
      const recoveryContext = descriptor.recoveryContextArtifactId === undefined
        ? undefined
        : restoreRecoveryContextOrderV1(
          JSON.parse(await readFile(this.project.artifacts.objectPath(descriptor.recoveryContextArtifactId), "utf8")) as RecoveryContextV1,
        );
      return {
        abcPath: this.project.artifacts.objectPath(descriptor.abcArtifactId),
        abcArtifactId: descriptor.abcArtifactId,
        baselineKey: descriptor.cacheIdentity.baselineKey,
        catalog,
        ...(recoveryContext === undefined ? {} : { recoveryContext }),
        ...(descriptor.packageMeta === undefined ? {} : {
          packageInfo: {
            bundleName: descriptor.packageMeta.bundleName,
            moduleName: descriptor.packageMeta.moduleName,
          },
        }),
      };
    }));
    const database = await this.project.openIndex();
    try {
      const linked = await linkWorkspacePackages(
        database,
        { packageContextHash: workspaceContextHash, artifacts: linkInputs, workerPath, ...(signal === undefined ? {} : { signal }) },
        p => onProgress?.(progress("link", descriptors.length, descriptors.length, p.completedUnits, Math.max(1, p.totalUnits), p.message)),
      );
      return {
        packageContextHash: workspaceContextHash,
        linkRevision: linked.revision.linkRevision,
        linkPolicyVersion: linked.revision.linkPolicyVersion,
        edgeCount: linked.edgeCount,
      };
    } finally {
      database.close();
    }
  }

  private async prepareExclusive(input: LightweightProjectPreparationInput,
    onProgress?: (value: LightweightProjectPreparationProgress) => void): Promise<LightweightProjectPreparationResult> {
    const rawInputPaths = (input.inputPaths && input.inputPaths.length > 0 ? input.inputPaths : [input.inputPath])
      .map(item => resolve(item));
    const uniqueInputPaths = [...new Set(rawInputPaths)];
    const primaryInputPath = uniqueInputPaths[0]!;
    const workerPath = resolveNativeExecutablePath(resolve(input.workerPath));
    const existingContext = await this.readExistingContext();
    const allowAppend = input.append === true || uniqueInputPaths.length > 1;
    const importService = new ProjectImportService(this.project);
    const decisions = [];
    for (const candidatePath of uniqueInputPaths) {
      const decision = await importService.assertInput(candidatePath, input.signal, { allowAppend });
      decisions.push({ path: candidatePath, decision });
    }
    const primaryDecision = decisions[0]!.decision;
    const run = await this.project.beginRun({ kind: "lightweight-baseline-v1",
      config: { inputPath: input.recordedInputPath ?? primaryInputPath,
        inputPaths: uniqueInputPaths,
        append: allowAppend,
        inputSourcePath: input.inputSourcePath ?? input.recordedInputPath ?? primaryInputPath,
        inputIdentity: primaryDecision.inputIdentity, buildIndex: input.buildIndex !== false,
        retryKind: "restart-preparation-with-index-checkpoints", taskId: input.taskId ?? null, retryOf: input.retryOf ?? null } });
    try {
      onProgress?.(progress("inspect", 0, 0, 0, 1, "Inspecting package"));
      throwIfAborted(input.signal);
      const abcs: AbcInput[] = [];
      const existingDescriptors = allowAppend && existingContext !== null ? [...existingContext.artifacts] : [];
      const existingAbcIds = new Set<string>(existingDescriptors.map(item => item.abcArtifactId));
      const activeModules = new Map<string, { readonly abcArtifactId: string; readonly packageName: string }>();
      for (const desc of existingDescriptors) {
        const meta = desc.packageMeta;
        if (meta?.bundleName && meta?.moduleName) {
          activeModules.set(`${meta.bundleName}\0${meta.moduleName}`, {
            abcArtifactId: desc.abcArtifactId,
            packageName: meta.packageName,
          });
        }
      }

      for (const item of decisions) {
        throwIfAborted(input.signal);
        const sourcePath = decisions.length === 1
          ? (input.inputSourcePath ?? input.recordedInputPath ?? item.path)
          : item.path;
        const imported = await this.importAbcs(item.path, item.decision.inputIdentity, sourcePath, input.signal, onProgress);
        for (const abc of imported) {
          const abcId = abc.imported.artifact.artifactId;
          const modKey = abc.packageMeta.bundleName && abc.packageMeta.moduleName
            ? `${abc.packageMeta.bundleName}\0${abc.packageMeta.moduleName}`
            : null;
          if (modKey) {
            const conflict = activeModules.get(modKey);
            if (conflict && conflict.abcArtifactId !== abcId) {
              throw new Error(
                `PACKAGE_CONFLICT: 当前项目已包含模块 ${abc.packageMeta.bundleName}/${abc.packageMeta.moduleName}（来自 ${conflict.packageName}），请先移除旧包后再导入新版本。`,
              );
            }
          }
          if (existingAbcIds.has(abcId)) {
            // Backfill packageMeta on legacy descriptors that lacked it
            const idx = existingDescriptors.findIndex(desc => desc.abcArtifactId === abcId);
            if (idx >= 0 && existingDescriptors[idx]!.packageMeta === undefined) {
              existingDescriptors[idx] = { ...existingDescriptors[idx]!, packageMeta: abc.packageMeta };
            }
            continue;
          }
          existingAbcIds.add(abcId);
          if (modKey) activeModules.set(modKey, { abcArtifactId: abcId, packageName: abc.packageMeta.packageName });
          abcs.push(abc);
        }
      }
      if (abcs.length === 0 && existingDescriptors.length === 0) throw new Error("Imported package contains no ABC artifacts");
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
          indexSchemaVersion: BASELINE_INDEX_SCHEMA_VERSION, baselinePolicyVersion: BASELINE_POLICY_VERSION });
        const artifactContextHash = canonicalHash({
          kind: "headless-package-context",
          version: 1,
          artifacts: [{
            artifactId: abc.imported.artifact.artifactId,
            catalogId: built.catalog.catalogId,
            recoveryContextArtifactId: recoveryImport.artifact.artifactId,
          }],
        });
        pending.push({ input: abc, catalog: built.catalog, recoveryContext: built.recoveryContext,
          catalogArtifactId: catalogImport.artifact.artifactId,
          recoveryContextArtifactId: recoveryImport.artifact.artifactId,
          sourceUnits: built.catalog.counts.sourceUnits, classes: built.catalog.counts.classes,
          functions: built.catalog.counts.functions, profileBuildId: doctor.profileBuildId, parserBuildId,
          descriptor: { abcArtifactId: abc.imported.artifact.artifactId,
            baselinePolicyVersion: BASELINE_POLICY_VERSION,
            recoveryEvidence: built.recoveryEvidence,
            packageMeta: abc.packageMeta,
            catalogArtifactId: catalogImport.artifact.artifactId,
            recoveryContextArtifactId: recoveryImport.artifact.artifactId,
            cacheIdentity: { baselineKey,
              packageContextHash: artifactContextHash, coreBuildId: CORE_BUILD_ID,
              semanticsBuildId: doctor.profileBuildId, recoveryRulesBuildId: doctor.profileBuildId,
              passConfigHash: PASS_CONFIG_HASH, printerBuildId: PRINTER_BUILD_ID, sourceMode: "readable-js" } } });
      }
      const allDescriptors: HeadlessProjectArtifactV1[] = [
        ...existingDescriptors,
        ...pending.map(item => item.descriptor),
      ];
      let context = await publishHeadlessProjectContext(this.project, allDescriptors);
      onProgress?.(progress("ready", allDescriptors.length, allDescriptors.length, allDescriptors.length, allDescriptors.length,
        "Source directory is ready; global index can continue independently"));

      const baselines = new Map<string, BaselineIndexSummary>();
      if (input.buildIndex !== false) {
        if (pending.length > 0) {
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
        if (allDescriptors.length >= 2) {
          const workspaceLink = await this.relinkWorkspace(allDescriptors, workerPath, input.signal, onProgress);
          if (workspaceLink !== undefined) {
            context = await publishHeadlessProjectContext(this.project, allDescriptors, { workspaceLink });
          }
        }
      }
      const artifacts = pending.map((item): LightweightPreparedArtifact => ({
        occurrencePath: item.input.occurrencePath, abcArtifactId: item.descriptor.abcArtifactId,
        catalogArtifactId: item.catalogArtifactId, recoveryContextArtifactId: item.recoveryContextArtifactId,
        sourceUnits: item.sourceUnits, classes: item.classes, functions: item.functions,
        baseline: baselines.get(item.descriptor.abcArtifactId) ?? null,
      }));
      await this.project.completeRun(run.runId, artifacts.flatMap(item =>
        [item.catalogArtifactId, item.recoveryContextArtifactId]));
      onProgress?.(progress("complete", allDescriptors.length, allDescriptors.length, allDescriptors.length, allDescriptors.length,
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
      return [{
        occurrencePath: basename(sourcePath),
        imported,
        packageMeta: {
          rootArtifactId: staged.artifactId,
          packageName: basename(sourcePath),
          packageKind: "abc",
          bundleName: null,
          moduleName: null,
          moduleType: null,
          dependencies: [],
        },
      }];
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
    // Parse module.json / config.json per containerPath so each ABC records accurate packageMeta
    const moduleMetaByContainer = new Map<string, {
      readonly bundleName: string | null;
      readonly moduleName: string | null;
      readonly moduleType: string | null;
      readonly dependencies: readonly SourcePackageDependency[];
    }>();
    for (const cfg of inspection.package.artifacts) {
      if (cfg.kind !== "configuration") continue;
      const lower = cfg.entryPath.toLowerCase();
      if (lower !== "module.json" && lower !== "config.json" && !lower.endsWith("/module.json") && !lower.endsWith("/config.json")) continue;
      if (moduleMetaByContainer.has(cfg.containerPath)) continue;
      try {
        const cfgBytes = await readArtifact(immutablePath, cfg);
        const parsed = parsePackageModuleMetadata(cfgBytes);
        if (parsed !== null) moduleMetaByContainer.set(cfg.containerPath, parsed);
      } catch {
        // Ignore malformed or oversized config files; ABC import continues normally.
      }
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
      const modMeta = moduleMetaByContainer.get(descriptor.containerPath);
      const nestedName = descriptor.containerChain.length > 0 ? basename(descriptor.containerChain.at(-1)!) : basename(sourcePath);
      const effectiveKind: HeadlessPackageMetaV1["packageKind"] = descriptor.containerChain.length > 0
        ? (nestedName.toLowerCase().endsWith(".hsp") ? "hsp" : nestedName.toLowerCase().endsWith(".hap") ? "hap" : packageKind)
        : packageKind;
      output.push({
        occurrencePath: descriptor.path,
        imported,
        packageMeta: {
          rootArtifactId: staged.artifactId,
          packageName: nestedName,
          packageKind: effectiveKind,
          ...(descriptor.containerPath ? { containerPath: descriptor.containerPath } : {}),
          bundleName: modMeta?.bundleName ?? null,
          moduleName: modMeta?.moduleName ?? null,
          moduleType: modMeta?.moduleType ?? null,
          dependencies: modMeta?.dependencies ?? [],
        },
      });
      onProgress?.(progress("import", index + 1, descriptors.length, index + 1, descriptors.length,
        `Imported ${descriptor.path}`));
    }
    return output;
  }
}

function parsePackageModuleMetadata(bytes: Buffer): {
  readonly bundleName: string | null;
  readonly moduleName: string | null;
  readonly moduleType: string | null;
  readonly dependencies: readonly SourcePackageDependency[];
} | null {
  try {
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
    const app = raw.app && typeof raw.app === "object" && !Array.isArray(raw.app) ? raw.app as Record<string, unknown> : {};
    const mod = raw.module && typeof raw.module === "object" && !Array.isArray(raw.module) ? raw.module as Record<string, unknown> : {};
    const bundleName = typeof app.bundleName === "string" && app.bundleName.trim() ? app.bundleName.trim() : null;
    const moduleName = typeof mod.name === "string" && mod.name.trim()
      ? mod.name.trim()
      : typeof mod.moduleName === "string" && mod.moduleName.trim()
        ? mod.moduleName.trim()
        : null;
    const moduleType = typeof mod.type === "string" && mod.type.trim() ? mod.type.trim() : null;
    const dependencies: SourcePackageDependency[] = [];
    if (Array.isArray(mod.dependencies)) {
      for (const item of mod.dependencies) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const depMod = typeof rec.moduleName === "string" && rec.moduleName.trim() ? rec.moduleName.trim() : null;
        if (!depMod) continue;
        const depBundle = typeof rec.bundleName === "string" && rec.bundleName.trim() ? rec.bundleName.trim() : undefined;
        const versionCode = typeof rec.versionCode === "number" && Number.isSafeInteger(rec.versionCode) ? rec.versionCode : undefined;
        dependencies.push({
          ...(depBundle ? { bundleName: depBundle } : {}),
          moduleName: depMod,
          ...(versionCode !== undefined ? { versionCode } : {}),
        });
      }
    }
    return { bundleName, moduleName, moduleType, dependencies };
  } catch {
    return null;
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
