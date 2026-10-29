import { createHash } from "node:crypto";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import type { OriginSetIndexRecord } from "./model.js";

const MAGIC = Buffer.from("ARKRMAP1", "ascii");
export const SOURCE_MAPPING_PACK_CODEC = "arkr-map-v1+br" as const;

export interface SourceMappingPackRangeInput {
  readonly functionKey: string;
  readonly generatedStart: number;
  readonly generatedEnd: number;
  readonly astNodeId: string | null;
  readonly originSetIds: readonly string[];
}

export interface SourceMappingPackInput {
  readonly origins: readonly Omit<OriginSetIndexRecord, "runKey">[];
  readonly ranges: readonly SourceMappingPackRangeInput[];
}

export interface EncodedSourceMappingPack {
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly uncompressedByteSize: number;
  readonly originSetCount: number;
  readonly generatedRangeCount: number;
  readonly rangeOriginRelationCount: number;
  readonly functionKeys: readonly string[];
}

export interface DecodedSourceMappingOrigin {
  readonly originSetId: string;
  readonly functionKey: string | null;
  readonly precision: OriginSetIndexRecord["precision"];
  readonly instructionEntityKeys: readonly string[];
  readonly pcRanges: readonly { readonly startPc: string; readonly endPcExclusive: string }[];
}

export interface DecodedSourceMappingRange {
  readonly generatedStart: number;
  readonly generatedEnd: number;
  readonly functionKey: string;
  readonly astNodeId: string | null;
  readonly originIndexes: readonly number[];
}

export interface DecodedSourceMappingPack {
  readonly origins: readonly DecodedSourceMappingOrigin[];
  readonly ranges: readonly DecodedSourceMappingRange[];
}

export function encodeSourceMappingPack(input: SourceMappingPackInput): EncodedSourceMappingPack {
  const origins = [...input.origins].sort((a, b) => compareText(a.originSetId, b.originSetId));
  const ranges = [...input.ranges].sort((a, b) => a.generatedStart - b.generatedStart ||
    a.generatedEnd - b.generatedEnd || compareText(a.functionKey, b.functionKey) ||
    compareText(a.astNodeId ?? "", b.astNodeId ?? ""));
  const functionKeys = [...new Set([
    ...origins.flatMap((item) => item.functionKey === null ? [] : [item.functionKey]),
    ...ranges.map((item) => item.functionKey),
  ])].sort(compareText);
  const functionIndexes = new Map(functionKeys.map((value, index) => [value, index]));
  const originIndexes = new Map(origins.map((value, index) => [value.originSetId, index]));
  const writer = new ByteWriter();
  writer.bytes(MAGIC);
  writer.uint(functionKeys.length);
  for (const key of functionKeys) writer.key(key);
  writer.uint(origins.length);
  for (const origin of origins) {
    writer.key(origin.originSetId);
    const functionIndex = origin.functionKey === null ? undefined : functionIndexes.get(origin.functionKey);
    if (origin.functionKey !== null && functionIndex === undefined)
      throw new Error(`Missing mapping function ${origin.functionKey}`);
    writer.uint(functionIndex === undefined ? 0 : functionIndex + 1);
    writer.byte(precisionCode(origin.precision));
    writer.uint(origin.instructionEntityKeys.length);
    for (const instruction of origin.instructionEntityKeys) writer.instruction(instruction, origin.functionKey);
    writer.uint(origin.pcRanges.length);
    for (const range of origin.pcRanges) {
      const start = unsigned(range.startPc); const end = unsigned(range.endPcExclusive);
      if (end < start) throw new Error(`Invalid origin PC range ${range.startPc}..${range.endPcExclusive}`);
      writer.uvar(start); writer.uvar(end);
    }
  }
  writer.uint(ranges.length);
  let previousStart = 0;
  let relationCount = 0;
  for (const range of ranges) {
    if (!Number.isSafeInteger(range.generatedStart) || !Number.isSafeInteger(range.generatedEnd) ||
        range.generatedStart < previousStart || range.generatedEnd < range.generatedStart)
      throw new Error("Generated source ranges must be sorted non-negative safe integers");
    writer.uint(range.generatedStart - previousStart);
    writer.uint(range.generatedEnd - range.generatedStart);
    previousStart = range.generatedStart;
    const functionIndex = functionIndexes.get(range.functionKey);
    if (functionIndex === undefined) throw new Error(`Missing range function ${range.functionKey}`);
    writer.uint(functionIndex);
    writer.astNode(range.astNodeId, range.functionKey);
    const indexes = [...new Set(range.originSetIds.map((id) => {
      const value = originIndexes.get(id);
      if (value === undefined) throw new Error(`Generated range references missing origin ${id}`);
      return value;
    }))].sort((a, b) => a - b);
    writer.uint(indexes.length); relationCount += indexes.length;
    let previous = 0;
    for (const index of indexes) { writer.uint(index - previous); previous = index; }
  }
  const uncompressed = writer.finish();
  const bytes = brotliCompressSync(uncompressed, { params: {
    [constants.BROTLI_PARAM_QUALITY]: 5,
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_GENERIC,
  } });
  return { bytes, sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    uncompressedByteSize: uncompressed.length, originSetCount: origins.length,
    generatedRangeCount: ranges.length, rangeOriginRelationCount: relationCount, functionKeys };
}

