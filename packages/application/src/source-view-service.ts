import { assertSourceResult, createSourceViewCacheKey, createSourceViewId, classifySourceViewCache,
  type SourceOutputMode, type SourceResultV1, type SourceViewIdentityV1, type SourceDiagnosticV1,
  type SourceFunctionResultV1, type SourceOriginV1 } from "@arkreverse/protocol";
import { inspectJavaScriptSyntax, inspectSourceSymbols, type SourceImportTarget, type SourceSpan, type SourceSymbolSeed } from "@arkreverse/printer";
import { createModuleExportOwnerResolver, createModuleExportResolver, createModuleRequestResolver, renderReadableSource, restoreReadableSource, sourceUnitFile, type ModulePackageHint, type SourceUnit, type SourceUnitCatalogV1 } from "@arkreverse/source";
import { CodeCacheStore } from "@arkreverse/storage";
import { canonicalHash } from "@arkreverse/sir";
import { DecompilerCodeCacheService, createNameOverlayId, type CachedDecompileSourceUnitInput,
  type CachedDecompiledSourceUnit } from "./decompiler-code-cache-service.js";

export const SOURCE_VIEW_BUILD = "source-view@recovery-convergence-v5";
export type SourceViewInput = CachedDecompileSourceUnitInput & {
  readonly mode?: SourceOutputMode;
  readonly overlayRevision?: number;
  readonly workspaceUnits?: readonly SourceUnit[];
  readonly workspaceModuleHints?: readonly ModulePackageHint[];
  readonly workspaceContextHash?: string;
};
export interface ViewedSource extends CachedDecompiledSourceUnit { readonly view: SourceResultV1 }
export type FinalSource = Pick<ViewedSource, "view" | "cacheStatus" | "overlayId">;

/** All adapters and streaming exports use this transform. The old cache remains validated low-level input only. */
export class SourceViewService {
  constructor(private readonly cache: CodeCacheStore, private readonly core = new DecompilerCodeCacheService(cache)) {}

  async readCached(input: Parameters<typeof sourceViewIdentity>[0]): Promise<SourceResultV1 | null> {
    return (await this.readFinalCache(input))?.view ?? null;
  }

  private async readFinalCache(input: Parameters<typeof sourceViewIdentity>[0]): Promise<FinalSource | null> {
    const identity = sourceViewIdentity(input);
    const cached = await this.cache.get(createSourceViewCacheKey(identity));
    if (cached === null) return null;
    const candidate = classifySourceViewCache({ ...(cached.value.metadata as object), text: cached.value.text }, identity);
    return candidate.decision === "hit" ? {
      view: candidate.result, cacheStatus: cached.tier === "memory" ? "memory-hit" : "disk-hit", overlayId: identity.overlayId,
    } : null;
  }

  async getFinalSource(input: SourceViewInput): Promise<FinalSource> {
    input.signal?.throwIfAborted();
    const hit = await this.readFinalCache(input);
    input.signal?.throwIfAborted();
    if (hit !== null) return hit;
    const core = await this.core.getSource({ ...input, outputMode: input.mode ?? "readable-js" });
    return { view: await this.materializeView(core, input), cacheStatus: core.cacheStatus, overlayId: core.overlayId };
  }

  async getSource(input: SourceViewInput): Promise<ViewedSource> {
    input.signal?.throwIfAborted();
    const raw = await this.core.getSource({ ...input, outputMode: input.mode ?? "readable-js" });
    input.signal?.throwIfAborted();
    return this.fromCore(raw, input);
  }

