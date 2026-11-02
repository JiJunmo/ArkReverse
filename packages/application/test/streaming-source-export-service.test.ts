import assert from "node:assert/strict";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeRawAbcFile } from "@arkreverse/abckit";
import { createBaselineKey } from "@arkreverse/protocol";
import { buildRecoveryContextV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import { buildSourceUnitCatalog, type SourceUnitCatalogV1 } from "@arkreverse/source";
import { CodeCacheStore } from "@arkreverse/storage";
import { DecompilerCodeCacheService, planSourceUnitBatches, StreamingSourceExportService,
  SourceSearchService, SourceViewService, verifyStreamingSourceExport, type DecompilerCacheIdentity } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("dependency planner orders prerequisites and keeps cycles in one batch", () => {
  const catalog = ({ schemaVersion: 1, kind: "source-unit-catalog", enumerationComplete: true,
    units: [unit("a", "A", [{ moduleRequest: "B" }]), unit("b", "B", []),
      unit("c", "C", [{ moduleRequest: "D" }]), unit("d", "D", [{ moduleRequest: "C" }])] }) as unknown as
    SourceUnitCatalogV1;
  const batches = planSourceUnitBatches([catalog]);
  const batchOf = (key: string) => batches.findIndex((batch) => batch.includes(key));
  assert.ok(batchOf("b") < batchOf("a"));
  assert.equal(batchOf("c"), batchOf("d"));
});

test("streaming export commits final source atomically and resumes verified units", async (context) => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const root = await mkdtemp(join(tmpdir(), "arkreverse-stream-export-"));
  try {
    const raw = await analyzeRawAbcFile(fixture, { workerPath: worker });
    const artifactId = raw.artifact!.artifactId;
    const methods = raw.classes.flatMap((sourceClass) => sourceClass.methods.map((method) => ({ sourceClass, method })));
    const recovery = buildRecoveryContextV1(artifactId, [], methods.map(({ sourceClass, method }) => ({
      rawEntityKey: method.entityKey!, entityId: method.entityId, functionId: method.entityKey!,
      moduleName: sourceClass.name, name: method.name,
      role: sourceClass.module && method.name.includes("#*#") ? "top-level" as const : "method" as const,
      target: "dynamic" as const, parameterCount: method.code?.numArgs ?? 0, definitionSites: [],
      lexicalAccesses: [], environmentEvents: [],
    })), []);
    const catalog = buildSourceUnitCatalog({ artifactId,
      rawSnapshotId: canonicalHash({ kind: "stream-export-test-raw", artifactId }),
      recoveryContextId: recovery.contextId,
      classes: raw.classes.map((sourceClass) => ({ entityId: sourceClass.entityId,
        name: sourceClass.name, module: sourceClass.module })),
      functions: methods.map(({ method }) => ({ entityId: method.entityId, entityKey: method.entityKey!,
        classEntityId: method.classEntityId, name: method.name, hasBody: method.code !== null,
        instructionCount: method.code?.decode.instructions.length ?? 0,
        totalCodeBytes: method.code?.byteLength ?? "0",
        debug: { sourceFile: method.debug.sourceFile?.displayText ?? null, lineStart: method.debug.lineStart } })),
      context: recovery });
    const destination = join(root, "export");
    const cache = new CodeCacheStore(join(root, "project-cache"));
    const decompiler = new DecompilerCodeCacheService(cache);
    const service = new StreamingSourceExportService(decompiler);
    const identity = cacheIdentity(artifactId, catalog.catalogId);
    const catalogPath = join(root, "catalog.json"); const recoveryContextPath = join(root, "recovery.json");
    await Promise.all([writeFile(catalogPath, JSON.stringify(catalog)),
      writeFile(recoveryContextPath, JSON.stringify(recovery))]);
    const input = { destination, artifacts: [{ abcPath: fixture, catalog, cacheIdentity: identity,
      catalogPath, recoveryContext: recovery, recoveryContextPath, workerPath: worker }], concurrency: 2 } as const;

    const parityUnit = catalog.units[0]!;
    const direct = await new SourceViewService(cache, decompiler).getSource({ abcPath: fixture, catalog,
      sourceUnitKey: parityUnit.sourceUnitKey, cacheIdentity: identity, recoveryContext: recovery,
      workerPath: worker, writeCache: false });
    const parityDestination = join(root, "worker-parity-export");
    const parity = await service.export({ ...input, destination: parityDestination,
      writeProjectCache: false });
    assert.equal(parity.status, "complete");
    const parityManifest = JSON.parse(await readFile(join(parityDestination, "manifest.json"), "utf8"));
    const parityRecord = parityManifest.files.find((item: { sourceUnitKey: string }) =>
      item.sourceUnitKey === parityUnit.sourceUnitKey) as { sourcePath: string; sourceId: string };
    assert.equal(parityRecord.sourceId, direct.result.sourceId);
    assert.equal(await readFile(join(parityDestination, parityRecord.sourcePath), "utf8"), direct.result.text);

    const search = new SourceSearchService(cache, decompiler);
    const noCachedSource = await search.searchCached({ artifacts: input.artifacts,
      query: "ArkReverse 可读源码视图" });
    assert.equal(noCachedSource.coverage.cachedSourceUnits, 0);
    assert.equal(noCachedSource.coverage.applicationCoverageComplete, false);
    const progressive = await search.searchFullApplication({ artifacts: input.artifacts,
      query: "ArkReverse 可读源码视图", concurrency: 2 });
    assert.equal(progressive.coverage.generatedSourceUnits, catalog.units.length);
    assert.equal(progressive.coverage.enumerationComplete, true);
    assert.equal(progressive.totalMatches, catalog.units.length);
    const cachedSource = await search.searchCached({ artifacts: input.artifacts,
      query: "ArkReverse 可读源码视图" });
    assert.equal(cachedSource.coverage.cachedSourceUnits, catalog.units.length);
    assert.equal(cachedSource.coverage.applicationCoverageComplete, true);
    assert.equal(cachedSource.totalMatches, progressive.totalMatches);

    const first = await service.export(input);
    assert.equal(first.status, "complete");
    assert.equal(first.completedUnits, catalog.units.length);
    assert.equal(first.generatedUnits, catalog.units.length);
    assert.equal(first.coverage.functions, catalog.counts.functions);
    const files = await readdir(destination, { recursive: true });
    assert.ok(files.some((item) => item.endsWith(".js")));
    assert.ok(files.some((item) => item.endsWith(".json.br")));
    assert.ok(files.every((item) => !item.endsWith(".partial")));
    assert.ok(files.every((item) => !/(^|\/)(raw|cfg|sir|ast)(\/|$)/i.test(item)));

    const resumed = await service.export({ ...input, resume: true });
    assert.equal(resumed.status, "complete");
    assert.equal(resumed.resumedUnits, catalog.units.length);
    assert.equal(resumed.generatedUnits, 0);

    const manifest = JSON.parse(await readFile(join(destination, "manifest.json"), "utf8"));
    assert.equal((await verifyStreamingSourceExport(destination)).valid, true);
    const sourcePath = manifest.files[0].sourcePath as string;
    await writeFile(join(destination, sourcePath), "tampered", "utf8");
    assert.equal((await verifyStreamingSourceExport(destination)).valid, false);
    const repaired = await service.export({ ...input, resume: true });
    assert.equal(repaired.resumedUnits, catalog.units.length - 1);
    assert.equal(repaired.generatedUnits, 1);
    assert.doesNotMatch(await readFile(join(destination, sourcePath), "utf8"), /^tampered$/);
    assert.equal((await verifyStreamingSourceExport(destination)).valid, true);

    const cancelledDestination = join(root, "cancelled-export");
    const abort = new AbortController(); abort.abort(new Error("controlled export cancellation"));
    await assert.rejects(service.export({ ...input, destination: cancelledDestination, signal: abort.signal }),
      /controlled export cancellation/);
    const afterCancel = await service.export({ ...input, destination: cancelledDestination, resume: true });
    assert.equal(afterCancel.status, "complete");
    assert.equal(afterCancel.completedUnits, catalog.units.length);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function unit(sourceUnitKey: string, moduleName: string, imports: unknown[]) {
  return { sourceUnitKey, moduleName, imports, classes: [], functions: [], internalFunctions: [] };
}

function cacheIdentity(artifactId: string, packageContextHash: string): DecompilerCacheIdentity {
  return { baselineKey: createBaselineKey({ artifactId, profileBuildId: "profile@1", parserBuildId: "parser@1",
    catalogSchemaVersion: 1, indexSchemaVersion: 9, baselinePolicyVersion: 1 }),
    packageContextHash, coreBuildId: "core@1", semanticsBuildId: "semantics@1",
    recoveryRulesBuildId: "recovery@1", passConfigHash: canonicalHash({ passes: "default" }),
    printerBuildId: "printer@1", sourceMode: "readable-js" };
}
