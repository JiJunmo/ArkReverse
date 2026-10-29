import assert from "node:assert/strict";
import test from "node:test";
import { analyzeFunction, buildFunctionAst, resolveParallelCopies, scheduleFunction, structureFunction,
  type EffectSummary, type ImportedEdge, type ParallelCopy, type SirFunction, type SirOperation, type SirValue } from "../src/index.js";

const pure: EffectSummary = { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false,
  maySuspend: false, allocatesIdentity: false, orderBarrier: false };

test("sequentializes a parallel-copy cycle through one scratch binding", () => {
  const copies: ParallelCopy[] = [
    { targetValueId: "va", targetBindingId: "a", sourceValueId: "vb", sourceBindingId: "b" },
    { targetValueId: "vb", targetBindingId: "b", sourceValueId: "va", sourceBindingId: "a" },
  ];
  const result = resolveParallelCopies(copies, () => "swap");
  assert.deepEqual(result.scratchBindingIds, ["swap"]);
  assert.deepEqual(result.moves, [
    { targetBindingId: "swap", source: { kind: "binding", id: "a" }, reason: "cycle-save" },
    { targetBindingId: "a", source: { kind: "binding", id: "b" }, reason: "parallel-copy" },
    { targetBindingId: "b", source: { kind: "binding", id: "swap" }, reason: "parallel-copy" },
  ]);
});

test("creates a synthetic block only for a critical edge carrying Phi copies", () => {
  const edges = [
    edge("entry-s", "entry", "s", 0, "true"), edge("entry-p", "entry", "p", 1, "false"),
    edge("s-t", "s", "t", 0, "true"), edge("s-x", "s", "x", 1, "false"),
    edge("p-t", "p", "t"), edge("t-x", "t", "x"),
  ];
  const parameterS = op("param-s", "entry", 0, "Core.Parameter", [], "vs");
  const parameterP = op("param-p", "entry", 1, "Core.Parameter", [], "vp");
  const phi = { ...op("phi", "t", 0, "Core.Phi", ["vs", "vp"], "joined"), phiOperands: [
    { operandIndex: 0, valueId: "vs", kind: "predecessor-edge" as const, edgeId: "s-t",
      throwableOperationId: null, status: "bound" as const },
    { operandIndex: 1, valueId: "vp", kind: "predecessor-edge" as const, edgeId: "p-t",
      throwableOperationId: null, status: "bound" as const },
  ] };
  const use = op("use", "t", 1, "Core.Use", ["joined"], "out");
  const fn = graph(["entry", "s", "p", "t", "x"], edges, [parameterS, parameterP, phi, use], ["vs", "vp"]);
  const facts = analyzeFunction(fn); const schedule = scheduleFunction(fn, facts);
  const ast = buildFunctionAst(fn, schedule, structureFunction(fn, facts, schedule));
  const critical = ast.edgeCopies.find((item) => item.edgeId === "s-t")!;
  assert.equal(critical.placement, "synthetic-edge-block");
  assert.match(critical.syntheticBlockId ?? "", /edge-block:s-t$/);
  assert.equal(critical.parallelCopies.length, 1);
  assert.equal(ast.edgeCopies.find((item) => item.edgeId === "s-x")?.placement, "none");
  assert.equal(ast.bindings.find((item) => item.valueId === "joined")?.declarationScopeId, ast.functionScopeId);
});

test("keeps throwable CatchPhi operands unresolved instead of treating them as CFG-edge copies", () => {
  const thrown = op("thrown", "b0", 0, "Core.Parameter", [], "error");
  const catchPhi = { ...op("catch", "b1", 0, "Core.CatchPhi", ["error"], "caught"), phiOperands: [
    { operandIndex: 0, valueId: "error", kind: "throwable" as const, edgeId: null,
      throwableOperationId: "thrown", status: "bound" as const },
  ] };
  const fn = graph(["b0", "b1"], [edge("e", "b0", "b1")], [thrown, catchPhi], ["error"]);
  const facts = analyzeFunction(fn); const schedule = scheduleFunction(fn, facts);
  const ast = buildFunctionAst(fn, schedule, structureFunction(fn, facts, schedule));
  assert.deepEqual(ast.unresolvedPhiOperands, [{ operationId: "catch", operandIndex: 0, valueId: "error",
    reason: "catch-phi-throwable" }]);
  assert.equal(ast.edgeCopies[0]?.parallelCopies.length, 0);
});