export function decodeSourceMappingPack(bytes: Uint8Array): DecodedSourceMappingPack {
  const reader = new ByteReader(brotliDecompressSync(bytes));
  if (!reader.bytes(MAGIC.length).equals(MAGIC)) throw new Error("Invalid source mapping pack magic");
  const functions = Array.from({ length: reader.uint() }, () => reader.key());
  const origins: DecodedSourceMappingOrigin[] = [];
  const originCount = reader.uint();
  for (let index = 0; index < originCount; index++) {
    const originSetId = reader.key(); const encodedFunction = reader.uint();
    let functionKey: string | null = null;
    if (encodedFunction !== 0) {
      const resolved = functions[encodedFunction - 1];
      if (resolved === undefined) throw new Error("Invalid origin function index");
      functionKey = resolved;
    }
    const precision = decodePrecision(reader.byte());
    const instructionEntityKeys = Array.from({ length: reader.uint() }, () => reader.instruction(functionKey));
    const pcRanges = Array.from({ length: reader.uint() }, () => ({ startPc: reader.uvar().toString(),
      endPcExclusive: reader.uvar().toString() }));
    origins.push({ originSetId, functionKey, precision, instructionEntityKeys, pcRanges });
  }
  const ranges: DecodedSourceMappingRange[] = [];
  const rangeCount = reader.uint(); let previousStart = 0;
  for (let index = 0; index < rangeCount; index++) {
    const generatedStart = previousStart + reader.uint(); const generatedEnd = generatedStart + reader.uint();
    previousStart = generatedStart;
    const functionIndex = reader.uint(); const functionKey = functions[functionIndex];
    if (functionKey === undefined) throw new Error("Invalid range function index");
    const astNodeId = reader.astNode(functionKey); const relationCount = reader.uint();
    const originIndexes: number[] = []; let previous = 0;
    for (let relation = 0; relation < relationCount; relation++) {
      const originIndex = previous + reader.uint();
      if (origins[originIndex] === undefined) throw new Error("Invalid range origin index");
      originIndexes.push(originIndex); previous = originIndex;
    }
    ranges.push({ generatedStart, generatedEnd, functionKey, astNodeId, originIndexes });
  }
  if (!reader.done()) throw new Error("Source mapping pack has trailing bytes");
  return { origins, ranges };
}

class ByteWriter {
  private buffer = Buffer.allocUnsafe(64 * 1024);
  private offset = 0;

