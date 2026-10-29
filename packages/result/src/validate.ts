import { canonicalHash } from "@arkreverse/sir";
import type { FunctionResultBundleV1, FunctionResultV1, ResultQuality, ValidationRecord } from "./model.js";

const HASH = /^sha256:[0-9a-f]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]*$/;
const VALIDATION_ORDER = ["syntax", "target_compile", "runtime_cases"];

export function validateFunctionResult(result: FunctionResultV1): readonly string[] {
  const errors: string[] = [];
  const { resultId: _id, ...unsigned } = result;
  if (result.schemaVersion !== 1 || result.kind !== "function-result" || result.canonicalization !== "canonical-json-v1")
    errors.push("function result envelope is invalid");
  if (result.resultId !== canonicalHash(unsigned)) errors.push("function resultId does not match canonical content");
  if (result.functionKey.length === 0 || result.analysisRunKey.length === 0) errors.push("function result identity is empty");
  if (result.validation.map((item) => item.kind).join(",") !== VALIDATION_ORDER.join(","))
    errors.push("validation records are incomplete or out of order");
  for (const record of result.validation) validateRecord(record, errors);
  if (result.sourceKind === "analysis_only") {
    if (result.sourceEligibility !== "unavailable" || result.artifacts.source !== undefined ||
        (result.execution !== "skipped" && result.artifacts.lowLevel === undefined && result.artifacts.analysis === undefined))
      errors.push("analysis-only function exposes inconsistent source artifacts");
    if (result.validation.some((item) => item.status !== "not_run"))
      errors.push("analysis-only function claims source validation");
  } else if (result.sourceEligibility === "representable" && result.artifacts.source === undefined) {
    errors.push("representable function has no source artifact");
  }
  if (result.coverage.representedOperations > result.coverage.operations ||
      result.coverage.loweredOperations + result.coverage.opaqueOperations > result.coverage.operations ||
      result.coverage.operationsWithOrigins > result.coverage.operations) errors.push("function coverage exceeds its denominator");
  for (const diagnostic of result.diagnostics) {
    if (!CODE.test(diagnostic.code) || diagnostic.message.length === 0 || diagnostic.recoveryAction.length === 0 ||
        diagnostic.backendBuildId.length === 0 || diagnostic.functionKey !== result.functionKey)
      errors.push("function diagnostic is incomplete");
  }
  return [...new Set(errors)];
}

export function validateFunctionResultBundle(bundle: FunctionResultBundleV1): readonly string[] {
  const errors: string[] = [];
  const { bundleId: _id, ...unsigned } = bundle;
  if (bundle.schemaVersion !== 1 || bundle.kind !== "function-result-bundle") errors.push("result bundle envelope is invalid");
  if (bundle.bundleId !== canonicalHash(unsigned)) errors.push("bundleId does not match canonical content");
  if (new Set(bundle.results.map((item) => item.functionKey)).size !== bundle.results.length)
    errors.push("function keys are not unique");
  for (const result of bundle.results) {
    errors.push(...validateFunctionResult(result).map((item) => `${result.functionKey}: ${item}`));
    if (result.analysisRunKey !== bundle.analysisRunKey || result.artifacts.origins !== bundle.origins.indexId)
      errors.push(`${result.functionKey}: bundle identity differs`);
  }
  const { indexId: _originId, ...originUnsigned } = bundle.origins;
  if (bundle.origins.indexId !== canonicalHash(originUnsigned) || bundle.origins.artifactId !== bundle.artifactId)
    errors.push("origin reference index identity differs");
  if (new Set(bundle.origins.references.map((item) => item.referenceId)).size !== bundle.origins.references.length)
    errors.push("origin reference IDs are not unique");
  for (const reference of bundle.origins.references) {
    const { referenceId: _referenceId, ...referenceUnsigned } = reference;
    if (reference.referenceId !== canonicalHash(referenceUnsigned) || reference.sourceEnd < reference.sourceStart)
      errors.push("origin reference is invalid");
  }
  validateQuality(bundle.quality, bundle.results, errors);
  const { exportId: _exportId, ...exportUnsigned } = bundle.exportPlan;
  if (bundle.exportPlan.exportId !== canonicalHash(exportUnsigned)) errors.push("exportId does not match canonical content");
  if (new Set(bundle.exportPlan.files.map((item) => item.path)).size !== bundle.exportPlan.files.length)
    errors.push("export paths are not unique");
  const sourceFunctions = new Set(bundle.exportPlan.files.filter((item) => item.kind === "javascript")
    .flatMap((item) => item.functionKeys));
  const analysisFunctions = new Set(bundle.exportPlan.files.filter((item) => item.kind === "analysis")
    .flatMap((item) => item.functionKeys));
  for (const result of bundle.results) {
    if (result.execution !== "skipped" &&
        (result.artifacts.source === undefined ? !analysisFunctions.has(result.functionKey) : !sourceFunctions.has(result.functionKey)))
      errors.push(`${result.functionKey}: export fallback coverage is missing`);
  }
  const expectedMode = sourceFunctions.size === 0 ? "analysis_only" : analysisFunctions.size === 0 ? "source" : "mixed";
  if (bundle.exportPlan.mode !== expectedMode) errors.push("mixed export mode differs from file coverage");
  return [...new Set(errors)];
}

function validateRecord(record: ValidationRecord, errors: string[]): void {
  for (const value of [record.checkedArtifactHash, record.toolchainHash, record.contextHash, record.caseSetHash])
    if (value !== null && !HASH.test(value)) errors.push(`${record.kind} validation contains a non-SHA-256 identity`);
  if (record.status === "not_run" && (record.checkedArtifactHash !== null || record.toolchainHash !== null ||
      record.contextHash !== null || record.caseSetHash !== null)) errors.push(`${record.kind} not_run validation has evidence hashes`);
  if (record.message.length === 0) errors.push(`${record.kind} validation has no message`);
}

function validateQuality(quality: ResultQuality, results: readonly FunctionResultV1[], errors: string[]): void {
  const body = results.filter((item) => item.execution !== "skipped").length;
  if (quality.discoveredFunctions !== results.length || quality.bodyFunctions !== body ||
      quality.excludedNoBodyFunctions !== results.length - body) errors.push("function quality denominator differs");
  const executionTotal = Object.values(quality.execution).reduce((a, b) => a + b, 0);
  if (executionTotal !== results.length) errors.push("execution quality counts differ");
  for (const execution of ["completed", "failed", "cancelled", "timed_out", "skipped"] as const)
    if (quality.execution[execution] !== results.filter((item) => item.execution === execution).length)
      errors.push(`${execution} execution quality count differs`);
  const metrics = [quality.decoded, quality.semanticComplete, quality.sourceRepresentable, quality.sourceEmitted];
  if (metrics.some((item) => item.denominator !== body || item.numerator > item.denominator))
    errors.push("function quality metric denominator differs");
  const expectedNumerators = [
    results.filter((item) => item.decode === "complete").length,
    results.filter((item) => item.semantics === "complete").length,
    results.filter((item) => item.sourceEligibility === "representable").length,
    results.filter((item) => item.artifacts.source !== undefined).length,
  ];
  if (metrics.some((item, index) => item.numerator !== expectedNumerators[index]))
    errors.push("function quality metric numerator differs");
  const operations = results.reduce((n, item) => n + item.coverage.operations, 0);
  const represented = results.reduce((n, item) => n + item.coverage.representedOperations, 0);
  if (quality.operationsRepresented.denominator !== operations || quality.operationsRepresented.numerator !== represented)
    errors.push("operation quality metric differs");
}
