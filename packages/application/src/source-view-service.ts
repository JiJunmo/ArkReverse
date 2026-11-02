import { assertSourceResult, createSourceViewCacheKey, createSourceViewId, classifySourceViewCache,
  type SourceOutputMode, type SourceResultV1, type SourceViewIdentityV1, type SourceDiagnosticV1,
  type SourceFunctionResultV1 } from "@arkreverse/protocol";
import { inspectJavaScriptSyntax, type SourceSpan } from "@arkreverse/printer";
import { renderReadableSourceFile, sourceUnitFile, type SourceUnit } from "@arkreverse/source";
import { CodeCacheStore } from "@arkreverse/storage";
import { canonicalHash } from "@arkreverse/sir";
import { DecompilerCodeCacheService, createNameOverlayId, type CachedDecompileSourceUnitInput,
  type CachedDecompiledSourceUnit } from "./decompiler-code-cache-service.js";

export const SOURCE_VIEW_BUILD = "source-view@0.2-m1-1";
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
      view = buildSourceView(raw, unit, identity, input.nameOverlays);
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
  overlays?: Readonly<Record<string, string>>): SourceResultV1 {
  const ranges = new Map<string, { start: number; end: number }>();
  const file = sourceUnitFile(unit);
  let text = identity.sourceMode === "low-level-js" ? raw.result.text : renderReadableSourceFile(file,
    raw.result.text, new Map(Object.entries(overlays ?? {})), (key, start, end) => ranges.set(key, { start, end }));
  if (identity.sourceMode === "low-level-js") for (const fn of raw.result.functions)
    if (fn.rawFunctionEntityKey !== null && fn.functionSpan !== null)
      ranges.set(fn.rawFunctionEntityKey, { start: fn.functionSpan.start.offset, end: fn.functionSpan.end.offset });
  const syntaxErrors = inspectJavaScriptSyntax(text);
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
    return { entityKey: fn.entityKey, displayName: overlays?.[fn.entityKey] ?? fn.displayName, state,
      bodyRange: state === "generated" ? { sourceId, ...ranges.get(fn.entityKey)! } : null,
      diagnostics: reasons.map(message => diagnostic(fn.entityKey, message, failure?.stage ?? (syntaxErrors.length ? "syntax" : "recovery"))) };
  });
  const counts = { "not-generated": 0, generating: 0, generated: 0, unsupported: 0, failed: 0, "no-body": 0 };
  for (const fn of functions) counts[fn.state]++;
  // Append structured explanations without editing the rendered declarations/spans.
  const notes = functions.filter(fn => fn.state === "unsupported" || fn.state === "failed").map(fn =>
    `// 未能还原 ${JSON.stringify(fn.displayName)}: ${fn.diagnostics.map(item => item.message).join("; ").replace(/[\r\n\u2028\u2029]/g, " ")}`);
  if (notes.length > 0) text += `\n${notes.join("\n")}\n`;
  const finalId = createSourceViewId(identity, text);
  const finalFunctions = functions.map(fn => ({ ...fn, bodyRange: fn.bodyRange === null ? null : { ...fn.bodyRange, sourceId: finalId } }));
  const view: SourceResultV1 = { schemaVersion: 1, kind: "source-view-result", identity, sourceId: finalId,
    logicalPath: unit.logicalPath, language: "javascript", text, syntax: syntaxErrors.length ? "invalid" : "valid",
    functions: finalFunctions, coverage: { totalFunctions: all.length, counts }, diagnostics: functions.flatMap(fn => fn.diagnostics),
    symbols: [], origins: all.map(fn => ({ precision: "function", sourceId: finalId,
      artifactId: identity.artifactId, functionEntityKey: fn.entityKey })) };
  assertSourceResult(view); return view;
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
