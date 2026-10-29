import assert from "node:assert/strict";
import test from "node:test";
import { indexBytecodeSemantics, loadBytecodeSemanticsCatalog } from "../src/index.js";

test("loads the complete locked OpenHarmony dynamic ISA catalog", async () => {
  const catalog = await loadBytecodeSemanticsCatalog();
  assert.equal(catalog.profileId, "openharmony-7.0-release-p0");
  assert.equal(catalog.isaVersion, "24.0.0.0");
  assert.equal(catalog.source.authority, "OpenHarmony");
  assert.match(catalog.source.sha256, /^[0-9a-f]{64}$/);
  assert.equal(catalog.instructions.length, 332);
  assert.equal(indexBytecodeSemantics(catalog).size, 332);
});

test("describes branch targets and entity reference kinds", async () => {
  const instructions = indexBytecodeSemantics(await loadBytecodeSemanticsCatalog());
  const jump = instructions.get(0x4d);
  assert.equal(jump?.opcodeName, "JMP_IMM8");
  assert.equal(jump?.controlFlow, "branch");
  assert.deepEqual(jump?.relativePcOperandIndices, [0]);
  assert.equal(jump?.operands[0]?.valueType, "i32");

  const loadString = [...instructions.values()].find((instruction) => instruction.opcodeName === "LDA_STR_ID16");
  assert.equal(loadString?.operands[0]?.referenceKind, "string");
  assert.equal(loadString?.accumulator.writes, true);
});
