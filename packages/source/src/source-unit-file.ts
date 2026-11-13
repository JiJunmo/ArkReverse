import { basename } from "node:path";
import type { SourceUnit, SourceUnitFunction } from "./source-unit-catalog.js";
import type { SourceFileSummary, SourceFunctionSummary } from "./source-project.js";

/** Shared directory-to-file adapter; emittedName is an implementation locator, not a display name. */
export function sourceUnitFile(unit: SourceUnit): SourceFileSummary {
  const fn = (value: SourceUnitFunction, className: string | null): SourceFunctionSummary => ({
    id: value.entityKey, entityId: value.originalEntityId, displayName: value.displayName,
    emittedName: `__ark_impl_${value.originalEntityId}`, status: value.hasBody ? "catalogued" : "no-body",
    reasons: [], blocks: null, operations: null, instructions: value.instructionCount, opaqueOperations: null,
    sourceFileId: unit.sourceUnitKey, sourcePath: unit.logicalPath, symbolName: value.displayName,
    qualifiedName: value.qualifiedName, memberKind: value.memberKind, ...(value.staticMember ? { staticMember: true } : {}), sourceLine: value.sourceLine, className,
  });
  return { id: unit.sourceUnitKey, path: unit.logicalPath, name: basename(unit.logicalPath), moduleName: unit.moduleName,
    ...(unit.moduleRequests === undefined ? {} : { moduleRequests: unit.moduleRequests }),
    pathEvidence: unit.pathEvidence, imports: unit.imports, exports: unit.exports, functionCount: unit.functionCount,
    classes: unit.classes.map(value => ({ id: value.classUnitKey, name: value.displayName,
      constructorFunctionId: value.constructor.entityKey, constructor: fn(value.constructor, value.displayName),
      methods: value.methods.map(method => fn(method, value.displayName)), confidence: value.confidence,
      baseClass: value.baseClass === null ? null : { ...value.baseClass,
        targetClassId: value.baseClass.targetClassUnitKey, targetFunctionId: value.baseClass.targetConstructorKey } })),
    functions: unit.functions.map(value => fn(value, null)), internalFunctions: unit.internalFunctions.map(value => fn(value, null)),
  };
}
