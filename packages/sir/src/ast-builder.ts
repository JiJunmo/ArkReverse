import type { SirAnalysisV1 } from "./analysis-model.js";
import type { AstBinding, AstBlockNode, AstCoverage, AstFunctionPlan, AstOperationNode, AstRegionNode,
  AstScope, EdgeCopyPlan, MoveSource, ParallelCopy, SequentialMove, SirAstV1, UnresolvedPhiOperand } from "./ast-model.js";
import { canonicalHash, compareText } from "./canonical.js";
import type { SirFunction, SirProgramV1 } from "./model.js";
import type { FunctionSchedule, SirScheduleV1, ValueScheduleDecision } from "./schedule-model.js";
import type { FunctionStructure, RecoveredRegion, SirStructureV1, StructureItem } from "./structure-model.js";
import { validateSirStructure } from "./validate-structure.js";
import { validateSirAnalysis, validateSirProgram, validateSirSchedule } from "./validate.js";
import { validateFunctionAst, validateSirAst } from "./validate-ast.js";
import { analyzeFunction } from "./analyze-cfg.js";
import { scheduleFunction } from "./schedule.js";
import { structureFunction } from "./structure.js";

/** In-process plan for a program freshly constructed and validated by lowerSir. */
export function planLoweredSir(program: SirProgramV1): Pick<SirAstV1, "sirId" | "functions"> {
  const functions = program.functions.map(fn => {
    const analysis = analyzeFunction(fn);
    const schedule = scheduleFunction(fn, analysis);
    const structure = structureFunction(fn, analysis, schedule);
    const ast = buildFunctionAst(fn, schedule, structure);
    const errors = validateFunctionAst(ast, fn, schedule, structure);
    if (errors.length > 0) throw new Error(`SIR AST invariant failure: ${errors.join("; ")}`);
    return ast;
  });
  return { sirId: program.sirId, functions };
}

export function buildSirAst(program: SirProgramV1, analysis: SirAnalysisV1, schedule: SirScheduleV1,
                            structure: SirStructureV1): SirAstV1 {
  const errors = [...validateSirProgram(program), ...validateSirAnalysis(analysis, program),
    ...validateSirSchedule(schedule, program, analysis), ...validateSirStructure(structure, program, analysis, schedule)];
  if (errors.length > 0) throw new Error(`Cannot build AST from invalid inputs: ${[...new Set(errors)].join("; ")}`);
  const schedules = new Map(schedule.functions.map((item) => [item.functionId, item]));
  const structures = new Map(structure.functions.map((item) => [item.functionId, item]));
  const functions = program.functions.map((fn) => buildFunctionAst(fn, schedules.get(fn.functionId)!, structures.get(fn.functionId)!));
  const coverage = computeAstCoverage(functions);
  const unsigned = { schemaVersion: 1 as const, kind: "sir-ast" as const,
    canonicalization: "canonical-json-v1" as const, sirId: program.sirId, analysisId: analysis.analysisId,
    scheduleId: schedule.scheduleId, structureId: structure.structureId, sirStatus: program.status,
    sirSemantics: program.semantics, functions, coverage };
  const result: SirAstV1 = { ...unsigned, astId: canonicalHash(unsigned) };
  const astErrors = validateSirAst(result, program, analysis, schedule, structure);
  if (astErrors.length > 0) throw new Error(`SIR AST invariant failure: ${astErrors.join("; ")}`);
  return result;
}

