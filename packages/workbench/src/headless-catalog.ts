import { basename } from "node:path";
import type { DecompiledSourceUnitV1, HeadlessProjectSession } from "@arkreverse/application";
import type { EntityKind, EntityQueryResult } from "@arkreverse/index";
import type { SourceUnit, SourceUnitFunction } from "@arkreverse/source";
import { applySourceFileNameOverlays, applySourceTreeNameOverlays, readableClosureReferences,
  renderReadableFunction, renderReadableSourceFile } from "@arkreverse/source";
import { CatalogError } from "./catalog.js";
import { formatCfgFunction, formatDetails, formatRawFunctionWithLocations } from "./format.js";
import type { FunctionPage, FunctionSummary, FunctionView, ProjectSummary, SourceFileSummary,
  SourceFunctionSummary, SourceProjectTree, WorkbenchFunctionLocation, WorkbenchView } from "./model.js";

const UNIT_ID = "on-demand";

/** Adapts the compact catalog/on-demand core to the existing desktop navigation contract. */
export class HeadlessWorkbenchCatalog {
  private session: HeadlessProjectSession | null = null;

  constructor(private readonly openSession: () => Promise<HeadlessProjectSession>) {}

  async refresh(): Promise<void> {
    await this.session?.close();
    try { this.session = await this.openSession(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" ||
          (error instanceof Error && error.message.includes("headless context is missing"))) {
        this.session = null; return;
      }
      throw error;
    }
  }

