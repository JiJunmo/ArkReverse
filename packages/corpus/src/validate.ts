import { canonicalHash } from "@arkreverse/sir";
import { validateFunctionResultBundle } from "@arkreverse/result";
import type { CorpusReportV1 } from "./model.js";

const STAGES = ["source_compile", "decompile", "target_compile", "original_host_run",
  "recovered_host_run", "trace_compare", "original_ark_run", "recovered_ark_run", "ark_trace_compare"] as const;

export function validateCorpusReport(report: CorpusReportV1): readonly string[] {
  const errors: string[] = []; const { reportId: _reportId, ...unsigned } = report;
  if (report.schemaVersion !== 1 || report.kind !== "corpus-verdict" ||
      report.canonicalization !== "canonical-json-v1") errors.push("Corpus report envelope is invalid");
  if (report.reportId !== canonicalHash(unsigned)) errors.push("Corpus reportId differs from canonical content");
  if (report.runtimeEvidence !== "node-vm-and-ark-runtime") errors.push("Runtime evidence is not explicit");
  if (report.stages.length !== STAGES.length || STAGES.some((stage, index) => report.stages[index]?.stage !== stage))
    errors.push("Corpus stages are missing, duplicated, or out of order");
  for (const stage of report.stages) {
    if (!Number.isFinite(stage.durationMs) || stage.durationMs < 0) errors.push(`Stage ${stage.stage} duration is invalid`);
    if ((stage.status === "failed") !== (stage.failureClass !== null))
      errors.push(`Stage ${stage.stage} failure classification is inconsistent`);
  }
  const expectedVerdict = report.stages.every((stage) => stage.status === "passed") ? "passed" : "failed";
  if (report.verdict !== expectedVerdict) errors.push("Corpus verdict differs from stage results");
  const hostComparison = report.stages.find((stage) => stage.stage === "trace_compare");
  if ((hostComparison?.status === "passed" && report.mismatches.length !== 0) ||
      (hostComparison?.status === "failed" && report.mismatches.length === 0))
    errors.push("Trace mismatch inventory differs from comparison stage");
  const arkComparison = report.stages.find((stage) => stage.stage === "ark_trace_compare");
  if ((arkComparison?.status === "passed" && report.arkMismatches.length !== 0) ||
      (arkComparison?.status === "failed" && report.arkMismatches.length === 0))
    errors.push("Ark trace mismatch inventory differs from comparison stage");
  const hashes = Object.values(report.hashes).filter((value): value is string => value !== null);
  if (hashes.some((value) => !/^sha256:[0-9a-f]{64}$/.test(value))) errors.push("Corpus report contains an invalid hash");
  if (new Set(report.originalTraces.map((trace) => trace.caseId)).size !== report.originalTraces.length ||
      new Set(report.recoveredTraces.map((trace) => trace.caseId)).size !== report.recoveredTraces.length)
    errors.push("Corpus trace case IDs are not unique");
  if (new Set(report.originalArkTraces.map((trace) => trace.caseId)).size !== report.originalArkTraces.length ||
      new Set(report.recoveredArkTraces.map((trace) => trace.caseId)).size !== report.recoveredArkTraces.length)
    errors.push("Ark trace case IDs are not unique");
  const decompile = report.stages.find((stage) => stage.stage === "decompile");
  if (decompile?.status === "passed" && report.functionResults === null)
    errors.push("Passed decompilation has no function result bundle");
  if (report.functionResults !== null) {
    errors.push(...validateFunctionResultBundle(report.functionResults).map((item) => `Function results: ${item}`));
    const emitted = report.functionResults.results.filter((item) => item.artifacts.source !== undefined)
      .map((item) => item.functionKey);
    if (emitted.length !== report.emittedFunctions.length)
      errors.push("Function result emitted count differs from corpus summary");
  }
  return [...new Set(errors)];
}
