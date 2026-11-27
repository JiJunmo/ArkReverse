import type { GraphSnapshotV1 } from "@arkreverse/abckit";
import { isCrossBlockImmutableLeaf } from "./expression-policy.js";
import type { SirAnalysisV1 } from "./analysis-model.js";
import type { SirScheduleV1 } from "./schedule-model.js";
import { canonicalHash, canonicalJson, compareText } from "./canonical.js";
import type { ImportedGraphV1, SirCoverage, SirFunction, SirOriginSet, SirProgramV1 } from "./model.js";

export function validateSourceGraph(snapshot: GraphSnapshotV1): readonly string[] {
  const errors: string[] = [];
  if (snapshot.schemaVersion !== 1 || snapshot.kind !== "graph-snapshot" ||
      snapshot.canonicalization !== "canonical-json-v1") errors.push("source graph envelope is invalid");
  const { snapshotId: _snapshotId, ...unsigned } = snapshot;
  if (snapshot.snapshotId !== canonicalHash(unsigned)) errors.push("source graph snapshotId does not match its content");
  if (!sorted(snapshot.functions.map((item) => item.functionGraphKey))) errors.push("source graph functions are not stably sorted");
  const globalKeys: string[] = [];
  for (const fn of snapshot.functions) {
    globalKeys.push(fn.functionGraphKey);
    const blocks = new Map(fn.basicBlocks.map((block) => [block.blockKey, block]));
    const nodes = new Map(fn.basicBlocks.flatMap((block) => block.instructions.map((node) => [node.nodeKey, node] as const)));
    const nodeKey = (id: number) => `${fn.functionGraphKey}:ir:${id}`;
    const blockKey = (id: number) => `${fn.functionGraphKey}:bb:${id}`;
    const edges = new Map(fn.edges.map((edge) => [edge.edgeKey, edge]));
    for (const values of [blocks.keys(), nodes.keys(), edges.keys()]) for (const value of values) globalKeys.push(value);
    for (const endpoint of [fn.entryBlockId, fn.endBlockId]) {
      if (endpoint !== null && !blocks.has(blockKey(endpoint))) errors.push(`function ${fn.functionGraphKey} has a dangling endpoint block`);
    }
    if (fn.parameterIds.some((id) => !nodes.has(nodeKey(id)))) errors.push(`function ${fn.functionGraphKey} has a dangling parameter`);
    for (const edge of fn.edges) {
      if (!blocks.has(edge.fromBlockKey) || !blocks.has(edge.toBlockKey) ||
          edge.fromBlockKey !== blockKey(edge.from) || edge.toBlockKey !== blockKey(edge.to)) {
        errors.push(`edge ${edge.edgeKey} has inconsistent endpoints`);
      }
    }
    for (const block of fn.basicBlocks) {
      const outgoing = fn.edges.filter((edge) => edge.fromBlockKey === block.blockKey)
        .sort((left, right) => left.successorIndex - right.successorIndex);
      if (outgoing.some((edge, index) => edge.successorIndex !== index || edge.to !== block.successors[index])) {
        errors.push(`block ${block.blockKey} successor slots differ from CFG edges`);
      }
      const incomingFrom = fn.edges.filter((edge) => edge.toBlockKey === block.blockKey).map((edge) => edge.from).sort((a, b) => a - b);
      if (canonicalJson(incomingFrom) !== canonicalJson([...block.predecessors].sort((a, b) => a - b))) {
        errors.push(`block ${block.blockKey} predecessors differ from CFG edges`);
      }
      for (const node of block.instructions) {
        const expectsCondition = fn.isa === "dynamic" && node.opcodeName === "IF";
        if (expectsCondition !== (node.conditionCode !== null) ||
            (node.conditionCode !== null && (node.conditionCode < 1 || node.conditionCode > 12))) {
          errors.push(`node ${node.nodeKey} has an invalid dynamic IF condition code`);
        }
        if (node.nodeKey !== nodeKey(node.id)) errors.push(`node ${node.nodeKey} key differs from backend id`);
        if (node.inputs.some((id) => !nodes.has(nodeKey(id))) || node.users.some((id) => !nodes.has(nodeKey(id)))) {
          errors.push(`node ${node.nodeKey} has a dangling SSA relation`);
        }
        for (const input of node.inputs) {
          if (!nodes.get(nodeKey(input))?.users.includes(node.id)) errors.push(`node ${node.nodeKey} input/user relation is asymmetric`);
        }
        for (const user of node.users) {
          if (!nodes.get(nodeKey(user))?.inputs.includes(node.id)) errors.push(`node ${node.nodeKey} user/input relation is asymmetric`);
        }
        if (node.immediates.length !== node.immediateBitWidths.length) errors.push(`node ${node.nodeKey} immediate widths differ`);
        if (node.immediateBitWidths.some((width) => ![0, 4, 8, 16, 32, 64].includes(width))) {
          errors.push(`node ${node.nodeKey} has an invalid immediate width`);
        }
        validatePayload(node.nodeKey, node.payload, errors);
        if (node.origin.precision === "instruction-exact" && (node.origin.rawPc === null ||
            node.origin.rawInstructionKeys.length === 0 || node.origin.rawPcRanges.length === 0 ||
            node.origin.evidence !== "pinned-backend-pc")) {
          errors.push(`node ${node.nodeKey} has an invalid exact origin`);
        }
        const isPhi = node.opcodeName === "PHI" || node.opcodeName === "CATCHPHI";
        if ((isPhi && node.phiInputs.length !== node.inputs.length) || (!isPhi && node.phiInputs.length !== 0)) {
          errors.push(`node ${node.nodeKey} has inconsistent Phi metadata`);
        }
        for (const [index, phi] of node.phiInputs.entries()) {
          if (phi.inputIndex !== index || phi.inputNodeKey !== nodeKey(node.inputs[index]!)) {
            errors.push(`node ${node.nodeKey} Phi operand differs from its SSA operand`);
          }
          if (phi.status === "bound" && phi.kind === "predecessor-edge") {
            const edge = phi.edgeKey === null ? undefined : edges.get(phi.edgeKey);
            if (edge === undefined || edge.toBlockKey !== block.blockKey || edge.fromBlockKey !== phi.predecessorBlockKey) {
              errors.push(`node ${node.nodeKey} Phi operand has an invalid incoming edge`);
            }
          }
          if (phi.status === "bound" && phi.kind === "throwable" &&
              (phi.throwableNodeKey === null || !nodes.has(phi.throwableNodeKey))) {
            errors.push(`node ${node.nodeKey} CatchPhi operand has an invalid throwable node`);
          }
        }
      }
    }
  }
  if (new Set(globalKeys).size !== globalKeys.length) errors.push("source graph keys are not globally unique");
  const nodes = snapshot.functions.flatMap((item) => item.basicBlocks.flatMap((block) => block.instructions));
  const decoded = snapshot.functions.filter((item) => item.graphStatus === "decoded").length;
  const bound = snapshot.functions.filter((item) => item.binding.status === "bound").length;
  const expectedCoverage = {
    declaredFunctions: snapshot.functions.length, enumeratedFunctions: snapshot.functions.length,
    decodedFunctions: decoded, partialFunctions: snapshot.functions.filter((item) => item.graphStatus === "partial").length,
    failedFunctions: snapshot.functions.filter((item) => item.graphStatus === "failed").length,
    boundFunctions: bound, ambiguousFunctions: snapshot.functions.filter((item) => item.binding.status === "ambiguous").length,
    unboundFunctions: snapshot.functions.filter((item) => item.binding.status === "unbound").length,
    blocks: snapshot.functions.reduce((count, item) => count + item.basicBlocks.length, 0),
    edges: snapshot.functions.reduce((count, item) => count + item.edges.length, 0), nodes: nodes.length,
    typedNodes: nodes.filter((item) => item.typeId >= 0).length, nodesWithUsers: nodes.length,
    nodesWithInstructionOrigin: nodes.filter((item) => item.origin.precision === "instruction-exact").length,
    nodesWithPayload: nodes.filter((item) => item.payload.values.length > 0).length,
    nodesWithBoundEntityPayload: nodes.filter((item) => item.payload.values.some(
      (value) => "rawEntityKey" in value && value.rawEntityKey !== null)).length,
    constantNodesWithBits: nodes.filter((item) => item.payload.values.some((value) => value.kind === "constant-bits")).length,
    phiNodes: nodes.filter((item) => item.opcodeName === "PHI" || item.opcodeName === "CATCHPHI").length,
    phiInputs: nodes.reduce((count, item) => count + item.phiInputs.length, 0),
    boundPhiInputs: nodes.reduce((count, item) => count + item.phiInputs.filter((input) => input.status === "bound").length, 0),
    complete: decoded === snapshot.functions.length && bound === snapshot.functions.length,
  };
  if (canonicalJson(expectedCoverage) !== canonicalJson(snapshot.coverage)) errors.push("source graph coverage differs from its contents");
  return unique(errors);
}

