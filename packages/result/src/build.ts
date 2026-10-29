import { type JavaScriptSourceV1, type LowLevelSourceV1, type SourceSpan } from "@arkreverse/printer";
import { canonicalHash, compareText, type SirAstV1, type SirFunction, type SirOriginSet,
  type SirProgramV1 } from "@arkreverse/sir";
import type { FunctionResultBundleV1, FunctionResultV1, MixedExportPlanV1, OriginReference,
  OriginReferenceIndexV1, ResultDiagnostic, ResultExecution, ResultQuality, ValidationRecord } from "./model.js";
import { validateFunctionResultBundle } from "./validate.js";

export interface BuildResultOptions {
  readonly analysisRunKey: string;
  readonly backendBuildId: string;
  readonly targetCompile?: Omit<ValidationRecord, "kind">;
  readonly runtimeCases?: Omit<ValidationRecord, "kind">;
  readonly skippedFunctions?: readonly { readonly functionKey: string; readonly reason: string }[];
}

export function buildFunctionResultBundle(program: SirProgramV1, ast: SirAstV1,
                                          javascript: JavaScriptSourceV1, lowLevel: LowLevelSourceV1,
                                          options: BuildResultOptions): FunctionResultBundleV1 {
  requireIdentity(program, ast, javascript, lowLevel, options);
  const origins = buildOriginReferenceIndex(program, javascript, lowLevel);
  const jsFunctions = new Map(javascript.functions.map((item) => [item.functionId, item]));
  const plans = new Map(ast.functions.map((item) => [item.functionId, item]));
  const bodyResults = program.functions.map((fn): FunctionResultV1 => {
    const js = jsFunctions.get(fn.functionId);
    const plan = plans.get(fn.functionId);
    if (js === undefined || plan === undefined) throw new Error(`Result inputs are missing function ${fn.functionId}`);
    const emitted = js.status === "emitted";
    const diagnostics: ResultDiagnostic[] = js.reasons.map((reason) => ({ code: "PRINT_UNREPRESENTABLE",
      stage: "print", severity: "warning", functionKey: fn.functionId, message: reason,
      recoveryAction: "Use the .arkir analysis and source/PC references for this function.",
      backendBuildId: options.backendBuildId }));
    const syntax: ValidationRecord = emitted ? { kind: "syntax", status: javascript.syntax.status === "valid" ? "passed" : "failed",
      checkedArtifactHash: javascript.sourceId, toolchainHash: null, contextHash: null, caseSetHash: null,
      message: javascript.syntax.status === "valid" ? "The emitted JavaScript parsed as ES2022." :
        javascript.syntax.diagnostics.join("; ") } : { kind: "syntax", status: "not_run", checkedArtifactHash: null,
      toolchainHash: null, contextHash: null, caseSetHash: null, message: "No runnable source was emitted for this function." };
    const validation = [syntax, record("target_compile", emitted, options.targetCompile),
      record("runtime_cases", emitted, options.runtimeCases)];
    const represented = js.representedOperationIds.length;
    const unsigned = { schemaVersion: 1 as const, kind: "function-result" as const,
      canonicalization: "canonical-json-v1" as const, functionKey: fn.functionId,
      analysisRunKey: options.analysisRunKey, execution: "completed" as const,
      decode: fn.importStatus === "complete" ? "complete" as const : "partial" as const,
      semantics: fn.semantics === "complete" ? "complete" as const : "partial" as const,
      structure: structureStatus(plan), sourceKind: emitted ? "js" as const : "analysis_only" as const,
      sourceEligibility: emitted ? "representable" as const : "unavailable" as const, validation,
      artifacts: emitted ? { ast: ast.astId, source: javascript.sourceId, lowLevel: lowLevel.sourceId,
        origins: origins.indexId } : { ast: ast.astId, lowLevel: lowLevel.sourceId, origins: origins.indexId },
      diagnostics, externalRequirements: [], coverage: { operations: fn.operations.length,
        loweredOperations: fn.operations.filter((item) => item.semanticStatus === "lowered").length,
        opaqueOperations: fn.operations.filter((item) => item.semanticStatus === "opaque").length,
        representedOperations: represented,
        operationsWithOrigins: fn.operations.filter((item) => item.originSetIds.length > 0).length } };
    return { ...unsigned, resultId: canonicalHash(unsigned) };
  });
  const skipped = (options.skippedFunctions ?? []).map((item) => skippedResult(item.functionKey, item.reason,
    options.analysisRunKey, options.backendBuildId, origins.indexId));
  const results = [...bodyResults, ...skipped];
  if (new Set(results.map((item) => item.functionKey)).size !== results.length)
    throw new Error("Body and skipped function inventories contain duplicate keys");
  const quality = qualityFor(results);
  const resultIdsHash = canonicalHash(results.map((item) => item.resultId));
  const exportPlan = buildExportPlan(results, javascript, lowLevel, origins, resultIdsHash);
  const unsigned = { schemaVersion: 1 as const, kind: "function-result-bundle" as const,
    canonicalization: "canonical-json-v1" as const, analysisRunKey: options.analysisRunKey,
    artifactId: program.artifactId, results, origins, quality, exportPlan };
  const bundle: FunctionResultBundleV1 = { ...unsigned, bundleId: canonicalHash(unsigned) };
  const errors = validateFunctionResultBundle(bundle);
  if (errors.length > 0) throw new Error(`Function result bundle invariant failure: ${errors.join("; ")}`);
  return bundle;
}

