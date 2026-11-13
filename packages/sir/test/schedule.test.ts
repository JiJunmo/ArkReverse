import assert from "node:assert/strict";
import test from "node:test";
import { analyzeFunction, scheduleFunction, type EffectSummary, type ImportedEdge, type SirFunction,
  type SirOperation, type SirValue } from "../src/index.js";

const pure: EffectSummary = { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false,
  maySuspend: false, allocatesIdentity: false, orderBarrier: false };
const getter: EffectSummary = { reads: ["heap"], writes: [], mayInvokeUserCode: true, mayThrow: true,
  maySuspend: false, allocatesIdentity: false, orderBarrier: true };
const dynamic: EffectSummary = { reads: ["unknown"], writes: ["unknown"], mayInvokeUserCode: true, mayThrow: true,
  maySuspend: false, allocatesIdentity: false, orderBarrier: true };

test("materializes getters and calls while only inlining safe expressions", () => {
  const operations = [
    op("p", "b0", 0, "Core.Parameter", [], "vp", pure),
    op("c", "b0", 1, "Core.ConstantBits", [], "vc", pure),
    op("eq", "b0", 2, "Compare.StrictEqual", ["vp", "vc"], "ve", pure),
    op("get", "b0", 3, "Property.Get", ["vp"], "vg", getter),
    op("add", "b0", 4, "Dyn.Add", ["vg", "vc"], "va", dynamic),
    op("call", "b0", 5, "Call.Function", ["va"], "vr", dynamic),
    op("ret", "b0", 6, "Control.Return", ["vr"], "vret", { ...pure, orderBarrier: true }),
    op("if", "b0", 7, "Control.If", ["ve"], "vif", { ...pure, orderBarrier: true }),
  ];
  const fn = fixtureFunction(["b0"], [], operations, ["vp"]);
  const schedule = scheduleFunction(fn, analyzeFunction(fn));
  const decisions = new Map(schedule.values.map((item) => [item.valueId, item.disposition]));
  assert.equal(decisions.get("vp"), "parameter");
  assert.equal(decisions.get("vc"), "inline");
  assert.equal(decisions.get("ve"), "inline");
  assert.equal(decisions.get("vg"), "temporary");
  assert.equal(decisions.get("va"), "temporary");
  assert.equal(decisions.get("vr"), "temporary");
  assert.equal(decisions.get("vret"), "unused");
  assert.deepEqual(schedule.blocks[0]?.operationOrder, operations.map((item) => item.operationId));
  assert.equal(schedule.blocks[0]?.operationOrder.filter((id) => id === "get").length, 1);
  assert.deepEqual(schedule.blocks[0]?.barrierOperationIds, ["get", "add", "call", "ret", "if"]);
});

test("materializes a pure value that crosses a basic-block boundary", () => {
  const edges = [edge("e01", "b0", "b1")];
  const operations = [op("def", "b0", 0, "Compare.StrictEqual", [], "v", pure),
    op("use", "b1", 0, "Core.Use", ["v"], "out", pure)];
  const fn = fixtureFunction(["b0", "b1"], edges, operations);
  const schedule = scheduleFunction(fn, analyzeFunction(fn));
  assert.equal(schedule.values.find((item) => item.valueId === "v")?.disposition, "temporary");
});

test("reproduces dominating immutable leaves across blocks but retains stateful computations", () => {
  const operations = [op("literal", "b0", 0, "Literal.String", [], "text", pure),
    op("getter", "b0", 1, "Property.Get", [], "snapshot", getter),
    op("nan", "b0", 2, "Literal.NaN", [], "nanValue", pure),
    op("use", "b1", 0, "Core.Use", ["text", "snapshot", "nanValue"], "out", pure)];
  const fn = fixtureFunction(["b0", "b1"], [edge("next", "b0", "b1")], operations);
  const facts = analyzeFunction(fn), scheduled = scheduleFunction(fn, facts);
  assert.equal(scheduled.values.find(value => value.valueId === "text")?.disposition, "inline");
  assert.equal(scheduled.values.find(value => value.valueId === "snapshot")?.disposition, "temporary");
  assert.equal(scheduled.values.find(value => value.valueId === "nanValue")?.disposition, "temporary");
  assert.throws(() => scheduleFunction(fn, { ...facts, graphRevision: 2 }), /revision/);
});

