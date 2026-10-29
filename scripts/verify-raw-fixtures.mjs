#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeGraphAbcSnapshot, analyzeRawAbcSnapshot, validateGraphSnapshot,
  validateRawSnapshot } from "../packages/abckit/dist/src/index.js";
import { analyzeRawAbcShardSet } from "../packages/abckit/dist/src/raw-shards.js";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");
const expectations = new Map([
  ["basic-control-flow", { modules: 1, fields: 6, methods: 4, instructions: 55, tries: 0, references: 9, strings: 15, literalArrays: 3, literalValues: 8, debugPositions: 15, entities: 32, codeBytes: "150", graphStatus: "complete", graphBlocks: 17, graphEdges: 15, graphNodes: 48, graphInstructionOrigins: 24, graphPayloads: 14, graphBoundPayloads: 8, graphConstants: 6, graphPhiNodes: 3, graphPhiInputs: 6 }],
  ["try-catch", { modules: 1, fields: 6, methods: 2, instructions: 27, tries: 1, references: 3, strings: 11, literalArrays: 2, literalValues: 3, debugPositions: 9, entities: 25, codeBytes: "73", graphStatus: "partial", graphBlocks: 11, graphEdges: 12, graphNodes: 26, graphInstructionOrigins: 13, graphPayloads: 8, graphBoundPayloads: 3, graphConstants: 5, graphPhiNodes: 0, graphPhiInputs: 0 }],
  ["literal-arrays", { modules: 1, fields: 6, methods: 1, instructions: 26, tries: 0, references: 5, strings: 15, literalArrays: 6, literalValues: 17, debugPositions: 3, entities: 32, codeBytes: "93", graphStatus: "complete", graphBlocks: 3, graphEdges: 2, graphNodes: 25, graphInstructionOrigins: 19, graphPayloads: 8, graphBoundPayloads: 5, graphConstants: 3, graphPhiNodes: 0, graphPhiInputs: 0 }],
]);

const missing = [...expectations.keys()]
  .map((name) => resolve(workspace, `artifacts/fixtures/p1/${name}.abc`))
  .filter((path) => !existsSync(path));
if (missing.length > 0) {
  process.stdout.write("Raw fixture verification skipped: pinned ABC are absent; " +
    "rebuild them with pnpm fixture:build:p1 in a toolchain environment.\n");
  process.exit(0);
}

