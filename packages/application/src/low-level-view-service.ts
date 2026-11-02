import { performance } from "node:perf_hooks";
import {
  AbcRandomAccessSession,
  buildBytecodeCfg,
  createEntityKey,
  toRawSnapshotFunction,
  validateBytecodeCfg,
  type BytecodeCfgBlock,
  type BytecodeCfgCoverage,
  type BytecodeCfgDiagnostic,
  type BytecodeCfgEdge,
  type BytecodeCfgStatus,
  type RawAbcDiagnostic,
  type RawAbcInstruction,
  type RawAbcString,
} from "@arkreverse/abckit";
import type { ExecutionMode } from "@arkreverse/protocol";
import type { SourceUnit, SourceUnitCatalogV1, SourceUnitFunction } from "@arkreverse/source";
import type { ProjectService } from "./project-service.js";

const MAX_PANDA_INSTRUCTIONS = 500;
const MAX_CFG_BLOCKS = 500;
const MAX_CFG_EDGES = 5_000;
const MAX_DIAGNOSTICS = 200;

export interface LowLevelFunctionInput {
  readonly abcPath: string;
  readonly catalog: SourceUnitCatalogV1;
  readonly functionEntityKey: string;
  readonly workerPath?: string;
  readonly signal?: AbortSignal;
  readonly executionMode?: ExecutionMode;
  /** Explicit debug capture. Interactive and batch requests can never persist low-level values. */
  readonly persistDebug?: boolean;
}

export interface PandaInstructionPageInput extends LowLevelFunctionInput {
  readonly instructionOffset?: number;
  readonly instructionLimit?: number;
}

export interface LowLevelDebugArtifact {
  readonly artifactId: string;
  readonly byteSize: number;
  readonly mediaKind: "application/vnd.arkreverse.raw-function-page+json" |
    "application/vnd.arkreverse.bytecode-cfg+json";
}

export interface PandaInstructionPageV1 {
  readonly schemaVersion: 1;
  readonly kind: "panda-instruction-page";
  readonly artifactId: string;
  readonly sourceUnitKey: string;
  readonly logicalPath: string;
  readonly functionEntityKey: string;
  readonly functionEntityId: string;
  readonly displayName: string;
  readonly page: { readonly offset: number; readonly limit: number; readonly returned: number;
    readonly total: number; readonly hasMore: boolean };
  readonly instructions: readonly RawAbcInstruction[];
  readonly referencedStrings: readonly RawAbcString[];
  readonly referencedLiteralArrays: readonly { readonly entityId: string; readonly entityKey: string }[];
  readonly diagnostics: readonly RawAbcDiagnostic[];
  readonly diagnosticsTruncated: boolean;
  readonly durationMs: number;
  readonly persistedDebugArtifact: LowLevelDebugArtifact | null;
}

export interface CfgSliceInput extends LowLevelFunctionInput {
  readonly rootBlockKey?: string;
  readonly maxBlocks?: number;
  readonly maxEdges?: number;
}

export interface BytecodeCfgSliceV1 {
  readonly schemaVersion: 1;
  readonly kind: "bytecode-cfg-slice";
  readonly artifactId: string;
  readonly sourceUnitKey: string;
  readonly logicalPath: string;
  readonly functionEntityKey: string;
  readonly functionEntityId: string;
  readonly displayName: string;
  readonly status: BytecodeCfgStatus;
  readonly entryBlockKey: string | null;
  readonly rootBlockKey: string | null;
  readonly blocks: readonly BytecodeCfgBlock[];
  readonly edges: readonly BytecodeCfgEdge[];
  readonly frontierBlockKeys: readonly string[];
  readonly truncated: boolean;
  readonly omittedBlocks: number;
  readonly omittedEdges: number;
  readonly coverage: BytecodeCfgCoverage;
  readonly diagnostics: readonly BytecodeCfgDiagnostic[];
  readonly diagnosticsTruncated: boolean;
  readonly durationMs: number;
  readonly persistedDebugArtifact: LowLevelDebugArtifact | null;
}

