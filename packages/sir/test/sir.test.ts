import assert from "node:assert/strict";
import test from "node:test";
import type { BytecodeCfgFunctionV1, GraphSnapshotV1, RawSnapshotFunction } from "@arkreverse/abckit";
import { loadBytecodeSemanticsCatalog, type BytecodeSemanticsCatalog } from "@arkreverse/abckit";
import { buildSir, canonicalHash, importGraphSnapshot, importRawCfgFunction, listOpcodeLoweringCapabilities, lowerSir,
  validateImportedGraph, validateSirProgram,
  type ImportedGraphV1, type SirOriginSet } from "../src/index.js";

test("imports a plain Graph Snapshot into deterministic SDK-independent SIR", () => {
  const source = graphFixture();
  const first = importGraphSnapshot(source);
  const second = importGraphSnapshot(source);
  assert.deepEqual(first, second);
  assert.equal(validateImportedGraph(first).length, 0);

  const sir = buildSir(first);
  assert.equal(validateSirProgram(sir).length, 0);
  assert.equal(sir.functions[0]?.operations.length, 2);
  assert.equal(sir.functions[0]?.values.length, 2);
  assert.deepEqual(sir.functions[0]?.operations[1]?.operandValueIds,
    [`${source.functions[0]!.functionGraphKey}:ir:1:value`]);
  assert.equal(sir.coverage.exactOrigins, 2);
  assert.match(sir.sirId, /^sha256:[0-9a-f]{64}$/);
});

test("builds and validates a self-owned graph without constructing SDK objects", () => {
  const imported = importedFixture();
  assert.deepEqual(validateImportedGraph(imported), []);
  const sir = buildSir(imported);
  assert.deepEqual(validateSirProgram(sir), []);
  assert.equal(sir.functions[0]?.operations[0]?.kind, "ImportedOpcode");
  assert.equal(sir.functions[0]?.operations[0]?.semanticStatus, "unlowered");
});

test("validates a 150000-node function without exceeding the JavaScript argument stack", () => {
  const { importedGraphId: _id, ...base } = importedFixture();
  const fn = base.functions[0]!;
  const nodes = Array.from({ length: 150_000 }, (_, index) => ({ ...fn.nodes[0]!,
    nodeId: `large-node:${index}`, backendId: index }));
  const unsigned = { ...base, functions: [{ ...fn, nodes,
    blocks: [{ ...fn.blocks[0]!, nodeIds: nodes.map(node => node.nodeId) }] }] };
  assert.deepEqual(validateImportedGraph({ ...unsigned, importedGraphId: canonicalHash(unsigned) }), []);
});

test("reconstructs accumulator state and a join Phi directly from Raw CFG", () => {
  const { method, cfg, catalog } = rawCfgFixture();
  const imported = importRawCfgFunction(method, cfg, catalog, {
    artifactId: "sha256:" + "a".repeat(64),
    rawSnapshotId: "sha256:" + "b".repeat(64),
    bytecodeCfgSnapshotId: "sha256:" + "c".repeat(64),
    profileId: catalog.profileId,
    moduleName: "entry",
  });
  assert.deepEqual(validateImportedGraph(imported), []);
  assert.equal(imported.sourceKind, "raw-bytecode-cfg");
  const fn = imported.functions[0]!;
  const branch = fn.nodes.find((node) => node.opcode.name === "IF");
  assert.ok(branch);
  assert.equal(branch.conditionCode, 1);
  assert.deepEqual(fn.edges.map((edge) => [edge.evidence, edge.kind]), [
    ["raw-cfg-fallthrough", "true"],
    ["raw-cfg-branch", "false"],
    ["raw-cfg-fallthrough", "fallthrough"],
  ]);
  const phi = fn.nodes.find((node) => node.opcode.name === "PHI");
  assert.ok(phi);
  assert.equal(phi.inputNodeIds.length, 2);
  assert.equal(phi.phiInputs.every((input) => input.status === "bound"), true);
  const returnNode = fn.nodes.find((node) => node.opcode.name === "RETURN")!;
  assert.deepEqual(returnNode.inputNodeIds, [phi.nodeId]);
  assert.equal(fn.parameterNodeIds.length, 1);
  const sir = buildSir(imported);
  assert.deepEqual(validateSirProgram(sir), []);
  assert.equal(sir.sourceBytecodeCfgSnapshotId, "sha256:" + "c".repeat(64));
});

test("expands consecutive register inputs for Raw range calls", () => {
  const { method, cfg, catalog } = rawRangeCfgFixture();
  const imported = importRawCfgFunction(method, cfg, catalog, {
    artifactId: "sha256:" + "a".repeat(64),
    rawSnapshotId: "sha256:" + "b".repeat(64),
    bytecodeCfgSnapshotId: "sha256:" + "c".repeat(64),
    profileId: catalog.profileId,
    moduleName: "entry",
  });
  assert.deepEqual(validateImportedGraph(imported), []);
  const call = imported.functions[0]!.nodes.find((node) => node.opcode.name === "CALLTHISRANGE")!;
  assert.deepEqual(call.inputNodeIds, [
    `${method.entityKey}@initial:acc`,
    `${method.entityKey}@initial:r:1`,
    `${method.entityKey}@initial:r:2`,
    `${method.entityKey}@initial:r:3`,
    `${method.entityKey}@initial:r:4`,
  ]);
  assert.deepEqual(call.immediates.map((item) => item.value), ["0", "3"]);
  const lowered = lowerSir(buildSir(imported), catalog).functions[0]!.operations
    .find((operation) => operation.opcode.name === "CALLTHISRANGE")!;
  assert.deepEqual(lowered.operandRoles, ["callee", "receiver", "argument0", "argument1", "argument2"]);
});

