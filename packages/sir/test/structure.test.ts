import assert from "node:assert/strict";
import test from "node:test";
import { analyzeFunction, scheduleFunction, structureFunction, type ImportedEdge, type SirFunction } from "../src/index.js";

test("recovers an evidenced diamond as an if with a post-dominator join", () => {
  const fn = graph(["b0", "b1", "b2", "b3"], [
    edge("e01", "b0", "b1", 0, "true"), edge("e02", "b0", "b2", 1, "false"),
    edge("e13", "b1", "b3"), edge("e23", "b2", "b3"),
  ]);
  const result = recover(fn);
  const region = result.regions.find((item) => item.kind === "if")!;
  assert.deepEqual(region.blockIds, ["b0", "b1", "b2"]);
  assert.equal(region.joinBlockId, "b3");
  assert.deepEqual(region.arms.map((item) => [item.kind, item.entryBlockId, item.blockIds]), [
    ["true", "b1", ["b1"]], ["false", "b2", ["b2"]],
  ]);
  assert.equal(result.transfers.find((item) => item.edgeId === "e01")?.kind, "if-true");
  assert.equal(result.transfers.find((item) => item.edgeId === "e02")?.kind, "if-false");
});

test("recovers natural loops and classifies body, continue, and exit edges", () => {
  const fn = graph(["entry", "head", "body", "exit"], [edge("start", "entry", "head"),
    edge("body", "head", "body", 0, "true"), edge("exit", "head", "exit", 1, "false"),
    edge("again", "body", "head")]);
  const result = recover(fn);
  const region = result.regions.find((item) => item.kind === "loop")!;
  assert.deepEqual(region.blockIds, ["head", "body"]);
  assert.equal(region.joinBlockId, "exit");
  assert.deepEqual(region.continueEdgeIds, ["again"]);
  assert.equal(result.transfers.find((item) => item.edgeId === "body")?.kind, "loop-body");
  assert.equal(result.transfers.find((item) => item.edgeId === "again")?.kind, "continue");
  assert.equal(result.transfers.find((item) => item.edgeId === "exit")?.kind, "loop-exit");
});

test("nests a proven if inside a natural loop", () => {
  const fn = graph(["entry", "head", "inside", "arm", "join", "exit"], [edge("start", "entry", "head"),
    edge("enter", "head", "inside", 0, "true"), edge("leave", "head", "exit", 1, "false"),
    edge("yes", "inside", "arm", 0, "true"), edge("no", "inside", "join", 1, "false"),
    edge("merge", "arm", "join"), edge("again", "join", "head")]);
  const result = recover(fn);
  const loop = result.regions.find((item) => item.kind === "loop")!;
  const nestedIf = result.regions.find((item) => item.kind === "if")!;
  assert.ok(loop.items.some((item) => item.kind === "region" && item.id === nestedIf.regionId));
  assert.deepEqual(nestedIf.blockIds, ["inside", "arm"]);
});

test("keeps the stronger loop when an outer branch would reorder non-contiguous loop blocks", () => {
  const fn = graph(["entry", "if", "pre", "head", "body", "outside", "latch", "join", "exit"], [
    edge("start", "entry", "if"), edge("if-join", "if", "join", 0, "true"),
    edge("if-pre", "if", "pre", 1, "false"), edge("pre-head", "pre", "head"),
    edge("head-join", "head", "join", 0, "true"), edge("head-body", "head", "body", 1, "false"),
    edge("body-latch", "body", "latch", 0, "true"), edge("body-outside", "body", "outside", 1, "false"),
    edge("latch-head", "latch", "head"), edge("outside-join", "outside", "join"),
    edge("join-exit", "join", "exit"),
  ]);
  const result = recover(fn);
  assert.ok(result.regions.some((item) => item.kind === "loop"));
  assert.equal(result.regions.some((item) => item.kind === "if" && item.headerBlockId === "if"), false);
});

test("classifies an exit from a loop body as break", () => {
  const fn = graph(["entry", "head", "body", "exit"], [edge("start", "entry", "head"),
    edge("enter", "head", "body"), edge("again", "body", "head", 0, "true"),
    edge("break", "body", "exit", 1, "false")]);
  const result = recover(fn);
  const loop = result.regions.find((item) => item.kind === "loop")!;
  assert.deepEqual(loop.breakEdgeIds, ["break"]);
  assert.equal(result.transfers.find((item) => item.edgeId === "break")?.kind, "break");
});

