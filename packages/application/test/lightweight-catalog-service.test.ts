import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AbcRandomAccessSession, analyzeRawAbcFile } from "@arkreverse/abckit";
import { LightweightCatalogService } from "../src/index.js";
import { recoverCatalogContext, sourceUnitRecoverySeed, type CatalogRecoveryDiagnostic } from "../src/decompiler-session-service.js";
import type { SourceUnitFunction } from "@arkreverse/source";
import { buildRecoveryContextV1, validateRecoveryContextV1 } from "@arkreverse/recover";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("lightweight catalog enumerates every function without materialized analysis layers", async context => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const expected = await analyzeRawAbcFile(fixture, { workerPath: worker });
  const progress: number[] = [];
  const result = await new LightweightCatalogService().build(fixture,
    { workerPath: worker, recordPageSize: 1 }, value => progress.push(value.completedRecords));
  const functions = expected.classes.flatMap(record => record.methods);
  assert.equal(result.records, expected.classes.length);
  assert.equal(result.functions, functions.length);
  assert.equal(result.catalog.counts.functions, functions.length);
  assert.equal(result.catalog.counts.assignedFunctions, functions.length);
  assert.equal(result.catalog.enumerationComplete, true);
  assert.equal(result.catalog.status, "complete");
  assert.equal(result.recoveryContext.functions.length, functions.length);
  assert.deepEqual(progress.at(-1), expected.classes.length);
  assert.ok(result.catalog.units.every(unit => unit.logicalPath.length > 0));
  assert.equal(JSON.stringify(result.catalog).includes('"instructions"'), false);
  assert.equal(JSON.stringify(result.catalog).includes('"operations"'), false);
});

test("compact recovery reads actual module cells and class tables; deferred closures are explicit", async context => {
  const classFixture = resolve(workspace, "artifacts/fixtures/corpus/06-class-prototype.abc");
  const moduleFixture = resolve(workspace, "artifacts/fixtures/corpus/11-module-live-binding/entry.abc");
  const closureFixture = resolve(workspace, "artifacts/fixtures/corpus/07-closure-shared-mutable.abc");
  try { await Promise.all([classFixture, moduleFixture, closureFixture, worker].map(path => access(path))); }
  catch { context.skip("Pinned context fixtures/native unavailable"); return; }
  const service = new LightweightCatalogService();
  const localModuleCounts: number[] = [];
  const classes = await service.build(classFixture, { workerPath: worker }, progress => {
    if (progress.recovery !== undefined) localModuleCounts.push(progress.recovery.localModules);
  });
  assert.ok(localModuleCounts.length > 0); assert.ok(localModuleCounts.every(count => count <= 1));
  const derived = classes.catalog.units.flatMap(unit => unit.classes).find(value => value.displayName === "DerivedCounter")!;
  assert.equal(derived.baseClass?.displayName, "BaseCounter"); assert.equal(derived.baseClass?.certainty, "exact");
  assert.equal(classes.recoveryEvidence.decodedClassBuffers, 2);
  assert.ok(classes.recoveryEvidence.environmentEvents > 0);
  const module = await service.build(moduleFixture, { workerPath: worker });
  const bindings = module.recoveryContext.modules.find(value => value.moduleName === "Lentry;")!;
  assert.deepEqual(bindings.imports.map(value => value.importedName), ["bump", "value"]);
  assert.equal(bindings.imports[0]!.resolvedModuleName, null); // counter is in a separate ABC, no false exact target.
  assert.equal(bindings.exports[0]!.exportedName, "moduleLiveBinding");
  assert.equal(bindings.exports[0]!.localCellIndex, 0);
  assert.equal(module.recoveryEvidence.unavailableModuleTables.length, 0);
  const closure = await service.build(closureFixture, { workerPath: worker });
  assert.ok(closure.recoveryEvidence.deferredFunctionBodies > 0);
  assert.equal(closure.recoveryEvidence.scope, "module-initializers");
  assert.ok(closure.catalog.units.flatMap(unit => unit.internalFunctions).some(fn => fn.displayName === "add"));
  const unit = classes.catalog.units.find(unit => unit.classes.length > 0)!;
  const manyModules = buildRecoveryContextV1(classes.catalog.artifactId, [], classes.recoveryContext.functions,
    [...classes.recoveryContext.modules, ...Array.from({ length: 2000 }, (_, index) => ({ moduleName: `Lextra${index};`,
      moduleRecordEntityId: String(100000 + index), imports: [], exports: [] })),
      ...["L_a;", "La;", "LA;"].map((moduleName, index) => ({ moduleName,
        moduleRecordEntityId: String(200000 + index), imports: [], exports: [] }))]);
  const selected = sourceUnitRecoverySeed(manyModules, unit);
  assert.equal(selected.modules.length, 1); assert.equal(selected.modules[0]!.moduleName, unit.moduleName);
  assert.equal(selected.functions.length, unit.functionCount);
  assert.ok(selected.functions.every(fn => fn.moduleName === unit.moduleName));
  const large = (fn: SourceUnitFunction) => ({ ...fn, instructionCount: 20_001 });
  const oversized = { ...classes.catalog, units: classes.catalog.units.map(unit => ({ ...unit,
    classes: unit.classes.map(value => ({ ...value, constructor: large(value.constructor), methods: value.methods.map(large) })),
    functions: unit.functions.map(large), internalFunctions: unit.internalFunctions.map(large) })) };
  const session = await AbcRandomAccessSession.open(classFixture, { workerPath: worker });
  try {
    const diagnostics: CatalogRecoveryDiagnostic[] = [];
    const recovered = await recoverCatalogContext(session, oversized, manyModules, undefined, undefined,
      diagnostic => diagnostics.push(diagnostic));
    assert.deepEqual(validateRecoveryContextV1(recovered), []);
    assert.ok(diagnostics.some(value => value.code === "INITIALIZER_RECOVERY_DEFERRED"));
    assert.equal(recovered.functions.length, classes.functions);
    session.readFunction = async () => { throw new Error("controlled initializer failure"); };
    const errors: CatalogRecoveryDiagnostic[] = [];
    const fallback = await recoverCatalogContext(session, classes.catalog, classes.recoveryContext, undefined, undefined,
      diagnostic => errors.push(diagnostic));
    assert.ok(errors.some(value => value.message === "controlled initializer failure"));
    assert.equal(fallback.functions.length, classes.functions);
  } finally { await session.close(); }
});
