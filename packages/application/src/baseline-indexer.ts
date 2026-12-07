import { createHash } from "node:crypto";
import { AbcRandomAccessSession, createEntityKey, loadBytecodeSemanticsCatalogForVersion,
  readAbcHeader, toRawSnapshotFunction, type RawAbcInstruction, type RawAbcString, type RawFunctionResult } from "@arkreverse/abckit";
import { BASELINE_INDEX_SCHEMA_VERSION, type BaselineEntityIndexRecord, type BaselineStringIndexRecord,
  type BaselineUsageIndexRecord, type IndexService, type ReferenceRelation } from "@arkreverse/index";
import { createBaselineKey } from "@arkreverse/protocol";
import type { RecoveryContextV1 } from "@arkreverse/recover";
import { createModuleExportResolver, createModuleRequestResolver } from '@arkreverse/source';
import { buildRawCfgReferenceGraph, type SirReferenceGraph } from '@arkreverse/sir';
import { createSemanticReferenceAnalyzer, type SemanticUnitFunctionInput } from './semantic-references.js';

export const BASELINE_POLICY_VERSION = 4;

export interface BaselineCatalogFunction {
  readonly originalName?: string;
  readonly memberKind?: string;
  readonly staticMember?: boolean;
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
  readonly moduleName?: string;
  readonly moduleRequests?: readonly string[];
  readonly moduleDeclarations?: readonly { readonly slot: number; readonly rawFunctionEntityKey: string }[];
  readonly sourceUnitKey: string;
  /** Older source-unit catalog v1 files predate this field and used module for every unit. */
  readonly unitKind?: "module" | "record";
  readonly logicalPath: string;
  readonly originalRecordEntityIds?: readonly string[];
  readonly imports: readonly { readonly moduleRequest: string; readonly importedName: string; readonly resolvedModuleName?: string | null;
    readonly kind?: string; readonly recordIndex?: number }[];
  readonly exports: readonly { readonly exportedName: string; readonly moduleRequest: string | null; readonly kind?: string;
    readonly localName?: string | null; readonly localCellIndex?: number | null; readonly importedName?: string | null; readonly resolvedModuleName?: string | null }[];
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
  readonly recoveryContext?: RecoveryContextV1;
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
  readonly unit: BaselineCatalogUnit;
  readonly parentKey: string;
  readonly recordEntityId: string;
}