test("rejects an asymmetric definition-use graph before import", () => {
  const source = graphFixture();
  const node = source.functions[0]!.basicBlocks[0]!.instructions[0]!;
  const invalid = { ...source, functions: [{ ...source.functions[0]!, basicBlocks: [{
    ...source.functions[0]!.basicBlocks[0]!, instructions: [{ ...node, users: [] },
      source.functions[0]!.basicBlocks[0]!.instructions[1]!],
  }] }] };
  const { snapshotId: _old, ...unsigned } = invalid;
  const resigned = { ...unsigned, snapshotId: canonicalHash(unsigned) } as GraphSnapshotV1;
  assert.throws(() => importGraphSnapshot(resigned), /input\/user relation is asymmetric/);
});

test("reports dangling self-owned edges even when content hash is valid", () => {
  const source = importedFixture();
  const fn = source.functions[0]!;
  const changed = { ...source, functions: [{ ...fn, edges: [{ edgeId: "bad-edge", fromBlockId: fn.blocks[0]!.blockId,
    toBlockId: "missing-block", successorIndex: 0, kind: "unknown" as const, evidence: "abckit-successor" as const }] }] };
  const { importedGraphId: _old, ...unsigned } = changed;
  const resigned = { ...unsigned, importedGraphId: canonicalHash(unsigned) } as ImportedGraphV1;
  assert.ok(validateImportedGraph(resigned).some((error) => error.includes("dangling endpoint")));
});

test("lowers reviewed operations with explicit effects", () => {
  const imported = importedFixture();
  const lowered = lowerSir(buildSir(imported), catalogFixture());
  const operation = lowered.functions[0]!.operations[0]!;
  assert.equal(lowered.semantics, "complete");
  assert.equal(lowered.functions[0]!.graphRevision, 1);
  assert.equal(operation.kind, "Control.ReturnUndefined");
  assert.equal(operation.semanticStatus, "lowered");
  assert.equal(operation.effects.orderBarrier, true);
  assert.equal(operation.effects.mayInvokeUserCode, false);
  assert.equal(lowered.coverage.loweredOperations, 1);
  assert.equal(lowered.coverage.opaqueOperations, 0);
  assert.deepEqual(validateSirProgram(lowered), []);
});

test("turns an unsupported opcode into a conservative OpaqueOp barrier", () => {
  const source = importedFixture();
  const fn = source.functions[0]!;
  const node = fn.nodes[0]!;
  const changed = { ...source, functions: [{ ...fn, nodes: [{ ...node,
    opcode: { isa: "dynamic" as const, value: 999, name: "UNREVIEWED" } }] }] };
  const { importedGraphId: _old, ...unsigned } = changed;
  const resigned = { ...unsigned, importedGraphId: canonicalHash(unsigned) } as ImportedGraphV1;
  const lowered = lowerSir(buildSir(resigned), catalogFixture());
  const operation = lowered.functions[0]!.operations[0]!;
  assert.equal(lowered.semantics, "partial");
  assert.equal(operation.kind, "OpaqueOp");
  assert.equal(operation.semanticStatus, "opaque");
  assert.deepEqual(operation.effects.reads, ["unknown"]);
  assert.deepEqual(operation.effects.writes, ["unknown"]);
  assert.equal(operation.effects.maySuspend, true);
  assert.equal(operation.effects.orderBarrier, true);
  assert.deepEqual(validateSirProgram(lowered), []);
});

test("rejects a known semantic rule when its operand arity is malformed", () => {
  const source = importedFixture();
  const fn = source.functions[0]!;
  const node = fn.nodes[0]!;
  const changed = { ...source, functions: [{ ...fn, nodes: [{ ...node,
    opcode: { isa: "dynamic" as const, value: 10, name: "ADD2" } }] }] };
  const { importedGraphId: _old, ...unsigned } = changed;
  const resigned = { ...unsigned, importedGraphId: canonicalHash(unsigned) } as ImportedGraphV1;
  const operation = lowerSir(buildSir(resigned), catalogFixture()).functions[0]!.operations[0]!;
  assert.equal(operation.semanticStatus, "opaque");
  assert.match(operation.lowering.reason, /rejects operand arity 0/);
});

