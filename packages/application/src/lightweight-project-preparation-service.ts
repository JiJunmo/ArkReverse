import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { extname, resolve } from "node:path";
import { doctorAbcProfile } from "@arkreverse/abckit";
import { inspectPackage, readArtifact, type PackageKind } from "@arkreverse/ingest";
import { INDEX_SCHEMA_VERSION } from "@arkreverse/index";
import { createBaselineKey } from "@arkreverse/protocol";
import { canonicalHash } from "@arkreverse/sir";
import type { Sha256Hash } from "@arkreverse/storage";
import { indexBaselineV2, type BaselineIndexSummary } from "./baseline-indexer.js";
import { publishHeadlessProjectContext, type HeadlessProjectArtifactV1,
  type HeadlessProjectContextV1 } from "./headless-application-service.js";
import { LightweightCatalogService } from "./lightweight-catalog-service.js";
import type { ImportedArtifact, ProjectService } from "./project-service.js";

const CORE_BUILD_ID = "arkreverse-core@0.4-t68";
const PARSER_PROTOCOL_ID = "raw-random-access-catalog@3";
const PRINTER_BUILD_ID = "arkreverse-printer@0.4-t68";
const PASS_CONFIG_HASH = canonicalHash({ kind: "on-demand-pass-config", version: 1, mode: "readable-js" });

export type LightweightPreparationStage = "inspect" | "import" | "catalog" | "ready" | "index" | "complete";

export interface LightweightProjectPreparationInput {
  readonly inputPath: string;
  readonly workerPath: string;
  readonly buildIndex?: boolean;
  readonly signal?: AbortSignal;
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
    const inputPath = resolve(input.inputPath); const workerPath = resolve(input.workerPath);
    const run = await this.project.beginRun({ kind: "lightweight-baseline-v1",
      config: { inputPath, buildIndex: input.buildIndex !== false } });
    try {
      onProgress?.(progress("inspect", 0, 0, 0, 1, "Inspecting package"));
      throwIfAborted(input.signal);
      const abcs = await this.importAbcs(inputPath, input.signal, onProgress);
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
          indexSchemaVersion: INDEX_SCHEMA_VERSION, baselinePolicyVersion: 1 });
        pending.push({ input: abc, catalog: built.catalog, catalogArtifactId: catalogImport.artifact.artifactId,
          recoveryContextArtifactId: recoveryImport.artifact.artifactId,
          sourceUnits: built.catalog.counts.sourceUnits, classes: built.catalog.counts.classes,
          functions: built.catalog.counts.functions, profileBuildId: doctor.profileBuildId, parserBuildId,
          descriptor: { abcArtifactId: abc.imported.artifact.artifactId,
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
              catalog: item.catalog, profileBuildId: item.profileBuildId, parserBuildId: item.parserBuildId,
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
      else await this.project.failRun(run.runId, "LIGHTWEIGHT_PREPARATION_FAILED",
        error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async importAbcs(inputPath: string, signal: AbortSignal | undefined,
                           onProgress?: (value: LightweightProjectPreparationProgress) => void): Promise<AbcInput[]> {
    const extension = extname(inputPath).toLowerCase();
    if (extension === ".abc") {
      throwIfAborted(signal);
      const imported = await this.project.importFile(inputPath, { mediaKind: "application/vnd.ark.abc" });
      onProgress?.(progress("import", 1, 1, 1, 1, "Imported ABC"));
      return [{ occurrencePath: inputPath.split("/").at(-1) ?? "input.abc", imported }];
    }
    const packageKind = inputPackageKind(extension);
    const inspection = await inspectPackage(inputPath, { packageKind });
    const descriptors = inspection.package.artifacts.filter(item => item.kind === "abc");
    const root = await this.project.importFile(inputPath, { mediaKind: mediaKind(packageKind) });
    const output: AbcInput[] = [];
    for (let index = 0; index < descriptors.length; index += 1) {
      throwIfAborted(signal); const descriptor = descriptors[index]!;
      const bytes = await readArtifact(inputPath, descriptor);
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