  private async materializeView(raw: CachedDecompiledSourceUnit, input: SourceViewInput): Promise<SourceResultV1> {
    input.signal?.throwIfAborted();
    const unit = input.catalog.units.find(unit => unit.sourceUnitKey === input.sourceUnitKey);
    if (unit === undefined) throw new Error("Source view unit is missing");
    const identity = sourceViewIdentity(input);
    const key = createSourceViewCacheKey(identity);
    let view = await this.readCached(input);
    if (view === null) {
      const moduleBindings = moduleSymbols(input.catalog, unit, input.workspaceUnits, input.workspaceModuleHints);
      view = buildSourceView(raw, unit, identity, input.nameOverlays, moduleBindings.imports, moduleBindings.reexports);
      if (input.writeCache !== false) {
        const { text, ...metadata } = view;
        await this.cache.put({ schemaVersion: 1, kind: "final-source-cache-value", cacheKey: key,
          sourceUnitKey: unit.sourceUnitKey, sourceId: view.sourceId, text, metadata });
      }
    }
    return view;
  }

  async fromCore(raw: CachedDecompiledSourceUnit, input: SourceViewInput): Promise<ViewedSource> {
    const view = await this.materializeView(raw, input);
    const lowLevel = input.mode === "low-level-js";
    // The readable view has its own positions. The low-level view only appends diagnostics,
    // so retain its original function span and the parent IDs used by operation spans.
    const viewFunctions = new Map(view.functions.map(fn => [fn.entityKey, fn]));
    const functions = raw.result.functions.map(fn => {
      const generated = fn.rawFunctionEntityKey === null ? undefined : viewFunctions.get(fn.rawFunctionEntityKey);
      const range = generated?.bodyRange;
      const span: SourceSpan | null = range == null ? null : lowLevel ? fn.functionSpan : {
        spanId: `${view.sourceId}:${generated!.entityKey}`, kind: "function", parentSpanId: null,
        sourceEntityId: fn.functionId, originSetIds: [], textHash: canonicalHash(view.text.slice(range.start, range.end)),
        start: point(view.text, range.start), end: point(view.text, range.end),
      };
      return { ...fn, status: generated?.state === "generated" ? "emitted" as const : "unsupported" as const,
        reasons: generated?.diagnostics.map(value => value.message) ?? fn.reasons,
        functionSpan: span, operationSpans: fn.operationSpans };
    });
    const successful = view.coverage.counts.generated;
    return { ...raw, view, result: { ...raw.result, text: view.text, sourceId: view.sourceId, functions,
      status: successful + view.coverage.counts["no-body"] === view.coverage.totalFunctions ? "complete" : successful === 0 ? "none" : "partial",
      syntax: { status: view.syntax === "valid" ? "valid" : "invalid", diagnostics: view.diagnostics
        .filter(value => value.category === "syntax").map(value => value.message) },
      coverage: { ...raw.result.coverage, emittedFunctions: view.coverage.counts.generated,
        unsupportedFunctions: view.coverage.counts.unsupported, failedFunctions: view.coverage.counts.failed } } };
  }
}

export function sourceViewIdentity(input: Pick<SourceViewInput, "catalog" | "cacheIdentity" | "sourceUnitKey" |
  "mode" | "nameOverlays" | "overlayRevision" | "bindingEngine" | "workspaceContextHash">): SourceViewIdentityV1 {
  return { ...input.cacheIdentity, artifactId: input.catalog.artifactId as `sha256:${string}`,
    sourceUnitKey: input.sourceUnitKey, sourceMode: input.mode ?? "readable-js",
    viewBuildId: SOURCE_VIEW_BUILD + (input.bindingEngine === "legacy" ? "/legacy" : ""),
    projectRevision: canonicalHash({
      catalog: input.catalog.catalogId,
      context: input.catalog.recoveryContextId,
      ...(input.workspaceContextHash ? { workspace: input.workspaceContextHash } : {}),
    }),
    overlayId: createNameOverlayId(input.nameOverlays) as `sha256:${string}` | null,
    overlayRevision: input.overlayRevision ?? 0 };
}

