import assert from "node:assert/strict";
import test from "node:test";
import { canonicalHash, type SirAstV1, type SirOperation, type SirOriginSet, type SirProgramV1 } from "@arkreverse/sir";
import { printLowLevelSource, validateLowLevelSource } from "../src/index.js";

test("low-level writer preserves exact literals, condition codes, UTF-16 spans, and origins", () => {
  const origin = makeOrigin();
  const operations = [
    operation("constant", "Core.ConstantBits", "CONSTANT", 1, null,
      [{ kind: "constant-bits", typeId: 10, bitsHex: "8000000000000000", evidence: "abckit-getter" }], origin.originSetId),
    operation("string", "Literal.String", "LOADSTRING", 2, null,
      [{ kind: "string", rawEntityKey: null, displayText: "A😀B", evidence: "abckit-getter" }], origin.originSetId),
    operation("if", "Control.If", "IF", 3, 1, [], origin.originSetId),
  ];
  const { program, ast } = fixture(operations, origin);
  const source = printLowLevelSource(program, ast);
  assert.equal(source.status, "reviewable");
  assert.match(source.text, /constant=type10bits\(0x8000000000000000\)/);
  assert.match(source.text, /string="A😀B"/);
  assert.match(source.text, /Control\.If cc\.eq#1/);
  assert.equal(source.coverage.spannedOperations, 3);
  assert.equal(source.coverage.exactOriginOperationSpans, 3);
  assert.deepEqual(validateLowLevelSource(source, program, ast), []);
  assert.ok(Buffer.byteLength(source.text, "utf8") > source.text.length,
    "UTF-16 offsets must not be confused with UTF-8 byte offsets");
  for (const span of source.spans) {
    assert.equal(span.textHash, canonicalHash(source.text.slice(span.start.offset, span.end.offset)));
    assert.deepEqual(span.originSetIds, [origin.originSetId]);
  }
  const corrupted = { ...source, text: `${source.text}x` };
  assert.ok(validateLowLevelSource(corrupted, program, ast).includes("sourceId does not match canonical source content"));
});

function makeOrigin(): SirOriginSet {
  const unsigned = { artifactId: `sha256:${"a".repeat(64)}`, functionEntityKey: "fn", instructionEntityKeys: ["insn:0"],
    pcRanges: [{ startPc: "0", endPcExclusive: "1" }], precision: "instruction_exact" as const,
    pass: "import-graph-v1" as const, parentOriginSetIds: [] as readonly string[], transform: "lowered" as const,
    reason: "fixture" };
  return { ...unsigned, originSetId: canonicalHash(unsigned) };
}

function operation(id: string, kind: string, name: string, opcode: number, conditionCode: number | null,
                   values: SirOperation["payload"]["values"], originSetId: string): SirOperation {
  return { operationId: `op:${id}`, sourceNodeId: `node:${id}`, blockId: "block:0", order: opcode - 1, kind,
    opcode: { isa: "dynamic", value: opcode, name }, conditionCode, operandValueIds: [], operandRoles: [],
    resultValueIds: [`value:${id}`], immediates: [], payload: { status: values.length === 0 ? "none" : "complete",
      values, unavailableReason: null }, phiOperands: [], semanticStatus: "lowered",
    effects: { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false, maySuspend: false,
      allocatesIdentity: false, orderBarrier: name === "IF" },
    lowering: { ruleId: "fixture", catalogOpcodeName: name, catalogSemanticsStatus: "official", reason: "fixture" },
    originSetIds: [originSetId] };
}

function fixture(operations: readonly SirOperation[], origin: SirOriginSet):
  { program: SirProgramV1; ast: SirAstV1 } {
  const fn = { functionId: "fn", graphRevision: 1, rawFunctionEntityKey: "fn", moduleName: "entry", name: "😀source",
    role: "top-level" as const, target: "dynamic" as const, importStatus: "complete" as const,
    semantics: "complete" as const, entryBlockId: "block:0", endBlockId: "block:0", parameterValueIds: [],
    blocks: [{ blockId: "block:0", rpoIndex: 0, immediateDominatorBlockId: null,
      flags: { start: true, end: true, loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false,
        tryEnd: false, catchBegin: false, catchBody: false }, predecessorEdgeIds: [], successorEdgeIds: [],
      operationIds: operations.map((item) => item.operationId) }], edges: [], operations,
    values: operations.map((item) => ({ valueId: item.resultValueIds[0]!, sourceNodeId: item.sourceNodeId, typeId: 0,
      definingOperationId: item.operationId, userOperationIds: [] })) };
  const sirId = `sha256:${"b".repeat(64)}`;
  const program = { schemaVersion: 1, kind: "sir-program", canonicalization: "canonical-json-v1", sirId,
    artifactId: origin.artifactId, sourceKind: "abckit-graph", sourceGraphSnapshotId: "g",
    sourceBytecodeCfgSnapshotId: null, sourceRawSnapshotId: "r", importedGraphId: "i",
    profileId: "fixture", status: "complete", semantics: "complete", functions: [fn], originSets: [origin],
    coverage: { functions: 1, completeFunctions: 1, partialFunctions: 0, blocks: 1, edges: 0,
      operations: operations.length, values: operations.length, exactOrigins: 1, boundPhiOperands: 0,
      totalPhiOperands: 0, loweredOperations: operations.length, opaqueOperations: 0, unloweredOperations: 0 } } as SirProgramV1;
  const ast = { schemaVersion: 1, kind: "sir-ast", canonicalization: "canonical-json-v1", astId: "ast", sirId,
    analysisId: "analysis", scheduleId: "schedule", structureId: "structure", sirStatus: "complete",
    sirSemantics: "complete", functions: [{ functionId: "fn", graphRevision: 1,
      sourceOperationCount: operations.length, functionScopeId: "scope", rootItems: [], rootNodeIds: [], scopes: [],
      bindings: [], blockNodes: [], regionNodes: [], operationNodes: [], transfers: [], edgeCopies: [],
      unresolvedPhiOperands: [] }], coverage: { functions: 1, blocks: 1, regions: 0,
      sourceOperations: operations.length, operationNodes: operations.length, bindings: 0, phiBindings: 0,
      edgeCopyPlans: 0, parallelCopies: 0, criticalEdgeBlocks: 0, scratchBindings: 0,
      unresolvedPhiOperands: 0, degradedRegions: 0, unclassifiedTransfers: 0 } } as SirAstV1;
  return { program, ast };
}