export function validateImportedGraph(graph: ImportedGraphV1): readonly string[] {
  const errors: string[] = [];
  if (graph.schemaVersion !== 1 || graph.kind !== "imported-graph" || graph.canonicalization !== "canonical-json-v1") {
    errors.push("imported graph envelope is invalid");
  }
  const { importedGraphId: _id, ...unsigned } = graph;
  if (graph.importedGraphId !== canonicalHash(unsigned)) errors.push("importedGraphId does not match canonical content");
  if ((graph.sourceKind === "abckit-graph") !==
      (graph.sourceGraphSnapshotId !== null && graph.sourceBytecodeCfgSnapshotId === null) ||
      (graph.sourceKind === "raw-bytecode-cfg") !==
      (graph.sourceGraphSnapshotId === null && graph.sourceBytecodeCfgSnapshotId !== null)) {
    errors.push("imported graph source identity is inconsistent");
  }
  for (const origin of graph.originSets) validateOriginHash(origin, errors);
  const expectedStatus = graph.functions.every((item) => item.importStatus === "complete") ? "complete" : "partial";
  if (graph.status !== expectedStatus) errors.push("imported graph status differs from function statuses");
  return unique([...errors, ...validateImportedGraphStructure(graph, graph.artifactId)]);
}

export function validateImportedGraphStructure(graph: Pick<ImportedGraphV1, "functions" | "originSets">,
                                               artifactId: string): readonly string[] {
  const errors: string[] = [];
  if (!sorted(graph.functions.map((item) => item.functionId)) || !sorted(graph.originSets.map((item) => item.originSetId))) {
    errors.push("imported graph collections are not stably sorted");
  }
  const origins = new Map(graph.originSets.map((origin) => [origin.originSetId, origin]));
  for (const origin of graph.originSets) validateOriginStructure(origin, artifactId, errors);
  const globalIds: string[] = [];
  for (const fn of graph.functions) {
    globalIds.push(fn.functionId);
    const blocks = new Map(fn.blocks.map((block) => [block.blockId, block]));
    validateExceptionRegions(fn, new Set(blocks.keys()), errors);
    const edges = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
    const nodes = new Map(fn.nodes.map((node) => [node.nodeId, node]));
    for (const values of [blocks.keys(), edges.keys(), nodes.keys()]) for (const value of values) globalIds.push(value);
    if (fn.entryBlockId !== null && !blocks.has(fn.entryBlockId)) errors.push(`function ${fn.functionId} has a dangling entry block`);
    if (fn.endBlockId !== null && !blocks.has(fn.endBlockId)) errors.push(`function ${fn.functionId} has a dangling end block`);
    for (const edge of fn.edges) {
      if (!blocks.has(edge.fromBlockId) || !blocks.has(edge.toBlockId)) errors.push(`edge ${edge.edgeId} has a dangling endpoint`);
    }
    const ownedNodes: string[] = [];
    for (const block of fn.blocks) {
      for (const id of block.nodeIds) ownedNodes.push(id);
      if (block.nodeIds.some((id) => !nodes.has(id))) errors.push(`block ${block.blockId} owns an unknown node`);
      const incoming = fn.edges.filter((edge) => edge.toBlockId === block.blockId).map((edge) => edge.edgeId).sort(compareText);
      const outgoing = fn.edges.filter((edge) => edge.fromBlockId === block.blockId)
        .sort((a, b) => a.successorIndex - b.successorIndex || compareText(a.edgeId, b.edgeId)).map((edge) => edge.edgeId);
      if (canonicalJson(incoming) !== canonicalJson(block.predecessorEdgeIds) ||
          canonicalJson(outgoing) !== canonicalJson(block.successorEdgeIds)) errors.push(`block ${block.blockId} edge adjacency is inconsistent`);
      if (block.immediateDominatorBlockId !== null && !blocks.has(block.immediateDominatorBlockId)) {
        errors.push(`block ${block.blockId} has a dangling immediate dominator`);
      }
    }
    if (new Set(ownedNodes).size !== ownedNodes.length || ownedNodes.length !== nodes.size) {
      errors.push(`function ${fn.functionId} does not own every node exactly once`);
    }
    for (const node of fn.nodes) {
      const expectsCondition = node.opcode.isa === "dynamic" && node.opcode.name === "IF";
      if (expectsCondition !== (node.conditionCode !== null) ||
          (node.conditionCode !== null && (node.conditionCode < 1 || node.conditionCode > 12))) {
        errors.push(`node ${node.nodeId} has an invalid dynamic IF condition code`);
      }
      if (!origins.has(node.originSetId)) errors.push(`node ${node.nodeId} has a dangling origin`);
      if (node.immediates.some((item, index) => item.index !== index)) errors.push(`node ${node.nodeId} immediates are not indexed densely`);
      if (node.immediates.some((item) => ![0, 4, 8, 16, 32, 64].includes(item.bitWidth))) {
        errors.push(`node ${node.nodeId} has an invalid immediate width`);
      }
      validatePayload(node.nodeId, node.payload, errors);
      if (node.inputNodeIds.some((id) => !nodes.has(id)) || node.userNodeIds.some((id) => !nodes.has(id))) {
        errors.push(`node ${node.nodeId} has a dangling SSA relation`);
      }
      for (const input of node.inputNodeIds) {
        if (!nodes.get(input)?.userNodeIds.includes(node.nodeId)) errors.push(`node ${node.nodeId} input/user relation is asymmetric`);
      }
      for (const user of node.userNodeIds) {
        if (!nodes.get(user)?.inputNodeIds.includes(node.nodeId)) errors.push(`node ${node.nodeId} user/input relation is asymmetric`);
      }
      const isPhi = node.opcode.name === "PHI" || node.opcode.name === "CATCHPHI";
      if ((isPhi && node.phiInputs.length !== node.inputNodeIds.length) || (!isPhi && node.phiInputs.length !== 0)) {
        errors.push(`node ${node.nodeId} has inconsistent Phi operands`);
      }
      for (const [index, phi] of node.phiInputs.entries()) {
        if (phi.inputIndex !== index || phi.inputNodeId !== node.inputNodeIds[index]) errors.push(`node ${node.nodeId} Phi ordering is inconsistent`);
        if (phi.status === "bound" && phi.kind === "predecessor-edge") {
          const edge = phi.edgeId === null ? undefined : edges.get(phi.edgeId);
          const owner = fn.blocks.find((block) => block.nodeIds.includes(node.nodeId));
          if (edge === undefined || owner?.blockId !== edge.toBlockId || phi.predecessorBlockId !== edge.fromBlockId) {
            errors.push(`node ${node.nodeId} Phi edge binding is invalid`);
          }
        }
        if (phi.status === "bound" && phi.kind === "throwable" &&
            (phi.throwableNodeId === null || !nodes.has(phi.throwableNodeId))) errors.push(`node ${node.nodeId} throwable binding is invalid`);
      }
    }
    if (fn.parameterNodeIds.some((id) => !nodes.has(id))) errors.push(`function ${fn.functionId} has a dangling parameter`);
  }
  if (new Set(globalIds).size !== globalIds.length) errors.push("imported graph IDs are not globally unique");
  return unique(errors);
}

