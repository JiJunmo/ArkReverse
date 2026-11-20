import { createHash } from "node:crypto";
import { createSourceUnitKey, type SourceUnitKey } from "@arkreverse/protocol";
import { sourceUnitFile } from "./source-unit-file.js";
import { linkCatalogBaseClasses } from './module-bindings.js';
import type { FunctionSummary } from "./model.js";
import {
  buildSourceProjectTree, createSourceMemberEvidence,
  type RecoveryContextInput,
  type SourceBaseClassSummary,
  type SourceFunctionSummary,
  type SourceMemberKind,
} from "./source-project.js";

export interface RawSourceUnitClassInput {
  readonly entityId: string;
  readonly name: string;
  readonly module: boolean;
}

export interface RawSourceUnitFunctionInput {
  readonly entityId: string;
  readonly entityKey: string;
  readonly classEntityId: string;
  readonly name: string;
  readonly hasBody: boolean;
  readonly instructionCount: number;
  readonly totalCodeBytes: string;
  readonly debug?: {
    readonly sourceFile: string | null;
    readonly lineStart: number | null;
  };
}

export interface SourceUnitCatalogBuildInput {
  readonly artifactId: string;
  readonly rawSnapshotId: string;
  readonly recoveryContextId: string | null;
  readonly classes: readonly RawSourceUnitClassInput[];
  readonly functions: readonly RawSourceUnitFunctionInput[];
  readonly context: RecoveryContextInput | null;
}

export interface SourceUnitFunction {
  readonly staticMember?: boolean;
  readonly entityKey: string;
  readonly originalEntityId: string;
  readonly originalRecordEntityId: string;
  readonly originalName: string;
  readonly displayName: string;
  readonly qualifiedName: string;
  readonly memberKind: SourceMemberKind;
  readonly sourceLine: number | null;
  readonly hasBody: boolean;
  readonly instructionCount: number;
  readonly totalCodeBytes: string;
}

export interface SourceUnitBaseClass {
  readonly importSlot?: number;
  readonly kind: SourceBaseClassSummary["kind"];
  readonly displayName: string | null;
  readonly targetClassUnitKey: SourceUnitKey | null;
  readonly targetConstructorKey: string | null;
  readonly certainty: SourceBaseClassSummary["certainty"];
  readonly evidenceOperationId: string | null;
}

export interface SourceUnitClass {
  readonly classUnitKey: SourceUnitKey;
  readonly displayName: string;
  readonly constructor: SourceUnitFunction;
  readonly methods: readonly SourceUnitFunction[];
  readonly confidence: "exact" | "recovered";
  readonly baseClass: SourceUnitBaseClass | null;
}

export interface SourceUnit {
  readonly moduleDeclarations?: readonly { readonly slot: number; readonly rawFunctionEntityKey: string }[];
  readonly sourceUnitKey: SourceUnitKey;
  readonly unitKind: "module" | "record";
  /** Raw ABC record IDs that own the functions in this output unit. */
  readonly originalRecordEntityIds: readonly string[];
  /** Raw module-binding record. It is distinct from a function-owning record in some ABCs. */
  readonly moduleRecordEntityId?: string | null;
  readonly logicalPath: string;
  readonly moduleName: string;
  readonly pathEvidence: "debug" | "module" | "synthetic";
  readonly moduleRequests?: readonly string[];
  readonly imports: RecoveryContextInput["modules"][number]["imports"];
  readonly exports: RecoveryContextInput["modules"][number]["exports"];
  readonly classes: readonly SourceUnitClass[];
  readonly functions: readonly SourceUnitFunction[];
  readonly internalFunctions: readonly SourceUnitFunction[];
  readonly functionCount: number;
}

export interface SourceUnitCatalogV1 {
  readonly schemaVersion: 1;
  readonly kind: "source-unit-catalog";
  readonly catalogId: string;
  readonly artifactId: string;
  readonly rawSnapshotId: string;
  readonly recoveryContextId: string | null;
  readonly status: "complete" | "partial";
  readonly enumerationComplete: boolean;
  readonly counts: {
    readonly rawRecords: number;
    readonly sourceUnits: number;
    readonly classes: number;
    readonly functions: number;
    readonly assignedFunctions: number;
  };
  readonly units: readonly SourceUnit[];
}

/** Refresh persisted summaries from available typed facts. No instructions are
 * decoded, identities regrouped or annotations copied into the immutable catalog. */
