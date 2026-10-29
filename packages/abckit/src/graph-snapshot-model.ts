import type { AbcBlockFlags, AbcGraphValidation } from "./model.js";

export interface GraphSnapshotProducer {
  readonly profileId: string;
  readonly graphWorkerBuildId: string;
  readonly manifestHash: string;
  readonly abckitApiVersion: number;
}

export interface GraphFunctionBinding {
  readonly status: "bound" | "ambiguous" | "unbound";
  readonly evidence: "pinned-backend-side-table" | "none";
  readonly rawFunctionEntityKey: string | null;
  readonly rawMethodEntityId: string | null;
  readonly candidateEntityKeys: readonly string[];
  readonly reason: string;
}

export interface GraphNodeOrigin {
  readonly precision: "instruction-exact" | "region" | "function";
  readonly rawFunctionEntityKey: string | null;
  readonly rawPc: string | null;
  readonly rawInstructionKeys: readonly string[];
  readonly rawPcRanges: readonly { readonly startPc: string; readonly endPcExclusive: string }[];
  readonly transform: "lowered" | "expanded" | "synthetic" | "unknown";
  readonly evidence: "pinned-backend-pc" | "function-binding" | "none";
  readonly reason: string;
}

export interface GraphSnapshotInstruction {
  readonly nodeKey: string;
  readonly id: number;
  readonly opcode: number;
  readonly opcodeName: string;
  /** Official AbcKit dynamic IF condition code; null for other instructions. */
  readonly conditionCode: number | null;
  readonly typeId: number;
  readonly inputs: readonly number[];
  readonly phiInputs: readonly GraphPhiInputBinding[];
  readonly users: readonly number[];
  readonly immediates: readonly string[];
  readonly immediateBitWidths: readonly number[];
  readonly payload: {
    readonly status: "complete" | "partial" | "none";
    readonly values: readonly GraphNodePayload[];
    readonly unavailableReason: string | null;
  };
  readonly origin: GraphNodeOrigin;
}

export interface GraphPhiInputBinding {
  readonly inputIndex: number;
  readonly inputNodeKey: string;
  readonly kind: "predecessor-edge" | "throwable";
  readonly predecessorBlockKey: string | null;
  readonly edgeKey: string | null;
  readonly throwableNodeKey: string | null;
  readonly status: "bound" | "partial";
  readonly evidence: "pinned-backend-phi-slot" | "pinned-backend-throwable";
  readonly reason: string;
}

export type GraphNodePayload =
  | { readonly kind: "string"; readonly rawEntityKey: string | null; readonly displayText: string;
      readonly evidence: "abckit-getter+raw-origin" | "abckit-getter" }
  | { readonly kind: "function"; readonly rawEntityKey: string | null; readonly backendRawName: string;
      readonly evidence: "abckit-getter+raw-origin" | "abckit-getter" }
  | { readonly kind: "literal-array"; readonly rawEntityKey: string | null;
      readonly evidence: "abckit-getter+raw-origin" | "abckit-getter" }
  | { readonly kind: "class"; readonly rawEntityKey: string | null; readonly displayName: string | null;
      readonly evidence: "abckit-getter+raw-origin" | "abckit-getter" | "raw-origin" }
  | { readonly kind: "constant-bits"; readonly typeId: number; readonly bitsHex: string;
      readonly evidence: "abckit-getter" };

export interface GraphSnapshotBlock {
  readonly blockKey: string;
  readonly id: number;
  readonly rpoIndex: number;
  readonly immediateDominatorId: number | null;
  readonly declaredInstructionCount: number;
  readonly predecessors: readonly number[];
  readonly successors: readonly number[];
  readonly flags: AbcBlockFlags;
  readonly instructions: readonly GraphSnapshotInstruction[];
}

export interface GraphSnapshotEdge {
  readonly edgeKey: string;
  readonly fromBlockKey: string;
  readonly toBlockKey: string;
  readonly from: number;
  readonly to: number;
  readonly successorIndex: number;
  readonly kind: "true" | "false" | "unknown";
  readonly evidence: "abckit-true-branch" | "abckit-false-branch" | "abckit-successor";
}

export interface GraphSnapshotFunction {
  readonly functionGraphKey: string;
  readonly moduleName: string;
  readonly name: string;
  readonly backendRawName: string;
  readonly role: "top-level" | "anonymous" | "namespace" | "method" | "nested";
  readonly scope: string;
  readonly binding: GraphFunctionBinding;
  readonly graphStatus: "decoded" | "partial" | "failed";
  readonly status: number;
  readonly isa: "dynamic" | "static" | "unsupported" | "unknown";
  readonly declaredBlockCount: number;
  readonly entryBlockId: number | null;
  readonly endBlockId: number | null;
  readonly parameterIds: readonly number[];
  readonly basicBlocks: readonly GraphSnapshotBlock[];
  readonly edges: readonly GraphSnapshotEdge[];
  readonly validation: AbcGraphValidation;
  readonly phiInputEdgeBinding: {
    readonly status: "complete" | "partial" | "not-applicable";
    readonly phiNodes: number;
    readonly totalInputs: number;
    readonly boundInputs: number;
    readonly reason: string;
  };
}

export interface GraphSnapshotDiagnostic {
  readonly severity: "warning" | "error";
  readonly stage: "graph" | "bind" | "validate";
  readonly code: string;
  readonly functionGraphKey: string | null;
  readonly message: string;
}

export interface GraphCoverage {
  readonly declaredFunctions: number;
  readonly enumeratedFunctions: number;
  readonly decodedFunctions: number;
  readonly partialFunctions: number;
  readonly failedFunctions: number;
  readonly boundFunctions: number;
  readonly ambiguousFunctions: number;
  readonly unboundFunctions: number;
  readonly blocks: number;
  readonly edges: number;
  readonly nodes: number;
  readonly typedNodes: number;
  readonly nodesWithUsers: number;
  readonly nodesWithInstructionOrigin: number;
  readonly nodesWithPayload: number;
  readonly nodesWithBoundEntityPayload: number;
  readonly constantNodesWithBits: number;
  readonly phiNodes: number;
  readonly phiInputs: number;
  readonly boundPhiInputs: number;
  readonly complete: boolean;
}

export interface GraphSnapshotV1 {
  readonly schemaVersion: 1;
  readonly kind: "graph-snapshot";
  readonly canonicalization: "canonical-json-v1";
  readonly snapshotId: string;
  readonly artifact: {
    readonly artifactId: string;
    readonly size: string;
    readonly abcVersion: readonly number[];
  };
  readonly rawSnapshotId: string;
  readonly producer: GraphSnapshotProducer;
  readonly status: {
    readonly execution: "completed";
    readonly result: "complete" | "partial" | "failed";
  };
  readonly functions: readonly GraphSnapshotFunction[];
  readonly diagnostics: readonly GraphSnapshotDiagnostic[];
  readonly coverage: GraphCoverage;
}
