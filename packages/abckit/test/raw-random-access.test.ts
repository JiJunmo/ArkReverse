import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AbcRandomAccessSession, analyzeRawAbcFile, createEntityKey } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("reads and pages a function by EntityKey without a Raw manifest", async (context) => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }

  const full = await analyzeRawAbcFile(fixture, { workerPath: worker });
  const methods = full.classes.flatMap((klass) => klass.methods);
  const target = methods.find((method) => method.name === "#*#sum")!;
  assert.ok(target.entityKey);
  const session = await AbcRandomAccessSession.open(fixture, {
    workerPath: worker,
  });
  try {
    assert.equal(session.functionCount, null);
    const catalogRecords = [];
    let recordOffset = 0;
    while (true) {
      const page = await session.readRecordCatalogPage({ recordOffset, recordLimit: 1 });
      catalogRecords.push(...page.records);
      recordOffset += page.returned;
      if (!page.hasMore) break;
    }
    assert.equal(catalogRecords.length, full.classes.length);
    const catalogMethods = catalogRecords.flatMap((record) => record.methods);
    assert.equal(catalogMethods.length, methods.length);
    for (const method of methods) {
      const lightweight = catalogMethods.find((item) => item.entityId === method.entityId)!;
      assert.equal(lightweight.entityKey, method.entityKey);
      assert.equal(lightweight.recordEntityId, method.classEntityId);
      assert.equal(lightweight.name, method.name);
      assert.equal(lightweight.hasBody, method.code !== null);
      assert.equal(lightweight.instructionCount, method.code?.decode.instructions.length ?? 0);
      assert.equal(lightweight.instructionCountComplete, method.code?.decode.status === "complete" || method.code === null);
      assert.equal(lightweight.totalCodeBytes, method.code?.byteLength ?? "0");
      assert.equal(lightweight.debug.sourceFile, method.debug.sourceFile?.displayText ?? null);
      assert.equal(lightweight.debug.lineStart, method.debug.lineStart);
    }
    const first = await session.readFunctionPage(target.entityKey, { instructionLimit: 3 });
    assert.equal(first.function.entityKey, target.entityKey);
    assert.equal(first.function.name, target.name);
    assert.equal(first.function.code?.decode.page.total, target.code?.decode.instructions.length);
    assert.equal(first.function.code?.decode.page.returned, 3);
    assert.equal(first.function.code?.decode.page.hasMore, true);
    assert.deepEqual(first.function.code?.decode.instructions.map((item) => item.pc),
      target.code?.decode.instructions.slice(0, 3).map((item) => item.pc));
    assert.equal(first.function.code?.bytesBase64, undefined);
    assert.ok(first.referencedStrings.some((item) => item.displayText === "#*#sum" && item.entityKey !== undefined));

    const second = await session.readFunctionPage(target.entityKey,
      { instructionOffset: 3, instructionLimit: 4, includeCodeBytes: true });
    assert.equal(second.function.code?.decode.page.offset, 3);
    assert.deepEqual(second.function.code?.decode.instructions.map((item) => item.pc),
      target.code?.decode.instructions.slice(3, 7).map((item) => item.pc));
    assert.equal(second.function.code?.bytesBase64, target.code?.bytesBase64);
    const complete = await session.readFunction(target.entityKey,
      { instructionPageSize: 2, includeCodeBytes: true });
    assert.equal(complete.function.entityKey, target.entityKey);
    assert.deepEqual(complete.function.code?.decode.instructions, target.code?.decode.instructions);
    assert.equal(complete.function.code?.bytesBase64, target.code?.bytesBase64);
    assert.ok(complete.referencedStrings.some((item) => item.displayText === "#*#sum"));
    const literalOwner = methods.find((method) => method.code?.decode.instructions.some((instruction) =>
      instruction.operands.some((operand) => operand.reference?.kind === "literal-array")));
    if (literalOwner !== undefined) {
      const literalPage = await session.readFunctionPage(literalOwner.entityKey!, { instructionLimit: 1000 });
      const literal = literalPage.referencedLiteralArrays[0]!;
      const decoded = await session.readLiteralArray(literal.entityId);
      assert.equal(decoded.literalArray.entityKey, literal.entityKey);
      assert.equal(decoded.literalArray.entityId, literal.entityId);
      assert.ok(decoded.literalArray.values.length > 0);
      await assert.rejects(session.readLiteralArray("1"), /Unknown or unreferenced/);
    }
    const invalidEntityId = "1";
    const invalidKey = createEntityKey({ artifactId: session.artifactId, formatNamespace: session.formatNamespace,
      entityKind: "function", rawEntityId: invalidEntityId });
    session.registerLocators([{ entityKey: invalidKey, entityId: invalidEntityId,
      recordEntityId: target.classEntityId }]);
    await assert.rejects(session.readFunctionPage(invalidKey), /not a function of recordEntityId/);
    await assert.rejects(session.readFunctionPage(`sha256:${"0".repeat(64)}`), /Unknown function EntityKey/);
  } finally {
    await session.close();
  }
});
