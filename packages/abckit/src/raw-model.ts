import type { BytecodeControlFlow, BytecodeReferenceKind } from "./semantics.js";

export type DecimalU64 = string;

export interface RawAbcDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly fileOffset?: DecimalU64;
}

export interface RawAbcOperand {
  readonly kind: "vreg" | "immediate" | "id";
  readonly index: number;
  readonly bitWidth: number;
  readonly encodedBitsHex: string;
  readonly value: DecimalU64;
  readonly signedValue?: string;
  readonly reference?: {
    readonly kind: BytecodeReferenceKind | "unknown";
    readonly entityId: DecimalU64 | null;
    readonly entityKey?: string | null;
  };
  readonly semantic?: {
    readonly name: string;
    readonly kind: "register" | "immediate" | "relative-pc" | "entity-id" | "unknown";
    readonly reads: boolean;
    readonly writes: boolean;
    readonly valueType: string;
    readonly referenceKind?: BytecodeReferenceKind;
  };
}

export interface RawAbcInstruction {
  readonly pc: DecimalU64;
  readonly fileOffset: DecimalU64;
  readonly size: number;
  readonly bytesBase64: string;
  readonly opcode: { readonly value: number; readonly name: string };
  readonly format: string;
  readonly operands: readonly RawAbcOperand[];
  readonly canThrow: boolean;
  readonly terminator: boolean;
  readonly semantics?: {
    readonly profileId: string;
    readonly isaVersion: string;
    readonly mnemonic: string;
    readonly accumulator: { readonly signature: string; readonly reads: boolean; readonly writes: boolean };
    readonly properties: readonly string[];
    readonly exceptions: readonly string[];
    readonly mayThrow: boolean;
    readonly controlFlow: BytecodeControlFlow;
    readonly semanticsStatus: "official" | "runtime-required";
  };
  readonly targets?: readonly DecimalU64[];
  readonly sourceLocation?: {
    readonly positionPc: DecimalU64;
    readonly line: number;
    readonly column: number | null;
    readonly sourceFileEntityId: DecimalU64 | null;
    readonly sourceFileEntityKey?: string | null;
    readonly evidence: "debug-position";
  };
}

export interface RawAbcCode {
  readonly entityId: DecimalU64;
  readonly fileOffset: DecimalU64;
  readonly instructionFileOffset: DecimalU64;
  readonly byteLength: DecimalU64;
  readonly bytesBase64: string;
  readonly numVregs: number;
  readonly numArgs: number;
  readonly declaredTryCount: number;
  readonly decode: {
    readonly status: "complete" | "partial";
    readonly decodedByteLength: DecimalU64;
    readonly instructions: readonly RawAbcInstruction[];
  };
}

export interface RawAbcCatch {
  readonly typeIndex: DecimalU64;
  readonly catchTypeEntityId: DecimalU64 | null;
  /** null means that the ABC catch item omitted its optional handler size. */
  readonly handler: { readonly startPc: DecimalU64; readonly endPc: DecimalU64 | null };
}

export interface RawAbcTry {
  readonly protected: { readonly startPc: DecimalU64; readonly endPc: DecimalU64 };
  readonly catches: readonly RawAbcCatch[];
}

export interface RawAbcMethod {
  readonly entityId: DecimalU64;
  readonly fileOffset: DecimalU64;
  readonly name: string;
  readonly nameEntityId: DecimalU64;
  readonly classEntityId: DecimalU64;
  readonly protoEntityId: DecimalU64;
  readonly accessFlags: DecimalU64;
  readonly external: boolean;
  readonly code: RawAbcCode | null;
  readonly exceptions: readonly RawAbcTry[];
  readonly debug: RawAbcDebugInfo;
  readonly entityKey?: string;
}

export interface RawAbcDebugString {
  readonly entityId: DecimalU64;
  readonly displayText: string;
  readonly entityKey?: string;
}

export interface RawAbcDebugStringReference {
  readonly entityId: DecimalU64;
  readonly entityKey?: string;
}

export interface RawAbcDebugPosition {
  readonly pc: DecimalU64;
  readonly line: number;
  readonly column: number | null;
  readonly sourceFileEntityId: DecimalU64 | null;
  readonly sourceFileEntityKey?: string | null;
}

export interface RawAbcLocalVariable {
  readonly register: number;
  readonly startPc: DecimalU64;
  readonly endPcExclusive: DecimalU64;
  readonly name: RawAbcDebugString;
  readonly type: RawAbcDebugString;
  readonly typeSignature: RawAbcDebugString | null;
}