export function validateSirProgram(program: SirProgramV1): readonly string[] {
  const errors: string[] = [];
  if (program.schemaVersion !== 1 || program.kind !== "sir-program" || program.canonicalization !== "canonical-json-v1") {
    errors.push("SIR envelope is invalid");
  }
  const { sirId: _id, ...unsigned } = program;
  if (program.sirId !== canonicalHash(unsigned)) errors.push("sirId does not match canonical content");
  if ((program.sourceKind === "abckit-graph") !==
      (program.sourceGraphSnapshotId !== null && program.sourceBytecodeCfgSnapshotId === null) ||
      (program.sourceKind === "raw-bytecode-cfg") !==
      (program.sourceGraphSnapshotId === null && program.sourceBytecodeCfgSnapshotId !== null)) {
    errors.push("SIR source identity is inconsistent");
  }
  if (canonicalJson(program.coverage) !== canonicalJson(computeSirCoverage(program.functions, program.originSets))) {
    errors.push("SIR coverage differs from its contents");
  }
  for (const origin of program.originSets) validateOriginHash(origin, errors);
  const expectedStatus = program.functions.every((item) => item.importStatus === "complete") ? "complete" : "partial";
  if (program.status !== expectedStatus) errors.push("SIR status differs from function statuses");
  const expectedSemantics = program.functions.some((item) => item.semantics === "unlowered") ? "unlowered" :
    program.functions.every((item) => item.semantics === "complete") ? "complete" : "partial";
  if (program.semantics !== expectedSemantics) errors.push("SIR semantic status differs from function statuses");
  return unique([...errors, ...validateSirStructure(program, program.artifactId)]);
}