export interface LowLevelDebugStore {
  put(kind: "raw-function-page" | "bytecode-cfg-function", functionEntityKey: string,
      value: unknown): Promise<LowLevelDebugArtifact>;
}

/** Project-backed sink used only when the caller explicitly enters debug mode. */
export class ProjectLowLevelDebugStore implements LowLevelDebugStore {
  constructor(private readonly project: ProjectService) {}

  async put(kind: "raw-function-page" | "bytecode-cfg-function", functionEntityKey: string,
            value: unknown): Promise<LowLevelDebugArtifact> {
    const mediaKind = kind === "raw-function-page"
      ? "application/vnd.arkreverse.raw-function-page+json" as const
      : "application/vnd.arkreverse.bytecode-cfg+json" as const;
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
    const imported = await this.project.importBytes(bytes,
      `arkreverse://debug/${functionEntityKey}/${kind}.json`, { mediaKind });
    return { artifactId: imported.artifact.artifactId, byteSize: imported.artifact.byteSize, mediaKind };
  }
}

/**
 * Bounded low-level views for GUI, CLI and MCP adapters. Raw and CFG objects are scoped to one request;
 * persistence is impossible unless the request explicitly uses debug mode and a debug sink was configured.
 */
export class LowLevelViewService {
  constructor(private readonly debugStore?: LowLevelDebugStore) {}

  async pandaPage(input: PandaInstructionPageInput): Promise<PandaInstructionPageV1> {
    const startedAt = performance.now();
    const target = resolveTarget(input.catalog, input.functionEntityKey);
    const offset = boundedInteger(input.instructionOffset, 0, Number.MAX_SAFE_INTEGER, 0, "instructionOffset");
    const limit = boundedInteger(input.instructionLimit, 1, MAX_PANDA_INSTRUCTIONS, 200, "instructionLimit");
    validatePersistence(input, this.debugStore);
    const session = await openSession(input, target);
    try {
      throwIfAborted(input.signal);
      const raw = await session.readFunctionPage(target.fn.entityKey,
        { instructionOffset: offset, instructionLimit: limit, includeCodeBytes: false });
      throwIfAborted(input.signal);
      const codePage = raw.function.code?.decode.page ??
        { offset, limit, returned: 0, total: 0, hasMore: false };
      const diagnostics = raw.diagnostics.slice(0, MAX_DIAGNOSTICS);
      const visibleReferences = referencedEntityIds(raw.function.code?.decode.instructions ?? []);
      const base = {
        schemaVersion: 1 as const, kind: "panda-instruction-page" as const,
        artifactId: input.catalog.artifactId, sourceUnitKey: target.unit.sourceUnitKey,
        logicalPath: target.unit.logicalPath, functionEntityKey: target.fn.entityKey,
        functionEntityId: target.fn.originalEntityId, displayName: target.fn.displayName,
        page: codePage, instructions: raw.function.code?.decode.instructions ?? [],
        referencedStrings: raw.referencedStrings.filter((item) => visibleReferences.has(item.entityId) ||
          item.entityId === raw.function.nameEntityId),
        referencedLiteralArrays: raw.referencedLiteralArrays.filter((item) => visibleReferences.has(item.entityId)),
        diagnostics, diagnosticsTruncated: diagnostics.length !== raw.diagnostics.length,
        durationMs: elapsed(startedAt),
      };
      const persistedDebugArtifact = input.persistDebug === true
        ? await this.debugStore!.put("raw-function-page", target.fn.entityKey, base) : null;
      return { ...base, durationMs: elapsed(startedAt), persistedDebugArtifact };
    } finally {
      await session.close();
    }
  }