export function buildFunctionAst(fn: SirFunction, schedule: FunctionSchedule,
                                 structure: FunctionStructure): AstFunctionPlan {
  const functionScopeId = `${fn.functionId}:scope:function`;
  const decisions = new Map(schedule.values.map((item) => [item.valueId, item]));
  const aliases = new Map(schedule.aliases.map((item) => [item.fromValueId, item.toValueId]));
  const bindingByValue = new Map<string, AstBinding>();
  const bindings: AstBinding[] = [];
  const parameterIndex = new Map(fn.parameterValueIds.map((id, index) => [id, index]));
  let temporaryIndex = 0; let phiIndex = 0;
  for (const value of fn.values) {
    const decision = decisions.get(value.valueId);
    if (decision?.disposition === "parameter") {
      const binding = bindingForValue(fn, structure, value.valueId, "parameter",
        `arg${parameterIndex.get(value.valueId) ?? bindings.filter((item) => item.kind === "parameter").length}`, functionScopeId);
      bindings.push(binding); bindingByValue.set(value.valueId, binding);
    } else if (decision?.disposition === "temporary") {
      const binding = bindingForValue(fn, structure, value.valueId, "temporary", `tmp${temporaryIndex++}`, functionScopeId);
      bindings.push(binding); bindingByValue.set(value.valueId, binding);
    } else if (decision?.disposition === "phi") {
      const binding = bindingForValue(fn, structure, value.valueId, "phi", `phi${phiIndex++}`, functionScopeId);
      bindings.push(binding); bindingByValue.set(value.valueId, binding);
    }
  }

  const copiesByEdge = new Map(fn.edges.map((edge) => [edge.edgeId, [] as ParallelCopy[]]));
  const unresolvedPhiOperands: UnresolvedPhiOperand[] = [];
  for (const operation of fn.operations.filter((item) => item.kind === "Core.Phi" || item.kind === "Core.CatchPhi")) {
    const targetValueId = operation.resultValueIds[0];
    if (targetValueId === undefined || decisions.get(targetValueId)?.disposition === "alias") continue;
    const targetBinding = bindingByValue.get(targetValueId);
    if (targetBinding === undefined) continue;
    for (const phi of operation.phiOperands) {
      if (phi.kind === "throwable") {
        unresolvedPhiOperands.push({ operationId: operation.operationId, operandIndex: phi.operandIndex,
          valueId: phi.valueId, reason: "catch-phi-throwable" }); continue;
      }
      if (phi.status !== "bound" || phi.edgeId === null) {
        unresolvedPhiOperands.push({ operationId: operation.operationId, operandIndex: phi.operandIndex,
          valueId: phi.valueId, reason: "partial-edge-binding" }); continue;
      }
      const resolvedSource = resolveAlias(phi.valueId, aliases);
      const sourceBinding = bindingByValue.get(resolvedSource);
      if (sourceBinding?.bindingId === targetBinding.bindingId) continue;
      copiesByEdge.get(phi.edgeId)?.push({ targetValueId, targetBindingId: targetBinding.bindingId,
        sourceValueId: resolvedSource, sourceBindingId: sourceBinding?.bindingId ?? null });
    }
  }

  let scratchIndex = 0;
  const edgeCopies: EdgeCopyPlan[] = fn.edges.map((edge) => {
    const copies = [...(copiesByEdge.get(edge.edgeId) ?? [])].sort((a, b) => compareText(a.targetBindingId, b.targetBindingId));
    const resolved = resolveParallelCopies(copies, () => `${fn.functionId}:binding:scratch:${scratchIndex++}`);
    for (const bindingId of resolved.scratchBindingIds) bindings.push({ bindingId, name: `swap${bindings.filter(
      (item) => item.kind === "scratch").length}`, valueId: null, kind: "scratch", declarationScopeId: functionScopeId });
    const outgoing = fn.edges.filter((item) => item.fromBlockId === edge.fromBlockId).length;
    const incoming = fn.edges.filter((item) => item.toBlockId === edge.toBlockId).length;
    const placement = copies.length === 0 ? "none" as const : outgoing === 1 ? "source-end" as const :
      incoming === 1 ? "target-start" as const : "synthetic-edge-block" as const;
    return { edgeId: edge.edgeId, placement,
      syntheticBlockId: placement === "synthetic-edge-block" ? `${fn.functionId}:edge-block:${edge.edgeId}` : null,
      parallelCopies: copies, sequentialMoves: resolved.moves };
  });

  const parentScope = regionParentScopes(structure, functionScopeId);
  const scopes: AstScope[] = [{ scopeId: functionScopeId, kind: "function", parentScopeId: null, regionId: null,
    declarationBindingIds: bindings.filter((item) => item.declarationScopeId === functionScopeId).map((item) => item.bindingId) }];
  for (const region of structure.regions) {
    const scopeId = scopeIdForRegion(region.regionId);
    scopes.push({ scopeId, kind: region.kind, parentScopeId: parentScope.get(region.regionId) ?? functionScopeId,
      regionId: region.regionId,
      declarationBindingIds: bindings.filter((item) => item.declarationScopeId === scopeId).map((item) => item.bindingId) });
  }

  const operationNodes: AstOperationNode[] = fn.operations.filter((operation) => operation.kind !== "Core.Parameter" &&
    operation.kind !== "Core.Phi").map((operation) => ({ nodeId: `${operation.operationId}:ast`,
      operationId: operation.operationId, kind: operation.kind, semanticStatus: operation.semanticStatus,
      operands: operation.operandValueIds.map((valueId, index) => ({ role: operation.operandRoles[index] ?? `input${index}`,
        value: valueReference(valueId, decisions, aliases, bindingByValue) })),
      results: operation.resultValueIds.map((valueId) => {
        const decision = decisions.get(valueId); const binding = bindingByValue.get(valueId);
        return { valueId, representation: binding !== undefined ? "binding" as const :
          decision?.disposition === "inline" ? "inline" as const : "discard" as const,
          bindingId: binding?.bindingId ?? null };
      }), originSetIds: [...operation.originSetIds] }));
  const operationNodeByOperation = new Map(operationNodes.map((item) => [item.operationId, item.nodeId]));
  const blockNodes: AstBlockNode[] = fn.blocks.map((block) => ({ nodeId: blockNodeId(block.blockId), blockId: block.blockId,
    operationNodeIds: block.operationIds.flatMap((id) => operationNodeByOperation.get(id) ?? []),
    outgoingTransferIds: structure.transfers.filter((item) => item.fromBlockId === block.blockId).map((item) => item.edgeId) }));
  const regionNodes: AstRegionNode[] = structure.regions.map((region) => ({ nodeId: regionNodeId(region.regionId),
    regionId: region.regionId, kind: region.kind, status: region.status,
    childNodeIds: region.items.map(itemNodeId), headerBlockNodeId: region.headerBlockId === null ? null : blockNodeId(region.headerBlockId),
    joinBlockId: region.joinBlockId, arms: region.arms.map((item) => ({ kind: item.kind,
      entryBlockId: item.entryBlockId, edgeIds: item.edgeIds, blockNodeIds: item.blockIds.map(blockNodeId) })), reason: region.reason }));
  return { functionId: fn.functionId, graphRevision: fn.graphRevision, sourceOperationCount: fn.operations.length,
    functionScopeId, rootItems: structure.body, rootNodeIds: structure.body.map(itemNodeId), scopes,
    bindings, blockNodes, regionNodes, operationNodes, transfers: structure.transfers, edgeCopies,
    unresolvedPhiOperands: unresolvedPhiOperands.sort((a, b) => compareText(a.operationId, b.operationId) ||
      a.operandIndex - b.operandIndex) };
}

