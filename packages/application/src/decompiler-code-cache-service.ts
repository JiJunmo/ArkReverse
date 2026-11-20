import { performance } from "node:perf_hooks";
import { createCodeCacheKey, type CodeCacheKeyInput, type CodeCacheKey } from "@arkreverse/protocol";
import type { JavaScriptApplicationFunctionResult, SourcePoint, SourceSpan } from "@arkreverse/printer";
import { canonicalHash } from "@arkreverse/sir";
import { CodeCacheStore, type CodeCacheValueV1 } from "@arkreverse/storage";
import { DecompilerSessionService, type DecompiledSourceUnitV1, type DecompileSourceUnitInput,
  type DecompilerSessionProgress } from "./decompiler-session-service.js";

export type DecompilerCacheIdentity = Omit<CodeCacheKeyInput, "sourceUnitKey">;

export interface CachedDecompileSourceUnitInput extends DecompileSourceUnitInput {
  readonly cacheIdentity: DecompilerCacheIdentity;
  /** Read-only callers generate a result but do not mutate the project cache. */
  readonly writeCache?: boolean;
}

export interface CachedDecompiledSourceUnit {
  readonly cacheKey: CodeCacheKey;
  readonly cacheStatus: "memory-hit" | "disk-hit" | "generated" | "generated-uncached" | "generated-overlay";
  /** Null for immutable base source; otherwise identifies the exact user-name overlay view. */
  readonly overlayId: string | null;
  readonly lookupDurationMs: number;
  readonly result: DecompiledSourceUnitV1;
}

export type DecompilerSourceGenerator = () => Promise<DecompiledSourceUnitV1>;

interface CachedMetadataV1 extends Omit<DecompiledSourceUnitV1, "text" | "functions" | "kind"> {
  readonly schemaVersion: 1;
  readonly kind: "decompiled-source-unit-cache-metadata";
  readonly functions: readonly PackedFunction[];
}

interface PackedFunction extends Omit<JavaScriptApplicationFunctionResult, "functionSpan" | "operationSpans"> {
  readonly functionSpan: PackedSpan | null;
  readonly operationSpans: readonly PackedSpan[];
}

/** spanId, sourceEntityId, start UTF-16 offset, end UTF-16 offset, origin-set IDs. */
type PackedSpan = readonly [string, string, number, number, readonly string[]];

/** Cache-aware facade shared by future GUI, CLI and MCP adapters. */
export class DecompilerCodeCacheService {
  get cacheStore(): CodeCacheStore { return this.cache; }
  private readonly inFlight = new Map<string, Promise<CachedDecompiledSourceUnit>>();

  constructor(private readonly cache: CodeCacheStore,
              private readonly decompiler = new DecompilerSessionService()) {}

  async getSource(input: CachedDecompileSourceUnitInput,
                  onProgress?: (progress: DecompilerSessionProgress) => void): Promise<CachedDecompiledSourceUnit> {
    return this.getSourceWithGenerator(input, () => this.decompiler.decompileSourceUnit(input, onProgress));
  }