test("uses the evidenced binary input order for graph and Raw CFG sources", () => {
  const source = importedFixture(); const fn = source.functions[0]!; const template = fn.nodes[0]!;
  const leftId = `${fn.functionId}:ir:left`; const rightId = `${fn.functionId}:ir:right`;
  const binaryId = `${fn.functionId}:ir:subtract`;
  const constant = (nodeId: string, backendId: number, bitsHex: string) => ({ ...template, nodeId, backendId,
    opcode: { isa: "dynamic" as const, value: -1, name: "CONSTANT" }, inputNodeIds: [],
    userNodeIds: [binaryId], payload: { status: "complete" as const, values: [{ kind: "constant-bits" as const,
      typeId: 7, bitsHex }], unavailableReason: null } });
  const binary = { ...template, nodeId: binaryId, backendId: 3,
    opcode: { isa: "dynamic" as const, value: 12, name: "SUB2" },
    inputNodeIds: [leftId, rightId], userNodeIds: [], payload: { status: "none" as const,
      values: [], unavailableReason: null } };
  const block = fn.blocks[0]!;
  const changed = { ...source, functions: [{ ...fn, blocks: [{ ...block, nodeIds: [leftId, rightId, binaryId] }],
    nodes: [constant(leftId, 1, "0000000a"), constant(rightId, 2, "00000003"), binary] }] };
  const { importedGraphId: _old, ...unsigned } = changed;
  const graph = { ...unsigned, importedGraphId: canonicalHash(unsigned) } as ImportedGraphV1;
  assert.deepEqual(validateImportedGraph(graph), []);
  const graphOperation = lowerSir(buildSir(graph), catalogFixture()).functions[0]!.operations
    .find((item) => item.opcode.name === "SUB2")!;
  assert.deepEqual(graphOperation.operandValueIds, [`${leftId}:value`, `${rightId}:value`]);
  assert.deepEqual(graphOperation.operandRoles, ["right", "left"]);

  const rawOrigins = unsigned.originSets.map(({ originSetId: _oldOriginSetId, ...item }) => {
    const originUnsigned = { ...item, pass: "import-raw-cfg-v1" as const };
    return { ...originUnsigned, originSetId: canonicalHash(originUnsigned) };
  });
  const rawUnsigned = { ...unsigned, sourceKind: "raw-bytecode-cfg" as const, sourceGraphSnapshotId: null,
    sourceBytecodeCfgSnapshotId: "sha256:" + "9".repeat(64), originSets: rawOrigins,
    functions: unsigned.functions.map((item) => ({ ...item, nodes: item.nodes.map((node) => ({ ...node,
      originSetId: rawOrigins[0]!.originSetId })) })) };
  const raw = { ...rawUnsigned, importedGraphId: canonicalHash(rawUnsigned) } as ImportedGraphV1;
  assert.deepEqual(validateImportedGraph(raw), []);
  const rawOperation = lowerSir(buildSir(raw), catalogFixture()).functions[0]!.operations
    .find((item) => item.opcode.name === "SUB2")!;
  assert.deepEqual(rawOperation.operandValueIds, [`${leftId}:value`, `${rightId}:value`]);
  assert.deepEqual(rawOperation.operandRoles, ["left", "right"]);
  for (const name of ["ISIN", "INSTANCEOF"]) {
    for (const [input, roles] of [[graph, ["right", "left"]], [raw, ["left", "right"]]] as const) {
      const { importedGraphId: _id, ...base } = input;
      const changed = { ...base, functions: base.functions.map(fn => ({ ...fn,
        nodes: fn.nodes.map(node => node.nodeId === binaryId ? { ...node, opcode: { ...node.opcode, name } } : node) })) };
      const program = lowerSir(buildSir({ ...changed, importedGraphId: canonicalHash(changed) }), catalogFixture());
      assert.deepEqual(program.functions[0]!.operations.find(op => op.opcode.name === name)!.operandRoles, roles);
    }
  }
  for (const name of ["LDOBJBYVALUE", "LDSUPERBYVALUE", "DELOBJPROP"]) {
    for (const [input, roles] of [[graph, ["key", "receiver"]], [raw, ["receiver", "key"]]] as const) {
      const { importedGraphId: _id, ...base } = input;
      const changed = { ...base, functions: base.functions.map(fn => ({ ...fn,
        nodes: fn.nodes.map(node => node.nodeId === binaryId ? { ...node, opcode: { ...node.opcode, name } } : node) })) };
      const program = lowerSir(buildSir({ ...changed, importedGraphId: canonicalHash(changed) }), catalogFixture());
      assert.deepEqual(program.functions[0]!.operations.find(op => op.opcode.name === name)!.operandRoles, roles);
    }
  }
});

test("refuses to lower with a semantics catalog for another profile", () => {
  const program = buildSir(importedFixture());
  assert.throws(() => lowerSir(program, { ...catalogFixture(), profileId: "other-profile" }), /does not match/);
});

