export type BytecodeCfgStatus = "complete" | "partial" | "absent" | "failed";

export interface BytecodeCfgDiagnostic {
  readonly code: "INVALID_INSTRUCTION_STREAM" | "INVALID_BRANCH_TARGET" | "INVALID_TRY_RANGE" |
    "INVALID_HANDLER_RANGE" | "UNDECODED_CODE_TAIL" | "FUNCTION_BUILD_FAILED";
  readonly message: string;
  readonly pc: string | null;
}

export interface BytecodeCfgBlock {
  readonly blockKey: string;
  readonly startPc: string;
  readonly endPcExclusive: string;
  readonly instructionKeys: readonly string[];
  readonly reachable: boolean;
}

export interface BytecodeCfgEdge {
  readonly edgeKey: string;
  readonly fromBlockKey: string;
  readonly toBlockKey: string;
  readonly kind: "fallthrough" | "branch" | "exception";
  readonly sourceInstructionKey: string;
  readonly tryIndex: number | null;
  readonly catchIndex: number | null;
  readonly catchTypeEntityId: string | null;
}

export interface BytecodeCfgCoverage {
  readonly decodedInstructions: number;
  readonly assignedInstructions: number;
  readonly decodedCodeBytes: string;
  readonly totalCodeBytes: string;
  readonly blocks: number;
  readonly reachableBlocks: number;
  readonly unreachableBlocks: number;
  readonly normalEdges: number;
  readonly exceptionEdges: number;
}

/** A lossless control-flow view derived only from Raw instructions and exception tables. */
export interface BytecodeCfgFunctionV1 {
  readonly schemaVersion: 1;
  readonly kind: "bytecode-cfg-function";
  readonly functionEntityKey: string;
  readonly functionEntityId: string;
  readonly status: BytecodeCfgStatus;
  readonly entryBlockKey: string | null;
  readonly blocks: readonly BytecodeCfgBlock[];
  readonly edges: readonly BytecodeCfgEdge[];
  readonly unreachableBlockKeys: readonly string[];
  readonly diagnostics: readonly BytecodeCfgDiagnostic[];
  readonly coverage: BytecodeCfgCoverage;
}
