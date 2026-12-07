import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import { createNameOverlayId, NavigationService, TaskScheduler, type WorkSchedule, type HeadlessProjectSession } from "@arkreverse/application";
import type { SourceResultV1, SourceOutputMode } from "@arkreverse/protocol";
import type { EntityKind, EntityQueryResult } from "@arkreverse/index";
import type { SourceUnit, SourceUnitFunction } from "@arkreverse/source";
import { applySourceFileNameOverlays, applySourceTreeNameOverlays, sourceUnitFile } from "@arkreverse/source";
import { CatalogError } from "./catalog.js";
import { formatCfgFunction, formatDetails, formatRawFunctionWithLocations } from "./format.js";
import type { FunctionPage, FunctionSummary, FunctionView, ProjectSummary, SourceFileSummary,
  SourceFunctionSummary, SourceProjectTree, WorkbenchFunctionLocation, WorkbenchView } from "./model.js";

const UNIT_ID = "on-demand";

/** Adapts the compact catalog/on-demand core to the existing desktop navigation contract. */
export class HeadlessWorkbenchCatalog {
  private session: HeadlessProjectSession | null = null;
  private coverage: Awaited<ReturnType<HeadlessProjectSession["sourceCoverage"]>> | null = null;
  private inputArtifacts: readonly string[] = [];
  private readonly scopeFacts=new Map<string,NonNullable<SourceFileSummary["functionScopes"]>>();
  private readonly classNameFacts=new Map<string,NonNullable<SourceFileSummary["classNames"]>>();

  constructor(private readonly openSession: () => Promise<HeadlessProjectSession>) {}
  private readonly scheduler = new TaskScheduler(2);
  async close(): Promise<void> { await this.scheduler.close(); await this.session?.close(); this.session = null; this.scopeFacts.clear();this.classNameFacts.clear(); }
  bulkSchedule(signal: AbortSignal): WorkSchedule {
    return (key, action) => this.scheduler.run(`bulk:${randomUUID()}:${key}`, this.requireSession().summary.projectId,
      2, async combined => { combined.throwIfAborted(); return action(); }, signal);
  }
  private getSource(session: HeadlessProjectSession, input: Parameters<HeadlessProjectSession["getSource"]>[0]) {
    const key = `source:${input.sourceUnitKey}:${input.mode ?? "readable-js"}:${createNameOverlayId(input.nameOverlays)}:${session.annotations.snapshot().revision}`;
    return this.scheduler.run(key, session.summary.projectId, 0,
      signal => session.getFinalSource({ ...input, signal }), input.signal);
  }
  private pandaPage(session: HeadlessProjectSession, input: Parameters<HeadlessProjectSession["pandaPage"]>[0]) {
    return this.scheduler.run(`panda:${input.functionEntityKey}:${input.instructionOffset ?? 0}:${input.instructionLimit ?? 200}`,
      session.summary.projectId, 0, signal => session.pandaPage({ ...input, signal }), input.signal);
  }
  private cfgSlice(session: HeadlessProjectSession, input: Parameters<HeadlessProjectSession["cfgSlice"]>[0]) {
    return this.scheduler.run(`cfg:${input.functionEntityKey}:${input.maxBlocks}:${input.maxEdges}`, session.summary.projectId,
      0, signal => session.cfgSlice({ ...input, signal }), input.signal);
  }

