import type { JavaScriptApplicationSourceV1, SourceSpan } from "@arkreverse/printer";
import { canonicalHash, compareText, type SirAstV1, type SirFunction, type SirOriginSet,
  type SirProgramV1 } from "@arkreverse/sir";
import type { FunctionResultV1, ProductionFunctionResultShardV1, ProductionGeneratedRangeV1,
  ProductionOriginIndexV1, ProductionOriginSetV1, ResultDiagnostic, ValidationRecord } from "./model.js";
import { validateFunctionResult } from "./validate.js";

export interface ProductionApplicationUnit {
  readonly program: SirProgramV1;
  readonly ast: SirAstV1;
}

export interface ProductionExcludedFunction {
  readonly program: SirProgramV1;
  readonly execution?: "completed" | "failed";
  readonly reasons: readonly string[];
}

export interface ProductionMissingFunction {
  readonly functionKey: string;
  readonly analysisId: string;
  readonly execution: "completed" | "failed";
  readonly decode: "complete" | "partial" | "failed";
  readonly semantics: "complete" | "partial" | "unavailable";
  readonly operations: number;
  readonly loweredOperations: number;
  readonly opaqueOperations: number;
  readonly reasons: readonly string[];
}

export interface BuildProductionResultOptions {
  readonly artifactId: string;
  readonly analysisRunKey: string;
  readonly backendBuildId: string;
  readonly classEntityId: string;
  readonly sourceId: string;
  readonly sourcePath: string;
  readonly sourceText: string;
  /** UTF-16 offset added by the containing source-project header. */
  readonly spanOffset: number;
  readonly excluded?: readonly ProductionExcludedFunction[];
  readonly missing?: readonly ProductionMissingFunction[];
}

export function buildProductionFunctionResultShard(units: readonly ProductionApplicationUnit[],
                                                    javascript: JavaScriptApplicationSourceV1,
                                                    options: BuildProductionResultOptions): ProductionFunctionResultShardV1 {
  const programs = [...units.map((item) => item.program), ...(options.excluded ?? []).map((item) => item.program)];
  const artifactIds = new Set(programs.map((item) => item.artifactId));
  if ((artifactIds.size > 0 && (artifactIds.size !== 1 || !artifactIds.has(options.artifactId))) ||
      javascript.artifactId !== options.artifactId)
    throw new Error("Production results and JavaScript describe different artifacts.");
  const originIndex = buildProductionOriginIndex(units, javascript, options);
  const printedByFunction = new Map(javascript.functions.map((item) => [item.functionId, item]));
  const results = units.flatMap((unit) => unit.program.functions.map((fn) => {
    const printed = printedByFunction.get(fn.functionId);
    const plan = unit.ast.functions.find((item) => item.functionId === fn.functionId);
    if (printed === undefined || plan === undefined) throw new Error(`Production inputs omit function ${fn.functionId}.`);
    const emitted = printed.status === "emitted";
    const functionKey = fn.rawFunctionEntityKey ?? fn.functionId;
    const diagnostics = printDiagnostics(functionKey, printed.reasons, options.backendBuildId);
    return functionResult(fn, options, originIndex.indexId, emitted, printed.representedOperationIds.length,
      plan.regionNodes.length === 0 ? "cfg" : plan.regionNodes.some((item) => item.status === "degraded") ? "mixed" : "structured",
      diagnostics, unit.ast.astId, unit.program.sirId, "completed");
  }));
  for (const excluded of options.excluded ?? []) {
    for (const fn of excluded.program.functions) results.push(functionResult(fn, options, originIndex.indexId, false, 0,
      "unavailable", printDiagnostics(fn.rawFunctionEntityKey ?? fn.functionId, excluded.reasons,
        options.backendBuildId), undefined, excluded.program.sirId, excluded.execution ?? "completed"));
  }
  for (const missing of options.missing ?? []) {
    const diagnostics = printDiagnostics(missing.functionKey, missing.reasons, options.backendBuildId);
    const artifacts: FunctionResultV1["artifacts"] = { analysis: missing.analysisId, origins: originIndex.indexId };
    const unsigned = { schemaVersion: 1 as const, kind: "function-result" as const,
      canonicalization: "canonical-json-v1" as const, functionKey: missing.functionKey,
      analysisRunKey: options.analysisRunKey, execution: missing.execution, decode: missing.decode,
      semantics: missing.semantics, structure: "unavailable" as const, sourceKind: "analysis_only" as const,
      sourceEligibility: "unavailable" as const,
      validation: [notRun("syntax"), notRun("target_compile"), notRun("runtime_cases")], artifacts,
      diagnostics, externalRequirements: [], coverage: { operations: missing.operations,
        loweredOperations: missing.loweredOperations, opaqueOperations: missing.opaqueOperations,
        representedOperations: 0, operationsWithOrigins: 0 } };
    results.push({ ...unsigned, resultId: canonicalHash(unsigned) });
  }
  results.sort((a, b) => compareText(a.functionKey, b.functionKey));
  if (new Set(results.map((item) => item.functionKey)).size !== results.length)
    throw new Error("Production result shard contains duplicate function keys.");
  for (const result of results) {
    const errors = validateFunctionResult(result);
    if (errors.length > 0) throw new Error(`${result.functionKey}: ${errors.join("; ")}`);
  }
  const unsigned = { schemaVersion: 1 as const, kind: "production-function-result-shard" as const,
    canonicalization: "canonical-json-v1" as const, analysisRunKey: options.analysisRunKey,
    artifactId: options.artifactId, classEntityId: options.classEntityId, sourceId: options.sourceId,
    sourcePath: options.sourcePath, origins: originIndex, results };
  return { ...unsigned, shardId: canonicalHash(unsigned) };
}