export function refreshCatalogMemberEvidence(catalog: SourceUnitCatalogV1, context: RecoveryContextInput): SourceUnitCatalogV1 {
  let changed = false;
  const applyMembers = createSourceMemberEvidence(context);
  const modules = new Map(context.modules.map(module => [module.moduleName, module]));
  const units = catalog.units.map(unit => {
    const file = applyMembers(sourceUnitFile(unit));
    const members = new Map(file.classes.flatMap(cls => cls.methods.map(fn => [fn.id, fn] as const)));
    const classes = unit.classes.map(cls => ({ ...cls, methods: cls.methods.map(fn => {
      const fact = members.get(fn.entityKey);
      if (!fact || fact.symbolName === fn.displayName && fact.memberKind === fn.memberKind && !!fact.staticMember === !!fn.staticMember) return fn;
      changed = true;
      return { ...fn, displayName: fact.symbolName, memberKind: fact.memberKind, staticMember: !!fact.staticMember };
    }) }));
    const declarations = modules.get(unit.moduleName)?.declarations;
    if (declarations && JSON.stringify(declarations) !== JSON.stringify(unit.moduleDeclarations)) changed = true;
    return { ...unit, ...(declarations ? { moduleDeclarations: declarations } : {}), classes };
  });
  const linked = linkCatalogBaseClasses(units);
  if (!changed && linked.every((unit, i) => unit.imports === units[i]!.imports && unit.exports === units[i]!.exports &&
    unit.classes.every((cls, j) => cls.baseClass === units[i]!.classes[j]!.baseClass))) return catalog;
  const { catalogId: _old, ...unsigned } = { ...catalog, units: linked };
  return { ...unsigned, catalogId: canonicalHash(unsigned) };
}

/**
 * Builds the navigable source directory without reading SIR or generating JavaScript text.
 * Every displayed and recovered name retains the original raw function identity beside it.
 */