export function validateSirStructure(program: Pick<SirProgramV1, "functions" | "originSets">,
                                     artifactId: string): readonly string[] {
  const errors: string[] = [];
  const origins = new Set(program.originSets.map((item) => item.originSetId));
  if (origins.size !== program.originSets.length) errors.push("SIR origin IDs are not unique");
  for (const origin of program.originSets) validateOriginStructure(origin, artifactId, errors);
  for (const origin of program.originSets) {
    if (origin.parentOriginSetIds.some((id) => !origins.has(id))) errors.push(`origin ${origin.originSetId} has a dangling parent`);
  }
  if (new Set(program.functions.map((item) => item.functionId)).size !== program.functions.length) {
    errors.push("SIR function IDs are not unique");
  }
  for (const fn of program.functions) validateSirFunction(fn, origins, errors);
  return unique(errors);
}

export function validateSirAnalysis(analysis: SirAnalysisV1, program?: SirProgramV1): readonly string[] {
  const errors: string[] = [];
  if (analysis.schemaVersion !== 1 || analysis.kind !== "sir-analysis" ||
      analysis.canonicalization !== "canonical-json-v1") errors.push("SIR analysis envelope is invalid");
  const { analysisId: _id, ...unsigned } = analysis;
  if (analysis.analysisId !== canonicalHash(unsigned)) errors.push("analysisId does not match canonical content");
  const programFunctions = new Map(program?.functions.map((item) => [item.functionId, item]) ?? []);
  if (program !== undefined && (analysis.sirId !== program.sirId || analysis.sirStatus !== program.status ||
      analysis.sirSemantics !== program.semantics)) errors.push("SIR analysis source identity or status differs from program");
  for (const fn of analysis.functions) {
    const source = programFunctions.get(fn.functionId);
    if (program !== undefined && (source === undefined || source.graphRevision !== fn.graphRevision)) {
      errors.push(`analysis function ${fn.functionId} does not match its SIR revision`);
    }
    const blockIds = new Set(fn.blocks.map((item) => item.blockId));
    const edgeIds = new Set(fn.edges.map((item) => item.edgeId));
    const sccIds = new Set(fn.sccs.map((item) => item.sccId));
    if (blockIds.size !== fn.blocks.length || edgeIds.size !== fn.edges.length || sccIds.size !== fn.sccs.length) {
      errors.push(`analysis function ${fn.functionId} contains duplicate fact IDs`);
    }
    if (source !== undefined && (source.blocks.length !== fn.blocks.length || source.edges.length !== fn.edges.length)) {
      errors.push(`analysis function ${fn.functionId} coverage differs from SIR`);
    }
    if (fn.entryBlockId !== null && !blockIds.has(fn.entryBlockId)) errors.push(`analysis function ${fn.functionId} has a dangling entry`);
    for (const block of fn.blocks) {
      if (!sccIds.has(block.sccId)) errors.push(`analysis block ${block.blockId} has a dangling SCC`);
      for (const related of [...block.dominatorBlockIds, ...block.postDominatorBlockIds]) {
        if (!blockIds.has(related)) errors.push(`analysis block ${block.blockId} has a dangling dominance relation`);
      }
      if (!block.dominatorBlockIds.includes(block.blockId) || !block.postDominatorBlockIds.includes(block.blockId)) {
        errors.push(`analysis block ${block.blockId} does not dominate and post-dominate itself`);
      }
      if (block.immediateDominatorBlockId !== null && !block.dominatorBlockIds.includes(block.immediateDominatorBlockId)) {
        errors.push(`analysis block ${block.blockId} has an invalid immediate dominator`);
      }
      if (block.immediatePostDominatorBlockId !== null && !block.postDominatorBlockIds.includes(block.immediatePostDominatorBlockId)) {
        errors.push(`analysis block ${block.blockId} has an invalid immediate post-dominator`);
      }
    }
    for (const edge of fn.edges) {
      if (source !== undefined && !source.edges.some((item) => item.edgeId === edge.edgeId)) errors.push(`analysis edge ${edge.edgeId} is absent from SIR`);
      if (edge.kind === "unclassified" && edge.evidence !== "insufficient-evidence") errors.push(`analysis edge ${edge.edgeId} overstates evidence`);
    }
    for (const scc of fn.sccs) {
      if (scc.blockIds.some((id) => !blockIds.has(id)) || scc.entryEdgeIds.some((id) => !edgeIds.has(id))) {
        errors.push(`analysis SCC ${scc.sccId} has a dangling relation`);
      }
      if (!scc.cyclic && scc.classification !== "acyclic") errors.push(`analysis SCC ${scc.sccId} has an invalid classification`);
    }
    for (const loop of fn.naturalLoops) {
      if (!blockIds.has(loop.headerBlockId) || loop.blockIds.some((id) => !blockIds.has(id)) ||
          loop.backEdgeIds.some((id) => !edgeIds.has(id))) errors.push(`natural loop ${loop.loopId} has a dangling relation`);
    }
  }
  const blocks = analysis.functions.flatMap((item) => item.blocks);
  const edges = analysis.functions.flatMap((item) => item.edges);
  const sccs = analysis.functions.flatMap((item) => item.sccs);
  const expectedCoverage = { functions: analysis.functions.length, blocks: blocks.length,
    reachableBlocks: blocks.filter((item) => item.reachable).length,
    nonTerminatingBlocks: blocks.filter((item) => item.reachable && !item.canReachExit).length,
    sccs: sccs.length, cyclicSccs: sccs.filter((item) => item.cyclic).length,
    irreducibleSccs: sccs.filter((item) => item.classification === "irreducible-loop-region").length,
    naturalLoops: analysis.functions.reduce((count, item) => count + item.naturalLoops.length, 0),
    classifiedEdges: edges.filter((item) => item.kind !== "unclassified").length,
    unclassifiedEdges: edges.filter((item) => item.kind === "unclassified").length,
    phiEdgeUses: edges.reduce((count, item) => count + item.phiUseValueIds.length, 0) };
  if (canonicalJson(expectedCoverage) !== canonicalJson(analysis.coverage)) errors.push("SIR analysis coverage differs from contents");
  return unique(errors);
}