test("assigns reviewed effects to common Raw-only runtime operations", () => {
  const lexicalStore = lowerFixtureOpcode("STLEXVAR");
  assert.equal(lexicalStore.kind, "Binding.LexicalStore");
  assert.deepEqual(lexicalStore.operandRoles, ["value"]);
  assert.deepEqual(lexicalStore.effects.writes, ["environment"]);
  assert.equal(lexicalStore.effects.mayInvokeUserCode, false);

  const truthTest = lowerFixtureOpcode("CALLRUNTIMEISFALSE");
  assert.equal(truthTest.kind, "Dyn.IsFalse");
  assert.deepEqual(truthTest.operandRoles, ["input"]);
  assert.equal(truthTest.effects.orderBarrier, false);

  const guard = lowerFixtureOpcode("THROWUNDEFINEDIFHOLEWITHNAME");
  assert.equal(guard.kind, "Guard.DefinedLexical");
  assert.equal(guard.effects.mayThrow, true);
  assert.equal(guard.effects.orderBarrier, true);

  const definition = lowerFixtureOpcode("DEFINEFUNC", false);
  assert.equal(definition.kind, "Definition.Function");
  assert.deepEqual(definition.effects.reads, ["environment"]);
  assert.equal(definition.effects.allocatesIdentity, true);

  const iterator = lowerFixtureOpcode("GETITERATOR");
  assert.equal(iterator.kind, "Dyn.GetIterator");
  assert.deepEqual(iterator.operandRoles, ["iterable"]);
  assert.equal(iterator.effects.mayInvokeUserCode, true);

  const resume = lowerFixtureOpcode("RESUMEGENERATOR");
  assert.equal(resume.kind, "Generator.Resume");
  assert.equal(resume.effects.maySuspend, true);

  const superCall = lowerFixtureOpcode("SUPERCALLTHISRANGE");
  assert.equal(superCall.kind, "Dyn.Supercallthisrange");
  assert.deepEqual(superCall.operandRoles, ["argument0"]);
});

test("assigns every locked dynamic opcode either a reviewed rule or opaque fallback", async () => {
  const catalog = await loadBytecodeSemanticsCatalog();
  const capabilities = listOpcodeLoweringCapabilities(catalog);
  assert.equal(capabilities.length, 332);
  assert.equal(new Set(capabilities.map((item) => item.opcode)).size, 332);
  assert.equal(capabilities.filter((item) => item.status === "lowered").length, 233);
  assert.equal(capabilities.filter((item) => item.status === "opaque").length, 99);
  const namedEnvironments = capabilities.filter(item => item.opcodeName.includes("NEWLEXENVWITHNAME"));
  assert.equal(namedEnvironments.length, 2);
  assert.ok(namedEnvironments.every(item => item.kind === "Environment.Push" && item.effects.allocatesIdentity));
  const forward = capabilities.find(item => item.opcodeName.includes("SUPERCALLFORWARDALLARGS"))!;
  assert.equal(forward.kind, "Dyn.SuperCallForwardAllArgs");
  assert.equal(forward.effects.mayInvokeUserCode, true);
  assert.equal(forward.effects.mayThrow, true);
  assert.equal(forward.effects.allocatesIdentity, true);
  const zeroBranches = capabilities.filter((item) => item.opcodeName.startsWith("JEQZ_") ||
    item.opcodeName.startsWith("JNEZ_"));
  assert.equal(zeroBranches.length, 6);
  assert.ok(zeroBranches.every((item) => item.status === "lowered" && item.kind === "Control.If"));
  for (const item of capabilities) {
    assert.ok(item.ruleId.length > 0);
    if (item.status === "opaque") {
      assert.deepEqual(item.effects.reads, ["unknown"]);
      assert.equal(item.effects.orderBarrier, true);
    }
  }
});

function lowerFixtureOpcode(name: string, withInput = true) {
  const source = withInput ? graphFixture() : undefined;
  if (source === undefined) {
    const imported = importedFixture();
    const fn = imported.functions[0]!;
    const node = fn.nodes[0]!;
    const changed = { ...imported, functions: [{ ...fn, nodes: [{ ...node,
      opcode: { isa: "dynamic" as const, value: 999, name } }] }] };
    const { importedGraphId: _old, ...unsigned } = changed;
    return lowerSir(buildSir({ ...unsigned, importedGraphId: canonicalHash(unsigned) }), catalogFixture())
      .functions[0]!.operations[0]!;
  }
  const fn = source.functions[0]!;
  const block = fn.basicBlocks[0]!;
  const node = block.instructions[1]!;
  const changed = { ...source, functions: [{ ...fn, basicBlocks: [{ ...block,
    instructions: [block.instructions[0]!, { ...node, opcode: 999, opcodeName: name }] }] }] };
  const { snapshotId: _old, ...unsigned } = changed;
  const resigned = { ...unsigned, snapshotId: canonicalHash(unsigned) } as GraphSnapshotV1;
  return lowerSir(buildSir(importGraphSnapshot(resigned)), catalogFixture()).functions[0]!.operations[1]!;
}