  byte(value: number): void { this.ensure(1); this.buffer[this.offset++] = value; }
  bytes(value: Uint8Array): void {
    this.ensure(value.length); Buffer.from(value).copy(this.buffer, this.offset); this.offset += value.length;
  }
  uint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid unsigned integer ${value}`);
    this.uvar(BigInt(value));
  }
  uvar(value: bigint): void {
    if (value < 0n) throw new Error("Unsigned varint cannot be negative");
    let remaining = value;
    while (remaining >= 0x80n) { this.byte(Number(remaining & 0x7fn) | 0x80); remaining >>= 7n; }
    this.byte(Number(remaining));
  }
  key(value: string): void {
    const match = /^sha256:([0-9a-f]{64})$/i.exec(value);
    if (match !== null) { this.byte(0); this.bytes(Buffer.from(match[1]!, "hex")); return; }
    this.byte(1); this.text(value);
  }
  instruction(value: string, functionKey: string | null): void {
    if (functionKey !== null) {
      const prefix = `${functionKey}@pc:`;
      if (value.startsWith(prefix) && /^[0-9]+$/.test(value.slice(prefix.length))) {
        this.byte(0); this.uvar(BigInt(value.slice(prefix.length))); return;
      }
    }
    this.byte(1); this.key(value);
  }
  astNode(value: string | null, functionKey: string): void {
    if (value === null) { this.byte(0); return; }
    const prefix = `${functionKey}@pc:`;
    if (value.startsWith(prefix) && value.endsWith(":op")) {
      const pc = value.slice(prefix.length, -3);
      if (/^[0-9]+$/.test(pc)) { this.byte(1); this.uvar(BigInt(pc)); return; }
    }
    this.byte(2); this.key(value);
  }
  finish(): Buffer { return this.buffer.subarray(0, this.offset); }
  private text(value: string): void { const bytes = Buffer.from(value, "utf8"); this.uint(bytes.length); this.bytes(bytes); }
  private ensure(length: number): void {
    if (this.offset + length <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < this.offset + length) capacity *= 2;
    const replacement = Buffer.allocUnsafe(capacity); this.buffer.copy(replacement, 0, 0, this.offset); this.buffer = replacement;
  }
}

class ByteReader {
  private offset = 0;
  constructor(private readonly buffer: Buffer) {}
  byte(): number {
    if (this.offset >= this.buffer.length) throw new Error("Truncated source mapping pack");
    return this.buffer[this.offset++]!;
  }
  bytes(length: number): Buffer {
    if (!Number.isSafeInteger(length) || length < 0 || this.offset + length > this.buffer.length)
      throw new Error("Truncated source mapping pack");
    const value = this.buffer.subarray(this.offset, this.offset + length); this.offset += length; return value;
  }
  uint(): number {
    const value = this.uvar(); const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new Error("Mapping integer exceeds JavaScript safe range");
    return number;
  }
  uvar(): bigint {
    let value = 0n; let shift = 0n;
    for (let count = 0; count < 10; count++) {
      const byte = this.byte(); value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value; shift += 7n;
    }
    throw new Error("Source mapping varint is too long");
  }
  key(): string {
    const tag = this.byte();
    if (tag === 0) return `sha256:${this.bytes(32).toString("hex")}`;
    if (tag === 1) return this.text();
    throw new Error("Invalid mapping key tag");
  }
  instruction(functionKey: string | null): string {
    const tag = this.byte();
    if (tag === 0) {
      if (functionKey === null) throw new Error("Compact instruction has no function");
      return `${functionKey}@pc:${this.uvar()}`;
    }
    if (tag === 1) return this.key();
    throw new Error("Invalid instruction tag");
  }
  astNode(functionKey: string): string | null {
    const tag = this.byte();
    if (tag === 0) return null;
    if (tag === 1) return `${functionKey}@pc:${this.uvar()}:op`;
    if (tag === 2) return this.key();
    throw new Error("Invalid AST node tag");
  }
  done(): boolean { return this.offset === this.buffer.length; }
  private text(): string { return this.bytes(this.uint()).toString("utf8"); }
}

function precisionCode(value: OriginSetIndexRecord["precision"]): number {
  return value === "instruction_exact" ? 0 : value === "region" ? 1 : value === "function" ? 2 : 3;
}
function decodePrecision(value: number): OriginSetIndexRecord["precision"] {
  if (value === 0) return "instruction_exact";
  if (value === 1) return "region";
  if (value === 2) return "function";
  if (value === 3) return "unknown";
  throw new Error("Invalid source mapping precision");
}
function unsigned(value: string): bigint {
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)) throw new Error(`Invalid unsigned integer ${value}`);
  return BigInt(value);
}
function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
