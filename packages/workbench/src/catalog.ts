import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { SirProgramV1 } from "@arkreverse/sir";
import { extractFunctionSource, extractFunctionSourceLocation, formatCfgFunction, formatDetails,
  formatRawFunctionWithLocations, formatSirProgram } from "./format.js";
import { readableClosureReferences, renderReadableFunction, renderReadableSourceFile } from "./readable-source.js";
import { applySourceFileNameOverlays, applySourceTreeNameOverlays, buildSourceProjectTree } from "./source-project.js";
import type { RecoveryContextInput, SourceDebugInput } from "./source-project.js";
import type { FunctionPage, FunctionSummary, FunctionView, ProjectSummary, SourceFileSummary, SourceFunctionSummary,
  SourceProjectTree, UnitSummary, WorkbenchFunctionLocation, WorkbenchView } from "./model.js";
import type { HeadlessWorkbenchCatalog } from "./headless-catalog.js";

interface ApplicationReport {
  readonly status?: string;
  readonly syntax?: { readonly status?: string; readonly diagnostics?: readonly unknown[] };
  readonly coverage?: Partial<UnitSummary["coverage"]>;
  readonly functions?: readonly ReportFunction[];
  readonly navigation?: RecoveryContextInput;
}

interface SourceProjectFileDescriptor {
  readonly classEntityId: string;
  readonly moduleName: string;
  readonly sourcePath: string;
  readonly reportPath: string;
  readonly resultPath?: string;
  readonly sourceId?: string;
  readonly functionKeys?: readonly string[];
  readonly status: string;
  readonly syntaxStatus: string;
  readonly coverage: UnitSummary["coverage"] & { readonly failedFunctions?: number };
}

interface SourceProjectManifest {
  readonly schemaVersion?: number;
  readonly kind: "javascript-source-project";
  readonly status?: string;
  readonly coverage?: Partial<UnitSummary["coverage"]>;
  readonly files: readonly SourceProjectFileDescriptor[];
  readonly analysis?: { readonly runKey?: string };
}

interface SourceProjectRecord {
  readonly root: string;
  readonly files: ReadonlyMap<string, SourceProjectFileDescriptor>;
  readonly fileCache: Map<string, Promise<SourceFileSummary>>;
  readonly analysisRunKey: string | null;
  readonly indexPath: string | null;
  readonly resultCache: Map<string, Promise<ProductionResultShard>>;
}

interface ProductionResultShard {
  readonly results: readonly { readonly functionKey: string; readonly diagnostics?: readonly ProductionDiagnostic[] }[];
  readonly origins: { readonly originSets: readonly ProductionOrigin[]; readonly generatedRanges: readonly ProductionRange[] };
}
export interface ProductionDiagnostic { readonly code: string; readonly stage: string; readonly severity: string;
  readonly functionKey?: string; readonly originalPc?: string; readonly operation?: string;
  readonly message: string; readonly recoveryAction: string; readonly backendBuildId?: string }
interface ProductionOrigin { readonly originSetId: string; readonly functionEntityKey: string | null;
  readonly precision: "instruction_exact" | "region" | "function" | "unknown";
  readonly instructionEntityKeys: readonly string[];
  readonly pcRanges: readonly { readonly startPc: string; readonly endPcExclusive: string }[] }
interface ProductionRange { readonly functionKey: string; readonly spanId: string; readonly sourceEntityId: string;
  readonly sourceStart: number; readonly sourceEnd: number; readonly originSetIds: readonly string[] }
export interface SourceOriginLocation extends ProductionRange, ProductionOrigin {
  readonly sourcePath: string;
  readonly sourceId: string;
}

interface SourceFunctionContext {
  readonly file: SourceFileSummary;
  readonly fn: SourceFunctionSummary;
}

interface ReportFunction {
  readonly functionId?: string;
  readonly rawFunctionEntityKey?: string;
  readonly displayName?: string;
  readonly emittedName?: string;
  readonly status?: string;
  readonly reasons?: readonly string[];
  readonly representedOperationIds?: readonly string[];
}

interface ManifestEntry {
  readonly entityId?: string;
  readonly functionEntityId?: string;
  readonly entityKey?: string;
  readonly functionEntityKey?: string;
  readonly path?: string;
  readonly blocks?: number;
  readonly operations?: number;
  readonly instructionCount?: number;
  readonly opaqueOperations?: number;
}

interface ShardManifest {
  readonly functions?: readonly ManifestEntry[];
}

interface UnitRecord {
  readonly summary: UnitSummary;
  readonly directory: string;
  readonly prefix: string;
  readonly reportPath: string;
  readonly sourcePath: string | null;
  readonly report: ApplicationReport;
  readonly functions: FunctionRecord[];
  readonly functionsById: Map<string, FunctionRecord>;
  readonly rawManifestPath: string | null;
  readonly cfgManifestPath: string | null;
  readonly sirManifestPath: string | null;
  readonly recoveryContextPath: string | null;
  readonly sourceProject: SourceProjectRecord | null;
}

interface FunctionRecord {
  readonly summary: FunctionSummary;
  readonly report: ReportFunction;
  rawEntry: ManifestEntry | null;
  cfgEntry: ManifestEntry | null;
  sirEntry: ManifestEntry | null;
}

interface ProjectRecord {
  readonly summary: ProjectSummary;
  readonly directory: string;
  readonly units: ReadonlyMap<string, UnitRecord>;
}

interface PipelineManifest {
  readonly kind: "project-analysis-pipeline";
  readonly pipelineId: string;
  readonly state: string;
  readonly root: { readonly sourceName: string };
  readonly abcArtifacts: readonly { readonly occurrenceId: string; readonly occurrencePath: string;
    readonly artifactId: string }[];
}

interface SourceProjectLayout {
  readonly id: string;
  readonly name: string;
  readonly rawManifestPath: string | null;
  readonly cfgManifestPath: string | null;
  readonly sirManifestPath: string | null;
  readonly recoveryContextPath: string | null;
  readonly indexPath: string | null;
}