  async cfgSlice(input: CfgSliceInput): Promise<BytecodeCfgSliceV1> {
    const startedAt = performance.now();
    const target = resolveTarget(input.catalog, input.functionEntityKey);
    const maxBlocks = boundedInteger(input.maxBlocks, 1, MAX_CFG_BLOCKS, 100, "maxBlocks");
    const maxEdges = boundedInteger(input.maxEdges, 1, MAX_CFG_EDGES, 1_000, "maxEdges");
    validatePersistence(input, this.debugStore);
    const session = await openSession(input, target);
    try {
      throwIfAborted(input.signal);
      const loaded = await session.readFunction(target.fn.entityKey,
        { instructionPageSize: 1000,
          ...(input.signal === undefined ? {} : { signal: input.signal }) });
      const parentEntityKey = createEntityKey({ artifactId: input.catalog.artifactId,
        formatNamespace: session.formatNamespace, entityKind: "class",
        rawEntityId: functionRecordEntityId(target.fn, target.unit) });
      const cfg = buildBytecodeCfg(toRawSnapshotFunction(loaded.function, parentEntityKey));
      const errors = validateBytecodeCfg(cfg);
      if (errors.length > 0) throw new Error(`CFG invariant failure: ${errors.join("; ")}`);
      const slice = sliceCfg(cfg.blocks, cfg.edges, cfg.entryBlockKey, input.rootBlockKey, maxBlocks, maxEdges);
      const diagnostics = cfg.diagnostics.slice(0, MAX_DIAGNOSTICS);
      const base = {
        schemaVersion: 1 as const, kind: "bytecode-cfg-slice" as const,
        artifactId: input.catalog.artifactId, sourceUnitKey: target.unit.sourceUnitKey,
        logicalPath: target.unit.logicalPath, functionEntityKey: target.fn.entityKey,
        functionEntityId: target.fn.originalEntityId, displayName: target.fn.displayName,
        status: cfg.status, entryBlockKey: cfg.entryBlockKey, rootBlockKey: slice.rootBlockKey,
        blocks: slice.blocks, edges: slice.edges, frontierBlockKeys: slice.frontierBlockKeys,
        truncated: slice.truncated, omittedBlocks: cfg.blocks.length - slice.blocks.length,
        omittedEdges: cfg.edges.length - slice.edges.length, coverage: cfg.coverage,
        diagnostics, diagnosticsTruncated: diagnostics.length !== cfg.diagnostics.length,
        durationMs: elapsed(startedAt),
      };
      const persistedDebugArtifact = input.persistDebug === true
        ? await this.debugStore!.put("bytecode-cfg-function", target.fn.entityKey, cfg) : null;
      return { ...base, durationMs: elapsed(startedAt), persistedDebugArtifact };
    } finally {
      await session.close();
    }
  }
}

interface Target {
  readonly unit: SourceUnit;
  readonly fn: SourceUnitFunction;
}

function resolveTarget(catalog: SourceUnitCatalogV1, entityKey: string): Target {
  if (catalog.schemaVersion !== 1 || catalog.kind !== "source-unit-catalog" || !catalog.enumerationComplete) {
    throw new Error("Low-level view requires a complete source-unit catalog");
  }
  const matches: Target[] = [];
  for (const unit of catalog.units) {
    const functions = [...unit.classes.flatMap((sourceClass) => [sourceClass.constructor, ...sourceClass.methods]),
      ...unit.functions, ...unit.internalFunctions];
    for (const fn of functions) if (fn.entityKey === entityKey) matches.push({ unit, fn });
  }
  if (matches.length !== 1) throw new Error(matches.length === 0
    ? `Function is absent from source-unit catalog: ${entityKey}`
    : `Function is assigned to multiple source units: ${entityKey}`);
  return matches[0]!;
}

async function openSession(input: LowLevelFunctionInput, target: Target): Promise<AbcRandomAccessSession> {
  const session = await AbcRandomAccessSession.open(input.abcPath, {
    ...(input.workerPath === undefined ? {} : { workerPath: input.workerPath }),
    locators: [{ entityKey: target.fn.entityKey, entityId: target.fn.originalEntityId,
      recordEntityId: functionRecordEntityId(target.fn, target.unit) }],
    requestTimeoutMs: 120_000,
  });
  if (session.artifactId !== input.catalog.artifactId) {
    await session.close();
    throw new Error("Source-unit catalog belongs to another ABC artifact");
  }
  return session;
}

