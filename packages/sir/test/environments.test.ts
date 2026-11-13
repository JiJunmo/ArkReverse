import assert from "node:assert/strict";
import test from "node:test";
import { analyzeEnvironments, analyzeInitialization, assertEnvironmentRevision, type SirFunction,
  type SirOperation, type ImportedEdge } from "../src/index.js";

function operation(id: string, blockId: string, kind: string, inputs: readonly string[] = [],
                   immediates: readonly number[] = [], mayThrow = false): SirOperation {
  return { operationId: id, sourceNodeId: id, blockId, order: 0, kind,
    opcode: { isa: "dynamic", value: 0, name: kind }, conditionCode: null, operandValueIds: inputs,
    operandRoles: inputs.map(() => "value"), resultValueIds: [id], phiOperands: [],
    immediates: immediates.map((value, index) => ({ index, value: String(value), bitWidth: 16 })),
    payload: { status: "complete", values: [], unavailableReason: null }, semanticStatus: "lowered",
    effects: { reads: [], writes: [], mayInvokeUserCode: false, mayThrow, maySuspend: false,
      allocatesIdentity: false, orderBarrier: false },
    lowering: { ruleId: "test", catalogOpcodeName: kind, catalogSemanticsStatus: "official", reason: "test" },
    originSetIds: [] };
}

function graph(operations: readonly SirOperation[], links: readonly (readonly [string, string, "fallthrough" | "exception"])[]): SirFunction {
  const edges: ImportedEdge[] = links.map(([fromBlockId, toBlockId, kind], index) => ({
    edgeId: String(index), fromBlockId, toBlockId, kind, successorIndex: index, evidence: "sir-explicit",
  }));
  const ids = [...new Set(["entry", ...operations.map(op => op.blockId), ...links.flatMap(([from, to]) => [from, to])])];
  return { functionId: "environment-test", rawFunctionEntityKey: "test", graphRevision: 3,
    moduleName: "test", name: "test", role: "top-level", target: "dynamic", importStatus: "complete",
    semantics: "complete", parameterValueIds: [], entryBlockId: "entry", endBlockId: null, edges, operations, values: [],
    blocks: ids.map((id, index) => ({ blockId: id, rpoIndex: index, immediateDominatorBlockId: null,
      flags: { start: id === "entry", end: false, loopHead: false, loopPreheader: false,
        tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
      operationIds: operations.filter(op => op.blockId === id).map(op => op.operationId),
      predecessorEdgeIds: edges.filter(edge => edge.toBlockId === id).map(edge => edge.edgeId),
      successorEdgeIds: edges.filter(edge => edge.fromBlockId === id).map(edge => edge.edgeId) })) };
}

test("different allocation sites at a join do not become one lexical binding", () => {
  const fn = graph([operation("a", "left", "Environment.Push", [], [1]),
    operation("b", "right", "Environment.Push", [], [1]),
    operation("read", "join", "Binding.LexicalLoad", [], [0, 0])],
  [["entry", "left", "fallthrough"], ["entry", "right", "fallthrough"],
    ["left", "join", "fallthrough"], ["right", "join", "fallthrough"]]);
  const facts = analyzeEnvironments(fn, [[]]);
  assert.equal(facts.accesses[0]!.siteId, null);
  assert.equal(facts.atOperation.get("read")!.length, 2);
  assert.throws(() => assertEnvironmentRevision(facts, { ...fn, graphRevision: 4 }), /revision/);
});

test("an exception from allocation observes the previous environment", () => {
  const fn = graph([operation("outer", "entry", "Environment.Push", [], [1]),
    operation("inner", "allocate", "Environment.Push", [], [1], true),
    operation("read", "catch", "Binding.LexicalLoad", [], [0, 0])],
  [["entry", "allocate", "fallthrough"], ["allocate", "catch", "exception"]]);
  const facts = analyzeEnvironments(fn, [[]]);
  assert.equal(facts.accesses[0]!.siteId, facts.sites.find(site => site.operationId === "outer")!.siteId);
});

test("slot initialization requires the write on all continuing paths", () => {
  const fn = graph([operation("env", "entry", "Environment.Push", [], [1]),
    operation("value", "left", "Literal.String"),
    operation("write", "left", "Binding.LexicalStore", ["value"], [0, 0]),
    operation("read", "join", "Binding.LexicalLoad", [], [0, 0])],
  [["entry", "left", "fallthrough"], ["entry", "right", "fallthrough"],
    ["left", "join", "fallthrough"], ["right", "join", "fallthrough"]]);
  assert.equal(analyzeInitialization(fn, analyzeEnvironments(fn, [[]])).loads.get("read"), "maybe");
  const definite = graph(fn.operations, [["entry", "left", "fallthrough"], ["left", "join", "fallthrough"]]);
  assert.equal(analyzeInitialization(definite, analyzeEnvironments(definite, [[]])).loads.get("read"), "initialized");
});

test("an unmatched push in a loop terminates with an ambiguous environment", () => {
  const fn = graph([operation("env", "loop", "Environment.Push", [], [1]),
    operation("read", "loop", "Binding.LexicalLoad", [], [1, 0])],
  [["entry", "loop", "fallthrough"], ["loop", "loop", "fallthrough"]]);
  const facts = analyzeEnvironments(fn, [[]]);
  assert.equal(facts.accesses[0]!.siteId, null);
  assert.ok(facts.diagnostics.length > 0);
});

test("exception coverage of non-throwing blocks does not erase handler environment or initialization", () => {
  const fn = graph([operation("env", "entry", "Environment.Push", [], [1]),
    operation("literal", "entry", "Literal.String"),
    operation("write", "entry", "Binding.LexicalStore", ["literal"], [0, 0]),
    operation("call", "work", "Dyn.Callarg0", [], [], true),
    operation("read", "catch", "Binding.LexicalLoad", [], [0, 0])],
  [["entry", "catch", "exception"], ["entry", "work", "fallthrough"], ["work", "catch", "exception"]]);
  const environment = analyzeEnvironments(fn, [[]]);
  assert.equal(environment.accesses.find(access => access.operationId === "read")!.siteId, environment.sites[0]!.siteId);
  assert.equal(analyzeInitialization(fn, environment).loads.get("read"), "initialized");
  const unknown = { ...fn, operations: fn.operations.map(op => op.operationId === 'literal' ?
    { ...op, semanticStatus: 'opaque' as const } : op) };
  const uncertain = analyzeEnvironments(unknown, [[]]);
  assert.equal(uncertain.accesses.find(access => access.operationId === 'read')!.siteId, null);
  assert.notEqual(analyzeInitialization(unknown, uncertain).loads.get('read'), 'initialized');
});

test("verified resume restores the saved environment while an unknown resume remains explicit", () => {
  const fn = graph([operation("env", "entry", "Environment.Push", [], [1]),
    operation("suspend", "entry", "Generator.Suspend"), operation("resume", "entry", "Generator.Resume"),
    operation("mode", "entry", "Generator.GetResumeMode"), operation("read", "entry", "Binding.LexicalLoad", [], [0, 0])], []);
  const known = analyzeEnvironments(fn, [[]], new Map([["resume", "suspend"]]));
  assert.equal(known.accesses[0]!.siteId, known.sites[0]!.siteId);
  assert.ok(!known.diagnostics.some(item => item.code === "RESUME_ENVIRONMENT_UNKNOWN"));
  const unknown = analyzeEnvironments(fn, [[]]);
  assert.equal(unknown.accesses[0]!.siteId, null);
  assert.ok(unknown.diagnostics.some(item => item.code === "RESUME_ENVIRONMENT_UNKNOWN"));
});
