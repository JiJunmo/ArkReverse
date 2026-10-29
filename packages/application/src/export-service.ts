import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { syncDirectory } from "@arkreverse/storage";
import type { AnnotationSnapshot } from "@arkreverse/index";
import { ProjectAnalysisPipeline, type ProjectAnalysisManifest } from "./project-analysis-pipeline.js";
import { ProjectService } from "./project-service.js";

export type ProjectExportContents = "source" | "mixed" | "analysis";

export interface ProjectExportFile {
  readonly path: string;
  readonly byteSize: number;
  readonly sha256: `sha256:${string}`;
  readonly category: "metadata" | "source" | "result" | "analysis" | "report";
}

export interface ProjectExportQuality {
  readonly modules: number;
  readonly sourceFiles: number;
  readonly functions: number;
  readonly emittedFunctions: number;
  readonly unsupportedFunctions: number;
  readonly failedFunctions: number;
  readonly operations: number;
  readonly representedOperations: number;
}

export interface ProjectExportModule {
  readonly occurrenceId: string;
  readonly occurrencePath: string;
  readonly artifactId: string;
  readonly abcVersion: string | null;
  readonly profileId: string | null;
  readonly sourceStatus: string | null;
  readonly included: readonly string[];
  readonly omitted: readonly string[];
}

export interface ProjectExportManifestV1 {
  readonly schemaVersion: 1;
  readonly kind: "arkreverse-project-export";
  readonly canonicalization: "canonical-json-v1";
  readonly snapshotId: `sha256:${string}`;
  readonly createdAt: string;
  readonly contents: ProjectExportContents;
  readonly tool: { readonly name: "ArkReverse"; readonly version: "0.0.0" };
  readonly project: { readonly projectId: string; readonly name: string; readonly revision: number };
  readonly overlay: { readonly revision: number; readonly annotations: number };
  readonly pipeline: { readonly pipelineId: string; readonly state: string; readonly updatedAt: string };
  readonly input: { readonly artifactId: string; readonly sourceName: string; readonly inputKind: string;
    readonly byteSize: number };
  readonly quality: ProjectExportQuality;
  readonly modules: readonly ProjectExportModule[];
  readonly files: readonly ProjectExportFile[];
}

export interface ProjectExportResult {
  readonly outputDirectory: string;
  readonly manifest: ProjectExportManifestV1;
  readonly byteSize: number;
}

export interface ProjectExportPlan {
  readonly schemaVersion: 1;
  readonly kind: "arkreverse-export-plan";
  readonly pipelineId: string;
  readonly pipelineState: string;
  readonly contents: ProjectExportContents;
  readonly estimatedFiles: number;
  readonly estimatedBytes: number;
  readonly quality: ProjectExportQuality;
  readonly missing: readonly string[];
}

export interface ProjectExportVerification {
  readonly schemaVersion: 1;
  readonly kind: "arkreverse-export-verification";
  readonly directory: string;
  readonly valid: boolean;
  readonly snapshotId: string | null;
  readonly checkedFiles: number;
  readonly checkedBytes: number;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

interface SourceProjectSummary {
  readonly status: string | null;
  readonly coverage: Omit<ProjectExportQuality, "modules" | "sourceFiles">;
  readonly sourceFiles: number;
}

interface MutableExportContext {
  readonly staging: string;
  readonly records: Map<string, ProjectExportFile>;
}

export class ProjectExportService {
  constructor(private readonly project: ProjectService) {}