export function validateSirSchedule(schedule: SirScheduleV1, program?: SirProgramV1,
                                    analysis?: SirAnalysisV1): readonly string[] {
  const errors: string[] = [];
  if (schedule.schemaVersion !== 1 || schedule.kind !== "sir-schedule" ||
      schedule.canonicalization !== "canonical-json-v1") errors.push("SIR schedule envelope is invalid");
  if (!["complete", "partial"].includes(schedule.sirStatus) ||
      !["complete", "partial", "unlowered"].includes(schedule.sirSemantics)) {
    errors.push("SIR schedule has an invalid source status");
  }
  const { scheduleId: _id, ...unsigned } = schedule;
  if (schedule.scheduleId !== canonicalHash(unsigned)) errors.push("scheduleId does not match canonical content");
  if (program !== undefined && (schedule.sirId !== program.sirId || schedule.sirStatus !== program.status ||
      schedule.sirSemantics !== program.semantics)) errors.push("schedule source identity or status differs from SIR");
  if (analysis !== undefined && (schedule.analysisId !== analysis.analysisId || schedule.sirId !== analysis.sirId ||
      schedule.sirStatus !== analysis.sirStatus || schedule.sirSemantics !== analysis.sirSemantics)) {
    errors.push("schedule source identity or status differs from analysis");
  }
  const sourceFunctions = new Map(program?.functions.map((item) => [item.functionId, item]) ?? []);
  if (program !== undefined && (schedule.functions.length !== program.functions.length ||
      schedule.functions.some((item) => !sourceFunctions.has(item.functionId)))) {
    errors.push("schedule function inventory differs from SIR");
  }
  if (analysis !== undefined && (schedule.functions.length !== analysis.functions.length ||
      schedule.functions.some((item) => !analysis.functions.some((fact) => fact.functionId === item.functionId &&
        fact.graphRevision === item.graphRevision)))) errors.push("schedule function inventory differs from analysis");
  for (const fn of schedule.functions) {
    const source = sourceFunctions.get(fn.functionId);
    if (program !== undefined && (source === undefined || source.graphRevision !== fn.graphRevision)) {
      errors.push(`schedule function ${fn.functionId} does not match its SIR revision`);
    }
    const blockIds = new Set(fn.blocks.map((item) => item.blockId));
    const valueIds = new Set(fn.values.map((item) => item.valueId));
    if (blockIds.size !== fn.blocks.length || valueIds.size !== fn.values.length) {
      errors.push(`schedule function ${fn.functionId} contains duplicate IDs`);
    }
    if (source !== undefined) {
      if (fn.blocks.length !== source.blocks.length || fn.values.length !== source.values.length) {
        errors.push(`schedule function ${fn.functionId} coverage differs from SIR`);
      }
      const sourceBlocks = new Map(source.blocks.map((item) => [item.blockId, item]));
      const sourceOperations = new Map(source.operations.map((item) => [item.operationId, item]));
      const decisions = new Map(fn.values.map((item) => [item.valueId, item]));
      for (const block of fn.blocks) {
        if (canonicalJson(block.operationOrder) !== canonicalJson(sourceBlocks.get(block.blockId)?.operationIds)) {
          errors.push(`schedule block ${block.blockId} changes operation order`);
        }
        const ownedValues = new Set(block.operationOrder.flatMap((id) =>
          sourceOperations.get(id)?.resultValueIds ?? []));
        if ([...block.inlineValueIds, ...block.temporaryValueIds].some((id) => !ownedValues.has(id))) {
          errors.push(`schedule block ${block.blockId} refers to a value defined elsewhere`);
        }
        const expectedObservable = block.operationOrder.filter((id) => scheduleOperationObservable(sourceOperations.get(id)));
        const expectedBarriers = block.operationOrder.filter((id) => sourceOperations.get(id)?.effects.orderBarrier === true);
        const expectedInline = [...ownedValues].filter((id) => decisions.get(id)?.disposition === "inline");
        const expectedTemporary = [...ownedValues].filter((id) => decisions.get(id)?.disposition === "temporary");
        if (canonicalJson(block.observableOperationIds) !== canonicalJson(expectedObservable)) {
          errors.push(`schedule block ${block.blockId} has incorrect observable operations`);
        }
        if (canonicalJson(block.barrierOperationIds) !== canonicalJson(expectedBarriers)) {
          errors.push(`schedule block ${block.blockId} has incorrect order barriers`);
        }
        if (canonicalJson(block.inlineValueIds) !== canonicalJson(expectedInline) ||
            canonicalJson(block.temporaryValueIds) !== canonicalJson(expectedTemporary)) {
          errors.push(`schedule block ${block.blockId} value lists differ from dispositions`);
        }
      }
      for (const value of fn.values) {
        const original = source.values.find((item) => item.valueId === value.valueId);
        if (original === undefined || original.definingOperationId !== value.definingOperationId ||
            canonicalJson(original.userOperationIds) !== canonicalJson(value.userOperationIds)) {
          errors.push(`schedule value ${value.valueId} differs from SIR def-use`);
        }
        const definition = sourceOperations.get(value.definingOperationId);
        if (value.disposition === "parameter" && !source.parameterValueIds.includes(value.valueId) &&
            definition?.kind !== "Core.Parameter") errors.push(`schedule value ${value.valueId} is not a parameter`);
        if (value.disposition === "phi" && definition?.kind !== "Core.Phi" && definition?.kind !== "Core.CatchPhi") {
          errors.push(`schedule value ${value.valueId} is not a Phi`);
        }
        if (value.disposition === "inline" && (definition === undefined || !scheduleOperationSafeToDelay(definition))) {
          errors.push(`schedule value ${value.valueId} unsafely inlines an observable operation`);
        }
        if (value.disposition === "inline" && definition !== undefined) {
          const users = value.userOperationIds.map((id) => sourceOperations.get(id));
          const sameBlockAfterDefinition = users.every((user) => user !== undefined && user.blockId === definition.blockId &&
            user.order > definition.order);
          const freelyDuplicable = definition.kind === "Core.ConstantBits" || definition.kind.startsWith("Literal.");
          const crossBlockLeaf = isCrossBlockImmutableLeaf(definition) && users.every(user => {
            if (!user) return false;
            const facts = analysis?.functions.find(fn => fn.functionId === source.functionId)?.blocks.find(block => block.blockId === user.blockId);
            if (facts) return facts.dominatorBlockIds.includes(definition.blockId);
            const seen = new Set<string>(), pending = source.entryBlockId ? [source.entryBlockId] : [];
            while (pending.length) {
              const block = pending.pop()!;
              if (block === definition.blockId || seen.has(block)) continue;
              if (block === user.blockId) return false;
              seen.add(block); pending.push(...source.edges.filter(edge => edge.fromBlockId === block).map(edge => edge.toBlockId));
            }
            return true;
          });
          if ((!sameBlockAfterDefinition && !crossBlockLeaf) || (users.length !== 1 && !freelyDuplicable)) {
            errors.push(`schedule value ${value.valueId} violates the conservative inline policy`);
          }
        }
        if (value.disposition === "unused" && value.userOperationIds.length !== 0) {
          errors.push(`schedule value ${value.valueId} is marked unused despite having users`);
        }
      }
    }
    const aliases = new Map(fn.aliases.map((item) => [item.fromValueId, item]));
    if (aliases.size !== fn.aliases.length) errors.push(`schedule function ${fn.functionId} contains duplicate aliases`);
    for (const alias of fn.aliases) {
      if (!valueIds.has(alias.fromValueId) || !valueIds.has(alias.toValueId) || alias.fromValueId === alias.toValueId) {
        errors.push(`schedule alias ${alias.fromValueId} has an invalid endpoint`);
      }
      if (fn.values.find((item) => item.valueId === alias.fromValueId)?.disposition !== "alias") {
        errors.push(`schedule alias ${alias.fromValueId} differs from value disposition`);
      }
      if (source !== undefined) {
        const value = source.values.find((item) => item.valueId === alias.fromValueId);
        const definition = source.operations.find((item) => item.operationId === value?.definingOperationId);
        if (definition?.kind !== "Core.Phi" || definition.operandValueIds.length === 0 ||
            definition.phiOperands.some((item) => item.status !== "bound") ||
            !definition.operandValueIds.every((item) => item === alias.toValueId)) {
          errors.push(`schedule alias ${alias.fromValueId} is not an identical-input Phi`);
        }
      }
    }
    for (const value of fn.values) {
      if ((value.disposition === "alias") !== aliases.has(value.valueId)) errors.push(`schedule value ${value.valueId} has inconsistent alias state`);
    }
  }
  const blocks = schedule.functions.flatMap((item) => item.blocks);
  const values = schedule.functions.flatMap((item) => item.values);
  const expectedCoverage = { functions: schedule.functions.length, blocks: blocks.length,
    operations: blocks.reduce((count, item) => count + item.operationOrder.length, 0),
    observableOperations: blocks.reduce((count, item) => count + item.observableOperationIds.length, 0),
    barriers: blocks.reduce((count, item) => count + item.barrierOperationIds.length, 0), values: values.length,
    parameters: values.filter((item) => item.disposition === "parameter").length,
    phiValues: values.filter((item) => item.disposition === "phi").length,
    inlineValues: values.filter((item) => item.disposition === "inline").length,
    temporaryValues: values.filter((item) => item.disposition === "temporary").length,
    aliases: values.filter((item) => item.disposition === "alias").length,
    unusedValues: values.filter((item) => item.disposition === "unused").length };
  if (canonicalJson(expectedCoverage) !== canonicalJson(schedule.coverage)) errors.push("SIR schedule coverage differs from contents");
  return unique(errors);
}

