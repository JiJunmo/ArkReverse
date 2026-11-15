import type { SirAnalysisV1 } from "./analysis-model.js";
import type { AstFunctionPlan, EdgeCopyPlan, ParallelCopy, SirAstV1, UnresolvedPhiOperand } from "./ast-model.js";
import { canonicalHash, canonicalJson, compareText } from "./canonical.js";
import type { SirFunction, SirProgramV1 } from "./model.js";
import type { FunctionSchedule, SirScheduleV1 } from "./schedule-model.js";
import type { FunctionStructure, SirStructureV1 } from "./structure-model.js";

export function validateSirAst(ast: SirAstV1, program?: SirProgramV1, analysis?: SirAnalysisV1,
                               schedule?: SirScheduleV1, structure?: SirStructureV1): readonly string[] {
  const errors: string[] = [];
  if (ast.schemaVersion !== 1 || ast.kind !== "sir-ast" || ast.canonicalization !== "canonical-json-v1") {
    errors.push("SIR AST envelope is invalid");
  }
  const { astId: _id, ...unsigned } = ast;
  if (ast.astId !== canonicalHash(unsigned)) errors.push("astId does not match canonical content");
  if (program !== undefined && (ast.sirId !== program.sirId || ast.sirStatus !== program.status ||
      ast.sirSemantics !== program.semantics || ast.functions.length !== program.functions.length)) {
    errors.push("AST source identity, status, or function inventory differs from SIR");
  }
  if (analysis !== undefined && ast.analysisId !== analysis.analysisId) errors.push("AST references another analysis");
  if (schedule !== undefined && ast.scheduleId !== schedule.scheduleId) errors.push("AST references another schedule");
  if (structure !== undefined && ast.structureId !== structure.structureId) errors.push("AST references another structure");
  for (const fn of ast.functions) {
    const source = program?.functions.find(item => item.functionId === fn.functionId);
    if (source === undefined && program !== undefined) {
      errors.push(`AST function ${fn.functionId} is absent from SIR`);
      continue;
    }
    errors.push(...validateFunctionAst(fn, source, schedule?.functions.find(item => item.functionId === fn.functionId),
      structure?.functions.find(item => item.functionId === fn.functionId)));
  }
  const bindings = ast.functions.flatMap((item) => item.bindings);
  const edgeCopies = ast.functions.flatMap((item) => item.edgeCopies);
  const expectedCoverage = { functions: ast.functions.length,
    blocks: ast.functions.reduce((count, item) => count + item.blockNodes.length, 0),
    regions: ast.functions.reduce((count, item) => count + item.regionNodes.length, 0),
    sourceOperations: ast.functions.reduce((count, item) => count + item.sourceOperationCount, 0),
    operationNodes: ast.functions.reduce((count, item) => count + item.operationNodes.length, 0), bindings: bindings.length,
    phiBindings: bindings.filter((item) => item.kind === "phi").length, edgeCopyPlans: edgeCopies.length,
    parallelCopies: edgeCopies.reduce((count, item) => count + item.parallelCopies.length, 0),
    criticalEdgeBlocks: edgeCopies.filter((item) => item.placement === "synthetic-edge-block").length,
    scratchBindings: bindings.filter((item) => item.kind === "scratch").length,
    unresolvedPhiOperands: ast.functions.reduce((count, item) => count + item.unresolvedPhiOperands.length, 0),
    degradedRegions: ast.functions.reduce((count, item) => count + item.regionNodes.filter(
      (region) => region.status === "degraded").length, 0),
    unclassifiedTransfers: ast.functions.reduce((count, item) => count + item.transfers.filter(
      (transfer) => transfer.kind === "unclassified").length, 0) };
  if (canonicalJson(expectedCoverage) !== canonicalJson(ast.coverage)) errors.push("SIR AST coverage differs from contents");
  return [...new Set(errors)];
}