export interface RawAbcDebugInfo {
  readonly status: "present" | "absent" | "partial" | "failed";
  readonly entityId: DecimalU64 | null;
  readonly lineStart: number | null;
  readonly sourceFile: RawAbcDebugString | null;
  /** Entity reference only; the shared string directory owns the source bytes and decoded text. */
  readonly sourceCode: RawAbcDebugStringReference | null;
  readonly positions: readonly RawAbcDebugPosition[];
  readonly localVariables: readonly RawAbcLocalVariable[];
}

export interface RawAbcClass {
  readonly entityId: DecimalU64;
  readonly fileOffset: DecimalU64;
  readonly name: string;
  readonly external: boolean;
  readonly accessFlags: DecimalU64;
  readonly module: boolean;
  readonly declaredFieldCount: number;
  readonly fields: readonly RawAbcField[];
  readonly declaredMethodCount: number;
  readonly methods: readonly RawAbcMethod[];
  readonly entityKey?: string;
}

export interface RawAbcField {
  readonly entityId: DecimalU64;
  readonly fileOffset: DecimalU64;
  readonly name: string;
  readonly nameEntityId: DecimalU64;
  readonly classEntityId: DecimalU64;
  readonly type: {
    readonly encoding: DecimalU64;
    readonly name: string;
    readonly entityId: DecimalU64 | null;
    readonly descriptor: string | null;
    readonly entityKey?: string | null;
  };
  readonly accessFlags: DecimalU64;
  readonly external: boolean;
  readonly value: null | {
    readonly bitWidth: number;
    readonly valueBitsHex: string;
    readonly unsignedValue: DecimalU64;
    readonly signedValue?: string;
    readonly numberText?: string;
    readonly reference?: {
      readonly kind: "literal-array" | "module-record" | "string" | "class";
      readonly entityId: DecimalU64 | null;
      readonly entityKey?: string | null;
    };
  };
  readonly entityKey?: string;
}

export interface RawAbcModule {
  readonly entityKey: string;
  readonly recordEntityId: DecimalU64;
  readonly recordName: string;
  readonly displayName: string;
  readonly fieldEntityKeys: readonly string[];
  readonly functionEntityKeys: readonly string[];
}

export interface RawAbcString {
  readonly entityId: DecimalU64;
  readonly utf16Length: number;
  readonly ascii: boolean;
  readonly mutf8BytesBase64: string;
  readonly displayText: string;
  readonly decodeStatus: "exact" | "lossy" | "failed";
  readonly entityKey?: string;
}

export interface RawAbcLiteralArray {
  readonly entityId: DecimalU64;
  readonly declaredComponentCount: number | null;
  readonly values: readonly RawAbcLiteralValue[];
  readonly status: "decoded" | "partial" | "opaque";
  readonly entityKey?: string;
}

export interface RawAbcLiteralValue {
  readonly index: number;
  readonly tag: { readonly value: number; readonly name: string };
  readonly bitWidth: number;
  readonly encodedBitsHex: string;
  readonly unsignedValue: DecimalU64;
  readonly signedValue?: string;
  readonly numberText?: string;
  readonly reference?: {
    readonly kind: "method" | "string" | "literal-array";
    readonly entityId: DecimalU64 | null;
    readonly entityKey?: string | null;
  };
}

export type RawAbcEntityKind = "module" | "module-record" | "class" | "function" | "field" | "string" | "literal-array";

export interface RawAbcEntity {
  readonly entityKey: string;
  readonly kind: RawAbcEntityKind;
  readonly rawEntityId: DecimalU64;
  readonly fileOffset: DecimalU64;
  readonly parentEntityKey: string | null;
  readonly displayName: string | null;
  readonly hasBody: boolean;
  readonly status: "decoded" | "partial" | "opaque";
}

export interface RawAbcAnalysis {
  readonly schemaVersion: 1;
  readonly kind: "raw-analysis";
  readonly filePath: string;
  readonly fileSize: DecimalU64;
  readonly artifact?: {
    readonly artifactId: string;
    readonly formatNamespace: string;
  };
  readonly header: {
    readonly magicBase64: string;
    readonly checksum: DecimalU64;
    readonly version: readonly number[];
    readonly declaredFileSize: DecimalU64;
    readonly foreign: { readonly offset: DecimalU64; readonly size: DecimalU64 };
    readonly classIndex: { readonly count: number; readonly offset: DecimalU64 };
    readonly lineNumberProgramIndex: { readonly count: number; readonly offset: DecimalU64 };
    readonly literalArrayIndex: { readonly count: number; readonly offset: DecimalU64 };
    readonly indexSection: { readonly count: number; readonly offset: DecimalU64 };
  };
  readonly classes: readonly RawAbcClass[];
  readonly modules?: readonly RawAbcModule[];
  readonly strings: readonly RawAbcString[];
  readonly literalArrays: readonly RawAbcLiteralArray[];
  readonly entities?: readonly RawAbcEntity[];
  readonly diagnostics: readonly RawAbcDiagnostic[];
}