function functionRecordEntityId(fn: SourceUnitFunction, unit: SourceUnit): string {
  if (/^(0|[1-9][0-9]*)$/.test(fn.originalRecordEntityId)) return fn.originalRecordEntityId;
  if (unit.originalRecordEntityIds.length === 1) return unit.originalRecordEntityIds[0]!;
  throw new Error(`Source function lacks an unambiguous record locator: ${fn.entityKey}`);
}

function sliceCfg(blocks: readonly BytecodeCfgBlock[], edges: readonly BytecodeCfgEdge[],
                  entryBlockKey: string | null, requestedRoot: string | undefined,
                  maxBlocks: number, maxEdges: number) {
  const blockByKey = new Map(blocks.map((item) => [item.blockKey, item] as const));
  const rootBlockKey = requestedRoot ?? entryBlockKey ?? blocks[0]?.blockKey ?? null;
  if (requestedRoot !== undefined && !blockByKey.has(requestedRoot)) {
    throw new Error(`CFG root block is absent: ${requestedRoot}`);
  }
  if (rootBlockKey === null) return { rootBlockKey, blocks: [] as BytecodeCfgBlock[],
    edges: [] as BytecodeCfgEdge[], frontierBlockKeys: [] as string[], truncated: false };
  const outgoing = new Map<string, BytecodeCfgEdge[]>();
  for (const edge of edges) {
    const values = outgoing.get(edge.fromBlockKey);
    if (values === undefined) outgoing.set(edge.fromBlockKey, [edge]); else values.push(edge);
  }
  const selected = new Set<string>(); const frontier = new Set<string>(); const queue = [rootBlockKey];
  for (let index = 0; index < queue.length; index += 1) {
    const key = queue[index]!;
    if (selected.has(key)) continue;
    if (selected.size >= maxBlocks) { frontier.add(key); continue; }
    selected.add(key);
    for (const edge of outgoing.get(key) ?? []) {
      if (!selected.has(edge.toBlockKey)) queue.push(edge.toBlockKey);
    }
  }
  for (const key of selected) for (const edge of outgoing.get(key) ?? []) {
    if (!selected.has(edge.toBlockKey)) frontier.add(edge.toBlockKey);
  }
  const visibleEdges = edges.filter((edge) => selected.has(edge.fromBlockKey) && selected.has(edge.toBlockKey));
  const slicedEdges = visibleEdges.slice(0, maxEdges);
  const selectedBlocks = blocks.filter((block) => selected.has(block.blockKey));
  return { rootBlockKey, blocks: selectedBlocks, edges: slicedEdges,
    frontierBlockKeys: [...frontier].sort(),
    truncated: selectedBlocks.length !== blocks.length || slicedEdges.length !== edges.length };
}

function referencedEntityIds(instructions: readonly RawAbcInstruction[]): ReadonlySet<string> {
  return new Set(instructions.flatMap((instruction) => instruction.operands.flatMap((operand) =>
    operand.reference?.entityId === null || operand.reference?.entityId === undefined
      ? [] : [operand.reference.entityId])));
}

function validatePersistence(input: LowLevelFunctionInput, store?: LowLevelDebugStore): void {
  if (input.persistDebug !== true) return;
  if (input.executionMode !== "debug") {
    throw new Error("Low-level persistence requires explicit debug execution mode");
  }
  if (store === undefined) throw new Error("Low-level persistence requires a configured debug store");
}

function boundedInteger(value: number | undefined, minimum: number, maximum: number,
                        fallback: number, label: string): number {
  const actual = value ?? fallback;
  if (!Number.isSafeInteger(actual) || actual < minimum || actual > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return actual;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw signal.reason ?? new Error("Low-level view cancelled");
}

function elapsed(startedAt: number): number { return Math.max(0, Math.round(performance.now() - startedAt)); }