  hasProject(projectId: string): boolean { return this.session?.summary.projectId === projectId; }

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
    const units = session.sourceUnits();
    const tree: SourceProjectTree = {
      files: units.map(unit => ({ id: unit.sourceUnitKey, path: unit.logicalPath, name: basename(unit.logicalPath),
        moduleName: unit.moduleName, pathEvidence: unit.pathEvidence, imports: unit.imports, exports: unit.exports,
        classes: [], functions: [], internalFunctions: [], functionCount: unit.functionCount, lazy: true }))
        .sort((left, right) => left.path.localeCompare(right.path)),
      functionCount: units.reduce((sum, unit) => sum + unit.functionCount, 0),
      classCount: units.reduce((sum, unit) => sum + unit.classes.length, 0),
      unassignedFunctions: 0,
      lazyFiles: true,
    };
    return applySourceTreeNameOverlays(tree, overlayNames);
  }

  async getSourceFile(projectId: string, unitId: string, fileId: string,
                      overlayNames: ReadonlyMap<string, string> = new Map()): Promise<SourceFileSummary> {
    const unit = this.sourceUnit(this.requireUnit(projectId, unitId), fileId);
    return applySourceFileNameOverlays(sourceFile(unit), overlayNames);
  }

  async getSourceFileView(projectId: string, unitId: string, fileId: string,
                          view: "source" | "runtime" = "source",
                          overlayNames: ReadonlyMap<string, string> = new Map()): Promise<FunctionView> {
    const session = this.requireUnit(projectId, unitId); const unit = this.sourceUnit(session, fileId);
    const generated = await session.getSource({ sourceUnitKey: unit.sourceUnitKey,
      nameOverlays: Object.fromEntries(overlayNames) });
    const content = view === "runtime" ? generated.result.text : explainUnavailableBodies(
      renderReadableSourceFile(sourceFile(unit), generated.result.text, overlayNames), sourceFile(unit), generated.result);
    return { view, language: view === "runtime" ? "javascript" : sourceLanguage(unit.logicalPath), content,
      filename: view === "runtime" ? `${basename(unit.logicalPath)}.runtime.js` : basename(unit.logicalPath),
      mapping: { source: { fileId, contentOffset: 0, exact: view === "runtime" } } };
  }

  async getFunctionView(projectId: string, unitId: string, functionId: string,
                        view: WorkbenchView, overlayNames: ReadonlyMap<string, string> = new Map()): Promise<FunctionView> {
    const session = this.requireUnit(projectId, unitId); const target = this.function(session, functionId);
    if (view === "source") {
      const generated = await session.getSource({ sourceUnitKey: target.unit.sourceUnitKey,
        nameOverlays: Object.fromEntries(overlayNames) });
      const file = sourceFile(target.unit);
      const summary = functionsInFile(file).find(item => item.id === functionId);
      if (summary === undefined) throw new CatalogError(404, "SOURCE_NOT_FOUND", "该函数没有可定位的反编译源码");
      const content = explainUnavailableBodies(renderReadableFunction(summary, generated.result.text, 1,
        overlayNames.get(functionId), readableClosureReferences(file, overlayNames)), file, generated.result);
      return { view, language: "javascript", content: `${content.trimEnd()}\n`,
        filename: `${overlayNames.get(functionId) ?? target.fn.displayName}.js`,
        mapping: { source: { fileId: target.unit.sourceUnitKey, contentOffset: 0, exact: false } } };
    }
    if (view === "runtime") {
      const generated = await session.getSource({ sourceUnitKey: target.unit.sourceUnitKey,
        nameOverlays: Object.fromEntries(overlayNames) });
      const result = generated.result.functions.find(item => item.rawFunctionEntityKey === functionId);
      if (result?.functionSpan === null || result === undefined)
        throw new CatalogError(404, "SOURCE_NOT_FOUND", "该函数没有可定位的底层实现");
      const start = result.functionSpan.start.offset; const end = result.functionSpan.end.offset;
      return { view, language: "javascript", content: `${generated.result.text.slice(start, end).trimEnd()}\n`,
        filename: `${target.fn.displayName}.runtime.js`,
        mapping: { source: { fileId: target.unit.sourceUnitKey, contentOffset: start, exact: true } } };
    }
    if (view === "bytecode") {
      const page = await session.pandaPage({ functionEntityKey: functionId, instructionLimit: 500 });
      const formatted = formatRawFunctionWithLocations({ entityId: page.functionEntityId, name: page.displayName,
        code: { decode: { instructions: page.instructions } } });
      const suffix = page.page.hasMore ? `\n; 仅显示前 ${page.page.returned}/${page.page.total} 条指令\n` : "";
      return { view, language: "ark-bytecode", content: `${formatted.content}${suffix}`,
        filename: `${page.functionEntityId}.bytecode.txt`, mapping: { instructions: formatted.instructions } };
    }
    if (view === "cfg") {
      const cfg = await session.cfgSlice({ functionEntityKey: functionId, maxBlocks: 500, maxEdges: 5_000 });
      return formatCfgFunction({ functionEntityId: cfg.functionEntityId, entryBlockKey: cfg.entryBlockKey,
        blocks: cfg.blocks, edges: cfg.edges, coverage: cfg.coverage, diagnostics: cfg.diagnostics });
    }
    if (view === "details") return { view, language: "json",
      content: formatDetails({ sourceUnitKey: target.unit.sourceUnitKey, function: target.fn }),
      filename: `${target.fn.originalEntityId}.json` };
    throw new CatalogError(404, "VIEW_NOT_AVAILABLE", "按需项目不保存这种中间视图");
  }

  async getSourceOrigins(projectId: string, unitId: string, fileId: string, _offset: number): Promise<readonly never[]> {
    this.sourceUnit(this.requireUnit(projectId, unitId), fileId); return [];
  }

  async getGeneratedRanges(projectId: string, unitId: string, functionKey: string,
                           _pc: string): Promise<readonly never[]> {
    this.function(this.requireUnit(projectId, unitId), functionKey); return [];
  }

  async getFunctionDiagnostics(projectId: string, unitId: string,
                               functionKey: string): Promise<readonly never[]> {
    this.function(this.requireUnit(projectId, unitId), functionKey); return [];
  }

  private projectSummary(session: HeadlessProjectSession): ProjectSummary {
    const summary = session.summary;
    return { id: summary.projectId, name: summary.name, path: session.project.root, units: [{
      id: UNIT_ID, name: "按需源码目录", status: "complete", syntaxStatus: "按需检查",
      coverage: { functions: summary.functions, emittedFunctions: 0, unsupportedFunctions: 0,
        operations: 0, representedOperations: 0 },
      availableViews: ["source", "runtime", "bytecode", "cfg", "details"],
    }] };
  }

  private requireSession(): HeadlessProjectSession {
    if (this.session === null) throw new CatalogError(404, "PROJECT_NOT_FOUND", "找不到该分析项目");
    return this.session;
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
    const matches = session.sourceUnits().filter(unit => unit.sourceUnitKey === sourceUnitKey);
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

function explainUnavailableBodies(text: string, file: SourceFileSummary, result: DecompiledSourceUnitV1): string {
  let output = text;
  for (const fn of functionsInFile(file)) {
    const printed = result.functions.find(item => item.rawFunctionEntityKey === fn.id);
    const failure = result.failures.find(item => item.rawFunctionEntityKey === fn.id);
    const reasons = failure === undefined ? printed?.reasons ?? [] : [failure.message];
    const explanations = new Set(reasons.map(reason => {
      if (reason.includes("exception handler")) return "异常处理结构暂未支持";
      if (reason.includes("Dyn.BitOr")) return "位运算暂未支持";
      if (reason.includes("OpaqueOp") || reason.includes("reviewed semantics")) return "含有尚未支持的字节码操作";
      if (reason.includes("requires class buffer")) return "缺少类定义所需的信息";
      if (reason.includes("Control.If")) return "条件分支暂未还原";
      return failure === undefined ? "当前还原规则尚未覆盖该函数" : `生成失败（${failure.stage}）`;
    }));
    const detail = explanations.size === 0 ? "当前没有可输出的函数体" : [...explanations].join("；");
    output = output.replace(`// 未找到 ${fn.qualifiedName} 的底层函数体。`,
      `// ${fn.qualifiedName} 未能生成伪代码：${detail}。可选择该函数查看字节码。`);
  }
  return output;
}

function sourceFile(unit: SourceUnit): SourceFileSummary {
  const classes = unit.classes.map(sourceClass => {
    const constructor = sourceFunction(unit, sourceClass.constructor, sourceClass.displayName);
    return { id: sourceClass.classUnitKey, name: sourceClass.displayName,
      constructorFunctionId: sourceClass.constructor.entityKey, constructor,
      methods: sourceClass.methods.map(fn => sourceFunction(unit, fn, sourceClass.displayName)),
      confidence: sourceClass.confidence,
      baseClass: sourceClass.baseClass === null ? null : { kind: sourceClass.baseClass.kind,
        displayName: sourceClass.baseClass.displayName, targetClassId: sourceClass.baseClass.targetClassUnitKey,
        targetFunctionId: sourceClass.baseClass.targetConstructorKey, certainty: sourceClass.baseClass.certainty,
        evidenceOperationId: sourceClass.baseClass.evidenceOperationId } };
  });
  return { id: unit.sourceUnitKey, path: unit.logicalPath, name: basename(unit.logicalPath),
    moduleName: unit.moduleName, pathEvidence: unit.pathEvidence, imports: unit.imports, exports: unit.exports,
    classes, functions: unit.functions.map(fn => sourceFunction(unit, fn, null)),
    internalFunctions: unit.internalFunctions.map(fn => sourceFunction(unit, fn, null)),
    functionCount: unit.functionCount, lazy: false };
}

function sourceFunction(unit: SourceUnit, fn: SourceUnitFunction, className: string | null): SourceFunctionSummary {
  return { ...functionSummary(unit, fn), symbolName: fn.displayName, qualifiedName: fn.qualifiedName,
    memberKind: fn.memberKind, sourcePath: unit.logicalPath, sourceLine: fn.sourceLine, className };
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

function sourceLanguage(path: string): string {
  return /\.(?:ts|ets)$/i.test(path) ? "typescript" : "javascript";
}

function entityKind(kind: string): EntityKind {
  if (kind === "record") return "module-record";
  if (kind === "binding" || kind === "unknown") return "field";
  return kind as EntityKind;
}