const BASELINE_FUNCTION_BATCH_SIZE = 1024;
const IPC_READ_CONCURRENCY = 16;
const MAX_UNRESOLVED_MEMBER_CANDIDATES = 8;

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
  const functions = catalogFunctions(catalog, input.recoveryContext);
  if (functions.length !== catalog.counts.functions) {
    throw new Error(`Source-unit catalog function denominator differs: ${functions.length}/${catalog.counts.functions}`);
  }
  const baselineKey = createBaselineKey({ artifactId: catalog.artifactId,
    profileBuildId: input.profileBuildId, parserBuildId: input.parserBuildId,
    catalogSchemaVersion: catalog.schemaVersion, indexSchemaVersion: BASELINE_INDEX_SCHEMA_VERSION,
    baselinePolicyVersion: input.baselinePolicyVersion ?? BASELINE_POLICY_VERSION });
  const previous = index.baseline(baselineKey);
  if (previous !== null && (previous.catalogId !== catalog.catalogId || previous.expectedFunctions !== functions.length)) {
    throw new Error("Existing baseline checkpoint belongs to different catalog inputs");
  }
  if (previous?.state === "complete" && input.resume === true) return summarize(index, baselineKey, previous.checkpointOrdinal);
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
    const semantics = await loadBytecodeSemanticsCatalogForVersion((await readAbcHeader(input.abcPath)).versionText);
    if (!semantics) throw new Error('No semantics catalog for reference analysis');
    const owners = new Map(functions.map(owner => [owner.fn.entityKey, owner]));
    const names = new Map(functions.map(({ fn }) => [fn.originalEntityId, fn.originalName ?? fn.displayName]));
    const constructorToClassKey = new Map(catalog.units.flatMap(unit =>
      unit.classes.map(cls => [cls.constructor.entityKey, cls.classUnitKey] as const)));
    const seenStringIds = new Set<number>();

    const programFor = async (key: string, loaded?: RawFunctionResult): Promise<SirReferenceGraph> => {
      const owner = owners.get(key);
      if (!owner) throw new Error(`Reference target has no function locator: ${key}`);
      input.signal?.throwIfAborted();
      const read = loaded ?? await session!.readFunction(key, input.signal === undefined ? {} : { signal: input.signal });
      const parent = createEntityKey({ artifactId: catalog.artifactId, formatNamespace: session!.formatNamespace,
        entityKind: 'class', rawEntityId: owner.recordEntityId });
      const raw = toRawSnapshotFunction(read.function, parent);
      return buildRawCfgReferenceGraph(raw, semantics, { artifactId: catalog.artifactId,
        profileId: semantics.profileId, moduleName: owner.unit.moduleName ?? '',
        stringsByEntityId: new Map(read.referencedStrings.map(value => [value.entityId, value])),
        functionNamesByEntityId: names }, { validate: false });
    };

    const semanticReferences = createSemanticReferenceAnalyzer(catalog, key => programFor(key), {
      ...(input.recoveryContext === undefined ? {} : { recoveryContext: input.recoveryContext }),
      maxUnresolvedMemberCandidates: MAX_UNRESOLVED_MEMBER_CANDIDATES,
    });

    let batchEntities: BaselineEntityIndexRecord[] = [];
    let batchStrings: BaselineStringIndexRecord[] = [];
    let batchUsages: BaselineUsageIndexRecord[] = [];

    // Group contiguous slices by SourceUnit (`catalogFunctions` preserves unit contiguity)
    // and prefetch the next unit's IPC reads while analyzing & committing the current unit.
    const unitRanges: Array<{ readonly unit: BaselineCatalogUnit; readonly start: number; readonly end: number; readonly bodyKeys: readonly string[] }> = [];
    for (let start = 0; start < functions.length; ) {
      const unit = functions[start]!.unit;
      let end = start + 1;
      while (end < functions.length && functions[end]!.unit === unit) end += 1;
      if (end > resumedAt) {
        const bodyKeys: string[] = [];
        for (let i = start; i < end; i += 1) {
          if (functions[i]!.fn.hasBody) bodyKeys.push(functions[i]!.fn.entityKey);
        }
        unitRanges.push({ unit, start, end, bodyKeys });
      }
      start = end;
    }

    let prefetched: Promise<Map<string, RawFunctionResult>> | null = unitRanges.length > 0
      ? readFunctionsPipelined(session, unitRanges[0]!.bodyKeys, IPC_READ_CONCURRENCY, input.signal)
      : null;

    for (let rangeIndex = 0; rangeIndex < unitRanges.length; rangeIndex += 1) {
      const { unit: currentUnit, start: unitStart, end: unitEnd, bodyKeys } = unitRanges[rangeIndex]!;
      if (input.signal?.aborted === true) {
        prefetched?.catch(() => undefined);
        throw input.signal.reason ?? new Error("Baseline indexing cancelled");
      }

      const loadedByKey = await (prefetched ?? readFunctionsPipelined(session, bodyKeys, IPC_READ_CONCURRENCY, input.signal));
      const nextRange = unitRanges[rangeIndex + 1];
      prefetched = nextRange !== undefined && !Boolean(input.signal?.aborted)
        ? readFunctionsPipelined(session, nextRange.bodyKeys, IPC_READ_CONCURRENCY, input.signal)
        : null;
      prefetched?.catch(() => undefined);

      const unitInputs: SemanticUnitFunctionInput[] = [];
      for (const key of bodyKeys) {
        const loaded = loadedByKey.get(key);
        if (loaded?.function.code) {
          const graph = await programFor(key, loaded);
          unitInputs.push({ functionKey: key, graph });
        }
      }
      const analyzedUnit = unitInputs.length > 0
        ? await semanticReferences.analyzeUnit(unitInputs, currentUnit)
        : { referencesByFunction: new Map(), closureParents: new Map() };

      // Update parentId for newly discovered nested closures when unambiguous.
      for (const [closureKey, parentFnKey] of analyzedUnit.closureParents) {
        const closureLocalId = entityIds.get(closureKey);
        const parentLocalId = entityIds.get(parentFnKey);
        const closureOwner = owners.get(closureKey);
        if (closureLocalId !== undefined && parentLocalId !== undefined && closureOwner !== undefined &&
            closureOwner.parentKey === currentUnit.sourceUnitKey) {
          batchEntities.push({
            baselineKey,
            localId: closureLocalId,
            entityKey: closureKey,
            kind: "function",
            rawEntityId: closureOwner.fn.originalEntityId,
            parentId: parentLocalId,
            displayName: closureOwner.fn.displayName,
            sourcePath: null,
            flags: closureOwner.fn.hasBody ? 1 : 0,
          });
        }
      }

      for (let ordinal = Math.max(unitStart, resumedAt); ordinal < unitEnd; ordinal += 1) {
        input.signal?.throwIfAborted();
        const owner = functions[ordinal]!;
        const sourceId = entityIds.get(owner.fn.entityKey)!;
        const loaded = loadedByKey.get(owner.fn.entityKey);
        if (loaded !== undefined) {
          const sites = new Map<string, { targetId: number; targetText: string; relation: ReferenceRelation;
            values: { pc: number; operandIndex: number }[] }>();
          const added = ensureReferencedEntities(baselineKey, loaded.referencedStrings, loaded.referencedLiteralArrays,
            entityIds, seenStringIds, () => nextEntityId++);
          batchEntities.push(...added.entities);
          batchStrings.push(...added.strings);
          const instructions = loaded.function.code?.decode.instructions ?? [];
          batchEntities.push(...ensureInstructionEntities(baselineKey, instructions, entityIds, () => nextEntityId++));
          for (const instruction of instructions) collectInstructionSites(instruction, entityIds, sites);

          const usageMap = new Map<string, { record: BaselineUsageIndexRecord; pcs: Set<number> }>();
          for (const item of sites.values()) {
            const key = `${item.targetId}\0${item.targetText}\0${item.relation}\0exact`;
            usageMap.set(key, {
              record: { baselineKey, sourceId, targetId: item.targetId, targetText: item.targetText,
                relation: item.relation, certainty: "exact", sites: [...item.values] },
              pcs: new Set(item.values.map(v => v.pc)),
            });
          }

          const addSemanticEdge = (targetId: number, targetText: string, relation: ReferenceRelation,
                                   certainty: BaselineUsageIndexRecord["certainty"], pc: number) => {
            const key = `${targetId}\0${targetText}\0${relation}\0${certainty}`;
            const existing = usageMap.get(key);
            if (existing !== undefined) {
              if (!existing.pcs.has(pc)) {
                existing.pcs.add(pc);
                (existing.record.sites as { pc: number; operandIndex: number }[]).push({ pc, operandIndex: -1 });
              }
            } else {
              usageMap.set(key, {
                record: { baselineKey, sourceId, targetId, targetText, relation, certainty,
                  sites: [{ pc, operandIndex: -1 }] },
                pcs: new Set([pc]),
              });
            }
          };

          const unitRefs = analyzedUnit.referencesByFunction.get(owner.fn.entityKey) ?? [];
          for (const reference of unitRefs) {
            const targetId = reference.targetKey === null ? 0 : entityIds.get(reference.targetKey);
            if (targetId === undefined) throw new Error(`Semantic reference target is absent: ${reference.targetKey}`);
            addSemanticEdge(targetId, reference.targetText, reference.relation, reference.certainty, reference.pc);

            // Mirror `construct` and class `read` edges onto `classUnitKey` so querying a Class entity directly
            // returns `new Foo()` and static/class reads in addition to `extends`.
            if (reference.targetKey !== null && (reference.relation === "construct" || reference.relation === "read")) {
              const classUnitKey = constructorToClassKey.get(reference.targetKey);
              const classTargetId = classUnitKey ? entityIds.get(classUnitKey) : undefined;
              if (classTargetId !== undefined && classTargetId !== targetId) {
                addSemanticEdge(classTargetId, reference.targetText, reference.relation, reference.certainty, reference.pc);
              }
            }
          }
          for (const { record } of usageMap.values()) batchUsages.push(record);
        }

        const completedFunctions = ordinal + 1;
        if (completedFunctions % checkpointBatchSize === 0 || completedFunctions === functions.length) {
          index.commitBaselineBatch(baselineKey, { entities: batchEntities, strings: batchStrings, usages: batchUsages },
            completedFunctions, completedFunctions);
          batchEntities = [];
          batchStrings = [];
          batchUsages = [];
          onProgress?.({ baselineKey, completedFunctions, totalFunctions: functions.length });
        }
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

async function readFunctionsPipelined(
  session: AbcRandomAccessSession,
  keys: readonly string[],
  concurrency: number,
  signal?: AbortSignal,
): Promise<Map<string, RawFunctionResult>> {
  const results = new Map<string, RawFunctionResult>();
  if (keys.length === 0) return results;
  let cursor = 0;
  const workerCount = Math.min(concurrency, keys.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < keys.length) {
      if (signal?.aborted === true) throw signal.reason ?? new Error("Baseline indexing cancelled");
      const key = keys[cursor++]!;
      const loaded = await session.readFunction(key, signal === undefined ? {} : { signal });
      results.set(key, loaded);
    }
  });
  await Promise.all(workers);
  return results;
}