  async plan(options: { readonly pipelineId?: string; readonly contents?: ProjectExportContents } = {}):
  Promise<ProjectExportPlan> {
    const selected = await this.selectPipeline(options.pipelineId); const contents = options.contents ?? "mixed";
    const analysisRoot = join(this.project.root, "analyses", selected.pipelineId);
    let estimatedFiles = 4 + selected.abcArtifacts.length; let estimatedBytes = 0;
    let quality = emptyQuality(selected.abcArtifacts.length); const missing: string[] = [];
    const addTree = async (path: string, label: string): Promise<void> => {
      const measurement = await measureTree(path);
      if (measurement === null) missing.push(label);
      else { estimatedFiles += measurement.files; estimatedBytes += measurement.bytes; }
    };
    const addFile = async (path: string, label: string): Promise<void> => {
      try { const details = await stat(path); if (!details.isFile()) throw new Error("not a file");
        estimatedFiles += 1; estimatedBytes += details.size; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") missing.push(label); else throw error; }
    };
    if (selected.packageSummaryObjectHash !== undefined) await addFile(this.project.artifacts.objectPath(
      selected.packageSummaryObjectHash as `sha256:${string}`), "package-inspection");
    const overlay = await loadAnnotationSnapshot(this.project);
    estimatedBytes += Buffer.byteLength(JSON.stringify(exportAnnotations(overlay), null, 2)) + 1;
    for (const abc of selected.abcArtifacts) {
      const root = join(analysisRoot, "abc", abc.occurrenceId);
      const source = await readSourceSummary(join(root, "source-project", "manifest.json"));
      quality = addQuality(quality, source);
      if (contents !== "analysis") {
        await addTree(join(root, "source-project", "source"), `${abc.occurrencePath}:source`);
        await addTree(join(root, "source-project", "reports"), `${abc.occurrencePath}:reports`);
        await addFile(join(root, "source-project", "manifest.json"), `${abc.occurrencePath}:source-manifest`);
        if (contents === "mixed") await addTree(join(root, "source-project", "results"), `${abc.occurrencePath}:results`);
      }
      if (contents === "analysis") {
        for (const name of ["raw", "graph", "cfg", "sir"] as const)
          await addTree(join(root, name), `${abc.occurrencePath}:${name}`);
      } else if (contents === "mixed") {
        for (const name of ["raw", "graph", "cfg", "sir"] as const)
          await addFile(join(root, name, "manifest.json"), `${abc.occurrencePath}:${name}-manifest`);
      }
      if (contents !== "source") for (const name of ["module-bindings.json", "recovery-context.json"] as const)
        await addFile(join(root, name), `${abc.occurrencePath}:${name.replace(/\.json$/, "")}`);
    }
    return { schemaVersion: 1, kind: "arkreverse-export-plan", pipelineId: selected.pipelineId,
      pipelineState: selected.state, contents, estimatedFiles,
      estimatedBytes: estimatedBytes + estimatedFiles * 256, quality, missing: missing.sort() };
  }

  async export(options: { readonly outputDirectory: string; readonly pipelineId?: string;
    readonly contents?: ProjectExportContents }): Promise<ProjectExportResult> {
    const output = resolve(options.outputDirectory);
    const contents = options.contents ?? "mixed";
    const selected = await this.selectPipeline(options.pipelineId);
    if (selected.state === "running" || selected.state === "cancelling") {
      throw new Error(`Cannot export a pipeline while it is ${selected.state}`);
    }
    await assertAbsent(output);
    const parent = dirname(output);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const staging = join(parent, `.${basename(output)}.${randomUUID()}.partial`);
    const context: MutableExportContext = { staging, records: new Map() };
    try {
      await mkdir(staging, { mode: 0o700 });
      const state = await this.project.state();
      const overlay = await loadAnnotationSnapshot(this.project);
      const analysisRoot = join(this.project.root, "analyses", selected.pipelineId);
      await addGenerated(context, "pipeline.json", `${JSON.stringify(selected, null, 2)}\n`, "metadata");
      await addGenerated(context, "packages/root.json", `${JSON.stringify({ schemaVersion: 1,
        kind: "arkreverse-export-package", occurrenceId: selected.root.occurrenceId,
        artifactId: selected.root.artifactId, sourceName: selected.root.sourceName,
        inputKind: selected.root.inputKind, mediaKind: selected.root.mediaKind,
        byteSize: selected.root.byteSize }, null, 2)}\n`, "metadata");
      if (selected.packageSummaryObjectHash !== undefined) {
        await addCopiedFile(context, this.project.artifacts.objectPath(
          selected.packageSummaryObjectHash as `sha256:${string}`), "packages/inspection.json", "metadata");
      }
      await addGenerated(context, "annotations.json", `${JSON.stringify(exportAnnotations(overlay), null, 2)}\n`, "metadata");

      const modules: ProjectExportModule[] = [];
      let quality = emptyQuality(selected.abcArtifacts.length);
      for (const abc of selected.abcArtifacts) {
        const sourceRoot = join(analysisRoot, "abc", abc.occurrenceId);
        const targetRoot = `modules/${abc.occurrenceId}`;
        const sourceSummary = await readSourceSummary(join(sourceRoot, "source-project", "manifest.json"));
        quality = addQuality(quality, sourceSummary);
        const included: string[] = []; const omitted: string[] = [];
        if (contents !== "analysis") {
          const sourceDirectory = join(sourceRoot, "source-project");
          if (await isDirectory(sourceDirectory)) {
            await copyTree(context, join(sourceDirectory, "source"), `${targetRoot}/source`, "source");
            await copyTree(context, join(sourceDirectory, "reports"), `${targetRoot}/reports`, "report");
            await copyOptionalFile(context, join(sourceDirectory, "manifest.json"),
              `${targetRoot}/source-project.json`, "metadata");
            included.push("source", "source-reports");
            if (contents === "mixed") {
              await copyTree(context, join(sourceDirectory, "results"), `${targetRoot}/results`, "result");
              included.push("function-results", "provenance");
            } else omitted.push("function-results", "provenance");
          } else omitted.push("source", "source-reports", "function-results", "provenance");
        } else omitted.push("source", "source-reports", "function-results", "provenance");

        if (contents === "analysis") {
          for (const name of ["raw", "graph", "cfg", "sir"] as const) {
            const path = join(sourceRoot, name);
            if (await isDirectory(path)) { await copyTree(context, path, `${targetRoot}/analysis/${name}`, "analysis"); included.push(name); }
            else omitted.push(name);
          }
        } else if (contents === "mixed") {
          for (const name of ["raw", "graph", "cfg", "sir"] as const) {
            const copied = await copyOptionalFile(context, join(sourceRoot, name, "manifest.json"),
              `${targetRoot}/analysis/${name}/manifest.json`, "analysis");
            (copied ? included : omitted).push(`${name}-manifest`);
          }
        } else omitted.push("raw", "graph", "cfg", "sir");

        if (contents !== "source") {
          for (const name of ["module-bindings.json", "recovery-context.json"] as const) {
            const copied = await copyOptionalFile(context, join(sourceRoot, name), `${targetRoot}/analysis/${name}`, "analysis");
            (copied ? included : omitted).push(name.replace(/\.json$/, ""));
          }
        } else omitted.push("module-bindings", "recovery-context");
        const module: ProjectExportModule = { occurrenceId: abc.occurrenceId,
          occurrencePath: abc.occurrencePath, artifactId: abc.artifactId,
          abcVersion: abc.abcVersion ?? null, profileId: abc.profileId ?? null,
          sourceStatus: sourceSummary?.status ?? null, included: [...new Set(included)].sort(),
          omitted: [...new Set(omitted)].sort() };
        modules.push(module);
        await addGenerated(context, `${targetRoot}/module.json`, `${JSON.stringify({ schemaVersion: 1,
          kind: "arkreverse-export-module", ...module }, null, 2)}\n`, "metadata");
      }
      if (contents === "source" && quality.sourceFiles === 0) {
        throw new Error("Selected pipeline has no source project to export");
      }
      modules.sort((left, right) => left.occurrenceId.localeCompare(right.occurrenceId));
      await addGenerated(context, "report.md", renderReport(this.project.manifest.name, selected, contents,
        quality, modules, overlay), "report");
      const files = [...context.records.values()].sort((left, right) => left.path.localeCompare(right.path));
      const unsigned = { schemaVersion: 1 as const, kind: "arkreverse-project-export" as const,
        canonicalization: "canonical-json-v1" as const, contents,
        tool: { name: "ArkReverse" as const, version: "0.0.0" as const },
        project: { projectId: this.project.manifest.projectId, name: this.project.manifest.name,
          revision: state.revision }, overlay: { revision: overlay.revision, annotations: overlay.annotations.length },
        pipeline: { pipelineId: selected.pipelineId, state: selected.state,
          updatedAt: selected.updatedAt }, input: { artifactId: selected.root.artifactId,
          sourceName: selected.root.sourceName, inputKind: selected.root.inputKind,
          byteSize: selected.root.byteSize }, quality, modules, files };
      const manifest: ProjectExportManifestV1 = { ...unsigned, snapshotId: hashCanonical(unsigned),
        createdAt: new Date().toISOString() };
      await writeFile(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      await assertAbsent(output);
      await rename(staging, output);
      await syncDirectory(parent);
      return { outputDirectory: output, manifest,
        byteSize: files.reduce((sum, file) => sum + file.byteSize, 0) + (await stat(join(output, "manifest.json"))).size };
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  private async selectPipeline(pipelineId?: string): Promise<ProjectAnalysisManifest> {
    const pipelines = await ProjectAnalysisPipeline.list(this.project);
    const selected = pipelineId === undefined ? pipelines[0] : pipelines.find((item) => item.pipelineId === pipelineId);
    if (selected === undefined) throw new Error(pipelineId === undefined ?
      "Project has no analysis pipeline" : `Pipeline not found: ${pipelineId}`);
    return selected;
  }
}

export async function verifyProjectExport(directory: string): Promise<ProjectExportVerification> {
  const root = resolve(directory); const errors: string[] = []; const warnings: string[] = [];
  let manifest: ProjectExportManifestV1 | null = null;
  try { manifest = validateManifest(JSON.parse(await readFile(join(root, "manifest.json"), "utf8"))); }
  catch (error) { errors.push(`manifest.json: ${error instanceof Error ? error.message : String(error)}`); }
  if (manifest === null) return verification(root, null, 0, 0, errors, warnings);
  const { snapshotId: _snapshotId, createdAt: _createdAt, ...unsigned } = manifest;
  const actualSnapshot = hashCanonical(unsigned);
  if (manifest.snapshotId !== actualSnapshot) errors.push(`snapshotId mismatch: expected ${manifest.snapshotId}, got ${actualSnapshot}`);
  const paths = new Set<string>(); let checkedFiles = 0; let checkedBytes = 0;
  await mapConcurrent(manifest.files, 4, async (file) => {
    try {
      const safe = safeRelativePath(file.path); if (paths.has(safe)) throw new Error("duplicate manifest path"); paths.add(safe);
      const absolute = resolveContained(root, safe); const details = await lstat(absolute);
      if (!details.isFile() || details.isSymbolicLink()) throw new Error("not a regular file");
      if (details.size !== file.byteSize) throw new Error(`size mismatch: expected ${file.byteSize}, got ${details.size}`);
      const digest = await hashFile(absolute);
      if (digest !== file.sha256) throw new Error(`hash mismatch: expected ${file.sha256}, got ${digest}`);
      checkedFiles += 1; checkedBytes += details.size;
    } catch (error) { errors.push(`${file.path}: ${error instanceof Error ? error.message : String(error)}`); }
  });
  try {
    const actualFiles = (await walkFiles(root)).map((path) => normalizeRelative(relative(root, path)))
      .filter((path) => path !== "manifest.json");
    const actualSet = new Set(actualFiles);
    for (const path of actualFiles) if (!paths.has(path)) errors.push(`${path}: file is not declared by manifest`);
    for (const path of paths) if (!actualSet.has(path) && !errors.some((error) => error.startsWith(`${path}:`)))
      errors.push(`${path}: declared file is missing`);
  } catch (error) { errors.push(`export tree: ${error instanceof Error ? error.message : String(error)}`); }
  return verification(root, manifest.snapshotId, checkedFiles, checkedBytes, errors, warnings);
}

function verification(directory: string, snapshotId: string | null, checkedFiles: number, checkedBytes: number,
                      errors: readonly string[], warnings: readonly string[]): ProjectExportVerification {
  return { schemaVersion: 1, kind: "arkreverse-export-verification", directory, valid: errors.length === 0,
    snapshotId, checkedFiles, checkedBytes, errors, warnings };
}

async function readSourceSummary(path: string): Promise<SourceProjectSummary | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as { status?: unknown; files?: unknown;
      coverage?: Readonly<Record<string, unknown>> };
    if (!Array.isArray(value.files)) throw new Error("source-project manifest has no file list");
    const number = (key: string): number => typeof value.coverage?.[key] === "number" ? value.coverage[key] : 0;
    return { status: typeof value.status === "string" ? value.status : null, sourceFiles: value.files.length,
      coverage: { functions: number("functions"), emittedFunctions: number("emittedFunctions"),
        unsupportedFunctions: number("unsupportedFunctions"), failedFunctions: number("failedFunctions"),
        operations: number("operations"), representedOperations: number("representedOperations") } };
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

function emptyQuality(modules: number): ProjectExportQuality {
  return { modules, sourceFiles: 0, functions: 0, emittedFunctions: 0, unsupportedFunctions: 0,
    failedFunctions: 0, operations: 0, representedOperations: 0 };
}

function addQuality(total: ProjectExportQuality, source: SourceProjectSummary | null): ProjectExportQuality {
  if (source === null) return total;
  return { modules: total.modules, sourceFiles: total.sourceFiles + source.sourceFiles,
    functions: total.functions + source.coverage.functions,
    emittedFunctions: total.emittedFunctions + source.coverage.emittedFunctions,
    unsupportedFunctions: total.unsupportedFunctions + source.coverage.unsupportedFunctions,
    failedFunctions: total.failedFunctions + source.coverage.failedFunctions,
    operations: total.operations + source.coverage.operations,
    representedOperations: total.representedOperations + source.coverage.representedOperations };
}

function renderReport(projectName: string, pipeline: ProjectAnalysisManifest, contents: ProjectExportContents,
                      quality: ProjectExportQuality, modules: readonly ProjectExportModule[],
                      overlay: AnnotationSnapshot): string {
  const percent = (numerator: number, denominator: number): string => denominator === 0 ? "n/a" :
    `${(numerator * 100 / denominator).toFixed(2)}%`;
  const partial = modules.filter((item) => item.sourceStatus !== null && item.sourceStatus !== "complete");
  return `# ArkReverse 项目导出报告\n\n` +
    `- 项目：${projectName}\n- 流水线：${pipeline.pipelineId}\n- 流水线状态：${pipeline.state}\n` +
    `- 根输入：${pipeline.root.sourceName}（${pipeline.root.artifactId}）\n- 导出内容：${contents}\n` +
    `- 用户 overlay：revision ${overlay.revision}，${overlay.annotations.length} 项当前批注\n\n` +
    `## 质量摘要\n\n` +
    `- ABC 模块：${quality.modules}\n- 源码文件：${quality.sourceFiles}\n- 函数：${quality.functions}\n` +
    `- 已输出源码：${quality.emittedFunctions}/${quality.functions}（${percent(quality.emittedFunctions, quality.functions)}）\n` +
    `- 未支持函数：${quality.unsupportedFunctions}\n- 失败函数：${quality.failedFunctions}\n` +
    `- 已表示操作：${quality.representedOperations}/${quality.operations}（${percent(quality.representedOperations, quality.operations)}）\n\n` +
    `## 模块与版本\n\n${modules.map((item) => `- ${item.occurrencePath}\n  - ABC：${item.abcVersion ?? "未知"}\n` +
      `  - Profile：${item.profileId ?? "未选择"}\n  - 源码状态：${item.sourceStatus ?? "无源码产物"}\n` +
      `  - 已包含：${item.included.join(", ") || "无"}\n  - 未包含：${item.omitted.join(", ") || "无"}`).join("\n")}\n\n` +
    `## 边界\n\n- 本导出不声称是可直接编译的 DevEco Studio 工程。\n` +
    `- mixed 导出保留源码、逐函数结果、来源映射和各分析清单，但不复制全部 Raw/Graph/CFG/SIR 函数分片。\n` +
    `- analysis 导出才复制当前仍保留在项目中的全部分析分片。项目存储策略已经清理的文件不会被伪造。\n` +
    `- annotations.json 保存用户明确提交的名称与批注；原始分析名称不被覆盖。\n` +
    `${partial.length === 0 ? "" : `- 部分源码模块：${partial.map((item) => item.occurrencePath).join(", ")}。\n`}`;
}

async function copyTree(context: MutableExportContext, source: string, target: string,
                        category: ProjectExportFile["category"]): Promise<void> {
  if (!await isDirectory(source)) return;
  const files = await walkFiles(source);
  await mapConcurrent(files, 4, async (path) => addCopiedFile(context, path,
    `${target}/${normalizeRelative(relative(source, path))}`, category));
}

async function walkFiles(root: string): Promise<string[]> {
  const result: string[] = []; const pending = [resolve(root)];
  while (pending.length > 0) {
    const current = pending.pop()!; const entries = await readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`symbolic links are not allowed: ${path}`);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) result.push(path);
      else throw new Error(`unsupported filesystem entry: ${path}`);
    }
  }
  return result.sort();
}

async function copyOptionalFile(context: MutableExportContext, source: string, target: string,
                                category: ProjectExportFile["category"]): Promise<boolean> {
  try { await addCopiedFile(context, source, target, category); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function addCopiedFile(context: MutableExportContext, source: string, target: string,
                             category: ProjectExportFile["category"]): Promise<void> {
  const sourceDetails = await lstat(source);
  if (!sourceDetails.isFile() || sourceDetails.isSymbolicLink()) throw new Error(`Export source is not a regular file: ${source}`);
  const path = safeRelativePath(target); reservePath(context, path);
  const destination = resolveContained(context.staging, path);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const digest = createHash("sha256"); let byteSize = 0;
  const observer = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    digest.update(chunk); byteSize += chunk.length; callback(null, chunk);
  } });
  try {
    await streamPipeline(createReadStream(source), observer, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
  } catch (error) { context.records.delete(path); await rm(destination, { force: true }); throw error; }
  context.records.set(path, { path, byteSize, sha256: `sha256:${digest.digest("hex")}`, category });
}

async function addGenerated(context: MutableExportContext, target: string, contents: string,
                            category: ProjectExportFile["category"]): Promise<void> {
  const path = safeRelativePath(target); reservePath(context, path); const bytes = Buffer.from(contents);
  const destination = resolveContained(context.staging, path);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
  context.records.set(path, { path, byteSize: bytes.length,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, category });
}

function reservePath(context: MutableExportContext, path: string): void {
  if (context.records.has(path)) throw new Error(`Duplicate export path: ${path}`);
  context.records.set(path, { path, byteSize: -1, sha256: `sha256:${"0".repeat(64)}`, category: "metadata" });
}

function validateManifest(value: unknown): ProjectExportManifestV1 {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("manifest is not an object");
  const manifest = value as ProjectExportManifestV1;
  if (manifest.schemaVersion !== 1 || manifest.kind !== "arkreverse-project-export" ||
      manifest.canonicalization !== "canonical-json-v1" ||
      !["source", "mixed", "analysis"].includes(manifest.contents) || !Array.isArray(manifest.files) ||
      !Array.isArray(manifest.modules) || !Number.isSafeInteger(manifest.overlay?.revision) ||
      manifest.overlay.revision < 0 || !Number.isSafeInteger(manifest.overlay.annotations) ||
      manifest.overlay.annotations < 0 || !/^sha256:[0-9a-f]{64}$/.test(manifest.snapshotId)) {
    throw new Error("manifest schema or identity is invalid");
  }
  for (const file of manifest.files) {
    safeRelativePath(file.path);
    if (!Number.isSafeInteger(file.byteSize) || file.byteSize < 0 || !/^sha256:[0-9a-f]{64}$/.test(file.sha256))
      throw new Error(`invalid file descriptor: ${file.path}`);
  }
  return manifest;
}

function safeRelativePath(value: string): string {
  const normalized = normalizeRelative(value);
  if (normalized.length === 0 || normalized.startsWith("/") || normalized.split("/").some((item) => item === ".." || item === ""))
    throw new Error(`Unsafe export path: ${value}`);
  return normalized;
}

function normalizeRelative(value: string): string { return value.split(sep).join("/"); }

function resolveContained(root: string, path: string): string {
  const candidate = resolve(root, safeRelativePath(path)); const prefix = `${resolve(root)}${sep}`;
  if (!candidate.startsWith(prefix)) throw new Error(`Export path escapes root: ${path}`);
  return candidate;
}

async function hashFile(path: string): Promise<`sha256:${string}`> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
  return `sha256:${digest.digest("hex")}`;
}

function hashCanonical(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Readonly<Record<string, unknown>>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

async function isDirectory(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function measureTree(path: string): Promise<{ readonly files: number; readonly bytes: number } | null> {
  if (!await isDirectory(path)) return null;
  const files = await walkFiles(path); let bytes = 0;
  await mapConcurrent(files, 8, async (file) => { bytes += (await stat(file)).size; });
  return { files: files.length, bytes };
}

async function loadAnnotationSnapshot(project: ProjectService): Promise<AnnotationSnapshot> {
  const index = await project.openIndex();
  try { return index.annotationSnapshot(); }
  finally { index.close(); }
}

function exportAnnotations(snapshot: AnnotationSnapshot): Readonly<Record<string, unknown>> {
  return { schemaVersion: 1, kind: "arkreverse-annotations", revision: snapshot.revision,
    annotations: snapshot.annotations };
}

async function assertAbsent(path: string): Promise<void> {
  try { await lstat(path); throw new Error(`Export destination already exists: ${path}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

async function mapConcurrent<T>(items: readonly T[], concurrency: number,
                                operation: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) { const index = cursor++; const item = items[index]; if (item === undefined) return; await operation(item); }
  }));
}
