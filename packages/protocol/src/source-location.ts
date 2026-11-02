import { isSha256Digest, type Sha256Digest } from "./analysis-identity.js";
import { contract, count, member, object, text } from "./contract-validation.js";

/** UTF-16, half-open; valid only for this exact sourceId, never a byte offset or PC. */
export interface SourceTextRangeV1 {
  readonly sourceId: Sha256Digest;
  readonly start: number;
  readonly end: number;
}

export interface BytecodeLocationV1 {
  readonly artifactId: Sha256Digest;
  readonly functionEntityKey: string;
  /** Canonical unsigned decimal integers; end is exclusive. */
  readonly startPc: string;
  readonly endPcExclusive: string;
}

export type SymbolTargetV1 =
  | { readonly resolution: "exact"; readonly entityKey: string }
  | { readonly resolution: "candidate"; readonly entityKeys: readonly string[]; readonly reason: string }
  | { readonly resolution: "unresolved"; readonly reason: string };

export interface SymbolOccurrenceV1 {
  readonly range: SourceTextRangeV1;
  readonly role: "definition" | "reference";
  readonly target: SymbolTargetV1;
}

/** A function-only association deliberately has no text range or invented PC interval. */
export type SourceOriginV1 =
  | { readonly precision: "instruction" | "region"; readonly range: SourceTextRangeV1;
      readonly locations: readonly BytecodeLocationV1[] }
  | { readonly precision: "function"; readonly sourceId: Sha256Digest;
      readonly artifactId: Sha256Digest; readonly functionEntityKey: string }
  | { readonly precision: "unavailable"; readonly sourceId: Sha256Digest; readonly reason: string };

export function assertSourceTextRange(value: unknown, sourceId: string, content: string): asserts value is SourceTextRangeV1 {
  const range = object(value, "source range");
  contract(isSha256Digest(range.sourceId) && range.sourceId === sourceId, "source range belongs to another sourceId");
  count(range.start, "range.start"); count(range.end, "range.end");
  contract(range.start < range.end && range.end <= content.length, "source range is empty or outside UTF-16 text");
  for (const offset of [range.start, range.end]) {
    const previous = content.charCodeAt(offset - 1); const next = content.charCodeAt(offset);
    contract(!(previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff),
      "source range splits a UTF-16 surrogate pair");
  }
}

export function assertBytecodeLocation(value: unknown): asserts value is BytecodeLocationV1 {
  const location = object(value, "bytecode location");
  contract(isSha256Digest(location.artifactId), "bytecode artifactId must be a digest");
  text(location.functionEntityKey, "functionEntityKey");
  const canonicalPc = /^(?:0|[1-9][0-9]*)$/;
  contract(typeof location.startPc === "string" && canonicalPc.test(location.startPc), "startPc must be canonical decimal");
  contract(typeof location.endPcExclusive === "string" && canonicalPc.test(location.endPcExclusive),
    "endPcExclusive must be canonical decimal");
  contract(BigInt(location.startPc) < BigInt(location.endPcExclusive), "bytecode interval must be non-empty");
}

export function assertSymbolOccurrence(value: unknown, sourceId: string, content: string): asserts value is SymbolOccurrenceV1 {
  const occurrence = object(value, "symbol occurrence");
  assertSourceTextRange(occurrence.range, sourceId, content);
  member(occurrence.role, ["definition", "reference"], "symbol role");
  const target = object(occurrence.target, "symbol target");
  member(target.resolution, ["exact", "candidate", "unresolved"], "symbol resolution");
  if (target.resolution === "exact") {
    text(target.entityKey, "entityKey");
    contract(!("entityKeys" in target), "exact target cannot carry ambiguous candidate keys");
  }
  else {
    text(target.reason, "symbol reason");
    if (target.resolution === "candidate") {
      contract(Array.isArray(target.entityKeys) && target.entityKeys.length > 0, "candidate keys must not be empty");
      target.entityKeys.forEach(key => text(key, "candidate key"));
      contract(new Set(target.entityKeys).size === target.entityKeys.length, "candidate keys must be unique");
      contract(!("entityKey" in target), "candidate cannot claim a unique target");
    } else contract(!("entityKey" in target) && !("entityKeys" in target), "unresolved target cannot claim entity keys");
  }
}

export function assertSourceOrigin(value: unknown, sourceId: string, content: string): asserts value is SourceOriginV1 {
  const origin = object(value, "source origin");
  member(origin.precision, ["instruction", "region", "function", "unavailable"], "origin precision");
  if (origin.precision === "instruction" || origin.precision === "region") {
    assertSourceTextRange(origin.range, sourceId, content);
    contract(Array.isArray(origin.locations) && origin.locations.length > 0, "mapped origins require bytecode evidence");
    origin.locations.forEach(assertBytecodeLocation);
  } else {
    contract(origin.sourceId === sourceId && isSha256Digest(sourceId), "origin belongs to another sourceId");
    contract(!("range" in origin) && !("locations" in origin), "function/unavailable origin cannot claim exact spans");
    if (origin.precision === "function") {
      contract(isSha256Digest(origin.artifactId), "function origin artifactId must be a digest");
      text(origin.functionEntityKey, "functionEntityKey");
    } else text(origin.reason, "origin reason");
  }
}
