/** Self-owned, SDK-independent low-level IR contracts. */

export type SirPrecision = "instruction_exact" | "region" | "function" | "unknown";

export interface SirPcRange {
  readonly startPc: string;
  readonly endPcExclusive: string;
}

export interface SirOriginSet {
  readonly originSetId: string;
  readonly artifactId: string;
  readonly functionEntityKey: string | null;
  readonly instructionEntityKeys: readonly string[];
  readonly pcRanges: readonly SirPcRange[];
  readonly precision: SirPrecision;
  readonly pass: "import-graph-v1" | "import-raw-cfg-v1";
  readonly parentOriginSetIds: readonly string[];
  readonly transform: "lowered" | "expanded" | "synthetic" | "unknown";
  readonly reason: string;
}

export type SirPayload =
  | { readonly kind: "string"; readonly rawEntityKey: string | null; readonly displayText: string;
      readonly evidence: "abckit-getter+raw-origin" | "abckit-getter" | "raw-operand" }
  | { readonly kind: "function"; readonly rawEntityKey: string | null; readonly backendRawName: string;
      readonly evidence: "abckit-getter+raw-origin" | "abckit-getter" | "raw-operand" }
  | { readonly kind: "literal-array"; readonly rawEntityKey: string | null;
      readonly evidence: "abckit-getter+raw-origin" | "abckit-getter" | "raw-operand" }
  | { readonly kind: "class"; readonly rawEntityKey: string | null; readonly displayName: string | null;
      readonly evidence: "abckit-getter+raw-origin" | "abckit-getter" | "raw-origin" | "raw-operand" }
  | { readonly kind: "constant-bits"; readonly typeId: number; readonly bitsHex: string;
      readonly evidence: "abckit-getter" };

export interface ImportedImmediate {
  readonly index: number;
  readonly value: string;
  readonly bitWidth: number;
}

export interface ImportedPhiInput {
  readonly inputIndex: number;
  readonly inputNodeId: string;
  readonly kind: "predecessor-edge" | "throwable";
  readonly predecessorBlockId: string | null;
  readonly edgeId: string | null;
  readonly throwableNodeId: string | null;
  readonly status: "bound" | "partial";
  readonly evidence: "pinned-backend-phi-slot" | "pinned-backend-throwable" |
    "raw-cfg-edge" | "raw-exception-edge";
  readonly reason: string;
}

export interface ImportedNode {
  readonly nodeId: string;
  readonly backendId: number;
  readonly opcode: { readonly isa: "dynamic" | "static" | "unsupported" | "unknown";
    readonly value: number; readonly name: string };
  readonly conditionCode: number | null;
  readonly typeId: number;
  readonly inputNodeIds: readonly string[];
  readonly userNodeIds: readonly string[];
  readonly immediates: readonly ImportedImmediate[];
  readonly payload: { readonly status: "complete" | "partial" | "none";
    readonly values: readonly SirPayload[]; readonly unavailableReason: string | null };
  readonly phiInputs: readonly ImportedPhiInput[];
  readonly originSetId: string;
}

export interface SirBlockFlags {
  readonly start: boolean;
  readonly end: boolean;
  readonly loopHead: boolean;
  readonly loopPreheader: boolean;
  readonly tryBegin: boolean;
  readonly tryBody: boolean;
  readonly tryEnd: boolean;
  readonly catchBegin: boolean;
  readonly catchBody: boolean;
}

export interface ImportedBlock {
  readonly blockId: string;
  readonly backendId: number;
  readonly rpoIndex: number;
  readonly immediateDominatorBlockId: string | null;
  readonly flags: SirBlockFlags;
  readonly predecessorEdgeIds: readonly string[];
  readonly successorEdgeIds: readonly string[];
  readonly nodeIds: readonly string[];
}

export interface ImportedEdge {
  readonly edgeId: string;
  readonly fromBlockId: string;
  readonly toBlockId: string;
  readonly successorIndex: number;
  readonly kind: "true" | "false" | "fallthrough" | "switch-case" | "exception" | "resume" | "unknown";
  readonly evidence: "abckit-true-branch" | "abckit-false-branch" | "abckit-successor" | "sir-explicit" |
    "raw-cfg-fallthrough" | "raw-cfg-branch" | "raw-exception-table";
}

/** Original bytecode protection boundaries; block membership includes non-throwing instructions. */
export interface ImportedExceptionRegion {
  readonly startPc: string;
  readonly endPcExclusive: string;
  readonly entryBlockId: string | null;
  readonly protectedBlockIds: readonly string[];
  readonly handlerBlockId: string | null;
  readonly catchAll: boolean;
}

export interface ImportedFunction {
  readonly functionId: string;
  readonly rawFunctionEntityKey: string | null;
  readonly moduleName: string;
  readonly name: string;
  readonly role: "top-level" | "anonymous" | "namespace" | "method" | "nested";
  readonly target: "dynamic" | "static" | "unsupported" | "unknown";
  readonly importStatus: "complete" | "partial";
  readonly entryBlockId: string | null;
  readonly endBlockId: string | null;
  readonly parameterNodeIds: readonly string[];
  readonly exceptionRegions?: readonly ImportedExceptionRegion[];
  readonly blocks: readonly ImportedBlock[];
  readonly edges: readonly ImportedEdge[];
  readonly nodes: readonly ImportedNode[];
}

