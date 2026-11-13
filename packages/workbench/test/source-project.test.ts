import assert from "node:assert/strict";
import test from "node:test";
import type { FunctionSummary } from "../src/model.js";
import { buildSourceProjectTree, resolveSourcePath, type RecoveryContextInput } from "../src/source-project.js";

test("builds source files and classes from debug and definition metadata", () => {
  const functions = [summary("ctor", "10", "#~@0=#Demo"), summary("method", "11", "#~@0>#run"),
    summary("getter", "12", "#~@0>#value"), summary("setter", "13", "#~@0>#value^1"),
    summary("top", "14", "main"), summary("encoded-top", "15", "#*#loadCard")];
  const context: RecoveryContextInput = {
    functions: [
      { rawEntityKey: "ctor", entityId: "10", functionId: "ctor", moduleName: "L&sample/src/Demo&1.0.0;",
        name: "#~@0=#Demo", role: "method",
        definitionSites: [{ ownerRawEntityKey: "top", operationId: "top@pc:2:op", kind: "class-constructor" }] },
      { rawEntityKey: "method", entityId: "11", functionId: "method", moduleName: "L&sample/src/Demo&1.0.0;",
        name: "#~@0>#run", role: "method",
        definitionSites: [{ ownerRawEntityKey: "top", operationId: "top@pc:2:op", kind: "class-method" }] },
      { rawEntityKey: "getter", entityId: "12", functionId: "getter", moduleName: "L&sample/src/Demo&1.0.0;",
        name: "#~@0>#value", role: "method", parameterCount: 3, definitionSites: [{
          ownerRawEntityKey: "top", operationId: "getter-definition", kind: "class-method",
          member: { constructorKey: "ctor", name: "value", kind: "getter", static: false, definitionOperationId: "getter-definition" } }] },
      { rawEntityKey: "setter", entityId: "13", functionId: "setter", moduleName: "L&sample/src/Demo&1.0.0;",
        name: "#~@0>#value^1", role: "method", parameterCount: 4, definitionSites: [{
          ownerRawEntityKey: "top", operationId: "setter-definition", kind: "class-method",
          member: { constructorKey: "ctor", name: "value", kind: "setter", static: false, definitionOperationId: "setter-definition" } }] },
      { rawEntityKey: "top", entityId: "14", functionId: "top", moduleName: "L&sample/src/Demo&1.0.0;",
        name: "main", role: "top-level", definitionSites: [] },
      { rawEntityKey: "encoded-top", entityId: "15", functionId: "encoded-top",
        moduleName: "L&sample/src/Demo&1.0.0;", name: "#*#loadCard", role: "top-level", definitionSites: [] },
    ],
    classBuffers: [{ rawEntityKey: "buffer", status: "decoded", methods: [
      { name: "run", kind: "method", rawFunctionEntityKey: "method", length: 0, static: true },
    ] }],
    modules: [{ moduleName: "L&sample/src/Demo&1.0.0;",
      imports: [{ localName: "Log", importedName: "Log", moduleRequest: "./Log", resolvedModuleName: null }],
      exports: [{ exportedName: "Demo", localName: "Demo", moduleRequest: null, resolvedModuleName: null }] }],
  };
  const debug = functions.map((fn, index) => ({ functionKey: fn.id,
    sourceFile: "entry|@sample/app|1.0.0|src/main/ets/Demo.ts", lineStart: index + 3 }));
  const tree = buildSourceProjectTree({ functions, debug, context });
  assert.equal(tree.files.length, 1); assert.equal(tree.classCount, 1); assert.equal(tree.unassignedFunctions, 0);
  const file = tree.files[0]!;
  assert.equal(file.path, "@sample/app/src/main/ets/Demo.ts");
  assert.equal(file.imports[0]?.localName, "Log"); assert.equal(file.exports[0]?.exportedName, "Demo");
  assert.equal(file.classes[0]?.name, "Demo"); assert.equal(file.classes[0]?.constructor.symbolName, "constructor");
  assert.deepEqual(file.classes[0]?.methods.map((fn) => [fn.symbolName, fn.memberKind]),
    [["run", "static-method"], ["value", "getter"], ["value", "setter"]]);
  assert.deepEqual(file.functions.map((fn) => fn.symbolName), ["main", "loadCard"]);
  const withoutEvidence = buildSourceProjectTree({ functions, debug, context: { ...context,
    functions: context.functions.map(fn => ({ ...fn, definitionSites: fn.definitionSites.map(({ member: _member, ...site }) => site) })) } });
  assert.deepEqual(withoutEvidence.files[0]!.classes[0]!.methods.map(fn => fn.memberKind),
    ['static-method', 'method', 'method'], 'names and arity alone must not turn overridden methods into accessors');
});

test("uses module paths and a visible unassigned fallback when debug paths are absent", () => {
  assert.deepEqual(resolveSourcePath(null, "L&phone/src/main/ets/pages/Home&2.0.0;", "4"),
    { path: "phone/src/main/ets/pages/Home.ts", evidence: "module" });
  assert.deepEqual(resolveSourcePath(null, null, "4"),
    { path: "_unassigned/function-4.js", evidence: "synthetic" });
});

function summary(id: string, entityId: string, displayName: string): FunctionSummary {
  return { id, entityId, displayName, emittedName: `__ark_impl_${entityId}`, status: "emitted", reasons: [],
    blocks: 1, operations: 2, instructions: 3, opaqueOperations: 0 };
}