function record(kind: "target_compile" | "runtime_cases", emitted: boolean,
                supplied: Omit<ValidationRecord, "kind"> | undefined): ValidationRecord {
  if (emitted && supplied !== undefined) return { kind, ...supplied };
  return { kind, status: "not_run", checkedArtifactHash: null, toolchainHash: null, contextHash: null,
    caseSetHash: null, message: emitted ? "Validation was not requested for this analysis run." :
      "No runnable source was emitted for this function." };
}

function skippedResult(functionKey: string, reason: string, analysisRunKey: string,
                       backendBuildId: string, originsId: string): FunctionResultV1 {
  if (functionKey.length === 0 || reason.length === 0) throw new Error("Skipped function identity and reason must be non-empty");
  const notRun = (kind: ValidationRecord["kind"]): ValidationRecord => ({ kind, status: "not_run",
    checkedArtifactHash: null, toolchainHash: null, contextHash: null, caseSetHash: null,
    message: "The declaration has no executable function body." });
  const unsigned = { schemaVersion: 1 as const, kind: "function-result" as const,
    canonicalization: "canonical-json-v1" as const, functionKey, analysisRunKey, execution: "skipped" as const,
    decode: "not_run" as const, semantics: "not_run" as const, structure: "unavailable" as const,
    sourceKind: "analysis_only" as const, sourceEligibility: "unavailable" as const,
    validation: [notRun("syntax"), notRun("target_compile"), notRun("runtime_cases")],
    artifacts: { origins: originsId }, diagnostics: [{ code: "NO_BODY", stage: "decode" as const,
      severity: "info" as const, functionKey, message: reason,
      recoveryAction: "Exclude this declaration from function-body coverage denominators.", backendBuildId }],
    externalRequirements: [], coverage: { operations: 0, loweredOperations: 0, opaqueOperations: 0,
      representedOperations: 0, operationsWithOrigins: 0 } };
  return { ...unsigned, resultId: canonicalHash(unsigned) };
}

function structureStatus(plan: SirAstV1["functions"][number]): FunctionResultV1["structure"] {
  if (plan.regionNodes.length === 0) return "cfg";
  return plan.regionNodes.some((item) => item.status === "degraded") ? "mixed" : "structured";
}

function buildOriginReferenceIndex(program: SirProgramV1, javascript: JavaScriptSourceV1,
                                   lowLevel: LowLevelSourceV1): OriginReferenceIndexV1 {
  const origins = new Map(program.originSets.map((item) => [item.originSetId, item]));
  const functionByOperation = new Map(program.functions.flatMap((fn) =>
    fn.operations.map((operation) => [operation.operationId, fn.functionId] as const)));
  const references: OriginReference[] = [];
  for (const fn of javascript.functions) for (const span of [fn.functionSpan, ...fn.operationSpans]) {
    if (span !== null) appendReferences(references, "javascript", javascript.sourceId, fn.functionId, span, origins);
  }
  for (const span of lowLevel.spans) {
    const functionKey = span.kind === "function" ? span.sourceEntityId : functionByOperation.get(span.sourceEntityId) ??
      program.functions.find((fn) => fn.blocks.some((block) => block.blockId === span.sourceEntityId) ||
        fn.edges.some((edge) => edge.edgeId === span.sourceEntityId))?.functionId;
    if (functionKey !== undefined) appendReferences(references, "arkir", lowLevel.sourceId, functionKey, span, origins);
  }
  references.sort((a, b) => compareText(a.functionKey, b.functionKey) || compareText(a.view, b.view) ||
    a.sourceStart - b.sourceStart || compareText(a.originSetId, b.originSetId));
  const unsigned = { schemaVersion: 1 as const, kind: "origin-reference-index" as const,
    canonicalization: "canonical-json-v1" as const, artifactId: program.artifactId, references };
  return { ...unsigned, indexId: canonicalHash(unsigned) };
}

