export type ResultExecution = "completed" | "failed" | "cancelled" | "timed_out" | "skipped";
export type ResultStage = "import" | "decode" | "semantics" | "structure" | "print" | "validation" | "export";

export interface ResultDiagnostic {
  readonly code: string;
  readonly stage: ResultStage;
  readonly severity: "info" | "warning" | "error";
  readonly functionKey?: string;
  readonly originalPc?: string;
  readonly operation?: string;
  readonly message: string;
  readonly recoveryAction: string;
  readonly backendBuildId: string;
}

export interface ValidationRecord {
  readonly kind: "syntax" | "target_compile" | "runtime_cases";
  readonly status: "passed" | "failed" | "not_run";
  readonly checkedArtifactHash: string | null;
  readonly toolchainHash: string | null;
  readonly contextHash: string | null;
  readonly caseSetHash: string | null;
  readonly message: string;
}

export interface ExternalRequirement {
  readonly kind: "module" | "runtime" | "global" | "type";
  readonly name: string;
  readonly requiredByOperation: string | null;
  readonly reason: string;
}

export interface FunctionCoverage {
  readonly operations: number;
  readonly loweredOperations: number;
  readonly opaqueOperations: number;
  readonly representedOperations: number;
  readonly operationsWithOrigins: number;
}

export interface FunctionResultV1 {
  readonly schemaVersion: 1;
  readonly kind: "function-result";
  readonly canonicalization: "canonical-json-v1";
  readonly resultId: string;
  readonly functionKey: string;
  readonly analysisRunKey: string;
  readonly execution: ResultExecution;
  readonly decode: "complete" | "partial" | "failed" | "not_run";
  readonly semantics: "complete" | "partial" | "unavailable" | "not_run";
  readonly structure: "structured" | "mixed" | "cfg" | "unavailable";
  readonly sourceKind: "js" | "ts" | "arkts" | "analysis_only";
  readonly sourceEligibility: "representable" | "requires_context" | "unavailable";
  readonly validation: readonly ValidationRecord[];
  readonly artifacts: { readonly ast?: string; readonly source?: string; readonly lowLevel?: string;
    /** Content-addressed SIR or another analysis-only representation. */
    readonly analysis?: string;
    readonly origins?: string };
  readonly diagnostics: readonly ResultDiagnostic[];
  readonly externalRequirements: readonly ExternalRequirement[];
  readonly coverage: FunctionCoverage;
}

export interface OriginReference {
  readonly referenceId: string;
  readonly functionKey: string;
  readonly view: "javascript" | "arkir";
  readonly sourceId: string;
  readonly spanId: string;
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly originSetId: string;
  readonly precision: "instruction_exact" | "region" | "function" | "unknown";
  readonly originalFunctionEntityKey: string | null;
  readonly originalInstructionEntityKeys: readonly string[];
  readonly originalPcRanges: readonly { readonly startPc: string; readonly endPcExclusive: string }[];
}

export interface OriginReferenceIndexV1 {
  readonly schemaVersion: 1;
  readonly kind: "origin-reference-index";
  readonly canonicalization: "canonical-json-v1";
  readonly indexId: string;
  readonly artifactId: string;
  readonly references: readonly OriginReference[];
}

export interface CountMetric { readonly numerator: number; readonly denominator: number }

export interface ResultQuality {
  readonly discoveredFunctions: number;
  readonly bodyFunctions: number;
  readonly excludedNoBodyFunctions: number;
  readonly execution: Readonly<Record<ResultExecution, number>>;
  readonly decoded: CountMetric;
  readonly semanticComplete: CountMetric;
  readonly sourceRepresentable: CountMetric;
  readonly sourceEmitted: CountMetric;
  readonly operationsRepresented: CountMetric;
}

export interface MixedExportFile {
  readonly path: string;
  readonly kind: "javascript" | "analysis" | "function-results" | "origins";
  readonly contentId: string;
  readonly functionKeys: readonly string[];
}

export interface MixedExportPlanV1 {
  readonly schemaVersion: 1;
  readonly kind: "mixed-export-plan";
  readonly canonicalization: "canonical-json-v1";
  readonly exportId: string;
  readonly mode: "source" | "mixed" | "analysis_only";
  readonly files: readonly MixedExportFile[];
}

export interface FunctionResultBundleV1 {
  readonly schemaVersion: 1;
  readonly kind: "function-result-bundle";
  readonly canonicalization: "canonical-json-v1";
  readonly bundleId: string;
  readonly analysisRunKey: string;
  readonly artifactId: string;
  readonly results: readonly FunctionResultV1[];
  readonly origins: OriginReferenceIndexV1;
  readonly quality: ResultQuality;
  readonly exportPlan: MixedExportPlanV1;
}

/** Compact production mapping. Unlike the corpus index it does not repeat origin details per range. */
export interface ProductionOriginSetV1 {
  readonly originSetId: string;
  readonly functionEntityKey: string | null;
  readonly precision: "instruction_exact" | "region" | "function" | "unknown";
  readonly instructionEntityKeys: readonly string[];
  readonly pcRanges: readonly { readonly startPc: string; readonly endPcExclusive: string }[];
}

export interface ProductionGeneratedRangeV1 {
  readonly functionKey: string;
  readonly spanId: string;
  readonly kind: "function" | "operation";
  readonly sourceEntityId: string;
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly originSetIds: readonly string[];
}

export interface ProductionOriginIndexV1 {
  readonly schemaVersion: 1;
  readonly kind: "production-origin-index";
  readonly canonicalization: "canonical-json-v1";
  readonly indexId: string;
  readonly artifactId: string;
  readonly sourceId: string;
  readonly sourcePath: string;
  readonly originSets: readonly ProductionOriginSetV1[];
  readonly generatedRanges: readonly ProductionGeneratedRangeV1[];
}

export interface ProductionFunctionResultShardV1 {
  readonly schemaVersion: 1;
  readonly kind: "production-function-result-shard";
  readonly canonicalization: "canonical-json-v1";
  readonly shardId: string;
  readonly analysisRunKey: string;
  readonly artifactId: string;
  readonly classEntityId: string;
  readonly sourceId: string;
  readonly sourcePath: string;
  readonly origins: ProductionOriginIndexV1;
  readonly results: readonly FunctionResultV1[];
}
