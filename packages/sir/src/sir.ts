import { canonicalHash, compareText } from "./canonical.js";
import type { ImportedFunction, ImportedGraphV1, SirFunction, SirOperation, SirProgramV1, SirValue } from "./model.js";
import { computeSirCoverage, validateImportedGraph, validateSirProgram } from "./validate.js";

export function buildSir(imported: ImportedGraphV1): SirProgramV1 {
  const importedErrors = validateImportedGraph(imported);
  if (importedErrors.length > 0) throw new Error(`Cannot build SIR from invalid imported graph: ${importedErrors.join("; ")}`);

  const functions = buildSirFunctions(imported.functions);
  const coverage = computeSirCoverage(functions, imported.originSets);
  const unsigned = {
    schemaVersion: 1 as const, kind: "sir-program" as const, canonicalization: "canonical-json-v1" as const,
    artifactId: imported.artifactId, sourceKind: imported.sourceKind,
    sourceGraphSnapshotId: imported.sourceGraphSnapshotId,
    sourceBytecodeCfgSnapshotId: imported.sourceBytecodeCfgSnapshotId,
    sourceRawSnapshotId: imported.sourceRawSnapshotId, importedGraphId: imported.importedGraphId,
    profileId: imported.profileId, status: imported.status, semantics: "unlowered" as const, functions,
    originSets: imported.originSets, coverage,
  };
  const result: SirProgramV1 = { ...unsigned, sirId: canonicalHash(unsigned) };
  const errors = validateSirProgram(result);
  if (errors.length > 0) throw new Error(`SIR invariant failure: ${errors.join("; ")}`);
  return result;
}

export function buildSirFunctions(functions: readonly ImportedFunction[]): SirFunction[] {
  return functions.map((source): SirFunction => {
    const valueId = (nodeId: string) => `${nodeId}:value`;
    const operationId = (nodeId: string) => `${nodeId}:op`;
    const nodeById = new Map(source.nodes.map((node) => [node.nodeId, node]));
    const blockByNode = new Map(source.blocks.flatMap((block) => block.nodeIds.map((id) => [id, block.blockId] as const)));
    const operations: SirOperation[] = source.blocks.flatMap((block) => block.nodeIds.map((id, order) => {
      const node = nodeById.get(id)!;
      return {
        operationId: operationId(id), sourceNodeId: id, blockId: block.blockId, order,
        kind: "ImportedOpcode" as const, opcode: node.opcode,
        conditionCode: node.conditionCode,
        operandValueIds: node.inputNodeIds.map(valueId),
        operandRoles: node.inputNodeIds.map((_, index) => `input${index}`), resultValueIds: [valueId(id)],
        immediates: node.immediates, payload: node.payload,
        phiOperands: node.phiInputs.map((input) => ({
          operandIndex: input.inputIndex,
          valueId: valueId(input.inputNodeId),
          kind: input.kind,
          edgeId: input.edgeId,
          throwableOperationId: input.throwableNodeId === null ? null : operationId(input.throwableNodeId),
          status: input.status,
        })),
        semanticStatus: "unlowered" as const,
        effects: { reads: ["unknown"] as const, writes: ["unknown"] as const,
          mayInvokeUserCode: true, mayThrow: true, maySuspend: true, allocatesIdentity: true, orderBarrier: true },
        lowering: { ruleId: "imported-unlowered", catalogOpcodeName: node.opcode.name,
          catalogSemanticsStatus: "unavailable" as const,
          reason: "Semantic lowering has not run; the imported operation is a full ordering barrier." },
        originSetIds: [node.originSetId],
      };
    }));
    const values: SirValue[] = source.nodes.map((node) => ({
      valueId: valueId(node.nodeId), sourceNodeId: node.nodeId, typeId: node.typeId,
      definingOperationId: operationId(node.nodeId), userOperationIds: node.userNodeIds.map(operationId),
    })).sort((left, right) => compareText(left.valueId, right.valueId));
    return {
      functionId: source.functionId, graphRevision: 0, rawFunctionEntityKey: source.rawFunctionEntityKey,
      moduleName: source.moduleName, name: source.name, role: source.role, target: source.target,
      importStatus: source.importStatus, semantics: "unlowered",
      entryBlockId: source.entryBlockId, endBlockId: source.endBlockId,
      parameterValueIds: source.parameterNodeIds.map(valueId),
      ...(source.exceptionRegions === undefined ? {} : {exceptionRegions: source.exceptionRegions}),
      blocks: source.blocks.map((block) => ({
        blockId: block.blockId, rpoIndex: block.rpoIndex,
        immediateDominatorBlockId: block.immediateDominatorBlockId, flags: block.flags,
        predecessorEdgeIds: block.predecessorEdgeIds, successorEdgeIds: block.successorEdgeIds,
        operationIds: block.nodeIds.map(operationId),
      })),
      edges: source.edges,
      operations,
      values,
    };
  });
}

export function graphSnapshotToSir(snapshot: import("@arkreverse/abckit").GraphSnapshotV1): SirProgramV1 {
  return buildSir(importedGraphAdapter(snapshot));
}

import { importGraphSnapshot as importedGraphAdapter } from "./import-graph.js";