export interface ImportedGraphV1 {
  readonly schemaVersion: 1;
  readonly kind: "imported-graph";
  readonly canonicalization: "canonical-json-v1";
  readonly importedGraphId: string;
  readonly artifactId: string;
  readonly sourceKind: "abckit-graph" | "raw-bytecode-cfg";
  readonly sourceGraphSnapshotId: string | null;
  readonly sourceBytecodeCfgSnapshotId: string | null;
  readonly sourceRawSnapshotId: string;
  readonly profileId: string;
  readonly status: "complete" | "partial";
  readonly functions: readonly ImportedFunction[];
  readonly originSets: readonly SirOriginSet[];
}

export interface SirPhiOperand {
  readonly operandIndex: number;
  readonly valueId: string;
  readonly kind: "predecessor-edge" | "throwable";
  readonly edgeId: string | null;
  readonly throwableOperationId: string | null;
  readonly status: "bound" | "partial";
}

export type AbstractLocation = "heap" | "environment" | "module" | "global" | "unknown";

export interface EffectSummary {
  readonly reads: readonly AbstractLocation[];
  readonly writes: readonly AbstractLocation[];
  readonly mayInvokeUserCode: boolean;
  readonly mayThrow: boolean;
  readonly maySuspend: boolean;
  readonly allocatesIdentity: boolean;
  readonly orderBarrier: boolean;
}

export interface SirLoweringRecord {
  readonly ruleId: string;
  readonly catalogOpcodeName: string;
  readonly catalogSemanticsStatus: "official" | "runtime-required" | "unavailable";
  readonly reason: string;
}

export interface SirOperation {
  readonly operationId: string;
  readonly sourceNodeId: string;
  readonly blockId: string;
  readonly order: number;
  readonly kind: string;
  readonly opcode: ImportedNode["opcode"];
  readonly conditionCode: number | null;
  readonly operandValueIds: readonly string[];
  readonly operandRoles: readonly string[];
  readonly resultValueIds: readonly string[];
  readonly immediates: readonly ImportedImmediate[];
  readonly payload: ImportedNode["payload"];
  readonly phiOperands: readonly SirPhiOperand[];
  readonly semanticStatus: "unlowered" | "lowered" | "opaque";
  readonly effects: EffectSummary;
  readonly lowering: SirLoweringRecord;
  readonly originSetIds: readonly string[];
}

export interface SirValue {
  readonly valueId: string;
  readonly sourceNodeId: string;
  readonly typeId: number;
  readonly definingOperationId: string;
  readonly userOperationIds: readonly string[];
}

export interface SirBlock {
  readonly blockId: string;
  readonly rpoIndex: number;
  readonly immediateDominatorBlockId: string | null;
  readonly flags: SirBlockFlags;
  readonly predecessorEdgeIds: readonly string[];
  readonly successorEdgeIds: readonly string[];
  readonly operationIds: readonly string[];
}

export interface SirFunction {
  readonly functionId: string;
  readonly graphRevision: number;
  readonly rawFunctionEntityKey: string | null;
  readonly moduleName: string;
  readonly name: string;
  readonly role: ImportedFunction["role"];
  readonly target: ImportedFunction["target"];
  readonly importStatus: "complete" | "partial";
  readonly semantics: "unlowered" | "complete" | "partial";
  readonly entryBlockId: string | null;
  readonly endBlockId: string | null;
  readonly parameterValueIds: readonly string[];
  readonly exceptionRegions?: readonly ImportedExceptionRegion[];
  readonly blocks: readonly SirBlock[];
  readonly edges: readonly ImportedEdge[];
  readonly operations: readonly SirOperation[];
  readonly values: readonly SirValue[];
}

export interface SirCoverage {
  readonly functions: number;
  readonly completeFunctions: number;
  readonly partialFunctions: number;
  readonly blocks: number;
  readonly edges: number;
  readonly operations: number;
  readonly values: number;
  readonly exactOrigins: number;
  readonly boundPhiOperands: number;
  readonly totalPhiOperands: number;
  readonly loweredOperations: number;
  readonly opaqueOperations: number;
  readonly unloweredOperations: number;
}

export interface SirProgramV1 {
  readonly schemaVersion: 1;
  readonly kind: "sir-program";
  readonly canonicalization: "canonical-json-v1";
  readonly sirId: string;
  readonly artifactId: string;
  readonly sourceKind: ImportedGraphV1["sourceKind"];
  readonly sourceGraphSnapshotId: string | null;
  readonly sourceBytecodeCfgSnapshotId: string | null;
  readonly sourceRawSnapshotId: string;
  readonly importedGraphId: string;
  readonly profileId: string;
  readonly status: "complete" | "partial";
  readonly semantics: "unlowered" | "complete" | "partial";
  readonly functions: readonly SirFunction[];
  readonly originSets: readonly SirOriginSet[];
  readonly coverage: SirCoverage;
}
