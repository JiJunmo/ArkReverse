import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSourceUnitCatalog,
  type RawSourceUnitFunctionInput,
  type RecoveryContextInput,
} from "../src/index.js";

const artifactId = `sha256:${"a".repeat(64)}`;

test("builds a complete directory, class and inheritance catalog without source text", () => {
  const functions = [
    raw("base", "1", "10", "#~@0=#Base"),
    raw("child", "2", "10", "#~@1=#Child"),
    raw("method", "3", "10", "#~@1>#run"),
    raw("owner", "4", "10", "#*#main"),
  ];
  const classSite = (operationId: string) => ({
    ownerRawEntityKey: "owner",
    operationId,
    kind: "class-constructor" as const,
  });
  const context: RecoveryContextInput = {
    functions: [
      {
        rawEntityKey: "base", entityId: "1", functionId: "base",
        moduleName: "L&demo/classes&;", name: "#~@0=#Base", role: "method", parameterCount: 0,
        definitionSites: [{ ...classSite("owner@pc:1:op"), baseClass: {
          kind: "none", name: null, rawFunctionEntityKey: null, valueId: "hole",
          operationId: "hole-op", certainty: "exact",
        } }],
      },
      {
        rawEntityKey: "child", entityId: "2", functionId: "child",
        moduleName: "L&demo/classes&;", name: "#~@1=#Child", role: "method", parameterCount: 0,
        definitionSites: [{ ...classSite("owner@pc:2:op"), baseClass: {
          kind: "class", name: "Base", rawFunctionEntityKey: "base", valueId: "base-value",
          operationId: "owner@pc:1:op", certainty: "exact",
        } }],
      },
      {
        rawEntityKey: "method", entityId: "3", functionId: "method",
        moduleName: "L&demo/classes&;", name: "#~@1>#run", role: "method", parameterCount: 1,
        definitionSites: [{ ownerRawEntityKey: "owner", operationId: "owner@pc:2:op", kind: "class-method" }],
      },
      {
        rawEntityKey: "owner", entityId: "4", functionId: "owner",
        moduleName: "L&demo/classes&;", name: "#*#main", role: "top-level", parameterCount: 0,
        definitionSites: [],
      },
    ],
    classBuffers: [{ rawEntityKey: "buffer", status: "decoded", methods: [{
      name: "run", kind: "method", rawFunctionEntityKey: "method", length: 1, static: false,
    }] }],
    modules: [{ moduleName: "L&demo/classes&;", moduleRecordEntityId: "99", imports: [], exports: [] }],
  };

  const catalog = buildSourceUnitCatalog({
    artifactId,
    rawSnapshotId: `sha256:${"b".repeat(64)}`,
    recoveryContextId: `sha256:${"c".repeat(64)}`,
    classes: [{ entityId: "10", name: "L&demo/classes&;", module: true }],
    functions,
    context,
  });

  assert.equal(catalog.status, "complete");
  assert.equal(catalog.enumerationComplete, true);
  assert.deepEqual(catalog.counts, {
    rawRecords: 1, sourceUnits: 1, classes: 2, functions: 4, assignedFunctions: 4,
  });
  const unit = catalog.units[0]!;
  assert.equal(unit.logicalPath, "demo/classes.ts");
  assert.deepEqual(unit.originalRecordEntityIds, ["10"]);
  assert.equal(unit.moduleRecordEntityId, "99");
  assert.match(unit.sourceUnitKey, /^source-unit:v1:sha256:[0-9a-f]{64}$/);
  const child = unit.classes.find((item) => item.displayName === "Child")!;
  const base = unit.classes.find((item) => item.displayName === "Base")!;
  assert.equal(child.baseClass?.targetClassUnitKey, base.classUnitKey);
  assert.equal(child.baseClass?.certainty, "exact");
  assert.equal(child.methods[0]?.originalName, "#~@1>#run");
  assert.equal(child.methods[0]?.displayName, "run");
});

test("retains complete function enumeration when structural context is absent", () => {
  const catalog = buildSourceUnitCatalog({
    artifactId,
    rawSnapshotId: `sha256:${"d".repeat(64)}`,
    recoveryContextId: null,
    classes: [{ entityId: "20", name: "L&demo/plain&;", module: true }],
    functions: [raw("plain", "5", "20", "plain")],
    context: null,
  });
  assert.equal(catalog.status, "partial");
  assert.equal(catalog.enumerationComplete, true);
  assert.equal(catalog.counts.assignedFunctions, 1);
  assert.equal(catalog.units[0]?.internalFunctions[0]?.originalName, "plain");
});

function raw(
  entityKey: string,
  entityId: string,
  classEntityId: string,
  name: string,
): RawSourceUnitFunctionInput {
  return {
    entityKey,
    entityId,
    classEntityId,
    name,
    hasBody: true,
    instructionCount: Number(entityId),
    totalCodeBytes: String(Number(entityId) * 4),
  };
}