function appendReferences(output: OriginReference[], view: OriginReference["view"], sourceId: string,
                          functionKey: string, span: SourceSpan, origins: ReadonlyMap<string, SirOriginSet>): void {
  for (const originSetId of span.originSetIds) {
    const origin = origins.get(originSetId); if (origin === undefined) continue;
    const unsigned = { functionKey, view, sourceId, spanId: span.spanId, sourceStart: span.start.offset,
      sourceEnd: span.end.offset, originSetId, precision: origin.precision,
      originalFunctionEntityKey: origin.functionEntityKey, originalInstructionEntityKeys: origin.instructionEntityKeys,
      originalPcRanges: origin.pcRanges };
    output.push({ ...unsigned, referenceId: canonicalHash(unsigned) });
  }
}

function qualityFor(results: readonly FunctionResultV1[]): ResultQuality {
  const execution: Record<ResultExecution, number> = { completed: 0, failed: 0, cancelled: 0, timed_out: 0, skipped: 0 };
  for (const result of results) execution[result.execution]++;
  const bodyFunctions = results.filter((item) => item.execution !== "skipped").length;
  return { discoveredFunctions: results.length, bodyFunctions, excludedNoBodyFunctions: results.length - bodyFunctions,
    execution, decoded: metric(results.filter((item) => item.decode === "complete").length, bodyFunctions),
    semanticComplete: metric(results.filter((item) => item.semantics === "complete").length, bodyFunctions),
    sourceRepresentable: metric(results.filter((item) => item.sourceEligibility === "representable").length, bodyFunctions),
    sourceEmitted: metric(results.filter((item) => item.artifacts.source !== undefined).length, bodyFunctions),
    operationsRepresented: metric(results.reduce((n, item) => n + item.coverage.representedOperations, 0),
      results.reduce((n, item) => n + item.coverage.operations, 0)) };
}
function metric(numerator: number, denominator: number) { return { numerator, denominator }; }

function buildExportPlan(results: readonly FunctionResultV1[], javascript: JavaScriptSourceV1,
                         lowLevel: LowLevelSourceV1, origins: OriginReferenceIndexV1,
                         resultIdsHash: string): MixedExportPlanV1 {
  const emitted = results.filter((item) => item.artifacts.source !== undefined).map((item) => item.functionKey);
  const fallback = results.filter((item) => item.execution !== "skipped" && item.artifacts.source === undefined)
    .map((item) => item.functionKey);
  const mode = emitted.length === 0 ? "analysis_only" as const : fallback.length === 0 ? "source" as const : "mixed" as const;
  const files = [
    ...(emitted.length === 0 ? [] : [{ path: "recovered.js", kind: "javascript" as const,
      contentId: javascript.sourceId, functionKeys: emitted }]),
    ...(fallback.length === 0 ? [] : [{ path: "recovered.arkir", kind: "analysis" as const,
      contentId: lowLevel.sourceId, functionKeys: fallback }]),
    { path: "function-results.json", kind: "function-results" as const, contentId: resultIdsHash,
      functionKeys: results.map((item) => item.functionKey) },
    { path: "origins.json", kind: "origins" as const, contentId: origins.indexId,
      functionKeys: results.map((item) => item.functionKey) },
  ];
  const unsigned = { schemaVersion: 1 as const, kind: "mixed-export-plan" as const,
    canonicalization: "canonical-json-v1" as const, mode, files };
  return { ...unsigned, exportId: canonicalHash(unsigned) };
}

function requireIdentity(program: SirProgramV1, ast: SirAstV1, javascript: JavaScriptSourceV1,
                         lowLevel: LowLevelSourceV1, options: BuildResultOptions): void {
  if (options.analysisRunKey.length === 0 || options.backendBuildId.length === 0)
    throw new Error("Result run and backend identities must be non-empty");
  if (ast.sirId !== program.sirId || javascript.sirId !== program.sirId || lowLevel.sirId !== program.sirId ||
      javascript.astId !== ast.astId || lowLevel.astId !== ast.astId || javascript.fallbackSourceId !== lowLevel.sourceId)
    throw new Error("Result inputs do not share the same SIR, AST, and fallback identities");
}