  /** Uses the same validated final-source cache while allowing a batch worker to perform the cold generation. */
  async getSourceWithGenerator(input: CachedDecompileSourceUnitInput,
                               generator: DecompilerSourceGenerator): Promise<CachedDecompiledSourceUnit> {
    if (input.cacheIdentity.sourceMode !== "readable-js") {
      throw new Error("DecompilerSessionService currently emits readable-js only");
    }
    const cacheKey = createDecompilerCodeCacheKey(input.sourceUnitKey, input.cacheIdentity,
      input.outputMode, input.bindingEngine);
    const startedAt = performance.now();
    const overlayId = createNameOverlayId(input.nameOverlays);
    if (overlayId !== null) {
      const share = input.signal === undefined;
      const inFlightKey = `overlay:${cacheKey}:${overlayId}`;
      const existing = share ? this.inFlight.get(inFlightKey) : undefined;
      if (existing !== undefined) return existing;
      const generated = this.generateOverlay(cacheKey, overlayId, generator, startedAt);
      if (!share) return generated;
      this.inFlight.set(inFlightKey, generated);
      try { return await generated; }
      finally { if (this.inFlight.get(inFlightKey) === generated) this.inFlight.delete(inFlightKey); }
    }
    const hit = await this.cache.get(cacheKey);
    if (hit !== null) return { cacheKey, cacheStatus: hit.tier === "memory" ? "memory-hit" : "disk-hit",
      overlayId: null, lookupDurationMs: elapsed(startedAt), result: unpackCacheValue(hit.value, input) };

    const share = input.signal === undefined && input.writeCache !== false;
    const existing = share ? this.inFlight.get(cacheKey) : undefined;
    if (existing !== undefined) return existing;
    const generated = this.generate(cacheKey, input, generator, startedAt);
    if (!share) return generated;
    this.inFlight.set(cacheKey, generated);
    try { return await generated; } finally { if (this.inFlight.get(cacheKey) === generated) this.inFlight.delete(cacheKey); }
  }

  private async generate(cacheKey: CodeCacheKey, input: CachedDecompileSourceUnitInput,
                         generator: DecompilerSourceGenerator,
                         startedAt: number): Promise<CachedDecompiledSourceUnit> {
    const result = await generator();
    if (input.writeCache !== false) await this.cache.put(packCacheValue(cacheKey, result));
    return { cacheKey, cacheStatus: input.writeCache === false ? "generated-uncached" : "generated",
      overlayId: null, lookupDurationMs: elapsed(startedAt), result };
  }

  private async generateOverlay(cacheKey: CodeCacheKey, overlayId: string,
                                generator: DecompilerSourceGenerator,
                                startedAt: number): Promise<CachedDecompiledSourceUnit> {
    const result = await generator();
    return { cacheKey, cacheStatus: "generated-overlay", overlayId,
      lookupDurationMs: elapsed(startedAt), result };
  }
}

export function createDecompilerCodeCacheKey(sourceUnitKey: string,
                                             identity: DecompilerCacheIdentity,
                                             outputMode: "readable-js" | "low-level-js" = "low-level-js",
                                             bindingEngine: "semantic" | "legacy" = "semantic"): CodeCacheKey {
  if (outputMode === "readable-js") return createCodeCacheKey({ sourceUnitKey, ...identity,
    coreBuildId: `${identity.coreBuildId}/readable-recovery-convergence-v1/${bindingEngine}` });
  return createCodeCacheKey({ sourceUnitKey, ...identity, coreBuildId: `${identity.coreBuildId}/m1-context-v1/m3-origins-v1/v02-19-semantics-v1/v022-m0-loop-polarity-v1/v022-m1-semantics-v1/v022-m2-context-v1/v022-m3-readable-v1/v022-m4-final-v1/v023-scopes-v1/readable-m23-regions-v1/readable-m45-protection-v1/protected-relay-v1/flow-audit-v1/protected-exits-v1/native-class-homes-v1/readable-recovery-v2` });
}

export function createNameOverlayId(overlays?: Readonly<Record<string, string>>): string | null {
  if (overlays === undefined || Object.keys(overlays).length === 0) return null;
  const names = Object.entries(overlays).sort(([left], [right]) => left.localeCompare(right));
  return canonicalHash({ kind: "source-unit-name-overlay", version: 1, names });
}

function packCacheValue(cacheKey: CodeCacheKey, result: DecompiledSourceUnitV1): CodeCacheValueV1 {
  const { text, functions, kind: _kind, ...rest } = result;
  const metadata: CachedMetadataV1 = { ...rest, schemaVersion: 1,
    kind: "decompiled-source-unit-cache-metadata",
    functions: functions.map((fn): PackedFunction => ({ ...fn,
      functionSpan: fn.functionSpan === null ? null : packSpan(fn.functionSpan),
      operationSpans: fn.operationSpans.map(packSpan),
    })) };
  return { schemaVersion: 1, kind: "final-source-cache-value", cacheKey,
    sourceUnitKey: result.sourceUnitKey, sourceId: result.sourceId, text, metadata };
}

