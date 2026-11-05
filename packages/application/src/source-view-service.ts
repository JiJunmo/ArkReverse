import { assertSourceResult, createSourceViewCacheKey, createSourceViewId, classifySourceViewCache,
  type SourceOutputMode, type SourceResultV1, type SourceViewIdentityV1, type SourceDiagnosticV1,
  type SourceFunctionResultV1, type SourceOriginV1 } from "@arkreverse/protocol";
import { inspectJavaScriptSyntax, inspectSourceSymbols, type SourceSpan, type SourceSymbolSeed } from "@arkreverse/printer";
import { renderReadableSourceFile, readableClosureReferences, sourceUnitFile, type SourceUnit, type SourceUnitCatalogV1 } from "@arkreverse/source";
import { CodeCacheStore } from "@arkreverse/storage";
import { canonicalHash } from "@arkreverse/sir";
import { DecompilerCodeCacheService, createNameOverlayId, type CachedDecompileSourceUnitInput,
  type CachedDecompiledSourceUnit } from "./decompiler-code-cache-service.js";

export const SOURCE_VIEW_BUILD = "source-view@0.2.3-final-1";
export type SourceViewInput = CachedDecompileSourceUnitInput & { readonly mode?: SourceOutputMode;
  readonly overlayRevision?: number };
export interface ViewedSource extends CachedDecompiledSourceUnit { readonly view: SourceResultV1 }

/** All adapters and streaming exports use this transform. The old cache remains validated low-level input only. */
export class SourceViewService {
  constructor(private readonly cache: CodeCacheStore, private readonly core = new DecompilerCodeCacheService(cache)) {}

  async readCached(input: Parameters<typeof sourceViewIdentity>[0]): Promise<SourceResultV1 | null> {
    const identity = sourceViewIdentity(input);
    const cached = await this.cache.get(createSourceViewCacheKey(identity));
    if (cached === null) return null;
    const candidate = classifySourceViewCache({ ...(cached.value.metadata as object), text: cached.value.text }, identity);
    return candidate.decision === "hit" ? candidate.result : null;
  }

  async getSource(input: SourceViewInput): Promise<ViewedSource> {
    input.signal?.throwIfAborted();
    const raw = await this.core.getSource(input);
    input.signal?.throwIfAborted();
    return this.fromCore(raw, input);
  }