export function validateFunctionAst(fn: AstFunctionPlan, source?: SirFunction, scheduled?: FunctionSchedule,
                                    structured?: FunctionStructure): readonly string[] {
  const errors: string[] = [];
  if (source !== undefined && (fn.graphRevision !== source.graphRevision || fn.sourceOperationCount !== source.operations.length)) {
    errors.push(`AST function ${fn.functionId} revision or operation count differs from SIR`);
  }
  if (structured !== undefined && (canonicalJson(fn.rootItems) !== canonicalJson(structured.body) ||
      canonicalJson(fn.transfers) !== canonicalJson(structured.transfers))) {
    errors.push(`AST function ${fn.functionId} changes structured roots or transfers`);
  }
  if (canonicalJson(fn.rootNodeIds) !== canonicalJson(fn.rootItems.map((item) =>
      item.kind === "block" ? `${item.id}:ast-block` : `${item.id}:ast-region`))) {
    errors.push(`AST function ${fn.functionId} root nodes differ from root items`);
  }
  uniqueIds(fn.bindings.map((item) => item.bindingId), `AST function ${fn.functionId} binding`, errors);
  uniqueIds(fn.scopes.map((item) => item.scopeId), `AST function ${fn.functionId} scope`, errors);
  uniqueIds(fn.blockNodes.map((item) => item.nodeId), `AST function ${fn.functionId} block node`, errors);
  uniqueIds(fn.regionNodes.map((item) => item.nodeId), `AST function ${fn.functionId} region node`, errors);
  uniqueIds(fn.operationNodes.map((item) => item.nodeId), `AST function ${fn.functionId} operation node`, errors);
  uniqueIds(fn.edgeCopies.map((item) => item.edgeId), `AST function ${fn.functionId} edge plan`, errors);
  if (new Set(fn.bindings.map((item) => item.name)).size !== fn.bindings.length ||
      fn.bindings.some((item) => !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item.name))) {
    errors.push(`AST function ${fn.functionId} binding names are not unique valid identifiers`);
  }
  const bindingIds = new Set(fn.bindings.map((item) => item.bindingId));
  const scopeIds = new Set(fn.scopes.map((item) => item.scopeId));
  if (!scopeIds.has(fn.functionScopeId)) errors.push(`AST function ${fn.functionId} lacks its function scope`);
  if (structured !== undefined && (fn.scopes.length !== structured.regions.length + 1 ||
      structured.regions.some((region) => !fn.scopes.some((scope) => scope.regionId === region.regionId)))) {
    errors.push(`AST function ${fn.functionId} scope inventory differs from structured regions`);
  }
  for (const binding of fn.bindings) if (!scopeIds.has(binding.declarationScopeId)) {
    errors.push(`AST binding ${binding.bindingId} has a dangling declaration scope`);
  }
  for (const scope of fn.scopes) {
    if (scope.parentScopeId !== null && !scopeIds.has(scope.parentScopeId)) errors.push(`AST scope ${scope.scopeId} has a dangling parent`);
    const expected = fn.bindings.filter((item) => item.declarationScopeId === scope.scopeId).map((item) => item.bindingId);
    if (canonicalJson(scope.declarationBindingIds) !== canonicalJson(expected)) {
      errors.push(`AST scope ${scope.scopeId} declaration inventory differs from bindings`);
    }
    const seen = new Set<string>(); let current: string | null = scope.scopeId;
    while (current !== null) {
      if (seen.has(current)) { errors.push(`AST scope ${scope.scopeId} parent chain contains a cycle`); break; }
      seen.add(current); current = fn.scopes.find((item) => item.scopeId === current)?.parentScopeId ?? null;
    }
  }
  if (source !== undefined && structured !== undefined) {
    const aliases = new Map(scheduled?.aliases.map((item) => [item.fromValueId, item.toValueId]) ?? []);
    const valueBindings = new Map(fn.bindings.filter((item) => item.valueId !== null).map((item) => [item.valueId!, item.bindingId]));
    const decisions = new Map(scheduled?.values.map((item) => [item.valueId, item.disposition]) ?? []);
    if (fn.blockNodes.length !== source.blocks.length || fn.blockNodes.some((item) =>
      !source.blocks.some((block) => block.blockId === item.blockId))) errors.push(`AST function ${fn.functionId} block inventory differs from SIR`);
    if (fn.regionNodes.length !== structured.regions.length || fn.regionNodes.some((item) =>
      !structured.regions.some((region) => region.regionId === item.regionId))) {
      errors.push(`AST function ${fn.functionId} region inventory differs from structure`);
    }
    for (const node of fn.blockNodes) {
      const block = source.blocks.find((item) => item.blockId === node.blockId)!;
      const expectedOperations = block.operationIds.filter((id) => source.operations.find((item) => item.operationId === id)?.kind !== "Core.Parameter" &&
        source.operations.find((item) => item.operationId === id)?.kind !== "Core.Phi").map((id) => `${id}:ast`);
      const expectedTransfers = structured.transfers.filter((item) => item.fromBlockId === block.blockId).map((item) => item.edgeId);
      if (canonicalJson(node.operationNodeIds) !== canonicalJson(expectedOperations) ||
          canonicalJson(node.outgoingTransferIds) !== canonicalJson(expectedTransfers)) {
        errors.push(`AST block ${node.blockId} changes operation or transfer ownership`);
      }
    }
    for (const node of fn.regionNodes) {
      const region = structured.regions.find((item) => item.regionId === node.regionId)!;
      const expectedChildren = region.items.map((item) => item.kind === "block" ? `${item.id}:ast-block` : `${item.id}:ast-region`);
      const expectedArms = region.arms.map((item) => ({ kind: item.kind, entryBlockId: item.entryBlockId,
        edgeIds: item.edgeIds, blockNodeIds: item.blockIds.map((id) => `${id}:ast-block`) }));
      if (node.kind !== region.kind || node.status !== region.status || node.joinBlockId !== region.joinBlockId ||
          node.headerBlockNodeId !== (region.headerBlockId === null ? null : `${region.headerBlockId}:ast-block`) ||
          canonicalJson(node.childNodeIds) !== canonicalJson(expectedChildren) ||
          canonicalJson(node.arms) !== canonicalJson(expectedArms)) errors.push(`AST region ${node.regionId} differs from structure`);
    }
    const expectedOperations = source.operations.filter((item) => item.kind !== "Core.Parameter" && item.kind !== "Core.Phi");
    if (fn.operationNodes.length !== expectedOperations.length || fn.operationNodes.some((item) =>
      !expectedOperations.some((operation) => operation.operationId === item.operationId))) {
      errors.push(`AST function ${fn.functionId} operation inventory differs from SIR lowering rules`);
    }
    for (const node of fn.operationNodes) {
      const operation = source.operations.find((item) => item.operationId === node.operationId)!;
      if (node.kind !== operation.kind || node.semanticStatus !== operation.semanticStatus ||
          canonicalJson(node.operands.map((item) => item.role)) !== canonicalJson(operation.operandRoles) ||
          canonicalJson(node.operands.map((item) => item.value.valueId)) !== canonicalJson(operation.operandValueIds) ||
          canonicalJson(node.results.map((item) => item.valueId)) !== canonicalJson(operation.resultValueIds)) {
        errors.push(`AST operation ${node.operationId} changes SIR semantics or operand/result order`);
      }
      for (const operand of node.operands) if (operand.value.bindingId !== null && !bindingIds.has(operand.value.bindingId)) {
        errors.push(`AST operation ${node.operationId} has a dangling operand binding`);
      }
      for (const operand of node.operands) {
        const resolved = resolveAlias(operand.value.valueId, aliases); const bindingId = valueBindings.get(resolved) ?? null;
        if (operand.value.resolvedValueId !== resolved || operand.value.bindingId !== bindingId ||
            operand.value.representation !== (bindingId === null ? "inline" : "binding")) {
          errors.push(`AST operation ${node.operationId} operand ${operand.value.valueId} differs from alias/binding plan`);
        }
      }
      for (const result of node.results) if (result.bindingId !== null && !bindingIds.has(result.bindingId)) {
        errors.push(`AST operation ${node.operationId} has a dangling result binding`);
      }
      for (const result of node.results) {
        const bindingId = valueBindings.get(result.valueId) ?? null;
        const expectedRepresentation = bindingId !== null ? "binding" : decisions.get(result.valueId) === "inline" ? "inline" : "discard";
        if (result.bindingId !== bindingId || result.representation !== expectedRepresentation) {
          errors.push(`AST operation ${node.operationId} result ${result.valueId} differs from schedule disposition`);
        }
      }
    }
    validateBindings(fn, source, scheduled, errors);
    validateEdgeCopies(fn, source, scheduled, errors);
  }
  return errors;
}

