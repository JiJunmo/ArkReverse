import type { RawAbcClass, RawAbcCode, RawAbcDiagnostic, RawAbcEntity, RawAbcField,
  RawAbcInstruction, RawAbcLiteralArray, RawAbcMethod, RawAbcModule, RawAbcOperand,
  RawAbcString } from "./raw-model.js";
import type { BytecodeControlFlow } from "./semantics.js";

export type RawSnapshotClass = Omit<RawAbcClass, "fields" | "methods"> & {
  readonly fieldEntityKeys: readonly string[];
  readonly methodEntityKeys: readonly string[];
};

export type RawSnapshotField = RawAbcField & { readonly parentEntityKey: string };
export type RawSnapshotOperand = Omit<RawAbcOperand, "semantic">;
export type RawSnapshotInstruction = Omit<RawAbcInstruction, "operands" | "semantics"> & {
  readonly instructionKey: string;
  readonly operands: readonly RawSnapshotOperand[];
  readonly mnemonic: string;
  readonly controlFlow: BytecodeControlFlow;
  readonly mayThrow: boolean;
  readonly semanticsStatus: "official" | "runtime-required";
  readonly status: "decoded";
};
export type RawSnapshotCode = Omit<RawAbcCode, "decode"> & {
  readonly decode: Omit<RawAbcCode["decode"], "instructions"> & {
    readonly instructions: readonly RawSnapshotInstruction[];
  };
};
export type RawSnapshotFunction = Omit<RawAbcMethod, "code"> & {
  readonly parentEntityKey: string;
  readonly code: RawSnapshotCode | null;
};

export interface RawSnapshotProducer {
  readonly profileId: string;
  readonly parserBuildId: string;
  readonly manifestHash: string;
  readonly isaHash: string;
}

export interface RawSnapshotStatus {
  readonly execution: "completed" | "failed" | "cancelled" | "timed-out";
  readonly result: "complete" | "partial" | "failed";
}

export interface RawSnapshotDiagnostic extends RawAbcDiagnostic {
  readonly severity: "info" | "warning" | "error";
  readonly stage: "open" | "enumerate" | "decode" | "bind" | "validate";
  readonly entityKey: string | null;
  readonly pc: string | null;
}

export interface RawCoverage {
  readonly scope: "declared-containers-and-reachable-entity-closure";
  readonly declaredEntities: number;
  readonly enumeratedEntities: number;
  readonly declaredClasses: number;
  readonly enumeratedClasses: number;
  readonly declaredFields: number;
  readonly enumeratedFields: number;
  readonly declaredFunctions: number;
  readonly enumeratedFunctions: number;
  readonly referencedStrings: number;
  readonly decodedStrings: number;
  readonly referencedLiteralArrays: number;
  readonly decodedLiteralArrays: number;
  readonly functionsWithBody: number;
  readonly functionsDecodedComplete: number;
  readonly functionsDecodedPartial: number;
  readonly functionsDecodedFailed: number;
  readonly decodedCodeBytes: string;
  readonly totalCodeBytes: string;
  readonly enumerationComplete: boolean;
}

export interface RawSnapshotV1 {
  readonly schemaVersion: 1;
  readonly kind: "raw-snapshot";
  readonly canonicalization: "canonical-json-v1";
  readonly snapshotId: string;
  readonly artifact: {
    readonly artifactId: string;
    readonly size: string;
    readonly abcVersion: readonly number[];
  };
  readonly producer: RawSnapshotProducer;
  readonly status: RawSnapshotStatus;
  readonly header: {
    readonly magicBase64: string;
    readonly checksum: string;
    readonly version: readonly number[];
    readonly declaredFileSize: string;
    readonly foreign: { readonly offset: string; readonly size: string };
    readonly classIndex: { readonly count: number; readonly offset: string };
    readonly lineNumberProgramIndex: { readonly count: number; readonly offset: string };
    readonly literalArrayIndex: { readonly count: number; readonly offset: string };
    readonly indexSection: { readonly count: number; readonly offset: string };
  };
  readonly entities: readonly RawAbcEntity[];
  readonly modules: readonly RawAbcModule[];
  readonly classes: readonly RawSnapshotClass[];
  readonly fields: readonly RawSnapshotField[];
  readonly functions: readonly RawSnapshotFunction[];
  readonly strings: readonly RawAbcString[];
  readonly literalArrays: readonly RawAbcLiteralArray[];
  readonly diagnostics: readonly RawSnapshotDiagnostic[];
  readonly coverage: RawCoverage;
}