function unpackCacheValue(value: CodeCacheValueV1,
                          input: CachedDecompileSourceUnitInput): DecompiledSourceUnitV1 {
  const metadata = validateMetadata(value.metadata, value, input);
  const lines = lineStarts(value.text);
  const functions = metadata.functions.map((fn): JavaScriptApplicationFunctionResult => {
    const functionSpan = fn.functionSpan === null ? null : unpackSpan(fn.functionSpan, "function", null, value.text, lines);
    const operationSpans = fn.operationSpans.map((span) => unpackSpan(span, "operation",
      functionSpan && span[2] >= functionSpan.start.offset && span[3] <= functionSpan.end.offset ? functionSpan.spanId : null,
      value.text, lines));
    return { ...fn, functionSpan, operationSpans };
  });
  const { kind: _kind, functions: _functions, ...rest } = metadata;
  return { ...rest, schemaVersion: 1, kind: "decompiled-source-unit", text: value.text, functions };
}

function validateMetadata(value: unknown, cache: CodeCacheValueV1,
                          input: CachedDecompileSourceUnitInput): CachedMetadataV1 {
  const sourceUnit = input.catalog.units.find((item) => item.sourceUnitKey === input.sourceUnitKey);
  if (!isRecord(value) || value.schemaVersion !== 1 || value.kind !== "decompiled-source-unit-cache-metadata" ||
      value.sourceUnitKey !== input.sourceUnitKey || value.sourceId !== cache.sourceId ||
      value.artifactId !== input.catalog.artifactId || !Array.isArray(value.functions) ||
      !isRecord(value.coverage) || !isRecord(value.metrics) || !Array.isArray(value.failures) ||
      sourceUnit === undefined || value.logicalPath !== sourceUnit.logicalPath || value.moduleName !== sourceUnit.moduleName ||
      cache.sourceId !== canonicalHash({ kind: "decompiled-source-unit-text", version: 1, text: cache.text })) {
    throw new Error(`Code cache metadata does not match request: ${cache.cacheKey}`);
  }
  return value as unknown as CachedMetadataV1;
}

function packSpan(span: SourceSpan): PackedSpan {
  return [span.spanId, span.sourceEntityId, span.start.offset, span.end.offset, span.originSetIds];
}

function unpackSpan(span: PackedSpan, kind: SourceSpan["kind"], parentSpanId: string | null,
                    text: string, starts: readonly number[]): SourceSpan {
  if (!Array.isArray(span) || span.length !== 5 || typeof span[0] !== "string" || typeof span[1] !== "string" ||
      !Number.isSafeInteger(span[2]) || !Number.isSafeInteger(span[3]) || span[2] < 0 || span[3] < span[2] ||
      span[3] > text.length || !Array.isArray(span[4]) || !span[4].every((item) => typeof item === "string")) {
    throw new Error("Code cache contains an invalid source span");
  }
  const start = pointAt(span[2], starts); const end = pointAt(span[3], starts);
  return { spanId: span[0], kind, sourceEntityId: span[1], parentSpanId, start, end,
    textHash: canonicalHash(text.slice(start.offset, end.offset)), originSetIds: span[4] };
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}

function pointAt(offset: number, starts: readonly number[]): SourcePoint {
  let low = 0; let high = starts.length;
  while (low + 1 < high) { const middle = Math.floor((low + high) / 2);
    if (starts[middle]! <= offset) low = middle; else high = middle; }
  return { offset, line: low + 1, column: offset - starts[low]! };
}

function elapsed(startedAt: number): number { return Math.max(0, Math.round(performance.now() - startedAt)); }
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