function bindingForValue(fn: SirFunction, structure: FunctionStructure, valueId: string,
                         kind: AstBinding["kind"], name: string, functionScopeId: string): AstBinding {
  const bindingId = `${fn.functionId}:binding:${valueId}`;
  if (kind === "parameter") return { bindingId, name, valueId, kind, declarationScopeId: functionScopeId };
  const value = fn.values.find((item) => item.valueId === valueId)!;
  const definition = fn.operations.find((item) => item.operationId === value.definingOperationId)!;
  const touched = new Set([definition.blockId, ...value.userOperationIds.flatMap((id) =>
    fn.operations.find((item) => item.operationId === id)?.blockId ?? [])]);
  if (kind === "phi") for (const phi of definition.phiOperands) {
    const edge = phi.edgeId === null ? undefined : fn.edges.find((item) => item.edgeId === phi.edgeId);
    if (edge !== undefined) touched.add(edge.fromBlockId);
  }
  const scope = [...structure.regions].filter((region) => [...touched].every((id) => region.blockIds.includes(id)))
    .sort((a, b) => a.blockIds.length - b.blockIds.length || compareText(a.regionId, b.regionId))[0];
  return { bindingId, name, valueId, kind,
    declarationScopeId: scope === undefined ? functionScopeId : scopeIdForRegion(scope.regionId) };
}