function validateBindings(fn: AstFunctionPlan, source: SirProgramV1["functions"][number],
                          schedule: SirScheduleV1["functions"][number] | undefined, errors: string[]): void {
  if (schedule === undefined) return;
  for (const decision of schedule.values) {
    const expectedKind = decision.disposition === "parameter" ? "parameter" : decision.disposition === "temporary" ? "temporary" :
      decision.disposition === "phi" ? "phi" : null;
    const matches = fn.bindings.filter((item) => item.valueId === decision.valueId);
    if ((expectedKind === null && matches.length !== 0) || (expectedKind !== null &&
        (matches.length !== 1 || matches[0]!.kind !== expectedKind))) {
      errors.push(`AST value ${decision.valueId} binding differs from schedule disposition`);
    }
  }
  if (fn.bindings.some((item) => item.valueId !== null && !source.values.some((value) => value.valueId === item.valueId))) {
    errors.push(`AST function ${fn.functionId} has a binding for an unknown value`);
  }
}

function validateEdgeCopies(fn: AstFunctionPlan, source: SirProgramV1["functions"][number],
                            schedule: SirScheduleV1["functions"][number] | undefined, errors: string[]): void {
  if (fn.edgeCopies.length !== source.edges.length || fn.edgeCopies.some((item) =>
      !source.edges.some((edge) => edge.edgeId === item.edgeId))) errors.push(`AST function ${fn.functionId} edge-copy inventory differs from CFG`);
  const aliases = new Map(schedule?.aliases.map((item) => [item.fromValueId, item.toValueId]) ?? []);
  const bindings = new Map(fn.bindings.filter((item) => item.valueId !== null).map((item) => [item.valueId!, item]));
  const expectedByEdge = new Map(source.edges.map((edge) => [edge.edgeId, [] as ParallelCopy[]]));
  for (const operation of source.operations.filter((item) => item.kind === "Core.Phi" || item.kind === "Core.CatchPhi")) {
    const target = operation.resultValueIds[0];
    if (target === undefined || aliases.has(target)) continue;
    const targetBinding = bindings.get(target);
    if (targetBinding === undefined) continue;
    for (const phi of operation.phiOperands) if (phi.kind === "predecessor-edge" && phi.status === "bound" && phi.edgeId !== null) {
      const resolved = resolveAlias(phi.valueId, aliases); const sourceBinding = bindings.get(resolved)?.bindingId ?? null;
      if (sourceBinding !== targetBinding.bindingId) expectedByEdge.get(phi.edgeId)?.push({ targetValueId: target,
        targetBindingId: targetBinding.bindingId, sourceValueId: resolved, sourceBindingId: sourceBinding });
    }
  }
  const scratchIds = new Set(fn.bindings.filter((item) => item.kind === "scratch").map((item) => item.bindingId));
  const usedScratchIds = new Set<string>();
  for (const plan of fn.edgeCopies) {
    const edge = source.edges.find((item) => item.edgeId === plan.edgeId)!;
    const expectedCopies = [...(expectedByEdge.get(plan.edgeId) ?? [])].sort((a, b) => compareText(a.targetBindingId, b.targetBindingId));
    if (canonicalJson(plan.parallelCopies) !== canonicalJson(expectedCopies)) errors.push(`AST edge ${plan.edgeId} Phi copies differ from SIR`);
    const outgoing = source.edges.filter((item) => item.fromBlockId === edge.fromBlockId).length;
    const incoming = source.edges.filter((item) => item.toBlockId === edge.toBlockId).length;
    const expectedPlacement = expectedCopies.length === 0 ? "none" : outgoing === 1 ? "source-end" :
      incoming === 1 ? "target-start" : "synthetic-edge-block";
    if (plan.placement !== expectedPlacement || (plan.syntheticBlockId !== null) !== (expectedPlacement === "synthetic-edge-block")) {
      errors.push(`AST edge ${plan.edgeId} has an unsafe Phi-copy placement`);
    }
    if (!movesImplementParallelCopies(plan, scratchIds)) errors.push(`AST edge ${plan.edgeId} sequential moves do not implement its parallel copies`);
    for (const move of plan.sequentialMoves.filter((item) => item.reason === "cycle-save")) usedScratchIds.add(move.targetBindingId);
  }
  if (canonicalJson([...usedScratchIds].sort(compareText)) !== canonicalJson([...scratchIds].sort(compareText))) {
    errors.push(`AST function ${fn.functionId} scratch bindings differ from parallel-copy cycles`);
  }
  const expectedUnresolved: UnresolvedPhiOperand[] = [];
  for (const operation of source.operations.filter((item) => item.kind === "Core.Phi" || item.kind === "Core.CatchPhi")) {
    for (const phi of operation.phiOperands) {
      if (phi.kind === "throwable") expectedUnresolved.push({ operationId: operation.operationId,
        operandIndex: phi.operandIndex, valueId: phi.valueId, reason: "catch-phi-throwable" });
      else if (phi.status !== "bound" || phi.edgeId === null) expectedUnresolved.push({ operationId: operation.operationId,
        operandIndex: phi.operandIndex, valueId: phi.valueId, reason: "partial-edge-binding" });
    }
  }
  expectedUnresolved.sort((a, b) => compareText(a.operationId, b.operationId) || a.operandIndex - b.operandIndex);
  if (canonicalJson(fn.unresolvedPhiOperands) !== canonicalJson(expectedUnresolved)) {
    errors.push(`AST function ${fn.functionId} unresolved Phi inventory differs from SIR`);
  }
}

