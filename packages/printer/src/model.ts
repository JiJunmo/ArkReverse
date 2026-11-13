export interface SourcePoint {
  /** Zero-based UTF-16 code-unit offset. */
  readonly offset: number;
  /** One-based line. */
  readonly line: number;
  /** Zero-based UTF-16 code-unit column. */
  readonly column: number;
}

export interface SourceSpan {
  readonly spanId: string;
  readonly kind: "function" | "block" | "operation" | "edge-copy";
  readonly sourceEntityId: string;
  readonly parentSpanId: string | null;
  readonly start: SourcePoint;
  readonly end: SourcePoint;
  readonly textHash: string;
  /** SIR OriginSets contributing to exactly this emitted construct. */
  readonly originSetIds: readonly string[];
}

export interface SourceDiagnostic {
  readonly severity: "warning" | "error";
  readonly code: "PARTIAL_FUNCTION" | "OPAQUE_OPERATION" | "DEGRADED_REGION" |
    "UNCLASSIFIED_TRANSFER" | "UNRESOLVED_PHI";
  readonly functionId: string;
  readonly sourceEntityId: string;
  readonly message: string;
}

export interface LowLevelSourceV1 {
  readonly schemaVersion: 1;
  readonly kind: "low-level-source";
  readonly canonicalization: "canonical-json-v1";
  readonly sourceId: string;
  readonly language: "arkir";
  readonly languageVersion: 1;
  readonly encoding: "utf-8";
  readonly offsetUnit: "utf-16-code-unit";
  readonly artifactId: string;
  readonly sirId: string;
  readonly astId: string;
  readonly status: "reviewable" | "analysis_only";
  readonly text: string;
  readonly spans: readonly SourceSpan[];
  readonly diagnostics: readonly SourceDiagnostic[];
  readonly coverage: {
    readonly functions: number;
    readonly operations: number;
    readonly spannedOperations: number;
    readonly exactOriginOperationSpans: number;
    readonly opaqueOperations: number;
    readonly degradedRegions: number;
  };
}

export interface JavaScriptFunctionResult {
  readonly functionId: string;
  readonly displayName: string;
  readonly emittedName: string | null;
  readonly status: "emitted" | "unsupported";
  readonly reasons: readonly string[];
  readonly functionSpan: SourceSpan | null;
  readonly operationSpans: readonly SourceSpan[];
  readonly representedOperationIds: readonly string[];
}

export interface JavaScriptSourceV1 {
  readonly schemaVersion: 1;
  readonly kind: "javascript-source";
  readonly canonicalization: "canonical-json-v1";
  readonly sourceId: string;
  readonly language: "javascript";
  readonly languageVersion: "es2022";
  readonly encoding: "utf-8";
  readonly offsetUnit: "utf-16-code-unit";
  readonly artifactId: string;
  readonly sirId: string;
  readonly astId: string;
  readonly fallbackSourceId: string;
  /** Complete means every function was emitted; partial means unsupported functions remain in fallback source. */
  readonly status: "complete" | "partial" | "none";
  readonly syntax: { readonly status: "valid" | "invalid"; readonly diagnostics: readonly string[] };
  readonly text: string;
  readonly functions: readonly JavaScriptFunctionResult[];
  readonly coverage: {
    readonly functions: number;
    readonly emittedFunctions: number;
    readonly unsupportedFunctions: number;
    readonly operations: number;
    readonly representedOperations: number;
  };
}

export interface JavaScriptApplicationFunctionResult {
  readonly functionId: string;
  readonly rawFunctionEntityKey: string | null;
  readonly displayName: string;
  readonly emittedName: string | null;
  readonly status: "emitted" | "unsupported";
  readonly reasons: readonly string[];
  readonly controlFlow?: {
    readonly strategy: "region-reduction" | "sir-regions" | "normal-regions" | "protected-regions" | "acyclic" | "natural-loop" | "dispatcher";
    readonly localDispatchers: number;
    readonly reductionCounts?: Readonly<Record<string, number>>;
    readonly rejected: readonly string[];
    readonly unstructuredTransferCount?: number;
    readonly unstructuredTransfers?: readonly string[];
  };
  /** Span in the application printer text before a containing project adds its file header. */
  readonly functionSpan: SourceSpan | null;
  /** Exact emitted constructs which represent one or more SIR operations. */
  readonly operationSpans: readonly SourceSpan[];
  readonly representedOperationIds: readonly string[];
}

/** Application-wide JavaScript is required for closures because function bodies and captured environments cross shards. */
export interface JavaScriptApplicationSourceV1 {
  readonly schemaVersion: 1;
  readonly kind: "javascript-application-source";
  readonly canonicalization: "canonical-json-v1";
  readonly sourceId: string;
  readonly language: "javascript";
  readonly languageVersion: "es2022";
  readonly artifactId: string;
  readonly recoveryContextId: string;
  readonly sourceSirIds: readonly string[];
  readonly status: "complete" | "partial" | "none";
  readonly syntax: { readonly status: "valid" | "invalid"; readonly diagnostics: readonly string[] };
  readonly text: string;
  readonly functions: readonly JavaScriptApplicationFunctionResult[];
  readonly coverage: { readonly functions: number; readonly emittedFunctions: number;
    readonly unsupportedFunctions: number; readonly operations: number; readonly representedOperations: number };
}
