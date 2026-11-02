import { createHash } from "node:crypto";
import { AbcRandomAccessSession, type RawAbcInstruction, type RawAbcString } from "@arkreverse/abckit";
import { INDEX_SCHEMA_VERSION, type BaselineEntityIndexRecord, type BaselineStringIndexRecord,
  type BaselineUsageIndexRecord, type IndexService, type ReferenceRelation } from "@arkreverse/index";
import { createBaselineKey } from "@arkreverse/protocol";

export interface BaselineCatalogFunction {
  readonly entityKey: string;
  readonly originalEntityId: string;
  readonly originalRecordEntityId?: string;
  readonly displayName: string;
  readonly hasBody: boolean;
}

export interface BaselineCatalogClass {
  readonly classUnitKey: string;
  readonly displayName: string;
  readonly constructor: BaselineCatalogFunction;
  readonly methods: readonly BaselineCatalogFunction[];
  readonly baseClass: { readonly targetClassUnitKey: string | null; readonly displayName: string | null;
    readonly certainty: "exact" | "candidate" | "unresolved" } | null;
}

export interface BaselineCatalogUnit {
  readonly sourceUnitKey: string;
  /** Older source-unit catalog v1 files predate this field and used module for every unit. */
  readonly unitKind?: "module" | "record";
  readonly logicalPath: string;
  readonly originalRecordEntityIds?: readonly string[];
  readonly imports: readonly { readonly moduleRequest: string; readonly importedName: string }[];
  readonly exports: readonly { readonly exportedName: string; readonly moduleRequest: string | null }[];
  readonly classes: readonly BaselineCatalogClass[];
  readonly functions: readonly BaselineCatalogFunction[];
  readonly internalFunctions: readonly BaselineCatalogFunction[];
}

export interface BaselineCatalogInput {
  readonly schemaVersion: 1;
  readonly kind: "source-unit-catalog";
  readonly catalogId: string;
  readonly artifactId: string;
  readonly enumerationComplete: boolean;
  readonly counts: { readonly functions: number };
  readonly units: readonly BaselineCatalogUnit[];
}

export interface BaselineIndexInput {
  readonly abcPath: string;
  readonly catalog: BaselineCatalogInput;
  readonly profileBuildId: string;
  readonly parserBuildId: string;
  readonly baselinePolicyVersion?: number;
  readonly workerPath?: string;
  readonly resume?: boolean;
  /** Durable checkpoint granularity. Defaults to 128 functions. */
  readonly checkpointBatchSize?: number;
  readonly signal?: AbortSignal;
}

export interface BaselineIndexProgress {
  readonly baselineKey: string;
  readonly completedFunctions: number;
  readonly totalFunctions: number;
}

export interface BaselineIndexSummary extends BaselineIndexProgress {
  readonly entities: number;
  readonly strings: number;
  readonly usageEdges: number;
  readonly usageSites: number;
  readonly resumedAt: number;
}

interface FunctionOwner {
  readonly fn: BaselineCatalogFunction;
  readonly parentKey: string;
  readonly recordEntityId: string;
}

const BASELINE_FUNCTION_BATCH_SIZE = 128;