export function buildSourceUnitCatalog(input: SourceUnitCatalogBuildInput): SourceUnitCatalogV1 {
  const rawByKey = new Map<string, RawSourceUnitFunctionInput>();
  const rawClassesById = new Map(input.classes.map((item) => [item.entityId, item]));
  for (const fn of input.functions) {
    if (rawByKey.has(fn.entityKey)) throw new Error(`Duplicate raw function key: ${fn.entityKey}`);
    rawByKey.set(fn.entityKey, fn);
  }
  const functions: FunctionSummary[] = input.functions.map((fn) => ({
    id: fn.entityKey,
    entityId: fn.entityId,
    displayName: fn.name,
    emittedName: `__ark_impl_${fn.entityId}`,
    status: "catalogued",
    reasons: [],
    blocks: null,
    operations: null,
    instructions: fn.instructionCount,
    opaqueOperations: null,
  }));
  const tree = buildSourceProjectTree({
    functions,
    debug: input.functions.map((fn) => ({
      functionKey: fn.entityKey,
      sourceFile: fn.debug?.sourceFile ?? null,
      lineStart: fn.debug?.lineStart ?? null,
    })),
    context: input.context,
  });

  const classKeys = new Map<string, SourceUnitKey>();
  for (const file of tree.files) {
    for (const sourceClass of file.classes) {
      classKeys.set(sourceClass.id, createSourceUnitKey({
        artifactId: input.artifactId,
        kind: "class",
        originalLocator: sourceClass.constructorFunctionId,
      }));
    }
  }

  const assigned = new Set<string>();
  const units = tree.files.map((file): SourceUnit => {
    const fileFunctions = uniqueSourceFunctions([
      ...file.classes.flatMap((sourceClass) => [sourceClass.constructor, ...sourceClass.methods]),
      ...file.functions,
      ...file.internalFunctions,
    ]);
    const recordIds = [...new Set(fileFunctions.map((fn) => requiredRaw(rawByKey, fn.id).classEntityId))]
      .sort(compareDecimal);
    if (recordIds.length === 0) throw new Error(`Source file contains no raw functions: ${file.path}`);
    const originalLocator = recordIds.length === 1
      ? `record:${recordIds[0]}`
      : `record-set:${recordIds.join(",")}`;
    const unitKind = recordIds.every((id) => rawClassesById.get(id)?.module === true) ? "module" : "record";
    const sourceUnitKey = createSourceUnitKey({
      artifactId: input.artifactId,
      kind: unitKind,
      originalLocator,
    });
    for (const fn of fileFunctions) {
      if (assigned.has(fn.id)) throw new Error(`Raw function is assigned more than once: ${fn.id}`);
      assigned.add(fn.id);
    }
    const sourceClasses = file.classes.map((sourceClass): SourceUnitClass => {
      const classUnitKey = classKeys.get(sourceClass.id);
      if (classUnitKey === undefined) throw new Error(`Source class key is missing: ${sourceClass.id}`);
      return {
        classUnitKey,
        displayName: sourceClass.name,
        constructor: catalogFunction(sourceClass.constructor, rawByKey),
        methods: sourceClass.methods.map((fn) => catalogFunction(fn, rawByKey)),
        confidence: sourceClass.confidence,
        baseClass: sourceClass.baseClass === null ? null : {
          kind: sourceClass.baseClass.kind,
          ...(sourceClass.baseClass.importSlot === undefined ? {} : { importSlot: sourceClass.baseClass.importSlot }),
          displayName: sourceClass.baseClass.displayName,
          targetClassUnitKey: sourceClass.baseClass.targetClassId === null
            ? null
            : classKeys.get(sourceClass.baseClass.targetClassId) ?? null,
          targetConstructorKey: sourceClass.baseClass.targetFunctionId,
          certainty: sourceClass.baseClass.certainty,
          evidenceOperationId: sourceClass.baseClass.evidenceOperationId,
        },
      };
    });
    return {
      sourceUnitKey,
      ...(input.context?.modules.find(item => item.moduleName === file.moduleName)?.declarations ?
        { moduleDeclarations: input.context.modules.find(item => item.moduleName === file.moduleName)!.declarations } : {}),
      unitKind,
      originalRecordEntityIds: recordIds,
      moduleRecordEntityId: input.context?.modules.find((item) => item.moduleName === file.moduleName)
        ?.moduleRecordEntityId ?? null,
      logicalPath: file.path,
      moduleName: file.moduleName,
      pathEvidence: file.pathEvidence,
      ...(file.moduleRequests === undefined ? {} : { moduleRequests: file.moduleRequests }),
      imports: file.imports,
      exports: file.exports,
      classes: sourceClasses,
      functions: file.functions.map((fn) => catalogFunction(fn, rawByKey)),
      internalFunctions: file.internalFunctions.map((fn) => catalogFunction(fn, rawByKey)),
      functionCount: file.functionCount,
    };
  }).sort((left, right) => left.logicalPath.localeCompare(right.logicalPath));

  const enumerationComplete = assigned.size === input.functions.length && tree.unassignedFunctions === 0;
  if (!enumerationComplete) {
    const missing = input.functions.filter((fn) => !assigned.has(fn.entityKey));
    if (missing.length > 0) throw new Error(`Source-unit catalog omitted ${missing.length} raw functions`);
  }
  const counts = {
    rawRecords: input.classes.length,
    sourceUnits: units.length,
    classes: units.reduce((count, unit) => count + unit.classes.length, 0),
    functions: input.functions.length,
    assignedFunctions: assigned.size,
  };
  const unsigned = {
    schemaVersion: 1 as const,
    kind: "source-unit-catalog" as const,
    artifactId: input.artifactId,
    rawSnapshotId: input.rawSnapshotId,
    recoveryContextId: input.recoveryContextId,
    status: enumerationComplete && input.context !== null ? "complete" as const : "partial" as const,
    enumerationComplete,
    counts,
    units: linkCatalogBaseClasses(units),
  };
  return { ...unsigned, catalogId: canonicalHash(unsigned) };
}

function catalogFunction(
  fn: SourceFunctionSummary,
  rawByKey: ReadonlyMap<string, RawSourceUnitFunctionInput>,
): SourceUnitFunction {
  const raw = requiredRaw(rawByKey, fn.id);
  return {
    entityKey: raw.entityKey,
    originalEntityId: raw.entityId,
    originalRecordEntityId: raw.classEntityId,
    originalName: raw.name,
    displayName: fn.symbolName,
    qualifiedName: fn.qualifiedName,
    memberKind: fn.memberKind,
    ...(fn.staticMember ? { staticMember: true } : {}),
    sourceLine: fn.sourceLine,
    hasBody: raw.hasBody,
    instructionCount: raw.instructionCount,
    totalCodeBytes: raw.totalCodeBytes,
  };
}

function requiredRaw(
  rawByKey: ReadonlyMap<string, RawSourceUnitFunctionInput>,
  key: string,
): RawSourceUnitFunctionInput {
  const raw = rawByKey.get(key);
  if (raw === undefined) throw new Error(`Source tree refers to an unknown raw function: ${key}`);
  return raw;
}

function uniqueSourceFunctions(values: readonly SourceFunctionSummary[]): SourceFunctionSummary[] {
  return [...new Map(values.map((fn) => [fn.id, fn])).values()];
}

function compareDecimal(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalHash(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Catalog canonical JSON cannot encode a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Readonly<Record<string, unknown>>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new Error(`Catalog canonical JSON cannot encode ${typeof value}`);
}
