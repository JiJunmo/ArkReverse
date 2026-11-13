import type { FunctionAnalysisFacts, SirAnalysisV1 } from "./analysis-model.js";
import { isCrossBlockImmutableLeaf } from "./expression-policy.js";
import { canonicalHash, compareText } from "./canonical.js";
import type { SirFunction, SirOperation, SirProgramV1, SirValue } from "./model.js";
import type { AliasRewrite, FunctionSchedule, ScheduleCoverage, SirScheduleV1,
  ValueScheduleDecision } from "./schedule-model.js";
import { validateSirAnalysis, validateSirProgram, validateSirSchedule } from "./validate.js";

export function scheduleSir(program: SirProgramV1, analysis: SirAnalysisV1): SirScheduleV1 {
  const sirErrors = validateSirProgram(program);
  if (sirErrors.length > 0) throw new Error(`Cannot schedule invalid SIR: ${sirErrors.join("; ")}`);
  const analysisErrors = validateSirAnalysis(analysis, program);
  if (analysisErrors.length > 0) throw new Error(`Cannot schedule invalid SIR analysis: ${analysisErrors.join("; ")}`);
  const facts = new Map(analysis.functions.map((item) => [item.functionId, item]));
  const functions = program.functions.map((fn) => scheduleFunction(fn, facts.get(fn.functionId)!));
  const coverage = computeScheduleCoverage(functions);
  const unsigned = { schemaVersion: 1 as const, kind: "sir-schedule" as const,
    canonicalization: "canonical-json-v1" as const, sirId: program.sirId,
    analysisId: analysis.analysisId, sirStatus: program.status, sirSemantics: program.semantics,
    functions, coverage };
  const result: SirScheduleV1 = { ...unsigned, scheduleId: canonicalHash(unsigned) };
  const errors = validateSirSchedule(result, program, analysis);
  if (errors.length > 0) throw new Error(`SIR schedule invariant failure: ${errors.join("; ")}`);
  return result;
}

export function scheduleFunction(fn: SirFunction, facts: FunctionAnalysisFacts): FunctionSchedule {
  if (facts.functionId !== fn.functionId || facts.graphRevision !== fn.graphRevision)
    throw new Error("Schedule facts belong to another function revision");
  const operations = new Map(fn.operations.map((item) => [item.operationId, item]));
  const blockFacts = new Map(facts.blocks.map(block => [block.blockId, block]));
  const operationBlock = new Map(fn.operations.map((item) => [item.operationId, item.blockId]));
  const aliases: AliasRewrite[] = [];
  const values: ValueScheduleDecision[] = fn.values.map((value) => {
    const definition = operations.get(value.definingOperationId)!;
    const alias = identicalPhiAlias(value, definition);
    if (alias !== null) { aliases.push(alias); return decision(value, "alias", alias.reason); }
    if (fn.parameterValueIds.includes(value.valueId) || definition.kind === "Core.Parameter") {
      return decision(value, "parameter", "Function parameters are references supplied by the caller.");
    }
    if (value.userOperationIds.length === 0 && definition.kind !== "Core.CatchPhi") {
      return decision(value, "unused", isObservable(definition)
        ? "The result is unused, but the defining operation remains scheduled for its observable behavior."
        : "The pure result has no users; a later rewrite may remove its defining operation.");
    }
    if (definition.kind === "Core.Phi" || definition.kind === "Core.CatchPhi") {
      return decision(value, "phi", "Phi values are materialized on CFG edges and cannot be duplicated as expressions.");
    }
    if (!isSafeToDuplicateOrDelay(definition)) {
      return decision(value, "temporary", "The definition may observe or change state, throw, allocate identity, suspend, or cross an order barrier.");
    }
    const sameBlock = value.userOperationIds.every((id) => operationBlock.get(id) === definition.blockId);
    const afterDefinition = value.userOperationIds.every((id) => (operations.get(id)?.order ?? -1) > definition.order);
    const duplicable = isFreelyDuplicable(definition);
    if (!sameBlock && isCrossBlockImmutableLeaf(definition) &&
        value.userOperationIds.every(id => blockFacts.get(operationBlock.get(id) ?? "")?.dominatorBlockIds.includes(definition.blockId)))
      return decision(value, "inline", "The immutable leaf dominates every use and may be reproduced across blocks without observing state.");
    if (sameBlock && afterDefinition && (value.userOperationIds.length === 1 || duplicable)) {
      return decision(value, "inline", duplicable
        ? "The immutable leaf can be duplicated without changing evaluation."
        : "The pure single-use definition can be delayed to its same-block user.");
    }
    return decision(value, "temporary", !sameBlock ? "The value crosses a basic-block boundary." :
      !afterDefinition ? "The use does not follow the definition in block order." : "The non-leaf value has multiple users.");
  }).sort((a, b) => compareText(a.valueId, b.valueId));
  const decisions = new Map(values.map((item) => [item.valueId, item]));
  const blocks = fn.blocks.map((block) => ({
    blockId: block.blockId,
    operationOrder: [...block.operationIds],
    observableOperationIds: block.operationIds.filter((id) => isObservable(operations.get(id)!)),
    barrierOperationIds: block.operationIds.filter((id) => operations.get(id)!.effects.orderBarrier),
    inlineValueIds: block.operationIds.flatMap((id) => operations.get(id)!.resultValueIds)
      .filter((id) => decisions.get(id)?.disposition === "inline"),
    temporaryValueIds: block.operationIds.flatMap((id) => operations.get(id)!.resultValueIds)
      .filter((id) => decisions.get(id)?.disposition === "temporary"),
  }));
  return { functionId: fn.functionId, graphRevision: fn.graphRevision, blocks, values,
    aliases: aliases.sort((a, b) => compareText(a.fromValueId, b.fromValueId)) };
}