export async function indexBaselineV2(index: IndexService, input: BaselineIndexInput,
                                      onProgress?: (value: BaselineIndexProgress) => void): Promise<BaselineIndexSummary> {
  const catalog = input.catalog;
  const checkpointBatchSize = input.checkpointBatchSize ?? BASELINE_FUNCTION_BATCH_SIZE;
  if (!Number.isSafeInteger(checkpointBatchSize) || checkpointBatchSize < 1 || checkpointBatchSize > 4096) {
    throw new Error("checkpointBatchSize must be an integer between 1 and 4096");
  }
  if (catalog.artifactId.length === 0 || !catalog.enumerationComplete) {
    throw new Error("Baseline indexing requires a complete source-unit catalog");
  }
  const functions = catalogFunctions(catalog);
  if (functions.length !== catalog.counts.functions) {
    throw new Error(`Source-unit catalog function denominator differs: ${functions.length}/${catalog.counts.functions}`);
  }
  const baselineKey = createBaselineKey({ artifactId: catalog.artifactId,
    profileBuildId: input.profileBuildId, parserBuildId: input.parserBuildId,
    catalogSchemaVersion: catalog.schemaVersion, indexSchemaVersion: INDEX_SCHEMA_VERSION,
    baselinePolicyVersion: input.baselinePolicyVersion ?? 1 });
  const previous = index.baseline(baselineKey);
  if (previous?.state === "complete" && input.resume === true) return summarize(index, baselineKey, previous.checkpointOrdinal);
  if (previous !== null && (previous.catalogId !== catalog.catalogId || previous.expectedFunctions !== functions.length)) {
    throw new Error("Existing baseline checkpoint belongs to different catalog inputs");
  }
  if (previous === null || input.resume !== true) {
    index.resetBaseline({ baselineKey, artifactId: catalog.artifactId, catalogId: catalog.catalogId,
      state: "indexing", structureComplete: false, enumerationComplete: false, expectedFunctions: functions.length,
      indexedFunctions: 0, checkpointOrdinal: 0 });
  } else index.resumeBaseline(baselineKey);

  let session: AbcRandomAccessSession | undefined;
  let resumedAt = 0;
  try {
    const structural = buildStructuralEntities(baselineKey, catalog, functions);
    if (index.baseline(baselineKey)!.structureComplete === false) {
      index.upsertBaselineEntities(structural.entities);
      index.upsertBaselineUsages(structural.usages);
      index.completeBaselineStructure(baselineKey);
    }
    const entityIds = new Map(index.baselineEntities(baselineKey).map((item) => [item.entityKey, item.localId]));
    let nextEntityId = 1;
    for (const localId of entityIds.values()) nextEntityId = Math.max(nextEntityId, localId + 1);
    resumedAt = index.baseline(baselineKey)!.checkpointOrdinal;
    session = await AbcRandomAccessSession.open(input.abcPath, {
      ...(input.workerPath === undefined ? {} : { workerPath: input.workerPath }),
      locators: functions.map(({ fn, recordEntityId }) => ({ entityKey: fn.entityKey,
        entityId: fn.originalEntityId, recordEntityId })),
      requestTimeoutMs: 120_000,
    });
    if (session.artifactId !== catalog.artifactId) throw new Error("Source-unit catalog belongs to another ABC artifact");
    if (session.functionCount !== null && session.functionCount !== functions.length) {
      throw new Error(`Source-unit catalog function count differs from ABC: ${functions.length}/${session.functionCount}`);
    }
    let batchEntities: BaselineEntityIndexRecord[] = [];
    let batchStrings: BaselineStringIndexRecord[] = [];
    let batchUsages: BaselineUsageIndexRecord[] = [];
    for (let ordinal = resumedAt; ordinal < functions.length; ordinal += 1) {
      if (input.signal?.aborted === true) throw input.signal.reason ?? new Error("Baseline indexing cancelled");
      const owner = functions[ordinal]!; const sourceId = entityIds.get(owner.fn.entityKey)!;
      const sites = new Map<string, { targetId: number; targetText: string; relation: ReferenceRelation;
        values: { pc: number; operandIndex: number }[] }>();
      let offset = 0; let firstPage = true;
      do {
        const page = await session.readFunctionPage(owner.fn.entityKey, { instructionOffset: offset,
          instructionLimit: 1000, includeCodeBytes: false });
        if (firstPage) {
          const added = ensureReferencedEntities(baselineKey, page.referencedStrings, page.referencedLiteralArrays,
            entityIds, () => nextEntityId++);
          batchEntities.push(...added.entities); batchStrings.push(...added.strings);
          firstPage = false;
        }
        const instructions = page.function.code?.decode.instructions ?? [];
        const referenced = ensureInstructionEntities(baselineKey, instructions, entityIds, () => nextEntityId++);
        batchEntities.push(...referenced);
        for (const instruction of instructions) {
          collectInstructionSites(instruction, entityIds, sites);
        }
        const returned = page.function.code?.decode.page.returned ?? 0;
        offset += returned;
        if (page.function.code === null || !page.function.code.decode.page.hasMore) break;
        if (returned === 0) throw new Error(`Instruction pagination made no progress for ${owner.fn.entityKey}`);
      } while (true);
      const usages = [...sites.values()].map((item): BaselineUsageIndexRecord => ({ baselineKey, sourceId,
        targetId: item.targetId, targetText: item.targetText, relation: item.relation, certainty: "exact",
        sites: item.values }));
      batchUsages.push(...usages);
      const completedFunctions = ordinal + 1;
      if (completedFunctions % checkpointBatchSize === 0 || completedFunctions === functions.length) {
        index.commitBaselineBatch(baselineKey, { entities: batchEntities, strings: batchStrings, usages: batchUsages },
          completedFunctions, completedFunctions);
        batchEntities = []; batchStrings = []; batchUsages = [];
        onProgress?.({ baselineKey, completedFunctions, totalFunctions: functions.length });
      }
    }
    index.completeBaseline(baselineKey);
  } catch (error) {
    index.failBaseline(baselineKey, { code: "BASELINE_INDEX_FAILED",
      message: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    await session?.close();
  }
  const counts = index.baselineCounts(baselineKey);
  return { baselineKey, completedFunctions: functions.length, totalFunctions: functions.length,
    ...counts, resumedAt };
}

function catalogFunctions(catalog: BaselineCatalogInput): FunctionOwner[] {
  const values: FunctionOwner[] = [];
  for (const unit of catalog.units) {
    const unitRecordEntityId = unit.originalRecordEntityIds?.length === 1
      ? unit.originalRecordEntityIds[0]
      : undefined;
    const add = (fn: BaselineCatalogFunction, parentKey: string): void => {
      const recordEntityId = fn.originalRecordEntityId ?? unitRecordEntityId;
      if (recordEntityId === undefined) {
        throw new Error(`Catalog function lacks an unambiguous record locator: ${fn.entityKey}`);
      }
      values.push({ fn, parentKey, recordEntityId });
    };
    for (const sourceClass of unit.classes) {
      add(sourceClass.constructor, sourceClass.classUnitKey);
      for (const fn of sourceClass.methods) add(fn, sourceClass.classUnitKey);
    }
    for (const fn of [...unit.functions, ...unit.internalFunctions]) add(fn, unit.sourceUnitKey);
  }
  const unique = new Map<string, FunctionOwner>();
  for (const value of values) {
    if (unique.has(value.fn.entityKey)) throw new Error(`Catalog assigns function more than once: ${value.fn.entityKey}`);
    unique.set(value.fn.entityKey, value);
  }
  return [...unique.values()];
}

function buildStructuralEntities(baselineKey: string, catalog: BaselineCatalogInput,
                                 functions: readonly FunctionOwner[]): {
  entities: BaselineEntityIndexRecord[]; usages: BaselineUsageIndexRecord[] } {
  const entities: BaselineEntityIndexRecord[] = []; const ids = new Map<string, number>(); let next = 1;
  const add = (entityKey: string, kind: BaselineEntityIndexRecord["kind"], rawEntityId: string | null,
    parentKey: string | null, name: string | null, path: string | null, flags = 0) => {
    const existing = ids.get(entityKey); if (existing !== undefined) return existing;
    const localId = next++; ids.set(entityKey, localId);
    entities.push({ baselineKey, localId, entityKey, kind, rawEntityId,
      parentId: parentKey === null ? null : ids.get(parentKey) ?? null, displayName: name, sourcePath: path, flags });
    return localId;
  };
  for (const unit of catalog.units) add(unit.sourceUnitKey, unit.unitKind ?? "module", null, null,
    unit.logicalPath.split("/").at(-1) ?? unit.logicalPath, unit.logicalPath);
  for (const unit of catalog.units) for (const sourceClass of unit.classes) {
    add(sourceClass.classUnitKey, "class", sourceClass.constructor.originalEntityId,
      unit.sourceUnitKey, sourceClass.displayName, null);
  }
  for (const owner of functions) add(owner.fn.entityKey, "function", owner.fn.originalEntityId,
    owner.parentKey, owner.fn.displayName, null, owner.fn.hasBody ? 1 : 0);
  const usages: BaselineUsageIndexRecord[] = [];
  for (const unit of catalog.units) {
    const unitId = ids.get(unit.sourceUnitKey)!;
    for (const sourceClass of unit.classes) {
      const target = sourceClass.baseClass?.targetClassUnitKey;
      if (target !== null && target !== undefined && ids.has(target)) usages.push({ baselineKey,
        sourceId: ids.get(sourceClass.classUnitKey)!, targetId: ids.get(target)!, targetText: "", relation: "extends",
        certainty: sourceClass.baseClass!.certainty, sites: [{ pc: 0, operandIndex: -1 }] });
    }
    for (const item of unit.imports) {
      const displayName = `${item.moduleRequest}:${item.importedName}`;
      const targetId = add(bindingKey("import", item.moduleRequest, item.importedName), "binding", null,
        null, displayName, null);
      usages.push({ baselineKey, sourceId: unitId, targetId, targetText: "", relation: "import", certainty: "exact",
        sites: [{ pc: 0, operandIndex: -1 }] });
    }
    for (const item of unit.exports) {
      const displayName = item.moduleRequest === null ? item.exportedName : `${item.moduleRequest}:${item.exportedName}`;
      const targetId = add(bindingKey("export", item.moduleRequest, item.exportedName), "binding", null,
        null, displayName, null);
      usages.push({ baselineKey, sourceId: unitId, targetId, targetText: "", relation: "export", certainty: "exact",
        sites: [{ pc: 0, operandIndex: -1 }] });
    }
  }
  return { entities, usages };
}

function bindingKey(relation: "import" | "export", moduleRequest: string | null, name: string): string {
  const digest = createHash("sha256").update(JSON.stringify([relation, moduleRequest, name])).digest("hex");
  return `baseline-binding:v1:sha256:${digest}`;
}

function ensureReferencedEntities(baselineKey: string, strings: readonly RawAbcString[],
                                  literals: readonly { readonly entityId: string; readonly entityKey: string }[],
                                  ids: Map<string, number>, allocate: () => number): {
  entities: BaselineEntityIndexRecord[]; strings: BaselineStringIndexRecord[] } {
  const entities: BaselineEntityIndexRecord[] = []; const stringRecords: BaselineStringIndexRecord[] = [];
  for (const value of strings) {
    if (value.entityKey === undefined) continue;
    let id = ids.get(value.entityKey);
    if (id === undefined) { id = allocate(); ids.set(value.entityKey, id); entities.push({ baselineKey, localId: id,
      entityKey: value.entityKey, kind: "string", rawEntityId: value.entityId, parentId: null,
      displayName: null, sourcePath: null, flags: 0 }); }
    stringRecords.push({ baselineKey, entityId: id, displayText: value.displayText, decodeStatus: value.decodeStatus });
  }
  for (const value of literals) if (!ids.has(value.entityKey)) {
    const id = allocate(); ids.set(value.entityKey, id); entities.push({ baselineKey, localId: id,
      entityKey: value.entityKey, kind: "literal-array", rawEntityId: value.entityId, parentId: null,
      displayName: null, sourcePath: null, flags: 0 });
  }
  return { entities, strings: stringRecords };
}

function ensureInstructionEntities(baselineKey: string, instructions: readonly RawAbcInstruction[],
                                   ids: Map<string, number>, allocate: () => number): BaselineEntityIndexRecord[] {
  const entities: BaselineEntityIndexRecord[] = [];
  for (const instruction of instructions) for (const operand of instruction.operands) {
    const reference = operand.reference;
    if (reference?.entityKey == null || reference.entityId === null || ids.has(reference.entityKey)) continue;
    const localId = allocate(); ids.set(reference.entityKey, localId);
    entities.push({ baselineKey, localId, entityKey: reference.entityKey,
      kind: entityKindForReference(reference.kind), rawEntityId: reference.entityId,
      parentId: null, displayName: null, sourcePath: null, flags: 0 });
  }
  return entities;
}

function collectInstructionSites(instruction: RawAbcInstruction, ids: Map<string, number>,
                                 output: Map<string, { targetId: number; targetText: string;
                                   relation: ReferenceRelation; values: { pc: number; operandIndex: number }[] }>): void {
  const pc = Number(instruction.pc);
  if (!Number.isSafeInteger(pc) || pc < 0) throw new Error(`Invalid instruction PC: ${instruction.pc}`);
  instruction.operands.forEach((operand, operandIndex) => {
    const reference = operand.reference;
    if (reference?.entityKey === undefined || reference.entityKey === null) return;
    const targetId = ids.get(reference.entityKey);
    if (targetId === undefined) return;
    const relation = relationFor(reference.kind, instruction.opcode.name,
      operand.semantic?.reads ?? false, operand.semantic?.writes ?? false);
    const key = `${targetId}\u0000${relation}`;
    const group = output.get(key) ?? { targetId, targetText: "", relation, values: [] };
    group.values.push({ pc, operandIndex }); output.set(key, group);
  });
}

function relationFor(kind: string, mnemonic: string, reads: boolean, writes: boolean): ReferenceRelation {
  if (kind === "string") return "string";
  if (kind === "literal-array") return "literal-array";
  if (kind === "type") return "class";
  if (kind === "field") return writes && !reads ? "write" : "read";
  if (kind === "method") return /NEWOBJ|CONSTRUCT/.test(mnemonic) ? "construct" : /CALL/.test(mnemonic) ? "call" : "function";
  return "unknown";
}

function entityKindForReference(kind: string): BaselineEntityIndexRecord["kind"] {
  if (kind === "method") return "function";
  if (kind === "type") return "class";
  if (kind === "field" || kind === "string" || kind === "literal-array") return kind;
  return "unknown";
}

function summarize(index: IndexService, baselineKey: string, resumedAt: number): BaselineIndexSummary {
  const baseline = index.baseline(baselineKey)!; const counts = index.baselineCounts(baselineKey);
  return { baselineKey, completedFunctions: baseline.indexedFunctions, totalFunctions: baseline.expectedFunctions,
    ...counts, resumedAt };
}