test("aliases only a fully-bound Phi whose incoming values are identical", () => {
  const edges = [edge("e0", "b0", "b1", 0), edge("e1", "b0", "b1", 1)];
  const definition = op("def", "b0", 0, "Core.ConstantBits", [], "v", pure);
  const phi = { ...op("phi", "b1", 0, "Core.Phi", ["v", "v"], "vp", pure), phiOperands: [
    { operandIndex: 0, valueId: "v", kind: "predecessor-edge" as const, edgeId: "e0",
      throwableOperationId: null, status: "bound" as const },
    { operandIndex: 1, valueId: "v", kind: "predecessor-edge" as const, edgeId: "e1",
      throwableOperationId: null, status: "bound" as const },
  ] };
  const fn = fixtureFunction(["b0", "b1"], edges, [definition, phi]);
  const schedule = scheduleFunction(fn, analyzeFunction(fn));
  assert.deepEqual(schedule.aliases.map(({ fromValueId, toValueId, ruleId }) => ({ fromValueId, toValueId, ruleId })),
    [{ fromValueId: "vp", toValueId: "v", ruleId: "phi-identical-inputs" }]);
  assert.equal(schedule.values.find((item) => item.valueId === "vp")?.disposition, "alias");
});

function fixtureFunction(blockIds: readonly string[], edges: readonly ImportedEdge[], operations: readonly SirOperation[],
                         parameterValueIds: readonly string[] = []): SirFunction {
  const values: SirValue[] = operations.flatMap((definition) => definition.resultValueIds.map((valueId) => ({ valueId,
    sourceNodeId: valueId, typeId: 0, definingOperationId: definition.operationId,
    userOperationIds: operations.filter((user) => user.operandValueIds.includes(valueId)).map((user) => user.operationId) })));
  return { functionId: "fixture", graphRevision: 1, rawFunctionEntityKey: null, moduleName: "fixture", name: "fixture",
    role: "top-level", target: "dynamic", importStatus: "complete", semantics: "complete", entryBlockId: blockIds[0] ?? null,
    endBlockId: blockIds.at(-1) ?? null, parameterValueIds, blocks: blockIds.map((blockId, rpoIndex) => ({ blockId, rpoIndex,
      immediateDominatorBlockId: null, flags: { start: rpoIndex === 0, end: rpoIndex === blockIds.length - 1,
        loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false,
        catchBegin: false, catchBody: false },
      predecessorEdgeIds: edges.filter((item) => item.toBlockId === blockId).map((item) => item.edgeId).sort(),
      successorEdgeIds: edges.filter((item) => item.fromBlockId === blockId)
        .sort((a, b) => a.successorIndex - b.successorIndex).map((item) => item.edgeId),
      operationIds: operations.filter((item) => item.blockId === blockId).map((item) => item.operationId) })),
    edges, operations, values };
}

function op(operationId: string, blockId: string, order: number, kind: string, operands: readonly string[],
            result: string, effects: EffectSummary): SirOperation {
  return { operationId, sourceNodeId: operationId, blockId, order, kind,
    opcode: { isa: "dynamic", value: order, name: kind.toUpperCase() }, conditionCode: null,
    operandValueIds: operands,
    operandRoles: operands.map((_, index) => `input${index}`), resultValueIds: [result], immediates: [],
    payload: { status: "none", values: [], unavailableReason: null }, phiOperands: [], semanticStatus: "lowered", effects,
    lowering: { ruleId: "test", catalogOpcodeName: kind, catalogSemanticsStatus: "official", reason: "fixture" },
    originSetIds: [] };
}

function edge(edgeId: string, fromBlockId: string, toBlockId: string, successorIndex = 0): ImportedEdge {
  return { edgeId, fromBlockId, toBlockId, successorIndex, kind: "unknown", evidence: "abckit-successor" };
}