function importedFixture(): ImportedGraphV1 {
  const artifactId = "sha256:" + "a".repeat(64);
  const functionId = "function:main";
  const blockId = `${functionId}:bb:0`;
  const nodeId = `${functionId}:ir:1`;
  const originUnsigned = {
    artifactId, functionEntityKey: functionId, instructionEntityKeys: ["instruction:0"],
    pcRanges: [{ startPc: "0", endPcExclusive: "1" }], precision: "instruction_exact" as const,
    pass: "import-graph-v1" as const, parentOriginSetIds: [] as readonly string[], transform: "lowered" as const,
    reason: "fixture exact origin",
  };
  const origin: SirOriginSet = { ...originUnsigned, originSetId: canonicalHash(originUnsigned) };
  const unsigned = {
    schemaVersion: 1 as const, kind: "imported-graph" as const, canonicalization: "canonical-json-v1" as const,
    artifactId, sourceKind: "abckit-graph" as const,
    sourceGraphSnapshotId: "sha256:" + "b".repeat(64), sourceBytecodeCfgSnapshotId: null,
    sourceRawSnapshotId: "sha256:" + "c".repeat(64),
    profileId: "fixture", status: "complete" as const,
    functions: [{ functionId, rawFunctionEntityKey: functionId, moduleName: "entry", name: "main",
      role: "top-level" as const, target: "dynamic" as const, importStatus: "complete" as const,
      entryBlockId: blockId, endBlockId: blockId, parameterNodeIds: [],
      blocks: [{ blockId, backendId: 0, rpoIndex: 0, immediateDominatorBlockId: null,
        flags: { start: true, end: true, loopHead: false, loopPreheader: false, tryBegin: false,
          tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
        predecessorEdgeIds: [], successorEdgeIds: [], nodeIds: [nodeId] }],
      edges: [], nodes: [{ nodeId, backendId: 1,
        opcode: { isa: "dynamic" as const, value: 80, name: "RETURNUNDEFINED" }, conditionCode: null, typeId: 0,
        inputNodeIds: [], userNodeIds: [], immediates: [],
        payload: { status: "none" as const, values: [], unavailableReason: null }, phiInputs: [],
        originSetId: origin.originSetId }] }],
    originSets: [origin],
  };
  return { ...unsigned, importedGraphId: canonicalHash(unsigned) };
}

function graphFixture(): GraphSnapshotV1 {
  const functionGraphKey = "function:main";
  const blockKey = `${functionGraphKey}:bb:0`;
  const origin = (pc: string) => ({ precision: "instruction-exact" as const,
    rawFunctionEntityKey: functionGraphKey, rawPc: pc,
    rawInstructionKeys: [`instruction:${pc}`], rawPcRanges: [{ startPc: pc, endPcExclusive: String(Number(pc) + 1) }],
    transform: "lowered" as const, evidence: "pinned-backend-pc" as const, reason: "fixture" });
  const fn = {
    functionGraphKey, moduleName: "entry", name: "main", backendRawName: "entry.main",
    role: "top-level" as const, scope: "entry",
    binding: { status: "bound" as const, evidence: "pinned-backend-side-table" as const,
      rawFunctionEntityKey: functionGraphKey, rawMethodEntityId: "1", candidateEntityKeys: [functionGraphKey], reason: "fixture" },
    graphStatus: "decoded" as const, status: 0, isa: "dynamic" as const, declaredBlockCount: 1,
    entryBlockId: 0, endBlockId: 0, parameterIds: [], edges: [], validation: { status: "valid" as const, errors: [] },
    phiInputEdgeBinding: { status: "not-applicable" as const, phiNodes: 0, totalInputs: 0, boundInputs: 0, reason: "none" },
    basicBlocks: [{ blockKey, id: 0, rpoIndex: 0, immediateDominatorId: null, declaredInstructionCount: 2,
      predecessors: [], successors: [], flags: { start: true, end: true, loopHead: false, loopPreheader: false,
        tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
      instructions: [
        { nodeKey: `${functionGraphKey}:ir:1`, id: 1, opcode: 1, opcodeName: "CONSTANT", conditionCode: null, typeId: 7,
          inputs: [], phiInputs: [], users: [2], immediates: [], immediateBitWidths: [],
          payload: { status: "complete" as const,
            values: [{ kind: "constant-bits" as const, typeId: 7, bitsHex: "00000000", evidence: "abckit-getter" as const }],
            unavailableReason: null }, origin: origin("0") },
        { nodeKey: `${functionGraphKey}:ir:2`, id: 2, opcode: 80, opcodeName: "RETURN", conditionCode: null, typeId: 0,
          inputs: [1], phiInputs: [], users: [], immediates: [], immediateBitWidths: [],
          payload: { status: "none" as const, values: [], unavailableReason: null }, origin: origin("1") },
      ] }],
  };
  const unsigned = {
    schemaVersion: 1 as const, kind: "graph-snapshot" as const, canonicalization: "canonical-json-v1" as const,
    artifact: { artifactId: "sha256:" + "a".repeat(64), size: "2", abcVersion: [24, 0, 0, 0] },
    rawSnapshotId: "sha256:" + "c".repeat(64),
    producer: { profileId: "fixture", graphWorkerBuildId: "sha256:" + "d".repeat(64),
      manifestHash: "sha256:" + "e".repeat(64), abckitApiVersion: 0 },
    status: { execution: "completed" as const, result: "complete" as const }, functions: [fn], diagnostics: [],
    coverage: { declaredFunctions: 1, enumeratedFunctions: 1, decodedFunctions: 1, partialFunctions: 0,
      failedFunctions: 0, boundFunctions: 1, ambiguousFunctions: 0, unboundFunctions: 0, blocks: 1, edges: 0,
      nodes: 2, typedNodes: 2, nodesWithUsers: 2, nodesWithInstructionOrigin: 2, nodesWithPayload: 1,
      nodesWithBoundEntityPayload: 0, constantNodesWithBits: 1, phiNodes: 0, phiInputs: 0,
      boundPhiInputs: 0, complete: true },
  };
  return { ...unsigned, snapshotId: canonicalHash(unsigned) };
}

function catalogFixture(): BytecodeSemanticsCatalog {
  return {
    schemaVersion: 1, kind: "bytecode-semantics-catalog", profileId: "fixture", isa: "dynamic", isaVersion: "24.0.0.0",
    source: { authority: "OpenHarmony", path: "fixture", sha256: "sha256:" + "f".repeat(64) },
    instructions: [{ opcode: 80, opcodeHex: "0x50", opcodeName: "RETURNUNDEFINED", mnemonic: "returnundefined",
      namespace: "ecmascript", prefix: null, signature: "returnundefined", format: { name: "NONE", displayName: "", byteSize: 1 },
      operands: [], accumulator: { signature: "out:top", reads: false, writes: false }, properties: ["return"],
      exceptions: [], verification: [], controlFlow: "return", relativePcOperandIndices: [], mayThrow: false,
      pseudo: "", semantics: "", semanticsStatus: "official" }],
  };
}

function rawCfgFixture(): { method: RawSnapshotFunction; cfg: BytecodeCfgFunctionV1;
  catalog: BytecodeSemanticsCatalog } {
  const functionEntityKey = "sha256:" + "d".repeat(64);
  const instruction = (pc: string, size: number, opcode: number, name: string,
                       operands: RawSnapshotFunction["code"] extends infer _ ? readonly never[] : never) =>
    ({ instructionKey: `${functionEntityKey}@pc:${pc}`, pc, fileOffset: pc, size, bytesBase64: "",
      opcode: { value: opcode, name }, format: "fixture", operands, canThrow: false,
      terminator: name === "JEQZ_IMM8" || name === "RETURN", mnemonic: "",
      controlFlow: name === "JEQZ_IMM8" ? "conditional" as const : name === "RETURN" ? "return" as const : "fallthrough" as const,
      mayThrow: false, semanticsStatus: "official" as const,
      ...(name === "JEQZ_IMM8" ? { targets: ["12"] } : {}) });
  const method = {
    entityId: "1", fileOffset: "1", name: "main", nameEntityId: "2", classEntityId: "3",
    protoEntityId: "4", accessFlags: "0", external: false, entityKey: functionEntityKey,
    exceptions: [], debug: { status: "absent", entityId: null, lineStart: null, sourceFile: null,
      sourceCode: null, positions: [], localVariables: [] }, parentEntityKey: "class",
    code: { entityId: "5", fileOffset: "5", instructionFileOffset: "5", byteLength: "13", bytesBase64: "",
      numVregs: 0, numArgs: 1, declaredTryCount: 0,
      decode: { status: "complete", decodedByteLength: "13", instructions: [
        instruction("0", 5, 98, "LDAI_IMM32", [{ kind: "immediate", index: 0, bitWidth: 32,
          encodedBitsHex: "00000001", value: "1", signedValue: "1" }] as never),
        instruction("5", 2, 79, "JEQZ_IMM8", [{ kind: "immediate", index: 0, bitWidth: 8,
          encodedBitsHex: "07", value: "7", signedValue: "7" }] as never),
        instruction("7", 5, 98, "LDAI_IMM32", [{ kind: "immediate", index: 0, bitWidth: 32,
          encodedBitsHex: "00000002", value: "2", signedValue: "2" }] as never),
        instruction("12", 1, 100, "RETURN", [] as never),
      ] } },
  } as unknown as RawSnapshotFunction;
  const block = (pc: string, end: string, instructions: readonly string[]) => ({
    blockKey: `${functionEntityKey}@block:${pc}`, startPc: pc, endPcExclusive: end,
    instructionKeys: instructions.map((value) => `${functionEntityKey}@pc:${value}`), reachable: true,
  });
  const blocks = [block("0", "7", ["0", "5"]), block("7", "12", ["7"]), block("12", "13", ["12"])];
  const edges = [
    { edgeKey: `${blocks[0]!.blockKey}@edge:0`, fromBlockKey: blocks[0]!.blockKey,
      toBlockKey: blocks[1]!.blockKey, kind: "fallthrough" as const,
      sourceInstructionKey: `${functionEntityKey}@pc:5`, tryIndex: null, catchIndex: null, catchTypeEntityId: null },
    { edgeKey: `${blocks[0]!.blockKey}@edge:1`, fromBlockKey: blocks[0]!.blockKey,
      toBlockKey: blocks[2]!.blockKey, kind: "branch" as const,
      sourceInstructionKey: `${functionEntityKey}@pc:5`, tryIndex: null, catchIndex: null, catchTypeEntityId: null },
    { edgeKey: `${blocks[1]!.blockKey}@edge:0`, fromBlockKey: blocks[1]!.blockKey,
      toBlockKey: blocks[2]!.blockKey, kind: "fallthrough" as const,
      sourceInstructionKey: `${functionEntityKey}@pc:7`, tryIndex: null, catchIndex: null, catchTypeEntityId: null },
  ];
  const cfg: BytecodeCfgFunctionV1 = { schemaVersion: 1, kind: "bytecode-cfg-function",
    functionEntityKey, functionEntityId: "1", status: "complete", entryBlockKey: blocks[0]!.blockKey,
    blocks, edges, unreachableBlockKeys: [], diagnostics: [], coverage: { decodedInstructions: 4,
      assignedInstructions: 4, decodedCodeBytes: "13", totalCodeBytes: "13", blocks: 3,
      reachableBlocks: 3, unreachableBlocks: 0, normalEdges: 3, exceptionEdges: 0 } };
  const entry = (opcode: number, opcodeName: string, mnemonic: string, byteSize: number,
                 accumulator: { reads: boolean; writes: boolean }, controlFlow: "fallthrough" | "conditional" | "return",
                 operands: BytecodeSemanticsCatalog["instructions"][number]["operands"] = []) => ({
    opcode, opcodeHex: `0x${opcode.toString(16)}`, opcodeName, mnemonic, namespace: "core", prefix: null,
    signature: mnemonic, format: { name: "fixture", displayName: "fixture", byteSize }, operands,
    accumulator: { signature: "fixture", ...accumulator }, properties: [], exceptions: [], verification: [],
    controlFlow, relativePcOperandIndices: [], mayThrow: false, pseudo: "", semantics: "", semanticsStatus: "official" as const,
  });
  const immediate = (bitWidth: number) => ({ index: 0, encodedIndex: 0, name: "imm", kind: "immediate" as const,
    reads: true, writes: false, valueType: "i32", bitWidth, bitOffset: 8 });
  const catalog: BytecodeSemanticsCatalog = { schemaVersion: 1, kind: "bytecode-semantics-catalog",
    profileId: "raw-fixture", isa: "dynamic", isaVersion: "12.0.6.0",
    source: { authority: "OpenHarmony", path: "fixture", sha256: "sha256:" + "e".repeat(64) }, instructions: [
      entry(98, "LDAI_IMM32", "ldai", 5, { reads: false, writes: true }, "fallthrough", [immediate(32)]),
      entry(79, "JEQZ_IMM8", "jeqz", 2, { reads: true, writes: false }, "conditional", [immediate(8)]),
      entry(100, "RETURN", "return", 1, { reads: true, writes: false }, "return"),
    ] };
  return { method, cfg, catalog };
}

function rawRangeCfgFixture(): { method: RawSnapshotFunction; cfg: BytecodeCfgFunctionV1;
  catalog: BytecodeSemanticsCatalog } {
  const base = rawCfgFixture();
  const functionEntityKey = base.method.entityKey!;
  const call = {
    instructionKey: `${functionEntityKey}@pc:0`, pc: "0", fileOffset: "0", size: 4, bytesBase64: "",
    opcode: { value: 200, name: "CALLTHISRANGE_IMM8_IMM8_V8" }, format: "IMM8_IMM8_V8",
    operands: [
      { kind: "vreg", index: 0, bitWidth: 8, encodedBitsHex: "01", value: "1" },
      { kind: "immediate", index: 0, bitWidth: 8, encodedBitsHex: "00", value: "0", signedValue: "0" },
      { kind: "immediate", index: 1, bitWidth: 8, encodedBitsHex: "03", value: "3", signedValue: "3" },
    ],
    canThrow: false, terminator: false, controlFlow: "fallthrough" as const, mayThrow: false,
    semanticsStatus: "official" as const,
  };
  const returned = {
    instructionKey: `${functionEntityKey}@pc:4`, pc: "4", fileOffset: "4", size: 1, bytesBase64: "",
    opcode: { value: 100, name: "RETURN" }, format: "NONE", operands: [], canThrow: false, terminator: true,
    controlFlow: "return" as const, mayThrow: false, semanticsStatus: "official" as const,
  };
  const method = { ...base.method, code: { ...base.method.code!, byteLength: "5", numVregs: 5, numArgs: 0,
    decode: { status: "complete" as const, decodedByteLength: "5", instructions: [call, returned] } } } as unknown as RawSnapshotFunction;
  const blockKey = `${functionEntityKey}@block:0`;
  const cfg: BytecodeCfgFunctionV1 = { schemaVersion: 1, kind: "bytecode-cfg-function",
    functionEntityKey, functionEntityId: "1", status: "complete", entryBlockKey: blockKey,
    blocks: [{ blockKey, startPc: "0", endPcExclusive: "5", instructionKeys: [call.instructionKey, returned.instructionKey],
      reachable: true }], edges: [], unreachableBlockKeys: [], diagnostics: [],
    coverage: { decodedInstructions: 2, assignedInstructions: 2, decodedCodeBytes: "5", totalCodeBytes: "5",
      blocks: 1, reachableBlocks: 1, unreachableBlocks: 0, normalEdges: 0, exceptionEdges: 0 } };
  const register = { index: 2, encodedIndex: 0, name: "v", kind: "register" as const,
    reads: true, writes: false, valueType: "top", bitWidth: 8, bitOffset: 24 };
  const immediate = (index: number, bitOffset: number) => ({ index, encodedIndex: index, name: "imm",
    kind: "immediate" as const, reads: true, writes: false, valueType: "u8", bitWidth: 8, bitOffset });
  const range = { opcode: 200, opcodeHex: "0xc8", opcodeName: "CALLTHISRANGE_IMM8_IMM8_V8",
    mnemonic: "callthisrange", namespace: "ecmascript", prefix: null, signature: "callthisrange imm1:u8, imm2:u8, v:in:top",
    format: { name: "IMM8_IMM8_V8", displayName: "imm8, imm8, v8", byteSize: 4 },
    operands: [immediate(0, 8), immediate(1, 16), register],
    accumulator: { signature: "inout:top", reads: true, writes: true },
    properties: ["jit_ic_slot", "two_slot", "eight_bit_ic", "range_0"], exceptions: ["x_none"],
    verification: [], controlFlow: "fallthrough" as const, relativePcOperandIndices: [], mayThrow: false,
    pseudo: "", semantics: "", semanticsStatus: "official" as const };
  const catalog: BytecodeSemanticsCatalog = { ...base.catalog,
    instructions: [range, base.catalog.instructions.find((item) => item.opcodeName === "RETURN")!] };
  return { method, cfg, catalog };
}

test('recovery refines indirect exceptions and follows table order without mutating raw CFG', async()=>{
 const {buildBytecodeCfg}=await import('@arkreverse/abckit');
 const catalog=await loadBytecodeSemanticsCatalog();assert.ok(catalog);
 const base=rawCfgFixture().method;const key=base.entityKey!;
 const instruction=(pc:string,name:string)=>{
  const entry=catalog.instructions.find(entry=>entry.opcodeName===name)!;assert.ok(entry);
  return {instructionKey:`${key}@pc:${pc}`,pc,size:entry.format.byteSize,status:'decoded' as const,
   opcode:{value:entry.opcode,name:entry.opcodeName},mnemonic:entry.mnemonic,controlFlow:entry.controlFlow,
   mayThrow:entry.mayThrow,semanticsStatus:entry.semanticsStatus,
   operands:name==='CALLARG0_IMM8'?[{kind:'immediate' as const,index:0,bitWidth:8,encodedBitsHex:'00',value:'0',signedValue:'0'}]:[]};
 };
 const catcher=(start:string,end:string,handler:string,typed=false)=>({protected:{startPc:start,endPc:end},
  catches:[{typeIndex:typed?'0':'4294967295',catchTypeEntityId:typed?'8':null,handler:{startPc:handler,endPc:null}}]});
 const run=(exceptions:RawSnapshotFunction['exceptions'])=>{
  const method={...base,exceptions,code:{...base.code!,byteLength:'6',numVregs:0,numArgs:3,declaredTryCount:exceptions.length,
   decode:{status:'complete' as const,decodedByteLength:'6',instructions:[instruction('0','LDUNDEFINED'),instruction('1','CALLARG0_IMM8'),
    instruction('3','RETURNUNDEFINED'),instruction('4','RETURN'),instruction('5','RETURN')]}}} as unknown as RawSnapshotFunction;
  const cfg=buildBytecodeCfg(method);const original=JSON.stringify({method,cfg});
  const imported=importRawCfgFunction(method,cfg,catalog,{artifactId:'sha256:'+'a'.repeat(64),rawSnapshotId:'sha256:'+'b'.repeat(64),
   bytecodeCfgSnapshotId:'sha256:'+'c'.repeat(64),profileId:catalog.profileId,moduleName:'fixture'});
  assert.equal(JSON.stringify({method,cfg}),original);assert.deepEqual(validateImportedGraph(imported),[]);
  return imported.functions[0]!.edges.filter(edge=>edge.kind==='exception');
 };
 // Deliberately place the outer handler first. The runtime does not pick the narrowest interval.
 const ordered=run([catcher('0','4','4'),catcher('1','3','5')]);assert.equal(ordered.length,1);assert.equal(ordered[0]!.toBlockId,`${key}@block:4`);
 const reversed=run([catcher('1','3','5'),catcher('0','4','4')]);assert.equal(reversed.length,1);assert.equal(reversed[0]!.toBlockId,`${key}@block:5`);
 assert.equal(run([catcher('0','3','4'),catcher('1','4','5')]).length,2,'crossing ranges remain conservative');
 assert.equal(run([catcher('0','4','4',true),catcher('1','3','5')]).length,2,'typed handlers remain conservative');
});
