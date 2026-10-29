import assert from "node:assert/strict";
import test from "node:test";
import { buildBytecodeCfg, validateBytecodeCfg, type RawSnapshotFunction,
  type RawSnapshotInstruction } from "../src/index.js";

const functionKey = `sha256:${"a".repeat(64)}`;
const classKey = `sha256:${"b".repeat(64)}`;

test("builds branch and fallthrough edges while preserving unreachable instructions", () => {
  const method = rawFunction([
    instruction("0", "conditional", ["3"]),
    instruction("1", "fallthrough"),
    instruction("2", "return"),
    instruction("3", "return"),
    instruction("4", "return"),
  ]);
  const cfg = buildBytecodeCfg(method);
  assert.equal(cfg.status, "complete");
  assert.deepEqual(cfg.blocks.map((block) => [block.startPc, block.endPcExclusive, block.reachable]), [
    ["0", "1", true], ["1", "3", true], ["3", "4", true], ["4", "5", false],
  ]);
  assert.deepEqual(cfg.edges.map((edge) => [edge.kind, blockPc(edge.fromBlockKey), blockPc(edge.toBlockKey)]), [
    ["fallthrough", "0", "1"], ["branch", "0", "3"],
  ]);
  assert.equal(cfg.coverage.decodedInstructions, 5);
  assert.equal(cfg.coverage.assignedInstructions, 5);
  assert.equal(cfg.coverage.unreachableBlocks, 1);
  assert.deepEqual(validateBytecodeCfg(cfg), []);
});

test("splits protected throw sites and emits exact exception edges", () => {
  const method = rawFunction([
    instruction("0", "fallthrough", [], true),
    instruction("1", "return"),
    instruction("2", "return"),
  ], [{ protected: { startPc: "0", endPc: "1" }, catches: [{ typeIndex: "0",
    catchTypeEntityId: "123", handler: { startPc: "2", endPc: "3" } }] }]);
  const cfg = buildBytecodeCfg(method);
  assert.equal(cfg.status, "complete");
  assert.deepEqual(cfg.blocks.map((block) => block.startPc), ["0", "1", "2"]);
  assert.deepEqual(cfg.edges.map((edge) => [edge.kind, blockPc(edge.fromBlockKey), blockPc(edge.toBlockKey),
    edge.tryIndex, edge.catchIndex, edge.catchTypeEntityId]), [
    ["fallthrough", "0", "1", null, null, null],
    ["exception", "0", "2", 0, 0, "123"],
  ]);
  assert.equal(cfg.blocks.find((block) => block.startPc === "2")?.reachable, true);
  assert.deepEqual(validateBytecodeCfg(cfg), []);
});

test("marks malformed targets and undecoded tails partial without dropping decoded instructions", () => {
  const method = rawFunction([
    instruction("0", "branch", ["9"]),
    instruction("1", "return"),
  ], [], "3", "partial");
  const cfg = buildBytecodeCfg(method);
  assert.equal(cfg.status, "partial");
  assert.equal(cfg.coverage.decodedInstructions, 2);
  assert.equal(cfg.coverage.assignedInstructions, 2);
  assert.equal(cfg.diagnostics.some((item) => item.code === "INVALID_BRANCH_TARGET"), true);
  assert.equal(cfg.diagnostics.some((item) => item.code === "UNDECODED_CODE_TAIL"), true);
  assert.deepEqual(validateBytecodeCfg(cfg), []);
});

test("represents functions without code explicitly", () => {
  const cfg = buildBytecodeCfg({ ...rawFunction([]), code: null });
  assert.equal(cfg.status, "absent");
  assert.equal(cfg.entryBlockKey, null);
  assert.deepEqual(cfg.blocks, []);
  assert.deepEqual(validateBytecodeCfg(cfg), []);
});

test("accepts an empty protected range without inventing exception flow", () => {
  const method = rawFunction([
    instruction("0", "return"),
    instruction("1", "return"),
  ], [{ protected: { startPc: "0", endPc: "0" }, catches: [{ typeIndex: "4294967295",
    catchTypeEntityId: null, handler: { startPc: "1", endPc: null } }] }]);
  const cfg = buildBytecodeCfg(method);
  assert.equal(cfg.status, "complete");
  assert.equal(cfg.coverage.exceptionEdges, 0);
  assert.equal(cfg.blocks.find((block) => block.startPc === "1")?.reachable, false);
  assert.deepEqual(validateBytecodeCfg(cfg), []);
});

function rawFunction(
  instructions: readonly RawSnapshotInstruction[],
  exceptions: RawSnapshotFunction["exceptions"] = [],
  byteLength = instructions.length.toString(),
  decodeStatus: "complete" | "partial" = "complete",
): RawSnapshotFunction {
  return { entityId: "72", fileOffset: "72", name: "fixture", nameEntityId: "80", classEntityId: "64",
    protoEntityId: "84", accessFlags: "8", external: false, entityKey: functionKey,
    parentEntityKey: classKey, exceptions,
    debug: { status: "absent", entityId: null, lineStart: null, sourceFile: null, sourceCode: null,
      positions: [], localVariables: [] },
    code: { entityId: "88", fileOffset: "88", instructionFileOffset: "92", byteLength,
      bytesBase64: Buffer.alloc(Number(byteLength)).toString("base64"), numVregs: 0, numArgs: 0,
      declaredTryCount: exceptions.length, decode: { status: decodeStatus,
        decodedByteLength: instructions.reduce((size, item) => size + item.size, 0).toString(), instructions } } };
}

function instruction(pc: string, controlFlow: RawSnapshotInstruction["controlFlow"],
                     targets: readonly string[] = [], mayThrow = false): RawSnapshotInstruction {
  return { pc, fileOffset: (92 + Number(pc)).toString(), size: 1, bytesBase64: "AA==",
    opcode: { value: 0, name: "FIXTURE" }, format: "NONE", operands: [], canThrow: mayThrow,
    terminator: controlFlow !== "fallthrough", targets,
    instructionKey: `${functionKey}@pc:${pc}`, mnemonic: "fixture", controlFlow, mayThrow,
    semanticsStatus: "official", status: "decoded" };
}

function blockPc(blockKey: string): string { return blockKey.slice(blockKey.lastIndexOf(":") + 1); }