export function buildSourceView(raw: CachedDecompiledSourceUnit, unit: SourceUnit, identity: SourceViewIdentityV1,
  overlays?: Readonly<Record<string, string>>, imports: ReadonlyMap<string, SourceImportTarget> = new Map(),
  reexports: ReadonlyMap<string, SourceImportTarget> = new Map()): SourceResultV1 {
  const ranges = new Map<string, { start: number; end: number }>();
  const classes: SourceSymbolSeed[] = [];
  const moduleWarnings: string[] = [];
  const scopes=new Map<string,import("@arkreverse/protocol").SourceFunctionScopeV1>();
  let classNames:readonly import("@arkreverse/protocol").SourceClassNameEvidenceV1[]=[];
  const baseFile = sourceUnitFile(unit);
  const file = raw.result.moduleBindings === undefined ? baseFile : { ...baseFile,
    imports: raw.result.moduleBindings.imports, exports: raw.result.moduleBindings.exports,
    ...(raw.result.moduleBindings.moduleRequests === undefined ? {} : { moduleRequests: raw.result.moduleBindings.moduleRequests }) };
  const bindings = identity.sourceMode === "readable-js" ? new Map<string,SourceImportTarget>() : new Map(imports);
  const all=[...unit.classes.flatMap(value=>[value.constructor,...value.methods]),...unit.functions,...unit.internalFunctions];
  const coreFunctions=new Map(raw.result.functions.map(fn=>[fn.rawFunctionEntityKey,fn]));
  const failures=new Map(raw.result.failures.map(fn=>[fn.rawFunctionEntityKey,fn]));
  const comments=all.flatMap(fn=>{
    const core=coreFunctions.get(fn.entityKey),failure=failures.get(fn.entityKey);
    const reasons=failure?[failure.message]:core?.status==='unsupported'?core.reasons:[];
    return reasons.length?[`未能还原 ${JSON.stringify(overlays?.[fn.entityKey]??fn.displayName)}: ${reasons.join('; ')}`]:[];
  });
  const rendered=identity.sourceMode==='readable-js'?(raw.result.readableSource ?
    restoreReadableSource(raw.result.text, raw.result.readableSource) :
    renderReadableSource(file,raw.result.text,new Map(Object.entries(overlays??{})),comments)):undefined;
  if(rendered){
    for(const [key,range]of rendered.functionRanges)ranges.set(key,range);
    for(const [entityKey,range]of rendered.classRanges)classes.push({entityKey,...range,kind:'class'});
    for (const [entityKey, range] of rendered.classRanges) {
      const name = rendered.text.slice(range.start, range.end);
      if (/^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(name))
        bindings.set(name, { entityKeys: [entityKey], exact: true, localDeclaration: true });
    }
    moduleWarnings.push(...rendered.warnings);classNames=rendered.classNames;
    for(const fact of rendered.scopes)scopes.set(fact.entityKey,fact);
    for(const [original,alias]of rendered.importNames){const keys=imports.get(original);if(keys)bindings.set(alias,keys);}
    for (const binding of raw.result.readableSource?.importBindings ?? []) {
      const keys = imports.get(binding.localName);
      if (keys) {
        const fact = Array.isArray(keys) ? { entityKeys: keys, exact: true } : keys as Exclude<SourceImportTarget, readonly string[]>;
        bindings.set(binding.descriptorName ?? binding.name, { ...fact, localDeclaration: true });
      }
    }
  }
  const text=rendered?.text??(comments.length
    ? raw.result.text+'\n'+comments.map(message=>'// '+message.replace(/[\r\n\u2028\u2029]/g,' ')).join('\n')+'\n'
    : raw.result.text);
  if(identity.sourceMode==='low-level-js')for(const fn of raw.result.functions)
    if(fn.rawFunctionEntityKey!==null&&fn.functionSpan!==null)ranges.set(fn.rawFunctionEntityKey,{start:fn.functionSpan.start.offset,end:fn.functionSpan.end.offset});
  const syntaxErrors=inspectJavaScriptSyntax(text,{module:identity.sourceMode==='readable-js',...(rendered?{parsed:rendered.parsed}:{})});
  const sourceId=createSourceViewId(identity,text);
  const functions: SourceFunctionResultV1[] = all.map(fn => {
    const core = coreFunctions.get(fn.entityKey);
    const failure = failures.get(fn.entityKey);
    const isOmitted = Boolean(rendered?.omittedEntityKeys?.has(fn.entityKey));
    const hasRange = ranges.has(fn.entityKey);
    const state = !fn.hasBody ? "no-body" : failure !== undefined || syntaxErrors.length > 0 ? "failed" :
      core?.status === "emitted" && (hasRange || isOmitted) ? "generated" : "unsupported";
    const reasons = state === "failed" ? syntaxErrors.length > 0 ? syntaxErrors : [failure!.message] :
      state === "unsupported" ? core?.reasons.length ? core.reasons : ["No verified function body is available"] : [];
    const scope=scopes.get(fn.entityKey);
    const flow = core?.controlFlow;
    const fallback: SourceDiagnosticV1[] = state === "generated" && flow && (flow.strategy === "dispatcher" || flow.localDispatchers > 0)
      ? [{ code: flow.strategy === "dispatcher" ? "SOURCE_FUNCTION_DISPATCHER" : "SOURCE_LOCAL_DISPATCHER",
        category: "structure", stage: "control-flow", severity: "info",
        message: flow.strategy === "dispatcher" ? `控制流以整函数调度表示（${flow.rejected.join(", ")}）` :
          `控制流包含 ${flow.localDispatchers} 个局部调度区域`, functionEntityKey: fn.entityKey, location: null }] : [];
    return { entityKey: fn.entityKey, displayName: overlays?.[fn.entityKey] ?? fn.displayName, state,
      ...(scope?{scope}:{}),
      ...(state === "generated" && isOmitted ? { inlined: true } : {}),
      bodyRange: state === "generated" && hasRange ? { sourceId, ...ranges.get(fn.entityKey)! } : null,
      diagnostics: [...reasons.map(message => diagnostic(fn.entityKey, message, failure?.stage ?? (syntaxErrors.length ? "syntax" : "recovery"))),
        ...fallback,
        ...(scope?.reasons??[]).map((message):SourceDiagnosticV1=>({code:"SOURCE_CAPTURE_PARTIAL",category:"context",stage:"readable-scopes",severity:"warning",message,functionEntityKey:fn.entityKey,location:null}))] };
  });
  const counts = { "not-generated": 0, generating: 0, generated: 0, unsupported: 0, failed: 0, "no-body": 0 };
  for (const fn of functions) counts[fn.state]++;
  // All diagnostic comments were emitted before the one final parse; positions share that exact revision.
  const finalId=sourceId;
  const finalFunctions = functions.map(fn => ({ ...fn, bodyRange: fn.bodyRange === null ? null : { ...fn.bodyRange, sourceId: finalId } }));
  const mappedOrigins: SourceOriginV1[] = [];
  if (raw.result.origins?.length) {
    const origins = new Map(raw.result.origins?.map(origin => [origin.originSetId, origin]));
    for (const fn of raw.result.functions) for (const span of fn.operationSpans) {
      const evidence = span.originSetIds.flatMap(key => origins.get(key) ?? []);
      if (!evidence.length) continue;
      const locations = evidence.flatMap(origin => origin.pcRanges.map(range => ({ artifactId: identity.artifactId,
        functionEntityKey: origin.functionEntityKey, ...range })));
      mappedOrigins.push({ precision: identity.sourceMode === "low-level-js" && evidence.every(origin => origin.precision === "instruction_exact") ? "instruction" : "region",
        range: { sourceId: finalId, start: span.start.offset, end: span.end.offset }, locations });
    }
  }
  const bindingDiagnostics: SourceDiagnosticV1[] = identity.sourceMode === "readable-js" ?
    (raw.result.readableSource?.bindingDiagnostics ?? []).map(item => ({
      code: item.code, category: "context", stage: "semantic-bindings", severity: "info",
      message: bindingDiagnosticMessage(item.code), functionEntityKey: item.functionEntityKey, location: null,
    })) : [];
  const creationDiagnostics: SourceDiagnosticV1[] = identity.sourceMode === 'readable-js' ?
    (raw.result.readableSource?.organization?.reasons ?? []).map(code => ({ code, category: 'context',
      stage: 'creation-recovery', severity: 'warning', functionEntityKey: null, location: null,
      message: `部分创建关系保留运行时形式：${code}；函数已生成不代表类与成员关系已完整恢复。` })) : [];
  if (identity.sourceMode === 'readable-js' && raw.result.readableSource?.metrics.runtimeHomeRegistrations)
    creationDiagnostics.push({ code: 'SOURCE_RUNTIME_HOME_BINDING', category: 'context', stage: 'creation-recovery', severity: 'info',
      functionEntityKey: null, location: null, message: '动态 super、访问器或原始方法身份仍使用辅助运行时绑定，原生类已保存对应 home object。' });
  const view: SourceResultV1 = { schemaVersion: 1, kind: "source-view-result", identity, sourceId: finalId,
    logicalPath: unit.logicalPath, language: "javascript", text, syntax: syntaxErrors.length ? "invalid" : "valid",
    functions: finalFunctions, ...(identity.sourceMode==='readable-js'?{classNames}:{}),coverage: { totalFunctions: all.length, counts }, diagnostics: [...functions.flatMap(fn => fn.diagnostics), ...bindingDiagnostics, ...creationDiagnostics,
      ...moduleWarnings.map((message): SourceDiagnosticV1 => ({ code: "SOURCE_MODULE_BINDING_PARTIAL", category: "context",
        stage: "readable-module", severity: "warning", message, functionEntityKey: null, location: null }))],
    symbols: inspectSourceSymbols(text, [...classes, ...[...ranges].map(([entityKey, range]) => ({ entityKey,
      ...range, kind: "function" as const, aliases: all.filter(fn => fn.entityKey === entityKey).map(fn => fn.displayName) }))], bindings, rendered?.parsed, reexports)
      .map(symbol => ({ range: { sourceId: finalId, start: symbol.start, end: symbol.end }, role: symbol.role,
        target: symbol.exact ? { resolution: "exact" as const, entityKey: symbol.entityKeys[0]! } :
          { resolution: "candidate" as const, entityKeys: symbol.entityKeys, reason: symbol.reason } })),
    origins: [...mappedOrigins, ...all.map(fn => ({ precision: "function" as const, sourceId: finalId,
      artifactId: identity.artifactId, functionEntityKey: fn.entityKey }))] };
  assertSourceResult(view); return view;
}