function valueReference(valueId: string, decisions: ReadonlyMap<string, ValueScheduleDecision>,
                        aliases: ReadonlyMap<string, string>, bindings: ReadonlyMap<string, AstBinding>) {
  const resolvedValueId = resolveAlias(valueId, aliases); const binding = bindings.get(resolvedValueId);
  return { valueId, resolvedValueId, representation: binding === undefined ? "inline" as const : "binding" as const,
    bindingId: binding?.bindingId ?? null };
}

function resolveAlias(valueId: string, aliases: ReadonlyMap<string, string>): string {
  let current = valueId; const seen = new Set<string>();
  while (aliases.has(current) && !seen.has(current)) { seen.add(current); current = aliases.get(current)!; }
  return current;
}

export function resolveParallelCopies(copies: readonly ParallelCopy[], nextScratch: () => string = defaultScratchFactory()) {
  let pending = copies.filter((item) => item.targetBindingId !== item.sourceBindingId).map((item) => ({ ...item }));
  const moves: SequentialMove[] = []; const scratchBindingIds: string[] = [];
  while (pending.length > 0) {
    const sources = new Set(pending.flatMap((item) => item.sourceBindingId ?? []));
    const readyIndex = pending.findIndex((item) => !sources.has(item.targetBindingId));
    if (readyIndex >= 0) {
      const [copy] = pending.splice(readyIndex, 1);
      moves.push({ targetBindingId: copy!.targetBindingId, source: copySource(copy!), reason: "parallel-copy" });
      continue;
    }
    const pivot = pending[0]!; const scratch = nextScratch(); scratchBindingIds.push(scratch);
    moves.push({ targetBindingId: scratch, source: { kind: "binding", id: pivot.targetBindingId }, reason: "cycle-save" });
    pending = pending.map((item) => item.sourceBindingId === pivot.targetBindingId
      ? { ...item, sourceBindingId: scratch } : item);
  }
  return { moves, scratchBindingIds };
}

function copySource(copy: ParallelCopy): MoveSource {
  return copy.sourceBindingId === null ? { kind: "value", id: copy.sourceValueId } :
    { kind: "binding", id: copy.sourceBindingId };
}
function defaultScratchFactory(): () => string { let index = 0; return () => `scratch:${index++}`; }
function scopeIdForRegion(regionId: string): string { return `${regionId}:scope`; }
function blockNodeId(blockId: string): string { return `${blockId}:ast-block`; }
function regionNodeId(regionId: string): string { return `${regionId}:ast-region`; }
function itemNodeId(item: StructureItem): string { return item.kind === "block" ? blockNodeId(item.id) : regionNodeId(item.id); }

function regionParentScopes(structure: FunctionStructure, functionScopeId: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const region of structure.regions) for (const item of region.items) if (item.kind === "region") {
    result.set(item.id, scopeIdForRegion(region.regionId));
  }
  for (const item of structure.body) if (item.kind === "region" && !result.has(item.id)) result.set(item.id, functionScopeId);
  return result;
}

export function computeAstCoverage(functions: readonly AstFunctionPlan[]): AstCoverage {
  const bindings = functions.flatMap((item) => item.bindings); const edgeCopies = functions.flatMap((item) => item.edgeCopies);
  return { functions: functions.length, blocks: functions.reduce((count, item) => count + item.blockNodes.length, 0),
    regions: functions.reduce((count, item) => count + item.regionNodes.length, 0),
    sourceOperations: functions.reduce((count, item) => count + item.sourceOperationCount, 0),
    operationNodes: functions.reduce((count, item) => count + item.operationNodes.length, 0), bindings: bindings.length,
    phiBindings: bindings.filter((item) => item.kind === "phi").length, edgeCopyPlans: edgeCopies.length,
    parallelCopies: edgeCopies.reduce((count, item) => count + item.parallelCopies.length, 0),
    criticalEdgeBlocks: edgeCopies.filter((item) => item.placement === "synthetic-edge-block").length,
    scratchBindings: bindings.filter((item) => item.kind === "scratch").length,
    unresolvedPhiOperands: functions.reduce((count, item) => count + item.unresolvedPhiOperands.length, 0),
    degradedRegions: functions.reduce((count, item) => count + item.regionNodes.filter((region) => region.status === "degraded").length, 0),
    unclassifiedTransfers: functions.reduce((count, item) => count + item.transfers.filter(
      (transfer) => transfer.kind === "unclassified").length, 0) };
}
