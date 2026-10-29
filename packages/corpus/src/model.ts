export type EncodedInput = null | boolean | string | number | readonly EncodedInput[] |
  { readonly kind: "number"; readonly value: "-0" | "NaN" | "Infinity" | "-Infinity" } |
  { readonly kind: "bigint"; readonly value: string } |
  { readonly kind: "object"; readonly properties: Readonly<Record<string, EncodedInput>> };

export type CorpusStep = {
  readonly stepId: string; readonly kind: "construct"; readonly exportName: string;
  readonly args: readonly EncodedInput[]; readonly saveAs: string;
} | {
  readonly stepId: string; readonly kind: "call"; readonly exportName: string;
  readonly receiver?: string; readonly args: readonly EncodedInput[]; readonly saveAs?: string;
} | {
  readonly stepId: string; readonly kind: "observe"; readonly binding: string;
} | {
  readonly stepId: string; readonly kind: "same-identity"; readonly left: string; readonly right: string;
};

export interface CorpusCase {
  readonly caseId: string;
  readonly steps: readonly CorpusStep[];
}

export interface CorpusManifestV1 {
  readonly schemaVersion: 1;
  readonly fixtureId: string;
  readonly trust: "repository-controlled";
  readonly profileId: "openharmony-7.0-release-p0";
  readonly source: string;
  readonly pinnedAbc: string;
  readonly originalExports: string;
  readonly recoveredExports: string;
  readonly cases: readonly CorpusCase[];
}

export type TraceValue =
  { readonly kind: "undefined" | "null" } |
  { readonly kind: "boolean"; readonly value: boolean } |
  { readonly kind: "string" | "bigint"; readonly value: string } |
  { readonly kind: "number"; readonly value: string } |
  { readonly kind: "reference"; readonly id: string } |
  { readonly kind: "object"; readonly id: string; readonly tag: string;
    readonly properties: readonly { readonly key: string; readonly value: TraceValue }[] };

export interface TraceEvent {
  readonly stepId: string;
  readonly kind: "return" | "observe" | "same-identity" | "throw";
  readonly value: TraceValue;
}

export interface CaseTrace {
  readonly caseId: string;
  readonly events: readonly TraceEvent[];
}

export interface CorpusStage {
  readonly stage: "source_compile" | "decompile" | "target_compile" | "original_host_run" |
    "recovered_host_run" | "trace_compare" | "original_ark_run" | "recovered_ark_run" | "ark_trace_compare";
  readonly status: "passed" | "failed" | "not_run";
  readonly failureClass: "toolchain" | "decompiler" | "host" | "semantic_mismatch" | null;
  readonly message: string;
  readonly durationMs: number;
}

export interface CorpusReportV1 {
  readonly schemaVersion: 1;
  readonly kind: "corpus-verdict";
  readonly canonicalization: "canonical-json-v1";
  readonly reportId: string;
  readonly fixtureId: string;
  readonly profileId: string;
  readonly verdict: "passed" | "failed";
  readonly runtimeEvidence: "node-vm-and-ark-runtime";
  readonly hashes: {
    readonly manifest: string; readonly source: string; readonly pinnedAbc: string;
    readonly rebuiltAbc: string | null; readonly recoveredSource: string | null;
    readonly rebuiltRecoveredAbc: string | null; readonly compiler: string; readonly arkRuntime: string;
    readonly originalArkHarnessAbc: string | null; readonly recoveredArkHarnessAbc: string | null;
  };
  readonly emittedFunctions: readonly string[];
  readonly unsupportedFunctions: readonly { readonly name: string; readonly reasons: readonly string[] }[];
  readonly stages: readonly CorpusStage[];
  readonly originalTraces: readonly CaseTrace[];
  readonly recoveredTraces: readonly CaseTrace[];
  readonly mismatches: readonly { readonly caseId: string; readonly message: string }[];
  readonly originalArkTraces: readonly CaseTrace[];
  readonly recoveredArkTraces: readonly CaseTrace[];
  readonly arkMismatches: readonly { readonly caseId: string; readonly message: string }[];
  readonly functionResults: FunctionResultBundleV1 | null;
}
import type { FunctionResultBundleV1 } from "@arkreverse/result";