  async refresh(): Promise<void> {
    this.scopeFacts.clear();
    this.classNameFacts.clear();
    await this.session?.close();
    try {
      this.session = await this.openSession(); this.coverage = await this.session.sourceCoverage();
      const state = await this.session.project.state();
      this.inputArtifacts = [...new Set(state.occurrences.filter(item => item.parentOccurrenceId === undefined).map(item => item.artifactId))].sort();
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" ||
          (error instanceof Error && error.message.includes("headless context is missing"))) {
        this.session = null; return;
      }
      throw error;
    }
  }

  hasProject(projectId: string): boolean { return this.session?.summary.projectId === projectId; }

  projectSnapshot(): { projectId: string; baselines: readonly string[]; inputArtifacts: readonly string[];
    annotationsRevision: number; workspaceContextHash: string } | null {
    const session = this.session;
    if (session === null) return null;
    return {
      projectId: session.summary.projectId,
      baselines: [...session.summary.baselines],
      inputArtifacts: this.inputArtifacts,
      annotationsRevision: session.annotations.snapshot().revision,
      workspaceContextHash: session.workspaceContextHash(),
    };
  }

  listPackages() {
    return this.session?.packages() ?? [];
  }

  queryEntity(entityKey: string): EntityQueryResult | null {
    const session = this.session; if (session === null) return null;
    const indexed = session.indexedEntity(entityKey); if (indexed === null) return null;
    const functionDetail = session.sourceUnits().flatMap(unit => functionsInUnit(unit))
      .find(fn => fn.entityKey === entityKey);
    const originalName = indexed.entity.displayName;
    return { snapshotId: indexed.baselineKey, artifactId: indexed.artifactId, entityKey,
      kind: entityKind(indexed.entity.kind), originalEntityId: indexed.entity.rawEntityId ?? String(indexed.entity.localId),
      parentKey: null, parentName: null, originalDisplayName: originalName, overlayName: null,
      displayName: originalName, sourcePath: indexed.entity.sourcePath,
      codeSize: functionDetail === undefined ? null : Number(functionDetail.totalCodeBytes),
      hasBody: functionDetail?.hasBody ?? false, status: "decoded", indexedAt: session.project.manifest.createdAt };
  }

  listProjects(): readonly ProjectSummary[] {
    return this.session === null ? [] : [this.projectSummary(this.session)];
  }

  packageSourceDirectory() { return this.session?.sourceDirectory() ?? []; }
  navigation() {
    const session = this.requireSession();
    return new NavigationService({ units: () => session.sourceUnits(), source: async (key, mode) =>
      (await this.getSource(session, { sourceUnitKey: key, mode })).view });
  }
  searchSource(query: string, full: boolean, signal: AbortSignal, progress: Parameters<HeadlessProjectSession["searchSource"]>[1]) {
    return this.requireSession().searchSource({ query, fullApplication: full, signal, maxMatches: 5000,
      schedule: this.bulkSchedule(signal) }, progress);
  }

  searchIndex(query: string, options: { readonly kind?: string; readonly cursor?: string; readonly limit?: number;
    readonly mode?: "exact" | "prefix" | "substring" | "fulltext" } = {}) {
    const session = this.requireSession(), result = session.searchPage(query, options);
    const files = new Map<string, string[]>();
    const byArtifactPath = new Map<string, string[]>();
    const baselineToArtifact = new Map<string, string>();
    for (const { artifactId, unit } of session.sourceDirectory()) {
      files.set(unit.logicalPath, [...(files.get(unit.logicalPath) ?? []), unit.sourceUnitKey]);
      const artKey = `${artifactId}\0${unit.logicalPath}`;
      byArtifactPath.set(artKey, [...(byArtifactPath.get(artKey) ?? []), unit.sourceUnitKey]);
    }
    for (const summaryItem of session.listSourceUnits({ limit: 200 }).items) {
      // baselineToArtifact resolved lazily below via indexedEntity when needed
      void summaryItem;
    }
    return { ...result, items: result.items.map(item => {
      if (!item.sourcePath) return item;
      const candidates = files.get(item.sourcePath);
      if (candidates?.length === 1) return { ...item, fileId: candidates[0], sourceUnitKey: candidates[0] };
      let artifactId = baselineToArtifact.get(item.baselineKey);
      if (artifactId === undefined) {
        const found = session.indexedEntity(item.entityKey);
        if (found) {
          artifactId = found.artifactId;
          baselineToArtifact.set(item.baselineKey, artifactId);
        }
      }
      const scoped = artifactId ? byArtifactPath.get(`${artifactId}\0${item.sourcePath}`) : undefined;
      return scoped?.length === 1 ? { ...item, fileId: scoped[0], sourceUnitKey: scoped[0] } : item;
    }) };
  }

  findReferences(entityKey: string, direction: "incoming" | "outgoing" | "both" = "both", limit = 200) {
    return this.requireSession().findReferences(entityKey, direction, limit);
  }

  callGraph(entityKey: string, options: { readonly direction?: "incoming" | "outgoing" | "both";
    readonly depth?: number; readonly maxNodes?: number } = {}) {
    return this.requireSession().callGraph(entityKey, options);
  }

  async functionView(functionEntityKey: string) {
    const location = await this.locateFunction(functionEntityKey);
    return this.getFunctionView(location.projectId, location.unitId, functionEntityKey, "source");
  }

  instructions(input: { readonly functionEntityKey: string; readonly instructionOffset?: number;
    readonly instructionLimit?: number }) {
    return this.pandaPage(this.requireSession(), input);
  }

  async listSourceFiles(input: { readonly query?: string; readonly cursor?: string; readonly limit?: number } = {}) {
    const session = this.requireSession();
    const query = (input.query ?? "").toLocaleLowerCase();
    const units = session.sourceUnits().filter(unit => unit.logicalPath.toLocaleLowerCase().includes(query) || unit.sourceUnitKey === input.query)
      .sort((a, b) => a.logicalPath.localeCompare(b.logicalPath) || a.sourceUnitKey.localeCompare(b.sourceUnitKey));
    const offset = Number(input.cursor ?? "0"), limit = Math.max(1, Math.min(input.limit ?? 30, 100));
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > units.length || !Number.isSafeInteger(limit)) throw new CatalogError(400, "INVALID_ARGUMENT", "无效的源码目录分页参数");
    const files = units.slice(offset, offset + limit).map(unit => ({ id: unit.sourceUnitKey, sourceUnitKey: unit.sourceUnitKey,
      path: unit.logicalPath, moduleName: unit.moduleName, functionCount: unit.functionCount }));
    const hasMore = offset + files.length < units.length;
    return { kind: "source-file-page", query: input.query ?? "", files, total: units.length, returned: files.length, hasMore,
      nextCursor: hasMore ? String(offset + files.length) : null, scopeComplete: true };
  }

  async sourceResult(fileId: string, names: ReadonlyMap<string, string> = new Map()) {
    const session = this.requireSession(); const unit = this.sourceUnit(session, fileId);
    return (await this.getSource(session, { sourceUnitKey: unit.sourceUnitKey, nameOverlays: unitOverlays(unit, names) })).view;
  }

  getProject(projectId: string): ProjectSummary {
    const session = this.requireProject(projectId); return this.projectSummary(session);
  }

  listFunctions(projectId: string, unitId: string, query: string, offset: number, limit: number): FunctionPage {
    const session = this.requireUnit(projectId, unitId);
    const normalized = query.trim().toLocaleLowerCase();
    const functions = session.sourceUnits().flatMap(unit => functionsInUnit(unit).map(fn => functionSummary(unit, fn)));
    const matches = normalized.length === 0 ? functions : functions.filter(fn =>
      [fn.displayName, fn.emittedName, fn.entityId ?? "", fn.id]
        .some(value => value.toLocaleLowerCase().includes(normalized)));
    return { total: matches.length, offset, limit, functions: matches.slice(offset, offset + limit) };
  }

  async locateFunction(functionKey: string, projectId?: string,
                       overlayNames: ReadonlyMap<string, string> = new Map()): Promise<WorkbenchFunctionLocation> {
    const session = projectId === undefined ? this.requireSession() : this.requireProject(projectId);
    for (const unit of session.sourceUnits()) {
      const fn = functionsInUnit(unit).find(item => item.entityKey === functionKey);
      if (fn === undefined) continue;
      const file = applySourceFileNameOverlays(sourceFile(unit), overlayNames);
      const functionDetail = functionsInFile(file).find(item => item.id === functionKey);
      if (functionDetail !== undefined) return { projectId: session.summary.projectId,
        unitId: UNIT_ID, file, function: functionDetail };
    }
    throw new CatalogError(404, "FUNCTION_NOT_FOUND", "索引中的函数没有可打开的源码位置");
  }

  async getSourceTree(projectId: string, unitId: string,
                      overlayNames: ReadonlyMap<string, string> = new Map()): Promise<SourceProjectTree> {
    const session = this.requireUnit(projectId, unitId);
    const entries = session.sourceDirectory();
    const packages = session.packages();
    const tree: SourceProjectTree = {
      files: entries.map(({ artifactId, unit }) => {
        const pkg = session.packageForArtifact(artifactId);
        return {
          id: unit.sourceUnitKey,
          path: unit.logicalPath,
          name: basename(unit.logicalPath),
          moduleName: unit.moduleName,
          ...(pkg ? { packageId: pkg.id, packageName: pkg.name } : {}),
          pathEvidence: unit.pathEvidence,
          imports: unit.imports,
          exports: unit.exports,
          classes: [],
          functions: [],
          internalFunctions: [],
          functionCount: unit.functionCount,
          lazy: true,
        };
      }).sort((left, right) => left.path.localeCompare(right.path) || left.id.localeCompare(right.id)),
      packages,
      functionCount: entries.reduce((sum, { unit }) => sum + unit.functionCount, 0),
      classCount: entries.reduce((sum, { unit }) => sum + unit.classes.length, 0),
      unassignedFunctions: 0,
      lazyFiles: true,
    };
    return applySourceTreeNameOverlays(tree, overlayNames);
  }

  async getSourceFile(projectId: string, unitId: string, fileId: string,
                      overlayNames: ReadonlyMap<string, string> = new Map()): Promise<SourceFileSummary> {
    const unit = this.sourceUnit(this.requireUnit(projectId, unitId), fileId);
    const scopes=this.scopeFacts.get(unit.sourceUnitKey);
    const classNames=this.classNameFacts.get(unit.sourceUnitKey);
    return applySourceFileNameOverlays({...sourceFile(unit),...(scopes?{functionScopes:scopes}:{}),...(classNames?{classNames}:{})}, overlayNames);
  }

  async getSourceFileView(projectId: string, unitId: string, fileId: string,
                          view: "source" | "runtime" = "source",
                          overlayNames: ReadonlyMap<string, string> = new Map(), signal?: AbortSignal): Promise<FunctionView> {
    const session = this.requireUnit(projectId, unitId); const unit = this.sourceUnit(session, fileId);
    const generated = await this.getSource(session, { sourceUnitKey: unit.sourceUnitKey,
      mode: view === "runtime" ? "low-level-js" : "readable-js", nameOverlays: unitOverlays(unit, overlayNames),
      ...(signal === undefined ? {} : { signal }) });
    this.coverage = await session.sourceCoverage();
    if(view==="source")this.rememberSourceFacts(unit.sourceUnitKey,generated.view);
    const content = generated.view.text;
    return { view, language: "javascript", content, sourceId: generated.view.sourceId, navigation: navigationMetadata(generated.view, 0),
      sourceMode: generated.view.identity.sourceMode, quality: generated.view.coverage, diagnostics: generated.view.diagnostics,
      filename: view === "runtime" ? `${basename(unit.logicalPath)}.runtime.js` : basename(unit.logicalPath),
      mapping: { source: { fileId, contentOffset: 0, exact: view === "runtime" } } };
  }

  async getFunctionView(projectId: string, unitId: string, functionId: string,
                        view: WorkbenchView, overlayNames: ReadonlyMap<string, string> = new Map(), signal?: AbortSignal,
                        pc?: string): Promise<FunctionView> {
    const session = this.requireUnit(projectId, unitId); const target = this.function(session, functionId);
    if (view === "source") {
      const generated = await this.getSource(session, { sourceUnitKey: target.unit.sourceUnitKey,
        nameOverlays: unitOverlays(target.unit, overlayNames), ...(signal === undefined ? {} : { signal }) });
      this.coverage = await session.sourceCoverage();
      this.rememberSourceFacts(target.unit.sourceUnitKey,generated.view);
      const fn = generated.view.functions.find(item => item.entityKey === functionId);
      const range = fn?.bodyRange;
      const inlined = fn?.state === "generated" && range == null;
      const inlinedPrefix = inlined
        ? `// ${fn?.displayName ?? target.fn.displayName} 已展平/内联至所属模块顶层或类静态字段，以下展示完整可读源码：\n`
        : "";
      const content = range != null
        ? generated.view.text.slice(range.start, range.end)
        : inlined
          ? `${inlinedPrefix}${generated.view.text}`
          : `// ${fn?.displayName ?? target.fn.displayName}: ${fn?.diagnostics.map(value => value.message).join("; ") || fn?.state}`;
      return { view, language: "javascript", content: `${content.trimEnd()}\n`, sourceId: generated.view.sourceId,
        navigation: navigationMetadata(generated.view, range?.start ?? (inlined ? -inlinedPrefix.length : 0)),
        sourceMode: generated.view.identity.sourceMode, quality: generated.view.coverage, diagnostics: fn?.diagnostics ?? [],
        filename: `${overlayNames.get(functionId) ?? target.fn.displayName}.js`,
        mapping: { source: { fileId: target.unit.sourceUnitKey, contentOffset: range?.start ?? (inlined ? -inlinedPrefix.length : null), exact: false } } };
    }
    if (view === "runtime") {
      const generated = await this.getSource(session, { sourceUnitKey: target.unit.sourceUnitKey,
        mode: "low-level-js", nameOverlays: unitOverlays(target.unit, overlayNames), ...(signal === undefined ? {} : { signal }) });
      const range = generated.view.functions.find(item => item.entityKey === functionId)?.bodyRange;
      if (range == null)
        throw new CatalogError(404, "SOURCE_NOT_FOUND", "该函数没有可定位的底层实现");
      const { start, end } = range;
      return { view, language: "javascript", content: `${generated.view.text.slice(start, end).trimEnd()}\n`,
        sourceId: generated.view.sourceId, navigation: navigationMetadata(generated.view, start),
        filename: `${target.fn.displayName}.runtime.js`,
        mapping: { source: { fileId: target.unit.sourceUnitKey, contentOffset: start, exact: true } } };
    }
    if (view === "bytecode") {
      let page = await this.pandaPage(session, { functionEntityKey: functionId, instructionLimit: 500,
        ...(signal === undefined ? {} : { signal }) });
      let pages = 1;
      while (pc !== undefined && page.page.hasMore &&
          BigInt(page.instructions.at(-1)!.pc) < BigInt(pc)) {
        signal?.throwIfAborted();
        if (pages++ >= 100) throw new CatalogError(422, "BYTECODE_PAGE_BUDGET", "目标位置超过当前 50000 条指令查找预算，请使用无头分页读取");
        page = await this.pandaPage(session, { functionEntityKey: functionId, instructionLimit: 500,
          instructionOffset: page.page.offset + page.page.returned, ...(signal === undefined ? {} : { signal }) });
      }
      if (pc !== undefined && !page.instructions.some(instruction => BigInt(instruction.pc) === BigInt(pc)))
        throw new CatalogError(404, "PC_NOT_FOUND", "函数中没有该地址的指令");
      const formatted = formatRawFunctionWithLocations({ entityId: page.functionEntityId, name: page.displayName,
        code: { decode: { instructions: page.instructions } } });
      const suffix = page.page.hasMore || page.page.offset > 0 ?
        `\n; 当前显示第 ${page.page.offset + 1}–${page.page.offset + page.page.returned}/${page.page.total} 条指令\n` : "";
      return { view, language: "ark-bytecode", content: `${formatted.content}${suffix}`,
        filename: `${page.functionEntityId}.bytecode.txt`, mapping: { instructions: formatted.instructions } };
    }
    if (view === "cfg") {
      const cfg = await this.cfgSlice(session, { functionEntityKey: functionId, maxBlocks: 500, maxEdges: 5_000,
        ...(signal === undefined ? {} : { signal }) });
      return formatCfgFunction({ functionEntityId: cfg.functionEntityId, entryBlockKey: cfg.entryBlockKey,
        blocks: cfg.blocks, edges: cfg.edges, coverage: cfg.coverage, diagnostics: cfg.diagnostics });
    }
    if (view === "details") return { view, language: "json",
      content: formatDetails({ sourceUnitKey: target.unit.sourceUnitKey, function: target.fn }),
      filename: `${target.fn.originalEntityId}.json` };
    throw new CatalogError(404, "VIEW_NOT_AVAILABLE", "按需项目不保存这种中间视图");
  }

  async getSourceOrigins(projectId: string, unitId: string, fileId: string, offset: number, sourceId?: string) {
    const session = this.requireUnit(projectId, unitId); this.sourceUnit(session, fileId);
    const view = (await this.getSource(session, { sourceUnitKey: fileId, mode: "low-level-js" })).view;
    if (sourceId !== undefined && sourceId !== view.sourceId)
      throw new CatalogError(409, "STALE_SOURCE", "源码版本已变化，请刷新后再读取来源映射");
    return originLocations(view).filter(item => item.sourceStart <= offset && offset < item.sourceEnd);
  }

  async getGeneratedRanges(projectId: string, unitId: string, functionKey: string,
                           pc: string) {
    const session = this.requireUnit(projectId, unitId); const target = this.function(session, functionKey);
    const view = (await this.getSource(session, { sourceUnitKey: target.unit.sourceUnitKey, mode: "low-level-js" })).view;
    return originLocations(view).filter(item => item.functionEntityKey === functionKey &&
      item.pcRanges.some(range => BigInt(range.startPc) <= BigInt(pc) && BigInt(pc) < BigInt(range.endPcExclusive)));
  }

  async getFunctionDiagnostics(projectId: string, unitId: string,
                               functionKey: string) {
    const session = this.requireUnit(projectId, unitId); const target = this.function(session, functionKey);
    await this.getSource(session, { sourceUnitKey: target.unit.sourceUnitKey });
    const result = await session.diagnostics({ functionKey });
    return result.items.map(item => ({ ...item, functionKey,
      ...(item.location === null ? {} : { originalPc: item.location.startPc }),
      recoveryAction: "保留字节码证据，按诊断分类继续补充恢复规则" }));
  }

  private projectSummary(session: HeadlessProjectSession): ProjectSummary {
    const summary = session.summary;
    return { id: summary.projectId, name: summary.name, path: session.project.root,
      recoveryEvidence: session.recoveryEvidence(), units: [{
      id: UNIT_ID, name: "按需源码目录", status: "complete", syntaxStatus: "按需检查",
      sourceCoverage: this.coverage,
      coverage: { functions: summary.functions, emittedFunctions: this.coverage?.counts.generated ?? 0,
        unsupportedFunctions: this.coverage?.counts.unsupported ?? 0,
        operations: 0, representedOperations: 0 },
      availableViews: ["source", "runtime", "bytecode", "cfg", "details"],
    }] };
  }

  private requireSession(): HeadlessProjectSession {
    if (this.session === null) throw new CatalogError(404, "PROJECT_NOT_FOUND", "找不到该分析项目");
    return this.session;
  }

  private rememberSourceFacts(key:string,view:SourceResultV1):void{
    const facts=Object.fromEntries(view.functions.flatMap(fn=>fn.scope?[[fn.entityKey,fn.scope]]:[]));
    this.scopeFacts.delete(key);this.scopeFacts.set(key,facts);this.classNameFacts.set(key,view.classNames??[]);
    if(this.scopeFacts.size>64){const oldest=this.scopeFacts.keys().next().value!;this.scopeFacts.delete(oldest);this.classNameFacts.delete(oldest);}
  }

  private requireProject(projectId: string): HeadlessProjectSession {
    const session = this.requireSession();
    if (session.summary.projectId !== projectId) throw new CatalogError(404, "PROJECT_NOT_FOUND", "找不到该分析项目");
    return session;
  }

  private requireUnit(projectId: string, unitId: string): HeadlessProjectSession {
    const session = this.requireProject(projectId);
    if (unitId !== UNIT_ID) throw new CatalogError(404, "UNIT_NOT_FOUND", "找不到该分析单元");
    return session;
  }

  private sourceUnit(session: HeadlessProjectSession, sourceUnitKey: string): SourceUnit {
    const exact = session.sourceUnits().filter(unit => unit.sourceUnitKey === sourceUnitKey);
    const matches = exact.length ? exact : session.sourceUnits().filter(unit => unit.logicalPath === sourceUnitKey);
    if (matches.length !== 1) throw new CatalogError(404, "SOURCE_FILE_NOT_FOUND", "找不到该源码文件");
    return matches[0]!;
  }

  private function(session: HeadlessProjectSession, functionKey: string): { unit: SourceUnit; fn: SourceUnitFunction } {
    const matches = session.sourceUnits().flatMap(unit => functionsInUnit(unit)
      .filter(fn => fn.entityKey === functionKey).map(fn => ({ unit, fn })));
    if (matches.length !== 1) throw new CatalogError(404, "FUNCTION_NOT_FOUND", "找不到该函数");
    return matches[0]!;
  }
}

