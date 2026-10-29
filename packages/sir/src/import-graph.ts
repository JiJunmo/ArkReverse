import type { GraphSnapshotV1 } from "@arkreverse/abckit";
import { canonicalHash, compareText } from "./canonical.js";
import type { ImportedBlock, ImportedEdge, ImportedFunction, ImportedGraphV1, ImportedNode,
  SirOriginSet } from "./model.js";
import { validateImportedGraph, validateSourceGraph } from "./validate.js";

export function importGraphSnapshot(snapshot: GraphSnapshotV1): ImportedGraphV1 {
  const sourceErrors = validateSourceGraph(snapshot);
  if (sourceErrors.length > 0) {
    throw new Error(`Cannot import invalid Graph Snapshot: ${sourceErrors.join("; ")}`);
  }

  const origins = new Map<string, SirOriginSet>();
  const functions = snapshot.functions.map((source): ImportedFunction => {
    const edges: ImportedEdge[] = source.edges.map((edge) => ({
      edgeId: edge.edgeKey,
      fromBlockId: edge.fromBlockKey,
      toBlockId: edge.toBlockKey,
      successorIndex: edge.successorIndex,
      kind: edge.kind,
      evidence: edge.evidence,
    })).sort((left, right) => compareText(left.edgeId, right.edgeId));

    const nodes: ImportedNode[] = [];
    const blocks: ImportedBlock[] = [...source.basicBlocks]
      .sort((left, right) => left.rpoIndex - right.rpoIndex || left.id - right.id)
      .map((block) => {
        for (const node of block.instructions) {
          const unsignedOrigin = {
            artifactId: snapshot.artifact.artifactId,
            functionEntityKey: node.origin.rawFunctionEntityKey,
            instructionEntityKeys: [...node.origin.rawInstructionKeys],
            pcRanges: node.origin.rawPcRanges.map((range) => ({ ...range })),
            precision: node.origin.precision.replace("-", "_") as SirOriginSet["precision"],
            pass: "import-graph-v1" as const,
            parentOriginSetIds: [] as readonly string[],
            transform: node.origin.transform,
            reason: node.origin.reason,
          };
          const originSetId = canonicalHash(unsignedOrigin);
          origins.set(originSetId, { originSetId, ...unsignedOrigin });
          nodes.push({
            nodeId: node.nodeKey,
            backendId: node.id,
            opcode: { isa: source.isa, value: node.opcode, name: node.opcodeName },
            conditionCode: node.conditionCode,
            typeId: node.typeId,
            inputNodeIds: node.inputs.map((id) => `${source.functionGraphKey}:ir:${id}`),
            userNodeIds: node.users.map((id) => `${source.functionGraphKey}:ir:${id}`),
            immediates: node.immediates.map((value, index) => ({
              index, value, bitWidth: node.immediateBitWidths[index]!,
            })),
            payload: { status: node.payload.status, values: node.payload.values.map((value) => ({ ...value })),
              unavailableReason: node.payload.unavailableReason },
            phiInputs: node.phiInputs.map((input) => ({
              inputIndex: input.inputIndex,
              inputNodeId: input.inputNodeKey,
              kind: input.kind,
              predecessorBlockId: input.predecessorBlockKey,
              edgeId: input.edgeKey,
              throwableNodeId: input.throwableNodeKey,
              status: input.status,
              evidence: input.evidence,
              reason: input.reason,
            })),
            originSetId,
          });
        }
        const predecessorEdgeIds = edges.filter((edge) => edge.toBlockId === block.blockKey)
          .map((edge) => edge.edgeId).sort(compareText);
        const successorEdgeIds = edges.filter((edge) => edge.fromBlockId === block.blockKey)
          .sort((left, right) => left.successorIndex - right.successorIndex || compareText(left.edgeId, right.edgeId))
          .map((edge) => edge.edgeId);
        return {
          blockId: block.blockKey,
          backendId: block.id,
          rpoIndex: block.rpoIndex,
          immediateDominatorBlockId: block.immediateDominatorId === null ? null
            : `${source.functionGraphKey}:bb:${block.immediateDominatorId}`,
          flags: { ...block.flags },
          predecessorEdgeIds,
          successorEdgeIds,
          nodeIds: block.instructions.map((node) => node.nodeKey),
        };
      });
    const complete = source.graphStatus === "decoded" && source.validation.status === "valid" &&
      source.binding.status === "bound" && source.phiInputEdgeBinding.status !== "partial";
    return {
      functionId: source.functionGraphKey,
      rawFunctionEntityKey: source.binding.rawFunctionEntityKey,
      moduleName: source.moduleName,
      name: source.name,
      role: source.role,
      target: source.isa,
      importStatus: complete ? "complete" : "partial",
      entryBlockId: source.entryBlockId === null ? null : `${source.functionGraphKey}:bb:${source.entryBlockId}`,
      endBlockId: source.endBlockId === null ? null : `${source.functionGraphKey}:bb:${source.endBlockId}`,
      parameterNodeIds: source.parameterIds.map((id) => `${source.functionGraphKey}:ir:${id}`),
      blocks,
      edges,
      nodes,
    };
  }).sort((left, right) => compareText(left.functionId, right.functionId));

  const status = functions.every((item) => item.importStatus === "complete") ? "complete" as const : "partial" as const;
  const unsigned = {
    schemaVersion: 1 as const,
    kind: "imported-graph" as const,
    canonicalization: "canonical-json-v1" as const,
    artifactId: snapshot.artifact.artifactId,
    sourceKind: "abckit-graph" as const,
    sourceGraphSnapshotId: snapshot.snapshotId,
    sourceBytecodeCfgSnapshotId: null,
    sourceRawSnapshotId: snapshot.rawSnapshotId,
    profileId: snapshot.producer.profileId,
    status,
    functions,
    originSets: [...origins.values()].sort((left, right) => compareText(left.originSetId, right.originSetId)),
  };
  const result: ImportedGraphV1 = { ...unsigned, importedGraphId: canonicalHash(unsigned) };
  const errors = validateImportedGraph(result);
  if (errors.length > 0) throw new Error(`Imported graph invariant failure: ${errors.join("; ")}`);
  return result;
}