function bindingDiagnosticMessage(code: string): string {
  const messages: Readonly<Record<string, string>> = {
    ENVIRONMENT_JOIN_AMBIGUOUS: "不同路径的捕获环境尚未确认，保留对应环境读取",
    ENVIRONMENT_ANALYSIS_BUDGET: "环境分析达到预算，保留运行辅助",
    RESUME_ENVIRONMENT_UNKNOWN: "挂起恢复位置的环境尚未确认，保留对应运行辅助",
    CAPTURE_CONTEXT_AMBIGUOUS: "同一函数存在不同的捕获上下文，保留有关环境读取",
    CAPTURE_FRAME_RETAINED: "部分消费者尚不能安全内嵌，此环境保留运行时表示",
    CREATION_OR_PROTOCOL_UNSUPPORTED: "创建方式或环境使用尚未完整确认，保留对应运行辅助",
    INITIALIZATION_PROOF_MISSING: "尚未确认此次读取已初始化，保留检查",
    LAZY_MODULE_READ_RETAINED: "保留模块的延迟读取时机",
    CAPTURE_PLACEMENT_UNPROVEN: "捕获变量的声明范围尚未确认，此单元使用兼容生成",
    READABLE_AST_INVALID: "新生成路径未通过语法校验，此单元使用兼容生成",
    READABLE_BODY_MISSING: "新生成路径未保留全部函数体，此单元使用兼容生成",
  };
  return messages[code] ?? code;
}