for (const [name, expected] of expectations) {
  const path = resolve(workspace, `artifacts/fixtures/p1/${name}.abc`);
  const bytes = await readFile(path);
  const analysis = JSON.parse(execFileSync(worker, [path], { encoding: "utf8" }));
  const methods = analysis.classes.flatMap((klass) => klass.methods);
  let instructionCount = 0;
  let tryCount = 0;
  let referenceCount = 0;
  let literalValueCount = 0;
  let fieldCount = 0;
  let debugPositionCount = 0;
  for (const method of methods) {
    tryCount += method.exceptions.length;
    if (method.code === null) continue;
    const code = method.code;
    if (method.debug.status !== "present" || method.debug.entityId === null || method.debug.sourceFile === null) {
      throw new Error(`${name}:${method.name} has no decoded debug information`);
    }
    let previousDebugPc = -1;
    for (const position of method.debug.positions) {
      const positionPc = Number(position.pc);
      if (positionPc < previousDebugPc || positionPc > Number(code.byteLength) || !Number.isInteger(position.line)) {
        throw new Error(`${name}:${method.name} has an invalid debug position`);
      }
      previousDebugPc = positionPc;
      debugPositionCount += 1;
    }
    for (const local of method.debug.localVariables) {
      if (Number(local.startPc) > Number(local.endPcExclusive) || Number(local.endPcExclusive) > Number(code.byteLength)) {
        throw new Error(`${name}:${method.name} has an invalid local-variable range`);
      }
    }
    const start = Number(code.instructionFileOffset);
    const length = Number(code.byteLength);
    if (!Buffer.from(code.bytesBase64, "base64").equals(bytes.subarray(start, start + length))) {
      throw new Error(`${name}:${method.name} code bytes differ from the ABC file`);
    }
    let pc = 0;
    for (const instruction of code.decode.instructions) {
      const instructionBytes = Buffer.from(instruction.bytesBase64, "base64");
      const offset = Number(instruction.fileOffset);
      if (Number(instruction.pc) !== pc ||
          !instructionBytes.equals(bytes.subarray(offset, offset + instruction.size))) {
        throw new Error(`${name}:${method.name} instruction at PC ${instruction.pc} is not byte-exact`);
      }
      pc += instruction.size;
      instructionCount += 1;
      for (const operand of instruction.operands) {
        if (operand.kind !== "id") continue;
        referenceCount += 1;
        if (operand.reference?.entityId == null || operand.reference.kind === "unknown") {
          throw new Error(`${name}:${method.name} has an unresolved entity operand at PC ${instruction.pc}`);
        }
      }
    }
    if (code.decode.status !== "complete" || pc !== length) {
      throw new Error(`${name}:${method.name} code is not completely decoded`);
    }
  }
  for (const klass of analysis.classes) {
    if (klass.declaredFieldCount !== klass.fields.length) throw new Error(`${name}:${klass.name} field count differs`);
    fieldCount += klass.fields.length;
    const names = new Set(klass.fields.map((field) => field.name));
    if (klass.module !== (names.has("moduleRecordIdx") && names.has("scopeNames"))) {
      throw new Error(`${name}:${klass.name} module classification differs from official marker fields`);
    }
    for (const field of klass.fields) {
      if (field.value !== null && BigInt(`0x${field.value.valueBitsHex}`) !== BigInt(field.value.unsignedValue)) {
        throw new Error(`${name}:${klass.name}.${field.name} lost its decoded value bits`);
      }
    }
  }
  for (const literalArray of analysis.literalArrays) {
    if (literalArray.status !== "decoded") throw new Error(`${name}: literal array ${literalArray.entityId} is partial`);
    for (const [index, value] of literalArray.values.entries()) {
      literalValueCount += 1;
      if (value.index !== index || value.encodedBitsHex.length !== value.bitWidth / 4 ||
          BigInt(`0x${value.encodedBitsHex}`) !== BigInt(value.unsignedValue)) {
        throw new Error(`${name}: literal array ${literalArray.entityId} value ${index} lost its encoded bits`);
      }
      if (value.reference?.entityId == null && value.reference !== undefined) {
        throw new Error(`${name}: literal array ${literalArray.entityId} value ${index} has an unresolved reference`);
      }
    }
  }
  if (analysis.classes.filter((klass) => klass.module).length !== expected.modules || fieldCount !== expected.fields ||
      methods.filter((method) => method.code !== null).length !== expected.methods ||
      instructionCount !== expected.instructions || tryCount !== expected.tries ||
      referenceCount !== expected.references || analysis.strings.length !== expected.strings ||
      analysis.literalArrays.length !== expected.literalArrays || literalValueCount !== expected.literalValues ||
      debugPositionCount !== expected.debugPositions ||
      analysis.diagnostics.length !== 0) {
    throw new Error(`${name} raw inventory differs from its accepted baseline`);
  }
  const snapshot = await analyzeRawAbcSnapshot(path);
  const snapshotErrors = validateRawSnapshot(snapshot);
  if (snapshotErrors.length > 0 || snapshot.status.result !== "complete" ||
      snapshot.coverage.enumeratedEntities !== expected.entities ||
      snapshot.coverage.decodedCodeBytes !== expected.codeBytes ||
      snapshot.coverage.totalCodeBytes !== expected.codeBytes) {
    throw new Error(`${name} formal raw snapshot failed validation: ${snapshotErrors.join("; ")}`);
  }
  if (name === "basic-control-flow") {
    const output = await mkdtemp(join(tmpdir(), "arkreverse-native-packed-raw-"));
    try {
      const shardSet = await analyzeRawAbcShardSet(path, output, { workerPath: worker });
      const functionEntries = await readdir(join(output, "functions"), { withFileTypes: true });
      if (functionEntries.length !== 1 || !functionEntries[0].isFile() ||
          functionEntries[0].name !== "000.ndjson" ||
          shardSet.functions.some((descriptor) => descriptor.offset === undefined)) {
        throw new Error(`${name} native Raw backend did not produce direct packed function storage`);
      }
    } finally {
      await rm(output, { recursive: true, force: true });
    }
  }
  const graphSnapshot = await analyzeGraphAbcSnapshot(path);
  const graphErrors = validateGraphSnapshot(graphSnapshot, snapshot);
  if (graphErrors.length > 0 || graphSnapshot.status.result !== expected.graphStatus ||
      graphSnapshot.coverage.boundFunctions !== expected.methods ||
      graphSnapshot.coverage.ambiguousFunctions !== 0 || graphSnapshot.coverage.unboundFunctions !== 0 ||
      graphSnapshot.coverage.blocks !== expected.graphBlocks || graphSnapshot.coverage.edges !== expected.graphEdges ||
      graphSnapshot.coverage.nodes !== expected.graphNodes ||
      graphSnapshot.coverage.typedNodes !== expected.graphNodes ||
      graphSnapshot.coverage.nodesWithUsers !== expected.graphNodes ||
      graphSnapshot.coverage.nodesWithInstructionOrigin !== expected.graphInstructionOrigins ||
      graphSnapshot.coverage.nodesWithPayload !== expected.graphPayloads ||
      graphSnapshot.coverage.nodesWithBoundEntityPayload !== expected.graphBoundPayloads ||
      graphSnapshot.coverage.constantNodesWithBits !== expected.graphConstants ||
      graphSnapshot.coverage.phiNodes !== expected.graphPhiNodes ||
      graphSnapshot.coverage.phiInputs !== expected.graphPhiInputs ||
      graphSnapshot.coverage.boundPhiInputs !== expected.graphPhiInputs) {
    throw new Error(`${name} formal graph snapshot failed validation: ${graphErrors.join("; ")}`);
  }
  process.stdout.write(`${name}: raw ${expected.entities} entities/${expected.codeBytes} bytes complete; graph ${expected.methods} bindings, ${expected.graphBlocks} blocks, ${expected.graphEdges} edges, ${expected.graphNodes} nodes, ${expected.graphInstructionOrigins} exact origins, ${expected.graphPayloads} payload nodes/${expected.graphBoundPayloads} bound, ${expected.graphPhiInputs}/${expected.graphPhiInputs} phi inputs bound, ${graphSnapshot.status.result}\n`);
}