function catalogFunctions(catalog: BaselineCatalogInput, recoveryContext?: RecoveryContextV1): FunctionOwner[] {
  const values: FunctionOwner[] = [];
  const allKnownFnKeys = new Set(catalog.units.flatMap(u => [
    ...u.functions.map(f => f.entityKey),
    ...u.internalFunctions.map(f => f.entityKey),
    ...u.classes.flatMap(c => [c.constructor.entityKey, ...c.methods.map(m => m.entityKey)]),
  ]));
  const contextClosureOwner = new Map<string, string>();
  for (const summary of recoveryContext?.functions ?? []) {
    const owners = [...new Set(summary.definitionSites.map(s => s.ownerRawEntityKey).filter(k => allKnownFnKeys.has(k)))];
    if (owners.length === 1 && owners[0] !== summary.rawEntityKey) {
      contextClosureOwner.set(summary.rawEntityKey, owners[0]!);
    }
  }
  for (const unit of catalog.units) {
    const unitRecordEntityId = unit.originalRecordEntityIds?.length === 1
      ? unit.originalRecordEntityIds[0]
      : undefined;
    const add = (fn: BaselineCatalogFunction, parentKey: string): void => {
      const recordEntityId = fn.originalRecordEntityId ?? unitRecordEntityId;
      if (recordEntityId === undefined) {
        throw new Error(`Catalog function lacks an unambiguous record locator: ${fn.entityKey}`);
      }
      values.push({ fn, unit, parentKey, recordEntityId });
    };
    for (const sourceClass of unit.classes) {
      add(sourceClass.constructor, sourceClass.classUnitKey);
      for (const fn of sourceClass.methods) add(fn, sourceClass.classUnitKey);
    }
    for (const fn of unit.functions) add(fn, unit.sourceUnitKey);
    for (const fn of unit.internalFunctions) {
      add(fn, contextClosureOwner.get(fn.entityKey) ?? unit.sourceUnitKey);
    }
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
  const entities: BaselineEntityIndexRecord[] = [];
  const ids = new Map<string, number>();
  let next = 1;
  const add = (entityKey: string, kind: BaselineEntityIndexRecord["kind"], rawEntityId: string | null,
    parentKey: string | null, name: string | null, path: string | null, flags = 0) => {
    const existing = ids.get(entityKey);
    if (existing !== undefined) return existing;
    const localId = next++;
    ids.set(entityKey, localId);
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
  // Ensure initial INSERTs only reference already-created `localId`s (`parentId < localId`) to satisfy
  // SQLite's self-referencing foreign key on `baseline_entities(baseline_id, parent_id)`, then append
  // second-pass updates for any closure whose enclosing function received a larger `localId`.
  const deferredParentUpdates: BaselineEntityIndexRecord[] = [];
  for (const owner of functions) {
    const immediateParentKey = ids.has(owner.parentKey) ? owner.parentKey : owner.unit.sourceUnitKey;
    const localId = add(owner.fn.entityKey, "function", owner.fn.originalEntityId,
      immediateParentKey, owner.fn.displayName, null, owner.fn.hasBody ? 1 : 0);
    if (immediateParentKey !== owner.parentKey) {
      deferredParentUpdates.push(entities[localId - 1]!);
    }
  }
  for (const record of deferredParentUpdates) {
    const owner = functions.find(item => item.fn.entityKey === record.entityKey);
    const parentId = owner ? ids.get(owner.parentKey) : undefined;
    if (parentId !== undefined && parentId !== record.parentId) {
      entities.push({ ...record, parentId });
    }
  }
  const usages: BaselineUsageIndexRecord[] = [];
  const resolveExport = createModuleExportResolver(catalog.units);
  const resolveRequest = createModuleRequestResolver(catalog.units.flatMap(unit => unit.moduleName ? [unit.moduleName] : []));
  for (const unit of catalog.units) {
    const unitId = ids.get(unit.sourceUnitKey)!;
    for (const sourceClass of unit.classes) {
      const target = sourceClass.baseClass?.targetClassUnitKey;
      if (target !== null && target !== undefined && ids.has(target)) usages.push({ baselineKey,
        sourceId: ids.get(sourceClass.classUnitKey)!, targetId: ids.get(target)!, targetText: "", relation: "extends",
        certainty: sourceClass.baseClass!.certainty, sites: [{ pc: 0, operandIndex: -1 }] });
    }
    for (const [ordinal, item] of unit.imports.entries()) {
      const displayName = `${item.moduleRequest}:${item.importedName}`;
      const targetId = add(bindingKey("import", unit.sourceUnitKey, item.moduleRequest, item.importedName), "binding", null,
        null, displayName, null);
      usages.push({ baselineKey, sourceId: unitId, targetId, targetText: "", relation: "import", certainty: "exact",
        sites: [{ pc: item.recordIndex ?? ordinal, operandIndex: -1 }] });
      const module = item.resolvedModuleName ?? resolveRequest(unit.moduleName ?? '', item.moduleRequest);
      if (module) for (const target of resolveExport(module, item.importedName)) {
        const entityId = ids.get(target.entityKey);
        if (entityId !== undefined) usages.push({ baselineKey, sourceId: unitId, targetId: entityId, targetText: '',
          relation: 'import', certainty: target.certainty, sites: [{ pc: item.recordIndex ?? ordinal, operandIndex: -1 }] });
        const classId = target.classUnitKey ? ids.get(target.classUnitKey) : undefined;
        if (classId !== undefined && classId !== entityId) usages.push({ baselineKey, sourceId: unitId, targetId: classId, targetText: '',
          relation: 'import', certainty: target.certainty, sites: [{ pc: item.recordIndex ?? ordinal, operandIndex: -1 }] });
      }
    }
    for (const [ordinal, item] of unit.exports.entries()) {
      const displayName = item.moduleRequest === null ? item.exportedName : `${item.moduleRequest}:${item.exportedName}`;
      const targetId = add(bindingKey("export", unit.sourceUnitKey, item.moduleRequest, item.exportedName), "binding", null,
        null, displayName, null);
      usages.push({ baselineKey, sourceId: unitId, targetId, targetText: "", relation: "export", certainty: "exact",
        sites: [{ pc: ordinal, operandIndex: -1 }] });
      if (unit.moduleName) for (const target of resolveExport(unit.moduleName, item.exportedName)) {
        const entityId = ids.get(target.entityKey);
        if (entityId !== undefined) usages.push({ baselineKey, sourceId: unitId, targetId: entityId, targetText: '',
          relation: 'export', certainty: target.certainty, sites: [{ pc: ordinal, operandIndex: -1 }] });
        const classId = target.classUnitKey ? ids.get(target.classUnitKey) : undefined;
        if (classId !== undefined && classId !== entityId) usages.push({ baselineKey, sourceId: unitId, targetId: classId, targetText: '',
          relation: 'export', certainty: target.certainty, sites: [{ pc: ordinal, operandIndex: -1 }] });
      }
    }
  }
  const merged = new Map<string, BaselineUsageIndexRecord>();
  for (const usage of usages) {
    const key = `${usage.sourceId}\0${usage.targetId}\0${usage.targetText}\0${usage.relation}\0${usage.certainty}`;
    const previous = merged.get(key);
    merged.set(key, previous ? { ...previous, sites: [...new Map([...previous.sites, ...usage.sites]
      .map(site => [`${site.pc}:${site.operandIndex}`, site])).values()] } : usage);
  }
  return { entities, usages: [...merged.values()] };
}

function bindingKey(relation: "import" | "export", owner: string, moduleRequest: string | null, name: string): string {
  const digest = createHash("sha256").update(JSON.stringify([relation, owner, moduleRequest, name])).digest("hex");
  return `baseline-binding:v1:sha256:${digest}`;
}

function ensureReferencedEntities(baselineKey: string, strings: readonly RawAbcString[],
                                  literals: readonly { readonly entityId: string; readonly entityKey: string }[],
                                  ids: Map<string, number>, seenStringIds: Set<number>, allocate: () => number): {
  entities: BaselineEntityIndexRecord[]; strings: BaselineStringIndexRecord[] } {
  const entities: BaselineEntityIndexRecord[] = [];
  const stringRecords: BaselineStringIndexRecord[] = [];
  for (const value of strings) {
    if (value.entityKey === undefined) continue;
    let id = ids.get(value.entityKey);
    if (id === undefined) {
      id = allocate();
      ids.set(value.entityKey, id);
      entities.push({ baselineKey, localId: id,
        entityKey: value.entityKey, kind: "string", rawEntityId: value.entityId, parentId: null,
        displayName: null, sourcePath: null, flags: 0 });
    }
    if (!seenStringIds.has(id)) {
      seenStringIds.add(id);
      stringRecords.push({ baselineKey, entityId: id, displayText: value.displayText, decodeStatus: value.decodeStatus });
    }
  }
  for (const value of literals) if (!ids.has(value.entityKey)) {
    const id = allocate();
    ids.set(value.entityKey, id);
    entities.push({ baselineKey, localId: id,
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
    const localId = allocate();
    ids.set(reference.entityKey, localId);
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
    group.values.push({ pc, operandIndex });
    output.set(key, group);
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
  const baseline = index.baseline(baselineKey)!;
  const counts = index.baselineCounts(baselineKey);
  return { baselineKey, completedFunctions: baseline.indexedFunctions, totalFunctions: baseline.expectedFunctions,
    ...counts, resumedAt };
}
