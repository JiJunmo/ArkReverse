import assert from "node:assert/strict";
import test from "node:test";
import { planProtectedRegions, type ImportedEdge, type ImportedExceptionRegion,
  type NormalRegionItem, type SirFunction, type SirOperation } from "../src/index.js";

test("private jump exits converge with the direct path while keeping both sets of edge copies", () => {
  const fn = graph([
    ["entry", "work", "true"], ["entry", "join", "false"],
    ["work", "skip"], ["work", "recover", "exception"], ["skip", "join"], ["recover", "join"],
  ], { entry: "Control.If", work: "Dyn.Call", skip: "Control.Jump", recover: "Core.Move",
    join: "Control.ReturnUndefined" }, [region("entry", ["entry", "work"], "recover")]);
  const plan = planRegion(fn);
  assert.ok(plan);
  const recovered = [...plan.regions.values()][0]!;
  assert.deepEqual(copies(recovered.body.items).sort(),
    ["entry->work", "entry->join", "work->skip", "skip->join"].sort());
  assert.deepEqual(copies(recovered.handler.items), ["recover->join"]);
  const last = plan.flow.items.at(-1);
  assert.equal(last?.kind === "block" && last.blockId, "join");
  assert.equal(planWithEffectfulBlock(fn, "skip"), null);

  const differentExit = graph([
    ["entry", "work", "true"], ["entry", "join", "false"],
    ["work", "skip"], ["work", "recover", "exception"], ["skip", "other"], ["recover", "join"],
  ], { entry: "Control.If", work: "Dyn.Call", skip: "Control.Jump", recover: "Core.Move",
    join: "Control.ReturnUndefined", other: "Control.ReturnUndefined" }, fn.exceptionRegions!);
  assert.equal(planRegion(differentExit), null);
});

test("a non-throwing handler tail crossing a protection boundary preserves both catch routes and the shared suffix", () => {
  const fn = graph([
    ["work", "skip"], ["work", "recover", "exception"], ["skip", "normal"],
    ["recover", "tail"], ["recover", "outerCatch", "exception"], ["tail", "normal"],
    ["normal", "join"], ["outerCatch", "join"],
  ], { work: "Dyn.Call", skip: "Control.Jump", recover: "Dyn.Call", tail: "Core.Move",
    normal: "Literal.Hole", outerCatch: "Core.Move", join: "Control.ReturnUndefined" },
  [region("work", ["work"], "recover"), region("work", ["work", "skip", "recover"], "outerCatch")]);
  const plan = planRegion(fn);
  assert.ok(plan);
  const [inner, outer] = [...plan.regions.values()];
  assert.deepEqual(inner!.catchEdgeIds, ["work->recover"]);
  assert.deepEqual(outer!.catchEdgeIds, ["recover->outerCatch"]);
  assert.deepEqual(copies(inner!.handler.items), ["recover->tail", "tail->normal"]);
  assert.deepEqual(copies(outer!.body.items).filter(id => id === "normal->join"), ["normal->join"]);
  assert.deepEqual(copies(outer!.handler.items), ["outerCatch->join"]);
  const last = plan.flow.items.at(-1);
  assert.equal(last?.kind === "block" && last.blockId, "join");
  assert.equal(planWithEffectfulBlock(fn, "tail"), null);
});

function planRegion(fn: SirFunction) {
  return planProtectedRegions(fn, new Set(), new Map(), (_edges, handler) => `caught:${handler}`);
}

function planWithEffectfulBlock(fn: SirFunction, block: string) {
  return planRegion({ ...fn, operations: fn.operations.map(op => op.blockId === block
    ? { ...op, kind: "Dyn.Call", effects: { ...op.effects, mayThrow: true, mayInvokeUserCode: true } } : op) });
}

function region(entry: string, blocks: string[], handler: string): ImportedExceptionRegion {
  return { entryBlockId: entry, protectedBlockIds: blocks, handlerBlockId: handler, catchAll: true,
    startPc: "0", endPcExclusive: String(blocks.length) };
}

function graph(links: readonly (readonly [string, string, ImportedEdge["kind"]?])[],
  kinds: Record<string, string>, exceptionRegions: readonly ImportedExceptionRegion[]): SirFunction {
  const edges = links.map(([fromBlockId, toBlockId, kind = "fallthrough"], successorIndex): ImportedEdge => ({
    edgeId: `${fromBlockId}->${toBlockId}`, fromBlockId, toBlockId, successorIndex, kind, evidence: "sir-explicit",
  }));
  const operations = Object.entries(kinds).map(([blockId, kind]): SirOperation => ({
    operationId: blockId, sourceNodeId: blockId, blockId, order: 0, kind,
    opcode: { isa: "dynamic", value: -1, name: kind }, conditionCode: null,
    operandValueIds: [], operandRoles: [], resultValueIds: [], immediates: [],
    payload: { status: "none", values: [], unavailableReason: null }, phiOperands: [], semanticStatus: "lowered",
    effects: { reads: [], writes: [], mayThrow: kind === "Dyn.Call", mayInvokeUserCode: kind === "Dyn.Call",
      maySuspend: false, allocatesIdentity: false, orderBarrier: kind === "Control.Jump" },
    lowering: { ruleId: "test", catalogOpcodeName: kind, catalogSemanticsStatus: "official", reason: "fixture" }, originSetIds: [],
  }));
  return { functionId: "protected", graphRevision: 1, rawFunctionEntityKey: null, moduleName: "fixture", name: "fixture",
    role: "top-level", target: "dynamic", importStatus: "complete", semantics: "complete",
    entryBlockId: links[0]![0], endBlockId: null, parameterValueIds: [], values: [], operations, edges, exceptionRegions,
    blocks: Object.keys(kinds).map((blockId, rpoIndex) => ({ blockId, rpoIndex, immediateDominatorBlockId: null,
      flags: { start: rpoIndex === 0, end: false, loopHead: false, loopPreheader: false,
        tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
      predecessorEdgeIds: edges.filter(edge => edge.toBlockId === blockId).map(edge => edge.edgeId),
      successorEdgeIds: edges.filter(edge => edge.fromBlockId === blockId).map(edge => edge.edgeId),
      operationIds: [blockId] })) };
}

function copies(items: readonly NormalRegionItem[]): string[] {
  return items.flatMap(item => item.kind === "copies" ? [item.edgeId] : item.kind === "if"
    ? [...copies(item.yes), ...copies(item.no)] : []);
}