export interface CatalogOptions {
  readonly analysesRoot: string;
  readonly headless?: HeadlessWorkbenchCatalog;
}

export class AnalysisCatalog {
  readonly #root: string;
  readonly #headless: HeadlessWorkbenchCatalog | null;
  #projects = new Map<string, ProjectRecord>();
  #sourceCache = new Map<string, string>();
  #sourceTreeCache = new Map<string, Promise<SourceProjectTree>>();
  #manifestIndexCache = new Map<string, Promise<ReadonlyMap<string, ManifestEntry>>>();
  #recoveryContextCache = new Map<string, Promise<RecoveryContextInput>>();

  constructor(options: CatalogOptions) {
    this.#root = resolve(options.analysesRoot);
    this.#headless = options.headless ?? null;
  }

  async refresh(): Promise<void> {
    await this.#headless?.refresh();
    const projects = new Map<string, ProjectRecord>();
    for (const entry of await safeReadDirectory(this.#root)) {
      if (!entry.isDirectory()) continue;
      const directory = join(this.#root, entry.name);
      const project = await loadProject(entry.name, directory);
      if (project !== null) projects.set(project.summary.id, project);
    }
    this.#projects = projects;
    this.#sourceCache.clear();
    this.#sourceTreeCache.clear();
    this.#manifestIndexCache.clear();
    this.#recoveryContextCache.clear();
  }

  listProjects(): readonly ProjectSummary[] {
    const projects = new Map([...this.#projects.values()].map(item => [item.summary.id, item.summary]));
    for (const project of this.#headless?.listProjects() ?? []) projects.set(project.id, project);
    return [...projects.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  getProject(projectId: string): ProjectSummary {
    if (this.#headless?.hasProject(projectId) === true) return this.#headless.getProject(projectId);
    return this.#project(projectId).summary;
  }

  listFunctions(projectId: string, unitId: string, query: string, offset: number, limit: number): FunctionPage {
    if (this.#headless?.hasProject(projectId) === true)
      return this.#headless.listFunctions(projectId, unitId, query, offset, limit);
    const unit = this.#unit(projectId, unitId);
    const normalized = query.trim().toLocaleLowerCase();
    const matches = normalized.length === 0 ? unit.functions : unit.functions.filter(({ summary }) =>
      [summary.displayName, summary.emittedName, summary.entityId ?? "", summary.id]
        .some((value) => value.toLocaleLowerCase().includes(normalized)));
    return { total: matches.length, offset, limit, functions: matches.slice(offset, offset + limit).map((item) => item.summary) };
  }

  async locateFunction(functionKey: string, projectId?: string,
                       overlayNames: ReadonlyMap<string, string> = new Map()): Promise<WorkbenchFunctionLocation> {
    if (projectId !== undefined && this.#headless?.hasProject(projectId) === true)
      return this.#headless.locateFunction(functionKey, projectId, overlayNames);
    const projects = projectId === undefined ? [...this.#projects.values()] : [this.#project(projectId)];
    for (const project of projects) for (const [unitId, unit] of project.units) {
      const sourceProject = unit.sourceProject;
      if (sourceProject !== null) {
        const match = [...sourceProject.files.entries()].find(([, descriptor]) =>
          descriptor.functionKeys?.includes(functionKey));
        if (match !== undefined) {
          const file = await this.getSourceFile(project.summary.id, unitId, match[0], overlayNames);
          const fn = functionsInFile(file).find((item) => item.id === functionKey);
          if (fn !== undefined) return { projectId: project.summary.id, unitId, file, function: fn };
        }
      } else {
        const tree = await this.getSourceTree(project.summary.id, unitId, overlayNames);
        for (const file of tree.files) {
          const fn = functionsInFile(file).find((item) => item.id === functionKey);
          if (fn !== undefined) return { projectId: project.summary.id, unitId, file, function: fn };
        }
      }
    }
    if (projectId === undefined && this.#headless !== null) {
      try { return await this.#headless.locateFunction(functionKey, undefined, overlayNames); }
      catch (error) {
        if (!(error instanceof CatalogError) || error.code !== "FUNCTION_NOT_FOUND") throw error;
      }
    }
    throw new CatalogError(404, "FUNCTION_NOT_FOUND", "索引中的函数没有可打开的源码位置");
  }

  async getFunctionView(projectId: string, unitId: string, functionId: string,
                        view: WorkbenchView, overlayNames: ReadonlyMap<string, string> = new Map(), signal?: AbortSignal,
                        pc?: string): Promise<FunctionView> {
    if (this.#headless?.hasProject(projectId) === true)
      return this.#headless.getFunctionView(projectId, unitId, functionId, view, overlayNames, signal, pc);
    const project = this.#project(projectId);
    const unit = this.#unit(projectId, unitId);
    const fn = unit.functionsById.get(functionId);
    if (fn === undefined) throw new CatalogError(404, "FUNCTION_NOT_FOUND", "找不到该函数");
    if (view === "source" || view === "runtime") {
      const runtimeSource = await this.#functionSource(unit, fn);
      const runtimeLocation = extractFunctionSourceLocation(runtimeSource, fn.summary.emittedName);
      const runtimeContent = runtimeLocation?.content ?? null;
      const sourceContext = view === "source" ? await this.#sourceFunctionContext(unit, fn) : null;
      const sourceSummary = sourceContext?.fn ?? null;
      const content = sourceSummary === null ? runtimeContent : renderReadableFunction(sourceSummary, runtimeSource,
        1, overlayNames.get(sourceSummary.id), readableClosureReferences(sourceContext!.file, overlayNames));
      if (content === null) throw new CatalogError(404, "SOURCE_NOT_FOUND", "该函数没有可定位的反编译源码");
      const filename = view === "runtime" ? `${fn.summary.emittedName}.runtime.js` :
        `${sourceSummary === null ? fn.summary.emittedName : overlayNames.get(sourceSummary.id) ?? sourceSummary.symbolName}.js`;
      const source = functionViewMapping(unit, fn, view === "runtime" ? runtimeLocation?.start ?? null : null,
        view === "runtime");
      return { view, language: "javascript", content: `${content.trimEnd()}\n`, filename,
        ...(source === undefined ? {} : { mapping: { source } }) };
    }
    await this.#hydrateEvidence(unit, fn, view);
    if (view === "bytecode") {
      const raw = await readShard(project.directory, unit.rawManifestPath, fn.rawEntry);
      const formatted = formatRawFunctionWithLocations(raw as Parameters<typeof formatRawFunctionWithLocations>[0]);
      return { view, language: "ark-bytecode", content: formatted.content,
        filename: `${fn.summary.entityId ?? "function"}.bytecode.txt`,
        mapping: { instructions: formatted.instructions } };
    }
    if (view === "cfg") {
      const cfg = await readShard(project.directory, unit.cfgManifestPath, fn.cfgEntry);
      return formatCfgFunction(cfg as Parameters<typeof formatCfgFunction>[0]);
    }
    if (view === "ir") {
      const sir = await readShard(project.directory, unit.sirManifestPath, fn.sirEntry) as SirProgramV1;
      return { view, language: "arkir", content: formatSirProgram(sir, fn.summary.entityId ?? functionId),
        filename: `${fn.summary.entityId ?? "function"}.arkir` };
    }
    const detail = { function: fn.summary, report: fn.report, raw: fn.rawEntry, cfg: fn.cfgEntry, sir: fn.sirEntry };
    return { view, language: "json", content: formatDetails(detail), filename: `${fn.summary.entityId ?? "function"}.json` };
  }

  async getSourceTree(projectId: string, unitId: string,
                      overlayNames: ReadonlyMap<string, string> = new Map()): Promise<SourceProjectTree> {
    if (this.#headless?.hasProject(projectId) === true)
      return this.#headless.getSourceTree(projectId, unitId, overlayNames);
    const project = this.#project(projectId);
    const unit = this.#unit(projectId, unitId);
    const cacheKey = `${projectId}\u0000${unitId}`;
    let pending = this.#sourceTreeCache.get(cacheKey);
    if (pending === undefined) {
      pending = this.#buildSourceTree(project, unit);
      this.#sourceTreeCache.set(cacheKey, pending);
      pending.catch(() => this.#sourceTreeCache.delete(cacheKey));
    }
    return applySourceTreeNameOverlays(await pending, overlayNames);
  }

  async getSourceFileView(projectId: string, unitId: string, fileId: string,
                          view: "source" | "runtime" = "source",
                          overlayNames: ReadonlyMap<string, string> = new Map(), signal?: AbortSignal): Promise<FunctionView> {
    if (this.#headless?.hasProject(projectId) === true)
      return this.#headless.getSourceFileView(projectId, unitId, fileId, view, overlayNames, signal);
    const unit = this.#unit(projectId, unitId);
    if (unit.sourceProject !== null) {
      const descriptor = unit.sourceProject.files.get(fileId);
      if (descriptor === undefined) throw new CatalogError(404, "SOURCE_FILE_NOT_FOUND", "找不到该源码文件");
      const sourcePath = resolveContained(unit.sourceProject.root, descriptor.sourcePath);
      const runtimeSource = await this.#source(sourcePath);
      const mapping = descriptor.resultPath === undefined || descriptor.sourceId === undefined ? undefined :
        { source: { fileId, contentOffset: view === "runtime" ? 0 : null, exact: view === "runtime" } };
      if (view === "runtime") return { view, language: sourceLanguage(descriptor.sourcePath), content: runtimeSource,
        filename: appendFilenameSuffix(basename(descriptor.sourcePath), ".runtime"),
        ...(mapping === undefined ? {} : { mapping }) };
      const file = await this.#sourceProjectFile(unit, fileId, descriptor);
      return { view, language: sourceLanguage(descriptor.sourcePath),
        content: renderReadableSourceFile(file, runtimeSource, overlayNames),
        filename: appendFilenameSuffix(basename(descriptor.sourcePath), ".recovered"),
        ...(mapping === undefined ? {} : { mapping }) };
    }
    if (view === "runtime") throw new CatalogError(404, "VIEW_NOT_AVAILABLE", "该分析单元没有独立的底层文件视图");
    const tree = await this.getSourceTree(projectId, unitId);
    const file = tree.files.find((item) => item.id === fileId);
    if (file === undefined) throw new CatalogError(404, "SOURCE_FILE_NOT_FOUND", "找不到该源码文件");
    const applicationSource = await this.#applicationSource(unit);
    return { view: "source", language: sourceLanguage(file.name),
      content: renderSourceFile(applySourceFileNameOverlays(file, overlayNames), applicationSource), filename: file.name };
  }

  async getSourceFile(projectId: string, unitId: string, fileId: string,
                      overlayNames: ReadonlyMap<string, string> = new Map()): Promise<SourceFileSummary> {
    if (this.#headless?.hasProject(projectId) === true)
      return this.#headless.getSourceFile(projectId, unitId, fileId, overlayNames);
    const unit = this.#unit(projectId, unitId);
    if (unit.sourceProject === null) {
      const tree = await this.getSourceTree(projectId, unitId);
      const file = tree.files.find((item) => item.id === fileId);
      if (file === undefined) throw new CatalogError(404, "SOURCE_FILE_NOT_FOUND", "找不到该源码文件");
      return applySourceFileNameOverlays(file, overlayNames);
    }
    const descriptor = unit.sourceProject.files.get(fileId);
    if (descriptor === undefined) throw new CatalogError(404, "SOURCE_FILE_NOT_FOUND", "找不到该源码文件");
    let pending = unit.sourceProject.fileCache.get(fileId);
    if (pending === undefined) {
      pending = this.#sourceProjectFile(unit, fileId, descriptor);
    }
    return applySourceFileNameOverlays(await pending, overlayNames);
  }

  async getSourceOrigins(projectId: string, unitId: string, fileId: string,
                         offset: number, sourceId?: string): Promise<readonly SourceOriginLocation[]> {
    if (this.#headless?.hasProject(projectId) === true)
      return this.#headless.getSourceOrigins(projectId, unitId, fileId, offset, sourceId);
    const unit = this.#unit(projectId, unitId); const sourceProject = unit.sourceProject;
    if (sourceProject === null) throw new CatalogError(404, "SOURCE_MAPPING_NOT_FOUND", "该分析单元没有生产来源映射");
    const descriptor = sourceProject.files.get(fileId);
    if (descriptor?.sourceId === undefined) throw new CatalogError(404, "SOURCE_MAPPING_NOT_FOUND", "该源码文件没有来源映射");
    if (sourceId !== undefined && sourceId !== descriptor.sourceId)
      throw new CatalogError(409, "STALE_SOURCE", "源码版本已变化，请刷新后再读取来源映射");
    const shard = await this.#resultShard(sourceProject, descriptor);
    return mapOriginLocations(shard, descriptor).filter((item) => item.sourceStart <= offset && offset < item.sourceEnd)
      .sort(compareOriginLocations).slice(0, 200);
  }

  async getGeneratedRanges(projectId: string, unitId: string, functionKey: string,
                           pc: string): Promise<readonly SourceOriginLocation[]> {
    if (this.#headless?.hasProject(projectId) === true)
      return this.#headless.getGeneratedRanges(projectId, unitId, functionKey, pc);
    const unit = this.#unit(projectId, unitId); const sourceProject = unit.sourceProject;
    if (sourceProject === null) throw new CatalogError(404, "SOURCE_MAPPING_NOT_FOUND", "该分析单元没有生产来源映射");
    const descriptor = [...sourceProject.files.values()].find((item) => item.functionKeys?.includes(functionKey));
    if (descriptor === undefined) throw new CatalogError(404, "SOURCE_MAPPING_NOT_FOUND", "该函数没有来源映射分片");
    const target = BigInt(pc); const shard = await this.#resultShard(sourceProject, descriptor);
    return mapOriginLocations(shard, descriptor).filter((item) => item.functionKey === functionKey &&
      item.pcRanges.some((range) => BigInt(range.startPc) <= target && target < BigInt(range.endPcExclusive)))
      .sort(compareOriginLocations).slice(0, 200);
  }

  async getFunctionDiagnostics(projectId: string, unitId: string,
                               functionKey: string): Promise<readonly ProductionDiagnostic[]> {
    if (this.#headless?.hasProject(projectId) === true)
      return this.#headless.getFunctionDiagnostics(projectId, unitId, functionKey);
    const unit = this.#unit(projectId, unitId); const sourceProject = unit.sourceProject;
    if (sourceProject === null) return [];
    const descriptor = [...sourceProject.files.values()].find((item) => item.functionKeys?.includes(functionKey));
    if (descriptor === undefined || descriptor.resultPath === undefined) return [];
    const shard = await this.#resultShard(sourceProject, descriptor);
    return shard.results.find((item) => item.functionKey === functionKey)?.diagnostics ?? [];
  }

  #resultShard(project: SourceProjectRecord, descriptor: SourceProjectFileDescriptor): Promise<ProductionResultShard> {
    if (descriptor.resultPath === undefined || descriptor.sourceId === undefined)
      throw new CatalogError(404, "SOURCE_MAPPING_NOT_FOUND", "该源码文件没有生产结果分片");
    let pending = project.resultCache.get(descriptor.resultPath);
    if (pending === undefined) {
      pending = readJson<ProductionResultShard>(resolveContained(project.root, descriptor.resultPath));
      project.resultCache.set(descriptor.resultPath, pending);
      pending.catch(() => project.resultCache.delete(descriptor.resultPath!));
    }
    return pending;
  }

  async #buildSourceTree(project: ProjectRecord, unit: UnitRecord): Promise<SourceProjectTree> {
    if (unit.sourceProject !== null) {
      const files = [...unit.sourceProject.files.entries()].map(([id, descriptor]): SourceFileSummary => {
        const path = stripSourceRoot(descriptor.sourcePath);
        return { id, path, name: basename(path), moduleName: descriptor.moduleName, pathEvidence: "module",
          imports: [], exports: [], classes: [], functions: [], internalFunctions: [],
          functionCount: descriptor.coverage.functions, lazy: true };
      }).sort((left, right) => left.path.localeCompare(right.path));
      return { files, functionCount: unit.summary.coverage.functions, classCount: 0,
        unassignedFunctions: 0, lazyFiles: true };
    }
    const context = unit.recoveryContextPath === null ? null :
      await readJson<RecoveryContextInput>(unit.recoveryContextPath);
    const debug = await readSourceDebug(project.directory, unit);
    return buildSourceProjectTree({ functions: unit.functions.map((item) => item.summary), debug, context });
  }

  async #applicationSource(unit: UnitRecord): Promise<string> {
    if (unit.sourcePath === null) throw new CatalogError(404, "SOURCE_NOT_FOUND", "该单元没有合并源码");
    return this.#source(unit.sourcePath);
  }

  async #source(sourcePath: string): Promise<string> {
    const cached = this.#sourceCache.get(sourcePath);
    if (cached !== undefined) return cached;
    const source = await readFile(sourcePath, "utf8");
    if (this.#sourceCache.size >= 2) this.#sourceCache.delete(this.#sourceCache.keys().next().value as string);
    this.#sourceCache.set(sourcePath, source);
    return source;
  }

  async #functionSource(unit: UnitRecord, fn: FunctionRecord): Promise<string> {
    if (fn.summary.sourcePath !== undefined && unit.sourceProject !== null) {
      return this.#source(resolveContained(unit.sourceProject.root, fn.summary.sourcePath));
    }
    return this.#applicationSource(unit);
  }

  async #sourceFunctionContext(unit: UnitRecord, fn: FunctionRecord): Promise<SourceFunctionContext | null> {
    if (unit.sourceProject === null || fn.summary.sourceFileId === undefined) return null;
    const descriptor = unit.sourceProject.files.get(fn.summary.sourceFileId);
    if (descriptor === undefined) return null;
    const file = await this.#sourceProjectFile(unit, fn.summary.sourceFileId, descriptor);
    const sourceFunction = [...file.classes.flatMap((item) => [item.constructor, ...item.methods]),
      ...file.functions, ...file.internalFunctions].find((item) => item.id === fn.summary.id);
    return sourceFunction === undefined ? null : { file, fn: sourceFunction };
  }

  #sourceProjectFile(unit: UnitRecord, fileId: string,
                     descriptor: SourceProjectFileDescriptor): Promise<SourceFileSummary> {
    const project = unit.sourceProject!;
    let pending = project.fileCache.get(fileId);
    if (pending === undefined) {
      pending = this.#loadSourceProjectFile(unit, fileId, descriptor);
      project.fileCache.set(fileId, pending);
      pending.catch(() => project.fileCache.delete(fileId));
    }
    return pending;
  }

  async #loadSourceProjectFile(unit: UnitRecord, fileId: string,
                               descriptor: SourceProjectFileDescriptor): Promise<SourceFileSummary> {
    const project = unit.sourceProject!;
    const report = await readJson<ApplicationReport>(resolveContained(project.root, descriptor.reportPath));
    const sidecar = report.navigation === undefined ?
      await readOptionalJson<RecoveryContextInput>(resolveContained(project.root,
        `navigation/${safeFileToken(descriptor.classEntityId)}.json`)) : null;
    const navigation = report.navigation ?? sidecar ??
      await this.#selectRecoveryContext(unit, report, descriptor.moduleName);
    const contextByKey = new Map(navigation.functions.map((item) => [item.rawEntityKey, item]));
    const path = stripSourceRoot(descriptor.sourcePath);
    const records = (report.functions ?? []).map((item, index): FunctionRecord => {
      const id = item.functionId ?? item.rawFunctionEntityKey ?? `function-${index}`;
      const context = contextByKey.get(item.rawFunctionEntityKey ?? id);
      const summary: FunctionSummary = { id, entityId: context?.entityId ?? null,
        displayName: item.displayName ?? context?.name ?? "<unnamed>",
        emittedName: item.emittedName ?? `function_${index}`, status: item.status ?? "unknown",
        reasons: item.reasons ?? [], blocks: null, operations: item.representedOperationIds?.length ?? null,
        instructions: null, opaqueOperations: null, sourceFileId: fileId, sourcePath: descriptor.sourcePath };
      return { summary, report: item, rawEntry: null, cfgEntry: null, sirEntry: null };
    });
    for (const record of records) {
      if (!unit.functionsById.has(record.summary.id)) {
        unit.functions.push(record); unit.functionsById.set(record.summary.id, record);
      }
    }
    const debug = records.map((item): SourceDebugInput => ({ functionKey: item.summary.id,
      sourceFile: path, lineStart: null }));
    const tree = buildSourceProjectTree({ functions: records.map((item) => item.summary), debug, context: navigation });
    const file = tree.files.find((item) => item.path === path) ?? tree.files[0];
    if (file === undefined) {
      return { id: fileId, path, name: basename(path), moduleName: descriptor.moduleName, pathEvidence: "module",
        imports: [], exports: [], classes: [], functions: [], internalFunctions: [],
        functionCount: descriptor.coverage.functions, lazy: false };
    }
    return { ...file, id: fileId, path, name: basename(path), lazy: false };
  }

  async #selectRecoveryContext(unit: UnitRecord, report: ApplicationReport,
                               moduleName: string): Promise<RecoveryContextInput> {
    if (unit.recoveryContextPath === null) return { functions: [], classBuffers: [], modules: [] };
    let pending = this.#recoveryContextCache.get(unit.recoveryContextPath);
    if (pending === undefined) {
      pending = readJson<RecoveryContextInput>(unit.recoveryContextPath);
      this.#recoveryContextCache.set(unit.recoveryContextPath, pending);
    }
    const context = await pending;
    const keys = new Set((report.functions ?? []).flatMap((item) => item.rawFunctionEntityKey === undefined ? [] : [item.rawFunctionEntityKey]));
    return { functions: context.functions.filter((item) => keys.has(item.rawEntityKey)),
      classBuffers: context.classBuffers.filter((item) => item.methods.some((method) => keys.has(method.rawFunctionEntityKey))),
      modules: context.modules.filter((item) => item.moduleName === moduleName) };
  }

  async #hydrateEvidence(unit: UnitRecord, fn: FunctionRecord, view: WorkbenchView): Promise<void> {
    const target = view === "bytecode" ? "rawEntry" : view === "cfg" ? "cfgEntry" : view === "ir" ? "sirEntry" : null;
    if (target === null || fn[target] !== null) return;
    const path = view === "bytecode" ? unit.rawManifestPath : view === "cfg" ? unit.cfgManifestPath : unit.sirManifestPath;
    if (path === null) return;
    let pending = this.#manifestIndexCache.get(path);
    if (pending === undefined) {
      pending = readJson<ShardManifest>(path).then(indexManifest);
      this.#manifestIndexCache.set(path, pending);
    }
    fn[target] = (await pending).get(fn.summary.id) ?? null;
  }

  #project(projectId: string): ProjectRecord {
    const project = this.#projects.get(projectId);
    if (project === undefined) throw new CatalogError(404, "PROJECT_NOT_FOUND", "找不到该分析项目");
    return project;
  }

  #unit(projectId: string, unitId: string): UnitRecord {
    const unit = this.#project(projectId).units.get(unitId);
    if (unit === undefined) throw new CatalogError(404, "UNIT_NOT_FOUND", "找不到该分析单元");
    return unit;
  }
}

export class CatalogError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

async function loadProject(id: string, directory: string): Promise<ProjectRecord | null> {
  if (await isFile(join(directory, "pipeline.json"))) return loadPipelineProject(id, directory);
  const entries = await safeReadDirectory(directory);
  const filenames = entries.filter((item) => item.isFile()).map((item) => item.name);
  const reports = filenames.filter((name) => name.endsWith("-application-report.json")).sort();
  const units = new Map<string, UnitRecord>();
  for (const reportName of reports) {
    const prefix = reportName.slice(0, -"-application-report.json".length);
    const unit = await loadUnit(directory, prefix, join(directory, reportName));
    if (unit !== null) units.set(prefix, unit);
  }
  for (const entry of entries.filter((item) => item.isDirectory() && item.name.endsWith("-source"))) {
    const prefix = entry.name.slice(0, -"-source".length);
    const unit = await loadSourceProjectUnit(directory, prefix, join(directory, entry.name));
    if (unit !== null) units.set(prefix, unit);
  }
  if (units.size === 0) return null;
  const orderedUnits = [...units.values()].sort((left, right) =>
    Number(right.sourceProject !== null) - Number(left.sourceProject !== null) ||
    left.summary.name.localeCompare(right.summary.name));
  const summary: ProjectSummary = { id, name: humanize(id), path: directory,
    units: orderedUnits.map((item) => item.summary) };
  return { summary, directory, units };
}

async function loadPipelineProject(id: string, directory: string): Promise<ProjectRecord | null> {
  const manifest = await readJson<PipelineManifest>(join(directory, "pipeline.json"));
  if (manifest.kind !== "project-analysis-pipeline" || !Array.isArray(manifest.abcArtifacts)) return null;
  const projectRoot = dirname(dirname(directory)); const units = new Map<string, UnitRecord>();
  for (const abc of manifest.abcArtifacts) {
    const abcRoot = join(directory, "abc", abc.occurrenceId); const sourceRoot = join(abcRoot, "source-project");
    if (!(await isFile(join(sourceRoot, "manifest.json")))) continue;
    const unit = await loadSourceProjectUnit(directory, abc.occurrenceId, sourceRoot, {
      id: abc.occurrenceId, name: abc.occurrencePath,
      rawManifestPath: await optionalManifest(join(abcRoot, "raw")),
      cfgManifestPath: await optionalManifest(join(abcRoot, "cfg")),
      sirManifestPath: await optionalManifest(join(abcRoot, "sir")),
      recoveryContextPath: await optionalFile(join(abcRoot, "recovery-context.json")),
      indexPath: await optionalFile(join(projectRoot, "index.sqlite")),
    });
    if (unit !== null) units.set(unit.summary.id, unit);
  }
  if (units.size === 0) return null;
  const orderedUnits = [...units.values()].sort((left, right) => left.summary.name.localeCompare(right.summary.name));
  return { summary: { id: manifest.pipelineId || id, name: manifest.root?.sourceName ?? humanize(id),
    path: directory, units: orderedUnits.map((item) => item.summary) }, directory, units };
}

async function loadUnit(directory: string, prefix: string, reportPath: string): Promise<UnitRecord | null> {
  const sourcePath = join(directory, `${prefix}-application.js`);
  if (!(await isFile(sourcePath))) return null;
  const report = await readJson<ApplicationReport>(reportPath);
  const rawManifestPath = await existingManifest(directory, `${prefix}-raw`);
  const cfgManifestPath = await existingManifest(directory, `${prefix}-cfg`);
  const sirManifestPath = await existingManifest(directory, `${prefix}-sir`);
  const recoveryContextCandidate = join(directory, `${prefix}-recovery-context.json`);
  const recoveryContextPath = await isFile(recoveryContextCandidate) ? recoveryContextCandidate : null;
  const [raw, cfg, sir] = await Promise.all([
    readOptionalManifest(rawManifestPath), readOptionalManifest(cfgManifestPath), readOptionalManifest(sirManifestPath),
  ]);
  const rawByKey = indexManifest(raw);
  const cfgByKey = indexManifest(cfg);
  const sirByKey = indexManifest(sir);
  const functions = (report.functions ?? []).map((item, index): FunctionRecord => {
    const id = item.functionId ?? `function-${index}`;
    const key = item.rawFunctionEntityKey ?? id;
    const rawEntry = rawByKey.get(key) ?? null;
    const cfgEntry = cfgByKey.get(key) ?? null;
    const sirEntry = sirByKey.get(key) ?? null;
    const summary: FunctionSummary = {
      id,
      entityId: rawEntry?.entityId ?? cfgEntry?.functionEntityId ?? sirEntry?.functionEntityId ?? null,
      displayName: item.displayName ?? "<unnamed>",
      emittedName: item.emittedName ?? `function_${index}`,
      status: item.status ?? "unknown",
      reasons: item.reasons ?? [],
      blocks: sirEntry?.blocks ?? cfgEntry?.blocks ?? null,
      operations: sirEntry?.operations ?? item.representedOperationIds?.length ?? null,
      instructions: rawEntry?.instructionCount ?? null,
      opaqueOperations: sirEntry?.opaqueOperations ?? null,
    };
    return { summary, report: item, rawEntry, cfgEntry, sirEntry };
  });
  const coverage = report.coverage ?? {};
  const availableViews: WorkbenchView[] = ["source"];
  if (rawManifestPath !== null) availableViews.push("bytecode");
  if (cfgManifestPath !== null) availableViews.push("cfg");
  if (sirManifestPath !== null) availableViews.push("ir");
  availableViews.push("details");
  return {
    summary: { id: prefix, name: humanize(prefix), status: report.status ?? "unknown",
      syntaxStatus: report.syntax?.status ?? "unknown",
      coverage: {
        functions: numberOr(coverage.functions, functions.length),
        emittedFunctions: numberOr(coverage.emittedFunctions, 0),
        unsupportedFunctions: numberOr(coverage.unsupportedFunctions, 0),
        operations: numberOr(coverage.operations, 0),
        representedOperations: numberOr(coverage.representedOperations, 0),
      }, availableViews },
    directory, prefix, reportPath, sourcePath, report, functions,
    functionsById: new Map(functions.map((item) => [item.summary.id, item])),
    rawManifestPath, cfgManifestPath, sirManifestPath, recoveryContextPath, sourceProject: null,
  };
}

async function loadSourceProjectUnit(directory: string, prefix: string,
                                     root: string, layout?: SourceProjectLayout): Promise<UnitRecord | null> {
  const manifestPath = join(root, "manifest.json");
  if (!(await isFile(manifestPath))) return null;
  const manifest = await readJson<SourceProjectManifest>(manifestPath);
  if (manifest.kind !== "javascript-source-project" || !Array.isArray(manifest.files)) return null;
  const [rawManifestPath, cfgManifestPath, sirManifestPath] = layout === undefined ? await Promise.all([
    existingManifest(directory, `${prefix}-raw`), existingManifest(directory, `${prefix}-cfg`),
    existingManifest(directory, `${prefix}-sir`),
  ]) : [layout.rawManifestPath, layout.cfgManifestPath, layout.sirManifestPath];
  const recoveryContextCandidate = join(directory, `${prefix}-recovery-context.json`);
  const recoveryContextPath = layout?.recoveryContextPath ??
    (await isFile(recoveryContextCandidate) ? recoveryContextCandidate : null);
  const files = new Map<string, SourceProjectFileDescriptor>();
  for (const descriptor of manifest.files) {
    const path = stripSourceRoot(descriptor.sourcePath);
    files.set(`source-file:${path}`, descriptor);
  }
  const coverage = manifest.coverage ?? {};
  const availableViews: WorkbenchView[] = ["source", "runtime"];
  if (rawManifestPath !== null) availableViews.push("bytecode");
  if (cfgManifestPath !== null) availableViews.push("cfg");
  if (sirManifestPath !== null) availableViews.push("ir");
  availableViews.push("details");
  const functions: FunctionRecord[] = [];
  const unitId = layout?.id ?? prefix; const unitName = layout?.name ?? `${humanize(prefix)} · 全量源码`;
  return { summary: { id: unitId, name: unitName, status: manifest.status ?? "unknown",
    syntaxStatus: manifest.files.every((item) => item.syntaxStatus === "valid") ? "valid" : "invalid",
    coverage: { functions: numberOr(coverage.functions, 0), emittedFunctions: numberOr(coverage.emittedFunctions, 0),
      unsupportedFunctions: numberOr(coverage.unsupportedFunctions, 0), operations: numberOr(coverage.operations, 0),
      representedOperations: numberOr(coverage.representedOperations, 0) }, availableViews },
    directory, prefix, reportPath: manifestPath, sourcePath: null, report: {}, functions,
    functionsById: new Map(), rawManifestPath, cfgManifestPath, sirManifestPath, recoveryContextPath,
    sourceProject: { root, files, fileCache: new Map(), analysisRunKey: manifest.analysis?.runKey ?? null,
      indexPath: layout?.indexPath ?? (manifest.schemaVersion === 2 ? join(root, "index.sqlite") : null),
      resultCache: new Map() } };
}

function functionViewMapping(unit: UnitRecord, fn: FunctionRecord, contentOffset: number | null,
                             exact: boolean): NonNullable<FunctionView["mapping"]>["source"] | undefined {
  if (unit.sourceProject === null || fn.summary.sourceFileId === undefined) return undefined;
  const descriptor = unit.sourceProject.files.get(fn.summary.sourceFileId);
  if (descriptor?.resultPath === undefined || descriptor.sourceId === undefined) return undefined;
  return { fileId: fn.summary.sourceFileId, contentOffset, exact };
}

function mapOriginLocations(shard: ProductionResultShard,
                            descriptor: SourceProjectFileDescriptor): SourceOriginLocation[] {
  const origins = new Map(shard.origins.originSets.map((item) => [item.originSetId, item]));
  return shard.origins.generatedRanges.flatMap((range) => range.originSetIds.flatMap((originSetId) => {
    const origin = origins.get(originSetId);
    return origin === undefined ? [] : [{ ...range, ...origin, sourcePath: descriptor.sourcePath,
      sourceId: descriptor.sourceId! }];
  }));
}
function compareOriginLocations(left: SourceOriginLocation, right: SourceOriginLocation): number {
  const precision = { instruction_exact: 0, region: 1, function: 2, unknown: 3 } as const;
  return (left.sourceEnd - left.sourceStart) - (right.sourceEnd - right.sourceStart) ||
    precision[left.precision] - precision[right.precision] || left.sourceStart - right.sourceStart;
}

interface RawFunctionDebug {
  readonly debug?: { readonly lineStart?: number | null;
    readonly sourceFile?: { readonly displayText?: string } | null };
}

async function readSourceDebug(projectDirectory: string, unit: UnitRecord): Promise<SourceDebugInput[]> {
  const output: SourceDebugInput[] = [];
  const batchSize = 24;
  for (let start = 0; start < unit.functions.length; start += batchSize) {
    const batch = unit.functions.slice(start, start + batchSize);
    const results = await Promise.all(batch.map(async (fn): Promise<SourceDebugInput> => {
      if (unit.rawManifestPath === null || fn.rawEntry?.path === undefined) {
        return { functionKey: fn.summary.id, sourceFile: null, lineStart: null };
      }
      const raw = await readShard(projectDirectory, unit.rawManifestPath, fn.rawEntry) as RawFunctionDebug;
      const line = raw.debug?.lineStart;
      return { functionKey: fn.summary.id, sourceFile: raw.debug?.sourceFile?.displayText ?? null,
        lineStart: typeof line === "number" ? line : null };
    }));
    output.push(...results);
  }
  return output;
}

function renderSourceFile(file: SourceFileSummary, applicationSource: string): string {
  const lines: string[] = [
    `// 反编译文件：${file.path}`,
    `// 模块：${file.moduleName}`,
    `// 路径依据：${file.pathEvidence === "debug" ? "字节码调试信息" :
      file.pathEvidence === "module" ? "模块记录" : "未归属函数的临时路径"}`,
    "// 类和成员归属来自字节码定义关系；函数体保持当前反编译器的原始输出。",
    "",
  ];
  if (file.imports.length > 0) {
    lines.push("// 导入");
    for (const item of file.imports) {
      const imported = item.importedName === item.localName ? item.importedName : `${item.importedName} as ${item.localName}`;
      lines.push(`// import { ${imported} } from ${JSON.stringify(item.moduleRequest)};`);
    }
    lines.push("");
  }
  if (file.exports.length > 0) {
    lines.push("// 导出");
    for (const item of file.exports) {
      const local = item.localName === null ? "<转出>" : item.localName;
      lines.push(`// export ${local} as ${item.exportedName}${item.moduleRequest === null ? "" : ` from ${JSON.stringify(item.moduleRequest)}`};`);
    }
    lines.push("");
  }
  for (const sourceClass of file.classes) {
    const base = sourceClass.baseClass === null ? "" : sourceClass.baseClass.kind === "null" ? " extends null" :
      ` extends ${sourceClass.baseClass.displayName ?? "<unresolved>"}`;
    lines.push(`// ── class ${sourceClass.name}${base} ──`);
    appendFunctionBody(lines, sourceClass.constructor, applicationSource);
    for (const method of sourceClass.methods) appendFunctionBody(lines, method, applicationSource);
  }
  if (file.functions.length > 0) {
    lines.push("// ── 顶层函数 ──");
    for (const fn of file.functions) appendFunctionBody(lines, fn, applicationSource);
  }
  if (file.internalFunctions.length > 0) {
    lines.push("// ── 内部与匿名函数 ──");
    for (const fn of file.internalFunctions) appendFunctionBody(lines, fn, applicationSource);
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function appendFunctionBody(lines: string[], fn: SourceFunctionSummary, applicationSource: string): void {
  const kind = memberKindLabel(fn.memberKind);
  const title = fn.memberKind === "anonymous" && fn.qualifiedName.startsWith("匿名函数") ? fn.qualifiedName :
    `${kind} ${fn.qualifiedName}`;
  lines.push(`// ${title}${fn.sourceLine === null ? "" : ` · 原始行 ${fn.sourceLine}`}`);
  const body = extractFunctionSource(applicationSource, fn.emittedName);
  lines.push(body ?? `// 当前 application.js 中未找到 ${fn.emittedName}`, "");
}

function memberKindLabel(kind: SourceFunctionSummary["memberKind"]): string {
  if (kind === "constructor") return "构造函数";
  if (kind === "static-method") return "静态方法";
  if (kind === "getter") return "读取器";
  if (kind === "setter") return "设置器";
  if (kind === "method") return "方法";
  if (kind === "top-level") return "顶层函数";
  return kind === "anonymous" ? "匿名函数" : "内部函数";
}

function sourceLanguage(filename: string): string {
  return filename.endsWith(".ts") || filename.endsWith(".ets") ? "typescript" : "javascript";
}
function appendFilenameSuffix(filename: string, suffix: string): string {
  const dot = filename.lastIndexOf(".");
  return dot <= 0 ? `${filename}${suffix}` : `${filename.slice(0, dot)}${suffix}${filename.slice(dot)}`;
}

function indexManifest(manifest: ShardManifest | null): ReadonlyMap<string, ManifestEntry> {
  const result = new Map<string, ManifestEntry>();
  for (const item of manifest?.functions ?? []) {
    const key = item.entityKey ?? item.functionEntityKey;
    if (key !== undefined) result.set(key, item);
  }
  return result;
}

async function existingManifest(directory: string, shardDirectory: string): Promise<string | null> {
  const candidate = join(directory, shardDirectory, "manifest.json");
  return await isFile(candidate) ? candidate : null;
}

async function optionalManifest(directory: string): Promise<string | null> {
  return optionalFile(join(directory, "manifest.json"));
}

async function optionalFile(path: string): Promise<string | null> {
  return await isFile(path) ? path : null;
}

async function readOptionalManifest(path: string | null): Promise<ShardManifest | null> {
  return path === null ? null : readJson<ShardManifest>(path);
}

async function readShard(projectDirectory: string, manifestPath: string | null, entry: ManifestEntry | null): Promise<unknown> {
  if (manifestPath === null || entry?.path === undefined) {
    throw new CatalogError(404, "VIEW_NOT_AVAILABLE", "该函数没有这种分析结果");
  }
  const base = dirname(manifestPath);
  const candidate = resolve(base, entry.path);
  const allowed = `${resolve(base)}${sep}`;
  if (!candidate.startsWith(allowed) || !candidate.startsWith(`${resolve(projectDirectory)}${sep}`)) {
    throw new CatalogError(400, "INVALID_SHARD_PATH", "分析清单包含非法文件路径");
  }
  return readJson<unknown>(candidate);
}

async function safeReadDirectory(path: string) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function readJson<T>(path: string): Promise<T> { return JSON.parse(await readFile(path, "utf8")) as T; }
async function readOptionalJson<T>(path: string): Promise<T | null> {
  try { return await readJson<T>(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}
function resolveContained(root: string, child: string): string {
  const base = resolve(root); const candidate = resolve(base, child);
  if (candidate === base || !candidate.startsWith(`${base}${sep}`))
    throw new CatalogError(400, "INVALID_SOURCE_PATH", "源码工程包含非法文件路径");
  return candidate;
}
function stripSourceRoot(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/^\/+/, "");
  return normalized.startsWith("source/") ? normalized.slice("source/".length) : normalized;
}
function safeFileToken(value: string): string { return value.replace(/[^A-Za-z0-9._-]/g, "_"); }
function numberOr(value: number | undefined, fallback: number): number { return typeof value === "number" ? value : fallback; }
function humanize(value: string): string { return basename(value).replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()); }

function functionsInFile(file: SourceFileSummary): readonly SourceFunctionSummary[] {
  return [...file.classes.flatMap((item) => [item.constructor, ...item.methods]),
    ...file.functions, ...file.internalFunctions];
}