const moduleIndexes = new WeakMap<object, {
  readonly resolveExport: ReturnType<typeof createModuleExportResolver>;
  readonly resolveOwner: ReturnType<typeof createModuleExportOwnerResolver>;
  readonly resolveRequest: ReturnType<typeof createModuleRequestResolver>;
}>();
function moduleSymbols(
  catalog: SourceUnitCatalogV1,
  unit: SourceUnit,
  workspaceUnits?: readonly SourceUnit[],
  workspaceModuleHints?: readonly ModulePackageHint[],
): {
  readonly imports: ReadonlyMap<string, SourceImportTarget>;
  readonly reexports: ReadonlyMap<string, SourceImportTarget>;
} {
  const cacheKey: object = workspaceUnits ?? catalog;
  let index = moduleIndexes.get(cacheKey);
  if (!index) {
    const units = workspaceUnits ?? catalog.units;
    const hints = workspaceModuleHints ?? [];
    index = {
      resolveExport: createModuleExportResolver(units, hints),
      resolveOwner: createModuleExportOwnerResolver(units, hints),
      resolveRequest: createModuleRequestResolver(units.flatMap(item => item.moduleName ? [item.moduleName] : []), hints),
    };
    moduleIndexes.set(cacheKey, index);
  }
  const resolveTarget = (moduleName: string, importedName: string): SourceImportTarget | null => {
    const targets = importedName === "*" ? [] : index.resolveExport(moduleName, importedName);
    if (targets.length) {
      return { entityKeys: targets.map(target => target.entityKey),
        exact: targets.length === 1 && targets[0]!.certainty === 'exact' };
    }
    const owners = index.resolveOwner(moduleName, importedName);
    if (owners.length) {
      return { entityKeys: owners, exact: owners.length === 1 };
    }
    return null;
  };
  const imports = new Map<string, SourceImportTarget>();
  for (const binding of unit.imports) {
    const moduleName = binding.resolvedModuleName ?? index.resolveRequest(unit.moduleName, binding.moduleRequest);
    if (moduleName === null) continue;
    const target = resolveTarget(moduleName, binding.kind === "namespace" ? "*" : binding.importedName);
    if (target) imports.set(binding.localName, target);
  }
  const reexports = new Map<string, SourceImportTarget>();
  for (const item of unit.exports) {
    if (item.kind !== "indirect" || !item.moduleRequest) continue;
    const moduleName = item.resolvedModuleName ?? index.resolveRequest(unit.moduleName, item.moduleRequest);
    if (moduleName === null) continue;
    const importedName = item.importedName ?? item.exportedName;
    const target = resolveTarget(moduleName, importedName);
    if (target) reexports.set(`${item.moduleRequest}\0${importedName}`, target);
  }
  return { imports, reexports };
}

export function diagnostic(entityKey: string, message: string, stage: string): SourceDiagnosticV1 {
  const category = stage === "syntax" ? "syntax" : /class buffer|module|context|environment/i.test(message) ? "context" :
    /operation kind|semantics|OpaqueOp|opcode/i.test(message) ? "instruction" : /handler|Control\.|Phi|structure|branch/i.test(message) ? "structure" :
    ["raw", "cfg", "sir", "ast"].includes(stage) ? "execution" : "structure";
  return { code: `SOURCE_${category.toUpperCase()}_UNSUPPORTED`, category, stage,
    severity: category === "execution" || category === "syntax" ? "error" : "warning", message,
    functionEntityKey: entityKey, location: null };
}

function point(text: string, offset: number) {
  const prefix = text.slice(0, offset); const last = prefix.lastIndexOf("\n");
  return { offset, line: prefix.split("\n").length, column: offset - last - 1 };
}