function sourceFile(unit: SourceUnit): SourceFileSummary {
  return { ...sourceUnitFile(unit), lazy: false };
}

function navigationMetadata(view: SourceResultV1, offset: number): NonNullable<FunctionView["navigation"]> {
  return { sourceUnitKey: view.identity.sourceUnitKey, mode: view.identity.sourceMode as SourceOutputMode,
    offset, sourceId: view.sourceId, symbols: view.symbols, functions: view.functions, origins: view.origins,
    ...(view.classNames?{classNames:view.classNames}:{}) };
}
function originLocations(view: SourceResultV1) {
  return view.origins.flatMap(origin => "range" in origin ? origin.locations.map(location => ({
    sourceId: view.sourceId, sourcePath: view.logicalPath, functionKey: location.functionEntityKey,
    spanId: `${view.sourceId}:${origin.range.start}:${origin.range.end}`, sourceEntityId: location.functionEntityKey, originSetIds: [],
    functionEntityKey: location.functionEntityKey, sourceStart: origin.range.start, sourceEnd: origin.range.end,
    precision: origin.precision === "instruction" ? "instruction_exact" as const : "region" as const,
    originSetId: `${view.sourceId}:${origin.range.start}:${location.startPc}`, instructionEntityKeys: [],
    pcRanges: [{ startPc: location.startPc, endPcExclusive: location.endPcExclusive }] })) : []);
}