function buildProductionOriginIndex(units: readonly ProductionApplicationUnit[],
                                    javascript: JavaScriptApplicationSourceV1,
                                    options: BuildProductionResultOptions): ProductionOriginIndexV1 {
  const origins = new Map<string, SirOriginSet>();
  for (const unit of units) for (const origin of unit.program.originSets) origins.set(origin.originSetId, origin);
  const usedOrigins = new Set<string>();
  const generatedRanges: ProductionGeneratedRangeV1[] = [];
  for (const fn of javascript.functions) {
    if (fn.functionSpan === null) continue;
    appendRange(generatedRanges, fn.functionId, fn.functionSpan, origins, usedOrigins, options);
    for (const span of fn.operationSpans) appendRange(generatedRanges, fn.functionId, span, origins, usedOrigins, options);
  }
  generatedRanges.sort((a, b) => a.sourceStart - b.sourceStart || a.sourceEnd - b.sourceEnd ||
    compareText(a.spanId, b.spanId));
  const originSets: ProductionOriginSetV1[] = [...usedOrigins].sort(compareText).map((id) => {
    const origin = origins.get(id);
    if (origin === undefined) throw new Error(`Generated source references missing OriginSet ${id}.`);
    return { originSetId: origin.originSetId, functionEntityKey: origin.functionEntityKey,
      precision: origin.precision, instructionEntityKeys: origin.instructionEntityKeys, pcRanges: origin.pcRanges };
  });
  const unsigned = { schemaVersion: 1 as const, kind: "production-origin-index" as const,
    canonicalization: "canonical-json-v1" as const, artifactId: javascript.artifactId,
    sourceId: options.sourceId, sourcePath: options.sourcePath, originSets, generatedRanges };
  return { ...unsigned, indexId: canonicalHash(unsigned) };
}