  async fromCore(raw: CachedDecompiledSourceUnit, input: SourceViewInput): Promise<ViewedSource> {
    input.signal?.throwIfAborted();
    const unit = input.catalog.units.find(unit => unit.sourceUnitKey === input.sourceUnitKey);
    if (unit === undefined) throw new Error("Source view unit is missing");
    const identity = sourceViewIdentity(input);
    const key = createSourceViewCacheKey(identity);
    let view = await this.readCached(input);
    if (view === null) {
      view = buildSourceView(raw, unit, identity, input.nameOverlays, moduleSymbols(input.catalog, unit));
      if (input.writeCache !== false) {
        const { text, ...metadata } = view;
        await this.cache.put({ schemaVersion: 1, kind: "final-source-cache-value", cacheKey: key,
          sourceUnitKey: unit.sourceUnitKey, sourceId: view.sourceId, text, metadata });
      }
    }
    // Compatibility envelope for existing callers. All positions are replaced, never reused after readable reordering.
    const viewFunctions = new Map(view.functions.map(fn => [fn.entityKey, fn]));
    const functions = raw.result.functions.map(fn => {
      const generated = fn.rawFunctionEntityKey === null ? undefined : viewFunctions.get(fn.rawFunctionEntityKey);
      const range = generated?.bodyRange;
      const span: SourceSpan | null = range == null ? null : {
        spanId: `${view!.sourceId}:${generated!.entityKey}`, kind: "function", parentSpanId: null,
        sourceEntityId: fn.functionId, originSetIds: [], textHash: canonicalHash(view!.text.slice(range.start, range.end)),
        start: point(view!.text, range.start), end: point(view!.text, range.end),
      };
      return { ...fn, status: generated?.state === "generated" ? "emitted" as const : "unsupported" as const,
        reasons: generated?.diagnostics.map(value => value.message) ?? fn.reasons,
        functionSpan: span, operationSpans: identity.sourceMode === "low-level-js" ? fn.operationSpans : [] };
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
  "mode" | "nameOverlays" | "overlayRevision">): SourceViewIdentityV1 {
  return { ...input.cacheIdentity, artifactId: input.catalog.artifactId as `sha256:${string}`,
    sourceUnitKey: input.sourceUnitKey, sourceMode: input.mode ?? "readable-js", viewBuildId: SOURCE_VIEW_BUILD,
    projectRevision: canonicalHash({ catalog: input.catalog.catalogId, context: input.catalog.recoveryContextId }),
    overlayId: createNameOverlayId(input.nameOverlays) as `sha256:${string}` | null,
    overlayRevision: input.overlayRevision ?? 0 };
}

export function buildSourceView(raw: CachedDecompiledSourceUnit, unit: SourceUnit, identity: SourceViewIdentityV1,
  overlays?: Readonly<Record<string, string>>, imports: ReadonlyMap<string, readonly string[]> = new Map()): SourceResultV1 {
  const ranges = new Map<string, { start: number; end: number }>();
  const classes: SourceSymbolSeed[] = [];
  const moduleWarnings: string[] = [];
  const scopes=new Map<string,import("@arkreverse/protocol").SourceFunctionScopeV1>();
  let classNames:readonly import("@arkreverse/protocol").SourceClassNameEvidenceV1[]=[];
  const baseFile = sourceUnitFile(unit);
  const file = raw.result.moduleBindings === undefined ? baseFile : { ...baseFile,
    imports: raw.result.moduleBindings.imports, exports: raw.result.moduleBindings.exports,
    ...(raw.result.moduleBindings.moduleRequests === undefined ? {} : { moduleRequests: raw.result.moduleBindings.moduleRequests }) };
  const bindings = identity.sourceMode === "readable-js" ? new Map<string,readonly string[]>() : new Map(imports);
  if (identity.sourceMode === "readable-js") for (const [key, name] of readableClosureReferences(file, new Map(Object.entries(overlays ?? {}))))
    if (/^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(name)) bindings.set(name, [...new Set([...bindings.get(name) ?? [], key])]);
  let text = identity.sourceMode === "low-level-js" ? raw.result.text : renderReadableSourceFile(file,
    raw.result.text, new Map(Object.entries(overlays ?? {})), (key, start, end) => ranges.set(key, { start, end }),
    (entityKey, start, end) => classes.push({ entityKey, start, end, kind: "class" }),
    (names, warnings) => {
      moduleWarnings.push(...warnings);
      for (const [original,alias] of names) { const keys=imports.get(original); if(keys)bindings.set(alias,keys); }
    }, facts=>{for(const fact of facts)scopes.set(fact.entityKey,fact);},facts=>{classNames=facts;});
  if (identity.sourceMode === "low-level-js") for (const fn of raw.result.functions)
    if (fn.rawFunctionEntityKey !== null && fn.functionSpan !== null)
      ranges.set(fn.rawFunctionEntityKey, { start: fn.functionSpan.start.offset, end: fn.functionSpan.end.offset });
  const syntaxErrors = inspectJavaScriptSyntax(text, { module: identity.sourceMode === "readable-js" });
  const sourceId = createSourceViewId(identity, text);
  const all = [...unit.classes.flatMap(value => [value.constructor, ...value.methods]), ...unit.functions, ...unit.internalFunctions];
  const coreFunctions = new Map(raw.result.functions.map(fn => [fn.rawFunctionEntityKey, fn]));
  const failures = new Map(raw.result.failures.map(fn => [fn.rawFunctionEntityKey, fn]));
  const functions: SourceFunctionResultV1[] = all.map(fn => {
    const core = coreFunctions.get(fn.entityKey);
    const failure = failures.get(fn.entityKey);
    const state = !fn.hasBody ? "no-body" : failure !== undefined || syntaxErrors.length > 0 ? "failed" :
      core?.status === "emitted" && ranges.has(fn.entityKey) ? "generated" : "unsupported";
    const reasons = state === "failed" ? syntaxErrors.length > 0 ? syntaxErrors : [failure!.message] :
      state === "unsupported" ? core?.reasons.length ? core.reasons : ["No verified function body is available"] : [];
    const scope=scopes.get(fn.entityKey);
    return { entityKey: fn.entityKey, displayName: overlays?.[fn.entityKey] ?? fn.displayName, state,
      ...(scope?{scope}:{}),
      bodyRange: state === "generated" ? { sourceId, ...ranges.get(fn.entityKey)! } : null,
      diagnostics: [...reasons.map(message => diagnostic(fn.entityKey, message, failure?.stage ?? (syntaxErrors.length ? "syntax" : "recovery"))),
        ...(scope?.reasons??[]).map((message):SourceDiagnosticV1=>({code:"SOURCE_CAPTURE_PARTIAL",category:"context",stage:"readable-scopes",severity:"warning",message,functionEntityKey:fn.entityKey,location:null}))] };
  });
  const counts = { "not-generated": 0, generating: 0, generated: 0, unsupported: 0, failed: 0, "no-body": 0 };
  for (const fn of functions) counts[fn.state]++;
  // Append structured explanations without editing the rendered declarations/spans.
  const notes = functions.filter(fn => fn.state === "unsupported" || fn.state === "failed").map(fn =>
    `// 未能还原 ${JSON.stringify(fn.displayName)}: ${fn.diagnostics.map(item => item.message).join("; ").replace(/[\r\n\u2028\u2029]/g, " ")}`);
  if (notes.length > 0) text += `\n${notes.join("\n")}\n`;
  const finalId = createSourceViewId(identity, text);
  const finalFunctions = functions.map(fn => ({ ...fn, bodyRange: fn.bodyRange === null ? null : { ...fn.bodyRange, sourceId: finalId } }));
  const mappedOrigins: SourceOriginV1[] = [];
  if (identity.sourceMode === "low-level-js") {
    const origins = new Map(raw.result.origins?.map(origin => [origin.originSetId, origin]));
    for (const fn of raw.result.functions) for (const span of fn.operationSpans) {
      const evidence = span.originSetIds.flatMap(key => origins.get(key) ?? []);
      if (!evidence.length) continue;
      const locations = evidence.flatMap(origin => origin.pcRanges.map(range => ({ artifactId: identity.artifactId,
        functionEntityKey: origin.functionEntityKey, ...range })));
      mappedOrigins.push({ precision: evidence.every(origin => origin.precision === "instruction_exact") ? "instruction" : "region",
        range: { sourceId: finalId, start: span.start.offset, end: span.end.offset }, locations });
    }
  }
  const view: SourceResultV1 = { schemaVersion: 1, kind: "source-view-result", identity, sourceId: finalId,
    logicalPath: unit.logicalPath, language: "javascript", text, syntax: syntaxErrors.length ? "invalid" : "valid",
    functions: finalFunctions, ...(identity.sourceMode==='readable-js'?{classNames}:{}),coverage: { totalFunctions: all.length, counts }, diagnostics: [...functions.flatMap(fn => fn.diagnostics),
      ...moduleWarnings.map((message): SourceDiagnosticV1 => ({ code: "SOURCE_MODULE_BINDING_PARTIAL", category: "context",
        stage: "readable-module", severity: "warning", message, functionEntityKey: null, location: null }))],
    symbols: inspectSourceSymbols(text, [...classes, ...[...ranges].map(([entityKey, range]) => ({ entityKey,
      ...range, kind: "function" as const, aliases: all.filter(fn => fn.entityKey === entityKey).map(fn => fn.displayName) }))], bindings)
      .map(symbol => ({ range: { sourceId: finalId, start: symbol.start, end: symbol.end }, role: symbol.role,
        target: symbol.exact ? { resolution: "exact" as const, entityKey: symbol.entityKeys[0]! } :
          { resolution: "candidate" as const, entityKeys: symbol.entityKeys, reason: symbol.reason } })),
    origins: [...mappedOrigins, ...all.map(fn => ({ precision: "function" as const, sourceId: finalId,
      artifactId: identity.artifactId, functionEntityKey: fn.entityKey }))] };
  assertSourceResult(view); return view;
}

const moduleIndexes = new WeakMap<SourceUnitCatalogV1, Map<string, readonly SourceUnit[]>>();
function moduleSymbols(catalog: SourceUnitCatalogV1, unit: SourceUnit) {
  let modules = moduleIndexes.get(catalog);
  if (!modules) { modules = new Map(); for (const item of catalog.units) modules.set(item.moduleName, [...modules.get(item.moduleName) ?? [], item]);
    moduleIndexes.set(catalog, modules); }
  const result = new Map<string, readonly string[]>();
  for (const binding of unit.imports) {
    if (binding.resolvedModuleName === null) continue;
    const targets = modules.get(binding.resolvedModuleName) ?? [];
    const keys = targets.flatMap(target => target.exports.filter(item => item.exportedName === binding.importedName && item.localName !== null)
      .flatMap(item => [...target.classes.filter(cls => cls.displayName === item.localName).map(cls => cls.constructor.entityKey),
        // Named module declarations can be catalogued as internal because their owner is the initializer.
        // Nested functions with the same display name are not evidence for an exported binding.
        ...[...target.functions, ...target.internalFunctions.filter(fn => fn.originalName.startsWith("#*#"))]
          .filter(fn => fn.displayName === item.localName).map(fn => fn.entityKey)]));
    if (keys.length) result.set(binding.localName, [...new Set(keys)]);
  }
  return result;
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