function scheduleOperationObservable(operation: SirFunction["operations"][number] | undefined): boolean {
  if (operation === undefined) return false;
  const effect = operation.effects;
  return effect.reads.length > 0 || effect.writes.length > 0 || effect.mayInvokeUserCode || effect.mayThrow ||
    effect.maySuspend || effect.allocatesIdentity || effect.orderBarrier || operation.semanticStatus !== "lowered";
}

function scheduleOperationSafeToDelay(operation: SirFunction["operations"][number]): boolean {
  const effect = operation.effects;
  return operation.semanticStatus === "lowered" && effect.reads.length === 0 && effect.writes.length === 0 &&
    !effect.mayInvokeUserCode && !effect.mayThrow && !effect.maySuspend && !effect.allocatesIdentity && !effect.orderBarrier;
}

export function computeSirCoverage(functions: readonly SirFunction[], origins: readonly SirOriginSet[]): SirCoverage {
  const operations = functions.flatMap((item) => item.operations);
  const phiOperands = operations.flatMap((item) => item.phiOperands);
  return {
    functions: functions.length,
    completeFunctions: functions.filter((item) => item.importStatus === "complete").length,
    partialFunctions: functions.filter((item) => item.importStatus === "partial").length,
    blocks: functions.reduce((count, item) => count + item.blocks.length, 0),
    edges: functions.reduce((count, item) => count + item.edges.length, 0),
    operations: operations.length,
    values: functions.reduce((count, item) => count + item.values.length, 0),
    exactOrigins: origins.filter((item) => item.precision === "instruction_exact").length,
    boundPhiOperands: phiOperands.filter((item) => item.status === "bound").length,
    totalPhiOperands: phiOperands.length,
    loweredOperations: operations.filter((item) => item.semanticStatus === "lowered").length,
    opaqueOperations: operations.filter((item) => item.semanticStatus === "opaque").length,
    unloweredOperations: operations.filter((item) => item.semanticStatus === "unlowered").length,
  };
}