function appendRange(output: ProductionGeneratedRangeV1[], functionKey: string, span: SourceSpan,
                     origins: ReadonlyMap<string, SirOriginSet>, usedOrigins: Set<string>,
                     options: BuildProductionResultOptions): void {
  // A function span covers its whole body. Attaching every instruction origin to it makes a click anywhere
  // look related to the entire function and duplicates thousands of IDs. Keep only broad function evidence;
  // operation spans retain the exact/region evidence.
  const originSetIds = span.originSetIds.filter((id) => {
    const origin = origins.get(id);
    return origin !== undefined && (span.kind !== "function" || origin.precision === "function" ||
      origin.precision === "unknown");
  });
  if (originSetIds.length === 0) return;
  for (const id of originSetIds) usedOrigins.add(id);
  const sourceStart = span.start.offset + options.spanOffset;
  const sourceEnd = span.end.offset + options.spanOffset;
  if (sourceStart < 0 || sourceEnd < sourceStart || sourceEnd > options.sourceText.length)
    throw new Error(`Generated range ${span.spanId} escapes ${options.sourcePath}.`);
  const actualTextHash = canonicalHash(options.sourceText.slice(sourceStart, sourceEnd));
  if (actualTextHash !== span.textHash) throw new Error(`Generated range ${span.spanId} no longer matches source text.`);
  output.push({ functionKey, spanId: span.spanId, kind: span.kind === "function" ? "function" : "operation",
    sourceEntityId: span.sourceEntityId, sourceStart, sourceEnd,
    originSetIds: [...new Set(originSetIds)].sort(compareText) });
}

function functionResult(fn: SirFunction, options: BuildProductionResultOptions, originsId: string,
                        emitted: boolean, representedOperations: number,
                        structure: FunctionResultV1["structure"], diagnostics: readonly ResultDiagnostic[],
                        astId: string | undefined, analysisId: string,
                        execution: "completed" | "failed"): FunctionResultV1 {
  const syntax: ValidationRecord = emitted ? { kind: "syntax", status: "passed",
    checkedArtifactHash: options.sourceId, toolchainHash: null, contextHash: null, caseSetHash: null,
    message: "The containing production JavaScript file parsed as ES2022." } : notRun("syntax");
  const artifacts: FunctionResultV1["artifacts"] = { ...(astId === undefined ? {} : { ast: astId }),
    analysis: analysisId, ...(emitted ? { source: options.sourceId } : {}), origins: originsId };
  const unsigned = { schemaVersion: 1 as const, kind: "function-result" as const,
    canonicalization: "canonical-json-v1" as const, functionKey: fn.rawFunctionEntityKey ?? fn.functionId,
    analysisRunKey: options.analysisRunKey, execution,
    decode: fn.importStatus === "complete" ? "complete" as const : "partial" as const,
    semantics: fn.semantics === "complete" ? "complete" as const : "partial" as const, structure,
    sourceKind: emitted ? "js" as const : "analysis_only" as const,
    sourceEligibility: emitted ? "representable" as const : "unavailable" as const,
    validation: [syntax, notRun("target_compile"), notRun("runtime_cases")], artifacts,
    diagnostics, externalRequirements: [], coverage: { operations: fn.operations.length,
      loweredOperations: fn.operations.filter((item) => item.semanticStatus === "lowered").length,
      opaqueOperations: fn.operations.filter((item) => item.semanticStatus === "opaque").length,
      representedOperations, operationsWithOrigins: fn.operations.filter((item) => item.originSetIds.length > 0).length } };
  return { ...unsigned, resultId: canonicalHash(unsigned) };
}

function notRun(kind: ValidationRecord["kind"]): ValidationRecord {
  return { kind, status: "not_run", checkedArtifactHash: null, toolchainHash: null, contextHash: null,
    caseSetHash: null, message: "This validation is not part of the production source mapping pass." };
}

function printDiagnostics(functionKey: string, reasons: readonly string[], backendBuildId: string): ResultDiagnostic[] {
  return reasons.map((message) => ({ code: "PRINT_UNREPRESENTABLE", stage: "print", severity: "warning",
    functionKey, message, recoveryAction: "Open the SIR analysis and original instruction ranges for this function.",
    backendBuildId }));
}