test("creates an edge copy for the ordinary predecessor input of a mixed CatchPhi", () => {
  const thrown = op("thrown", "thrower", 0, "Core.Parameter", [], "error");
  const normal = op("normal", "normal", 0, "Core.Parameter", [], "fallback");
  const catchPhi = { ...op("catch", "catch", 0, "Core.CatchPhi", ["error", "fallback"], "caught"), phiOperands: [
    { operandIndex: 0, valueId: "error", kind: "throwable" as const, edgeId: null,
      throwableOperationId: "thrown", status: "bound" as const },
    { operandIndex: 1, valueId: "fallback", kind: "predecessor-edge" as const, edgeId: "normal-catch",
      throwableOperationId: null, status: "bound" as const },
  ] };
  const use = op("use", "catch", 1, "Core.Use", ["caught"], "out");
  const edges = [edge("throw-catch", "thrower", "catch", 0, "exception"),
    edge("normal-catch", "normal", "catch")];
  const fn = graph(["thrower", "normal", "catch"], edges, [thrown, normal, catchPhi, use], ["error", "fallback"]);
  const facts = analyzeFunction(fn); const schedule = scheduleFunction(fn, facts);
  const ast = buildFunctionAst(fn, schedule, structureFunction(fn, facts, schedule));
  assert.deepEqual(ast.unresolvedPhiOperands, [{ operationId: "catch", operandIndex: 0, valueId: "error",
    reason: "catch-phi-throwable" }]);
  assert.equal(ast.edgeCopies.find((item) => item.edgeId === "throw-catch")?.parallelCopies.length, 0);
  assert.deepEqual(ast.edgeCopies.find((item) => item.edgeId === "normal-catch")?.parallelCopies.map((item) => ({
    targetValueId: item.targetValueId, sourceValueId: item.sourceValueId,
  })), [{ targetValueId: "caught", sourceValueId: "fallback" }]);
});

function graph(blockIds: readonly string[], edges: readonly ImportedEdge[], operations: readonly SirOperation[],
               parameterValueIds: readonly string[] = []): SirFunction {
  const values: SirValue[] = operations.flatMap((definition) => definition.resultValueIds.map((valueId) => ({ valueId,
    sourceNodeId: valueId, typeId: 0, definingOperationId: definition.operationId,
    userOperationIds: operations.filter((user) => user.operandValueIds.includes(valueId)).map((user) => user.operationId) })));
  return { functionId: "fixture", graphRevision: 1, rawFunctionEntityKey: null, moduleName: "fixture", name: "fixture",
    role: "top-level", target: "dynamic", importStatus: "complete", semantics: "complete", entryBlockId: blockIds[0] ?? null,
    endBlockId: blockIds.find((id) => !edges.some((edge) => edge.fromBlockId === id)) ?? null, parameterValueIds,
    blocks: blockIds.map((blockId, rpoIndex) => ({ blockId, rpoIndex, immediateDominatorBlockId: null,
      flags: { start: rpoIndex === 0, end: !edges.some((edge) => edge.fromBlockId === blockId), loopHead: false,
        loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
      predecessorEdgeIds: edges.filter((edge) => edge.toBlockId === blockId).map((edge) => edge.edgeId).sort(),
      successorEdgeIds: edges.filter((edge) => edge.fromBlockId === blockId)
        .sort((a, b) => a.successorIndex - b.successorIndex).map((edge) => edge.edgeId),
      operationIds: operations.filter((item) => item.blockId === blockId).map((item) => item.operationId) })),
    edges, operations, values };
}

function op(operationId: string, blockId: string, order: number, kind: string, operands: readonly string[],
            result: string): SirOperation {
  return { operationId, sourceNodeId: operationId, blockId, order, kind,
    opcode: { isa: "dynamic", value: order, name: kind.toUpperCase() }, conditionCode: null,
    operandValueIds: operands,
    operandRoles: operands.map((_, index) => `input${index}`), resultValueIds: [result], immediates: [],
    payload: { status: "none", values: [], unavailableReason: null }, phiOperands: [], semanticStatus: "lowered", effects: pure,
    lowering: { ruleId: "test", catalogOpcodeName: kind, catalogSemanticsStatus: "official", reason: "fixture" }, originSetIds: [] };
}

function edge(edgeId: string, fromBlockId: string, toBlockId: string, successorIndex = 0,
              kind: ImportedEdge["kind"] = "unknown"): ImportedEdge {
  return { edgeId, fromBlockId, toBlockId, successorIndex, kind,
    evidence: kind === "true" ? "abckit-true-branch" : kind === "false" ? "abckit-false-branch" :
      kind === "unknown" ? "abckit-successor" : "sir-explicit" };
}
