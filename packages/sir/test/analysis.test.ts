import assert from "node:assert/strict";
import test from "node:test";
import { analyzeFunction, type ImportedEdge, type SirFunction, type SirOperation, type SirValue } from "../src/index.js";

test("computes dominance and post-dominance for a diamond", () => {
  const fn = graphFunction(["b0", "b1", "b2", "b3"], [
    edge("e01", "b0", "b1", 0, "true"), edge("e02", "b0", "b2", 1, "false"),
    edge("e13", "b1", "b3"), edge("e23", "b2", "b3"),
  ], "b0");
  const facts = analyzeFunction(fn);
  const b0 = facts.blocks.find((item) => item.blockId === "b0")!;
  const b3 = facts.blocks.find((item) => item.blockId === "b3")!;
  assert.deepEqual(b3.dominatorBlockIds, ["b0", "b3"]);
  assert.equal(b3.immediateDominatorBlockId, "b0");
  assert.deepEqual(b0.postDominatorBlockIds, ["b0", "b3"]);
  assert.equal(b0.immediatePostDominatorBlockId, "b3");
  assert.equal(facts.edges.find((item) => item.edgeId === "e13")?.kind, "unconditional");
});

test("finds a reducible natural loop and its back edge", () => {
  const fn = graphFunction(["b0", "b1", "b2", "b3"], [
    edge("e01", "b0", "b1"), edge("e12", "b1", "b2", 0, "true"),
    edge("e13", "b1", "b3", 1, "false"), edge("e21", "b2", "b1"),
  ], "b0");
  const facts = analyzeFunction(fn);
  assert.equal(facts.sccs.find((item) => item.blockIds.includes("b1"))?.classification, "reducible-loop-region");
  assert.deepEqual(facts.naturalLoops, [{ loopId: "fixture:loop:b1", headerBlockId: "b1",
    backEdgeIds: ["e21"], blockIds: ["b1", "b2"] }]);
});

test("keeps infinite-loop blocks outside the post-dominator exit domain", () => {
  const facts = analyzeFunction(graphFunction(["b0", "b1"], [edge("e01", "b0", "b1"), edge("e11", "b1", "b1")], "b0"));
  assert.deepEqual(facts.exitBlockIds, []);
  assert.deepEqual(facts.nonTerminatingBlockIds, ["b0", "b1"]);
  assert.deepEqual(facts.blocks.find((item) => item.blockId === "b0")?.postDominatorBlockIds, ["b0"]);
  assert.equal(facts.blocks.find((item) => item.blockId === "b0")?.immediatePostDominatorBlockId, null);
  assert.deepEqual(facts.naturalLoops, [{ loopId: "fixture:loop:b1", headerBlockId: "b1",
    backEdgeIds: ["e11"], blockIds: ["b1"] }]);
});

test("classifies a two-entry cyclic SCC as irreducible", () => {
  const facts = analyzeFunction(graphFunction(["b0", "b1", "b2", "b3"], [
    edge("e01", "b0", "b1", 0, "true"), edge("e02", "b0", "b2", 1, "false"),
    edge("e12", "b1", "b2"), edge("e21", "b2", "b1"), edge("e13", "b1", "b3", 1),
  ], "b0"));
  const cyclic = facts.sccs.find((item) => item.cyclic)!;
  assert.equal(cyclic.classification, "irreducible-loop-region");
  assert.deepEqual(cyclic.entryEdgeIds, ["e01", "e02"]);
  assert.deepEqual(facts.naturalLoops, []);
});

test("places ordinary Phi uses on incoming edges for liveness", () => {
  const fn = graphFunction(["b0", "b1", "b2"], [
    edge("e01", "b0", "b1", 0, "true"), edge("e02", "b0", "b2", 1, "false"), edge("e12", "b1", "b2"),
  ], "b0", {
    b0: [operation("o0", "b0", [], ["v0"])],
    b1: [operation("o1", "b1", [], ["v1"])],
    b2: [{ ...operation("op", "b2", ["v0", "v1"], ["vp"]), opcode: { isa: "dynamic", value: 6, name: "PHI" },
      operandRoles: ["edgeValue0", "edgeValue1"], phiOperands: [
        { operandIndex: 0, valueId: "v0", kind: "predecessor-edge", edgeId: "e02", throwableOperationId: null, status: "bound" },
        { operandIndex: 1, valueId: "v1", kind: "predecessor-edge", edgeId: "e12", throwableOperationId: null, status: "bound" },
      ] }],
  });
  const facts = analyzeFunction(fn);
  assert.deepEqual(facts.edges.find((item) => item.edgeId === "e02")?.phiUseValueIds, ["v0"]);
  assert.deepEqual(facts.edges.find((item) => item.edgeId === "e12")?.phiUseValueIds, ["v1"]);
  assert.ok(facts.blocks.find((item) => item.blockId === "b0")?.liveOutValueIds.includes("v0"));
  assert.ok(facts.blocks.find((item) => item.blockId === "b1")?.liveOutValueIds.includes("v1"));
  assert.deepEqual(facts.blocks.find((item) => item.blockId === "b2")?.liveInValueIds, []);
});