function validateSirFunction(fn: SirFunction, origins: ReadonlySet<string>, errors: string[]): void {
  validateExceptionRegions(fn, new Set(fn.blocks.map(block=>block.blockId)), errors);
  if (!Number.isInteger(fn.graphRevision) || fn.graphRevision < 0) errors.push(`SIR function ${fn.functionId} has an invalid revision`);
  const blocks = new Map(fn.blocks.map((item) => [item.blockId, item]));
  const edges = new Map(fn.edges.map((item) => [item.edgeId, item]));
  const operations = new Map(fn.operations.map((item) => [item.operationId, item]));
  const values = new Map(fn.values.map((item) => [item.valueId, item]));
  if (blocks.size !== fn.blocks.length || edges.size !== fn.edges.length || operations.size !== fn.operations.length ||
      values.size !== fn.values.length) errors.push(`SIR function ${fn.functionId} contains duplicate IDs`);
  for (const endpoint of [fn.entryBlockId, fn.endBlockId]) {
    if (endpoint !== null && !blocks.has(endpoint)) errors.push(`SIR function ${fn.functionId} has a dangling endpoint`);
  }
  const owned: string[] = [];
  for (const block of fn.blocks) {
    for (const id of block.operationIds) owned.push(id);
    if (block.operationIds.some((id) => !operations.has(id))) errors.push(`SIR block ${block.blockId} owns an unknown operation`);
    if (block.operationIds.some((id, index) => operations.get(id)?.blockId !== block.blockId || operations.get(id)?.order !== index)) {
      errors.push(`SIR block ${block.blockId} operation order is inconsistent`);
    }
    const incoming = fn.edges.filter((edge) => edge.toBlockId === block.blockId).map((edge) => edge.edgeId).sort(compareText);
    const outgoing = fn.edges.filter((edge) => edge.fromBlockId === block.blockId)
      .sort((a, b) => a.successorIndex - b.successorIndex || compareText(a.edgeId, b.edgeId)).map((edge) => edge.edgeId);
    if (canonicalJson(incoming) !== canonicalJson(block.predecessorEdgeIds) ||
        canonicalJson(outgoing) !== canonicalJson(block.successorEdgeIds)) {
      errors.push(`SIR block ${block.blockId} edge adjacency is inconsistent`);
    }
    if (block.immediateDominatorBlockId !== null && !blocks.has(block.immediateDominatorBlockId)) {
      errors.push(`SIR block ${block.blockId} has a dangling immediate dominator`);
    }
  }
  if (new Set(owned).size !== owned.length || owned.length !== operations.size) errors.push(`SIR function ${fn.functionId} does not own every operation once`);
  for (const edge of fn.edges) if (!blocks.has(edge.fromBlockId) || !blocks.has(edge.toBlockId)) errors.push(`SIR edge ${edge.edgeId} has a dangling endpoint`);
  for (const operation of fn.operations) {
    const expectsCondition = operation.opcode.isa === "dynamic" && operation.opcode.name === "IF";
    if (expectsCondition !== (operation.conditionCode !== null) ||
        (operation.conditionCode !== null && (operation.conditionCode < 1 || operation.conditionCode > 12))) {
      errors.push(`operation ${operation.operationId} has an invalid dynamic IF condition code`);
    }
    if (!blocks.has(operation.blockId)) errors.push(`operation ${operation.operationId} has a dangling block`);
    if (operation.operandValueIds.some((id) => !values.has(id)) || operation.resultValueIds.some((id) => !values.has(id))) {
      errors.push(`operation ${operation.operationId} has a dangling value`);
    }
    if (operation.operandRoles.length !== operation.operandValueIds.length ||
        operation.operandRoles.some((role) => role.length === 0)) errors.push(`operation ${operation.operationId} has invalid operand roles`);
    if (operation.originSetIds.some((id) => !origins.has(id))) errors.push(`operation ${operation.operationId} has a dangling origin`);
    validateEffects(operation.operationId, operation.semanticStatus, operation.effects, errors);
    if (operation.lowering.catalogOpcodeName !== operation.opcode.name) {
      errors.push(`operation ${operation.operationId} lowering record names another opcode`);
    }
    if (operation.resultValueIds.length !== 1 || operation.resultValueIds[0] !== `${operation.sourceNodeId}:value`) {
      errors.push(`operation ${operation.operationId} does not preserve its imported result identity`);
    }
    for (const result of operation.resultValueIds) if (values.get(result)?.definingOperationId !== operation.operationId) {
      errors.push(`operation ${operation.operationId} result definition is inconsistent`);
    }
    for (const operand of operation.operandValueIds) if (!values.get(operand)?.userOperationIds.includes(operation.operationId)) {
      errors.push(`operation ${operation.operationId} operand use is missing from its value`);
    }
    for (const phi of operation.phiOperands) {
      if (operation.operandValueIds[phi.operandIndex] !== phi.valueId) errors.push(`operation ${operation.operationId} Phi operand ordering is inconsistent`);
      if (phi.status === "bound" && phi.kind === "predecessor-edge") {
        const edge = phi.edgeId === null ? undefined : edges.get(phi.edgeId);
        if (edge === undefined || edge.toBlockId !== operation.blockId) errors.push(`operation ${operation.operationId} Phi edge is invalid`);
      }
      if (phi.status === "bound" && phi.kind === "throwable" &&
          (phi.throwableOperationId === null || !operations.has(phi.throwableOperationId))) {
        errors.push(`operation ${operation.operationId} throwable operation is invalid`);
      }
    }
    const isPhi = operation.opcode.name === "PHI" || operation.opcode.name === "CATCHPHI";
    if ((isPhi && operation.phiOperands.length !== operation.operandValueIds.length) ||
        (!isPhi && operation.phiOperands.length !== 0)) errors.push(`operation ${operation.operationId} has inconsistent Phi operands`);
  }
  for (const value of fn.values) {
    if (!operations.has(value.definingOperationId)) errors.push(`value ${value.valueId} has a dangling definition`);
    for (const user of value.userOperationIds) {
      if (!operations.get(user)?.operandValueIds.includes(value.valueId)) errors.push(`value ${value.valueId} has an asymmetric user`);
    }
  }
  if (fn.parameterValueIds.some((id) => !values.has(id))) errors.push(`SIR function ${fn.functionId} has a dangling parameter`);
  const expectedSemantics = fn.operations.some((item) => item.semanticStatus === "unlowered") ? "unlowered" :
    fn.importStatus === "complete" && fn.operations.every((item) => item.semanticStatus === "lowered") ? "complete" : "partial";
  if (fn.semantics !== expectedSemantics) errors.push(`SIR function ${fn.functionId} semantic status differs from operations`);
}