function movesImplementParallelCopies(plan: EdgeCopyPlan, scratchIds: ReadonlySet<string>): boolean {
  if (plan.sequentialMoves.filter((item) => item.reason === "parallel-copy").length !== plan.parallelCopies.length ||
      canonicalJson(plan.sequentialMoves.filter((item) => item.reason === "parallel-copy").map((item) => item.targetBindingId).sort(compareText)) !==
      canonicalJson(plan.parallelCopies.map((item) => item.targetBindingId).sort(compareText))) return false;
  const state = new Map<string, string>();
  const allBindings = new Set(plan.parallelCopies.flatMap((item) => [item.targetBindingId, ...(item.sourceBindingId === null ? [] : [item.sourceBindingId]) ]));
  for (const id of allBindings) state.set(id, `old:${id}`);
  const expected = new Map(plan.parallelCopies.map((item) => [item.targetBindingId,
    item.sourceBindingId === null ? `value:${item.sourceValueId}` : `old:${item.sourceBindingId}`]));
  for (const move of plan.sequentialMoves) {
    if (move.reason === "cycle-save" && !scratchIds.has(move.targetBindingId)) return false;
    const value = move.source.kind === "value" ? `value:${move.source.id}` : state.get(move.source.id);
    if (value === undefined) return false;
    state.set(move.targetBindingId, value);
  }
  return [...expected].every(([id, value]) => state.get(id) === value);
}

function resolveAlias(valueId: string, aliases: ReadonlyMap<string, string>): string {
  let current = valueId; const seen = new Set<string>();
  while (aliases.has(current) && !seen.has(current)) { seen.add(current); current = aliases.get(current)!; }
  return current;
}
function uniqueIds(ids: readonly string[], label: string, errors: string[]): void {
  if (new Set(ids).size !== ids.length) errors.push(`${label} IDs are not unique`);
}