function identicalPhiAlias(value: SirValue, operation: SirOperation): AliasRewrite | null {
  if (operation.kind !== "Core.Phi" || operation.operandValueIds.length === 0 ||
      operation.phiOperands.some((item) => item.status !== "bound")) return null;
  const target = operation.operandValueIds[0]!;
  if (!operation.operandValueIds.every((item) => item === target) || target === value.valueId) return null;
  return { fromValueId: value.valueId, toValueId: target, ruleId: "phi-identical-inputs",
    reason: "Every bound incoming edge supplies the same SSA value; replacing the Phi does not evaluate it again." };
}

function isSafeToDuplicateOrDelay(operation: SirOperation): boolean {
  const effect = operation.effects;
  return operation.semanticStatus === "lowered" && effect.reads.length === 0 && effect.writes.length === 0 &&
    !effect.mayInvokeUserCode && !effect.mayThrow && !effect.maySuspend && !effect.allocatesIdentity && !effect.orderBarrier;
}

function isFreelyDuplicable(operation: SirOperation): boolean {
  return operation.kind === "Core.ConstantBits" || operation.kind.startsWith("Literal.");
}

function isObservable(operation: SirOperation): boolean {
  const effect = operation.effects;
  return effect.reads.length > 0 || effect.writes.length > 0 || effect.mayInvokeUserCode || effect.mayThrow ||
    effect.maySuspend || effect.allocatesIdentity || effect.orderBarrier || operation.semanticStatus !== "lowered";
}

function decision(value: SirValue, disposition: ValueScheduleDecision["disposition"], reason: string): ValueScheduleDecision {
  return { valueId: value.valueId, definingOperationId: value.definingOperationId,
    disposition, userOperationIds: [...value.userOperationIds], reason };
}

export function computeScheduleCoverage(functions: readonly FunctionSchedule[]): ScheduleCoverage {
  const blocks = functions.flatMap((item) => item.blocks); const values = functions.flatMap((item) => item.values);
  return { functions: functions.length, blocks: blocks.length,
    operations: blocks.reduce((count, item) => count + item.operationOrder.length, 0),
    observableOperations: blocks.reduce((count, item) => count + item.observableOperationIds.length, 0),
    barriers: blocks.reduce((count, item) => count + item.barrierOperationIds.length, 0), values: values.length,
    parameters: values.filter((item) => item.disposition === "parameter").length,
    phiValues: values.filter((item) => item.disposition === "phi").length,
    inlineValues: values.filter((item) => item.disposition === "inline").length,
    temporaryValues: values.filter((item) => item.disposition === "temporary").length,
    aliases: values.filter((item) => item.disposition === "alias").length,
    unusedValues: values.filter((item) => item.disposition === "unused").length };
}