function validateExceptionRegions(fn:Pick<SirFunction,"functionId"|"exceptionRegions">,blocks:ReadonlySet<string>,errors:string[]):void{
  for(const region of fn.exceptionRegions??[]){
    if(!/^\d+$/.test(region.startPc)||!/^\d+$/.test(region.endPcExclusive)||BigInt(region.startPc)>=BigInt(region.endPcExclusive))
      errors.push(`function ${fn.functionId} has invalid protection boundaries`);
    if((region.entryBlockId!==null&&!blocks.has(region.entryBlockId))||(region.handlerBlockId!==null&&!blocks.has(region.handlerBlockId))||
       region.protectedBlockIds.some(block=>!blocks.has(block))||new Set(region.protectedBlockIds).size!==region.protectedBlockIds.length||
       typeof region.catchAll!=="boolean")errors.push(`function ${fn.functionId} has invalid exception region blocks`);
    if(region.entryBlockId!==null&&!region.protectedBlockIds.includes(region.entryBlockId))errors.push(`function ${fn.functionId} protection entry is outside its region`);
  }
}

function validateOriginHash(origin: SirOriginSet, errors: string[]): void {
  const { originSetId: _id, ...unsigned } = origin;
  if (origin.originSetId !== canonicalHash(unsigned)) errors.push(`origin ${origin.originSetId} hash differs from content`);
}

function validateOriginStructure(origin: SirOriginSet, artifactId: string, errors: string[]): void {
  if (origin.artifactId !== artifactId) errors.push(`origin ${origin.originSetId} belongs to another artifact`);
  if (origin.precision === "instruction_exact" &&
      (origin.instructionEntityKeys.length === 0 || origin.pcRanges.length === 0)) {
    errors.push(`origin ${origin.originSetId} claims exact precision without an instruction and PC range`);
  }
}

function validatePayload(nodeId: string, payload: {
  readonly status: "complete" | "partial" | "none";
  readonly values: readonly { readonly kind: string; readonly typeId?: number; readonly bitsHex?: string }[];
  readonly unavailableReason: string | null;
}, errors: string[]): void {
  if ((payload.status === "none" && (payload.values.length !== 0 || payload.unavailableReason !== null)) ||
      (payload.status === "complete" && payload.unavailableReason !== null) ||
      (payload.status === "partial" && payload.unavailableReason === null)) {
    errors.push(`node ${nodeId} payload status differs from its contents`);
  }
  for (const value of payload.values) {
    if (value.kind !== "constant-bits") continue;
    const width = value.typeId === 7 || value.typeId === 8 ? 8 :
      value.typeId === 10 || value.typeId === 11 || value.typeId === 12 ? 16 : 0;
    if (width === 0 || value.bitsHex?.length !== width || !/^[0-9a-f]+$/.test(value.bitsHex ?? "")) {
      errors.push(`node ${nodeId} has invalid constant bits`);
    }
  }
}

function validateEffects(operationId: string, status: "unlowered" | "lowered" | "opaque",
                         effects: SirFunction["operations"][number]["effects"], errors: string[]): void {
  const allowed = new Set(["heap", "environment", "module", "global", "unknown"]);
  if (effects.reads.some((item) => !allowed.has(item)) || effects.writes.some((item) => !allowed.has(item))) {
    errors.push(`operation ${operationId} has an invalid abstract effect location`);
  }
  if ((status === "opaque" || status === "unlowered") &&
      (!effects.reads.includes("unknown") || !effects.writes.includes("unknown") ||
       !effects.mayInvokeUserCode || !effects.mayThrow || !effects.maySuspend ||
       !effects.allocatesIdentity || !effects.orderBarrier)) {
    errors.push(`operation ${operationId} is not a conservative unknown barrier`);
  }
}

function sorted(values: readonly string[]): boolean {
  return values.every((item, index) => index === 0 || compareText(values[index - 1]!, item) <= 0);
}

function unique(values: readonly string[]): readonly string[] { return [...new Set(values)]; }