function unitOverlays(unit: SourceUnit, overlays: ReadonlyMap<string, string>): Readonly<Record<string, string>> {
  const keys = new Set([...functionsInUnit(unit).map(fn => fn.entityKey), ...unit.classes.map(cls => cls.classUnitKey)]);
  return Object.fromEntries([...overlays].filter(([key]) => keys.has(key)));
}

function functionSummary(unit: SourceUnit, fn: SourceUnitFunction): FunctionSummary {
  return { id: fn.entityKey, entityId: fn.originalEntityId, displayName: fn.displayName,
    emittedName: `__ark_impl_${fn.originalEntityId}`, status: fn.hasBody ? "catalogued" : "no-body", reasons: [], blocks: null,
    operations: null, instructions: fn.instructionCount, opaqueOperations: null,
    sourceFileId: unit.sourceUnitKey, sourcePath: unit.logicalPath };
}

function functionsInUnit(unit: SourceUnit): readonly SourceUnitFunction[] {
  return [...unit.classes.flatMap(sourceClass => [sourceClass.constructor, ...sourceClass.methods]),
    ...unit.functions, ...unit.internalFunctions];
}

function functionsInFile(file: SourceFileSummary): readonly SourceFunctionSummary[] {
  return [...file.classes.flatMap(sourceClass => [sourceClass.constructor, ...sourceClass.methods]),
    ...file.functions, ...file.internalFunctions];
}

function entityKind(kind: string): EntityKind {
  if (kind === "record") return "module-record";
  if (kind === "binding" || kind === "unknown") return "field";
  return kind as EntityKind;
}
