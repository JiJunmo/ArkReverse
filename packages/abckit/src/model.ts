import type { ArtifactInfo } from "@arkreverse/ingest";

export interface AbcInstruction {
  readonly id: number;
  readonly opcode: number;
  readonly opcodeName: string;
  /** AbcKit dynamic IF condition code; null for every other instruction. */
  readonly conditionCode: number | null;
  /** AbckitTypeId from the locked metadata API. */
  readonly typeId: number;
  /** Raw function-relative bytecode PC from the pinned backend bridge. */
  readonly bytecodePc: string | null;
  readonly inputs: readonly number[];
  /** Backend-owned Phi input source metadata; empty for non-Phi instructions. */
  readonly phiInputs: readonly {
    readonly inputIndex: number;
    readonly predecessorIndex: number | null;
    readonly throwableInstructionId: number | null;
  }[];
  /** Instruction ids that consume this node, sorted for deterministic snapshots. */
  readonly users: readonly number[];
  /** Unsigned immediates use decimal strings so JSON never loses 64-bit precision. */
  readonly immediates: readonly string[];
  /** Bit widths reported by AbcKit for the corresponding immediate slots; 0 means non-numeric/backend-only. */
  readonly immediateBitWidths: readonly number[];
  readonly payload: {
    readonly stringValue: string | null;
    readonly functionBackendRawName: string | null;
    readonly literalArray: boolean;
    readonly className: string | null;
    /** Exact two's-complement or IEEE-754 bits in big-endian hexadecimal display order. */
    readonly constantBitsHex: string | null;
  };
}

export interface AbcBasicBlock {
  readonly id: number;
  readonly rpoIndex: number;
  readonly immediateDominatorId: number | null;
  readonly declaredInstructionCount: number;
  readonly predecessors: readonly number[];
  readonly successors: readonly number[];
  readonly flags: AbcBlockFlags;
  readonly instructions: readonly AbcInstruction[];
}

export interface AbcBlockFlags {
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

export interface AbcGraphEdge {
  readonly from: number;
  readonly to: number;
  readonly successorIndex: number;
  readonly kind: "true" | "false" | "unknown";
  readonly evidence: "abckit-true-branch" | "abckit-false-branch" | "abckit-successor";
}

export interface AbcGraphValidation {
  readonly status: "valid" | "invalid" | "not-run";
  readonly errors: readonly string[];
}

export interface AbcFunction {
  readonly name: string;
  /** Full pandasm identifier from the pinned backend bridge; never a display-name reconstruction. */
  readonly backendRawName: string;
  readonly role: "top-level" | "anonymous" | "namespace" | "method" | "nested";
  readonly scope: string;
  readonly graphStatus: "decoded" | "partial" | "failed";
  readonly status: number;
  readonly isa: "dynamic" | "static" | "unsupported" | "unknown";
  readonly declaredBlockCount: number;
  readonly entryBlockId: number | null;
  readonly endBlockId: number | null;
  readonly parameterIds: readonly number[];
  readonly basicBlocks: readonly AbcBasicBlock[];
  readonly edges: readonly AbcGraphEdge[];
  readonly validation: AbcGraphValidation;
}

export interface AbcClass {
  readonly name: string;
  readonly scope: string;
  readonly methods: readonly AbcFunction[];
}

export interface AbcModule {
  readonly name: string;
  readonly target: "unknown" | "arkts-v1" | "arkts-v2" | "ts" | "js" | "native";
  readonly targetId: number;
  readonly external: boolean;
  readonly classes: readonly AbcClass[];
  readonly functions: readonly AbcFunction[];
}

export interface AbcDiagnostic {
  readonly code: string;
  readonly context: string;
  readonly status: number;
  readonly message: string;
}

export interface AbcAnalysis {
  readonly schemaVersion: 1;
  readonly apiVersion: number;
  readonly filePath: string;
  readonly fileVersion: readonly number[];
  readonly modules: readonly AbcModule[];
  readonly diagnostics: readonly AbcDiagnostic[];
}

export interface AbcArtifactAnalysis {
  readonly artifact: ArtifactInfo;
  readonly analysis: AbcAnalysis;
}