test("recovers a reducible loop with no exit as a proven infinite loop", () => {
  const fn = graph(["entry", "head"], [edge("start", "entry", "head"), edge("again", "head", "head")]);
  const result = recover(fn);
  const loop = result.regions.find((item) => item.kind === "loop")!;
  assert.deepEqual(loop.blockIds, ["head"]);
  assert.equal(loop.joinBlockId, null);
  assert.match(loop.reason, /proven infinite loop/);
  assert.equal(result.transfers.find((item) => item.edgeId === "start")?.kind, "next");
  assert.equal(result.transfers.find((item) => item.edgeId === "again")?.kind, "continue");
});

test("recovers a switch only when every outgoing edge has switch evidence", () => {
  const fn = graph(["b0", "b1", "b2", "join"], [
    edge("case0", "b0", "b1", 0, "switch-case"), edge("case1", "b0", "b2", 1, "switch-case"),
    edge("end1", "b1", "join"), edge("end2", "b2", "join"),
  ]);
  const result = recover(fn);
  assert.equal(result.regions.filter((item) => item.kind === "switch").length, 1);
  assert.equal(result.transfers.find((item) => item.edgeId === "case0")?.kind, "switch-case");
});

test("degrades irreducible and insufficiently evidenced multi-successor regions", () => {
  const fn = graph(["entry", "a", "b", "exit"], [
    edge("ea", "entry", "a", 0), edge("eb", "entry", "b", 1), edge("ab", "a", "b"),
    edge("ba", "b", "a"), edge("ax", "a", "exit", 1),
  ]);
  const result = recover(fn);
  assert.ok(result.regions.some((item) => item.kind === "fallback" && item.blockIds.includes("a") && item.blockIds.includes("b")));
  assert.equal(result.regions.some((item) => item.kind === "loop"), false);
  assert.ok(result.transfers.some((item) => item.kind === "unclassified"));
});

test("groups only provably linear blocks into a sequence", () => {
  const result = recover(graph(["b0", "b1", "b2"], [edge("e01", "b0", "b1"), edge("e12", "b1", "b2")]));
  assert.deepEqual(result.regions.find((item) => item.kind === "sequence")?.blockIds, ["b0", "b1", "b2"]);
  assert.deepEqual(result.transfers.map((item) => item.kind), ["next", "next"]);
});

function recover(fn: SirFunction) {
  const facts = analyzeFunction(fn);
  return structureFunction(fn, facts, scheduleFunction(fn, facts));
}

function graph(blockIds: readonly string[], edges: readonly ImportedEdge[]): SirFunction {
  return { functionId: "fixture", graphRevision: 1, rawFunctionEntityKey: null, moduleName: "fixture", name: "fixture",
    role: "top-level", target: "dynamic", importStatus: "complete", semantics: "complete",
    entryBlockId: blockIds[0] ?? null, endBlockId: blockIds.find((id) => !edges.some((edge) => edge.fromBlockId === id)) ?? null,
    parameterValueIds: [], blocks: blockIds.map((blockId, rpoIndex) => ({ blockId, rpoIndex, immediateDominatorBlockId: null,
      flags: { start: rpoIndex === 0, end: !edges.some((edge) => edge.fromBlockId === blockId), loopHead: false,
        loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
      predecessorEdgeIds: edges.filter((edge) => edge.toBlockId === blockId).map((edge) => edge.edgeId).sort(),
      successorEdgeIds: edges.filter((edge) => edge.fromBlockId === blockId)
        .sort((a, b) => a.successorIndex - b.successorIndex).map((edge) => edge.edgeId), operationIds: [] })),
    edges, operations: [], values: [] };
}

function edge(edgeId: string, fromBlockId: string, toBlockId: string, successorIndex = 0,
              kind: ImportedEdge["kind"] = "unknown"): ImportedEdge {
  return { edgeId, fromBlockId, toBlockId, successorIndex, kind,
    evidence: kind === "true" ? "abckit-true-branch" : kind === "false" ? "abckit-false-branch" :
      kind === "unknown" ? "abckit-successor" : "sir-explicit" };
}