test("preserves parallel EdgeIds and explicit exception edges", () => {
  const facts = analyzeFunction(graphFunction(["b0", "b1", "handler"], [
    edge("e-true", "b0", "b1", 0, "true"), edge("e-false", "b0", "b1", 1, "false"),
    edge("e-exception", "b1", "handler", 0, "exception"),
  ], "b0"));
  assert.equal(facts.edges.length, 3);
  assert.equal(facts.edges.find((item) => item.edgeId === "e-true")?.kind, "true");
  assert.equal(facts.edges.find((item) => item.edgeId === "e-false")?.kind, "false");
  assert.equal(facts.edges.find((item) => item.edgeId === "e-exception")?.kind, "exception");
  assert.equal(facts.edges.find((item) => item.edgeId === "e-exception")?.evidence, "explicit-sir-evidence");
  assert.equal(facts.blocks.find((item) => item.blockId === "handler")?.reachable, true);
});

function graphFunction(blockIds: readonly string[], edges: readonly ImportedEdge[], entryBlockId: string,
                       blockOperations: Readonly<Record<string, readonly SirOperation[]>> = {}): SirFunction {
  const operations = blockIds.flatMap((id) => blockOperations[id] ?? []);
  const values: SirValue[] = operations.flatMap((op) => op.resultValueIds.map((valueId) => ({ valueId,
    sourceNodeId: valueId, typeId: 0, definingOperationId: op.operationId,
    userOperationIds: operations.filter((user) => user.operandValueIds.includes(valueId)).map((user) => user.operationId) })));
  return { functionId: "fixture", graphRevision: 1, rawFunctionEntityKey: null, moduleName: "fixture", name: "fixture",
    role: "top-level", target: "dynamic", importStatus: "complete", semantics: "complete", entryBlockId,
    endBlockId: blockIds.find((id) => !edges.some((edge) => edge.fromBlockId === id)) ?? null,
    parameterValueIds: [], blocks: blockIds.map((blockId, rpoIndex) => ({ blockId, rpoIndex,
      immediateDominatorBlockId: null, flags: { start: blockId === entryBlockId,
        end: !edges.some((edge) => edge.fromBlockId === blockId), loopHead: false, loopPreheader: false,
        tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
      predecessorEdgeIds: edges.filter((edge) => edge.toBlockId === blockId).map((edge) => edge.edgeId).sort(),
      successorEdgeIds: edges.filter((edge) => edge.fromBlockId === blockId)
        .sort((a, b) => a.successorIndex - b.successorIndex).map((edge) => edge.edgeId),
      operationIds: (blockOperations[blockId] ?? []).map((op) => op.operationId) })),
    edges, operations, values };
}

function edge(edgeId: string, fromBlockId: string, toBlockId: string, successorIndex = 0,
              kind: ImportedEdge["kind"] = "unknown"): ImportedEdge {
  return { edgeId, fromBlockId, toBlockId, successorIndex, kind,
    evidence: kind === "true" ? "abckit-true-branch" : kind === "false" ? "abckit-false-branch" :
      kind === "unknown" ? "abckit-successor" : "sir-explicit" };
}

function operation(operationId: string, blockId: string, operandValueIds: readonly string[],
                   resultValueIds: readonly string[]): SirOperation {
  return { operationId, sourceNodeId: operationId, blockId, order: 0, kind: "Core.Test",
    opcode: { isa: "dynamic", value: 0, name: "TEST" }, conditionCode: null, operandValueIds,
    operandRoles: operandValueIds.map((_, index) => `input${index}`), resultValueIds,
    immediates: [], payload: { status: "none", values: [], unavailableReason: null }, phiOperands: [],
    semanticStatus: "lowered", effects: { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false,
      maySuspend: false, allocatesIdentity: false, orderBarrier: false },
    lowering: { ruleId: "test", catalogOpcodeName: "TEST", catalogSemanticsStatus: "unavailable", reason: "fixture" },
    originSetIds: [] };
}
