import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeRawAbcFile } from "@arkreverse/abckit";
import { BASELINE_INDEX_SCHEMA_VERSION, IndexService } from "@arkreverse/index";
import { createBaselineKey, createSourceUnitKey } from "@arkreverse/protocol";
import { BASELINE_POLICY_VERSION, indexBaselineV2, type BaselineCatalogInput } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("baseline indexer resumes by function and serves symbol, string and xref queries", async (context) => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }

  const root = await mkdtemp(join(tmpdir(), "arkreverse-baseline-builder-"));
  const index = await IndexService.open(join(root, "index.sqlite"), { projectId: "baseline-builder-test" });
  try {
    const raw = await analyzeRawAbcFile(fixture, { workerPath: worker });
    const artifactId = raw.artifact!.artifactId;
    const methods = raw.classes.flatMap((sourceClass) => sourceClass.methods);
    const catalog: BaselineCatalogInput = {
      schemaVersion: 1,
      kind: "source-unit-catalog",
      catalogId: `sha256:${"c".repeat(64)}`,
      artifactId,
      enumerationComplete: true,
      counts: { functions: methods.length },
      units: [{
        sourceUnitKey: createSourceUnitKey({ artifactId, kind: "module", originalLocator: "record:299" }),
        unitKind: "module",
        logicalPath: "src/main/ets/basic-control-flow.js",
        originalRecordEntityIds: [methods[0]!.classEntityId],
        moduleName: 'target',
        moduleDeclarations: [{ slot: 0, rawFunctionEntityKey: methods[0]!.entityKey! }],
        imports: [],
        exports: [{ kind: 'local', exportedName: 'exported', localName: 'independentAlias', localCellIndex: 0, moduleRequest: null }],
        classes: [],
        functions: methods.map((method) => ({ entityKey: method.entityKey!, originalEntityId: method.entityId,
          displayName: method.name, hasBody: method.code !== null })),
        internalFunctions: [],
      }, {
        sourceUnitKey: createSourceUnitKey({ artifactId, kind: 'module', originalLocator: 'importer' }),
        moduleName: 'importer', logicalPath: 'importer.js', originalRecordEntityIds: [],
        imports: [{ moduleRequest: './target', importedName: 'exported', resolvedModuleName: 'target' }],
        exports: [], classes: [], functions: [], internalFunctions: [],
      }],
    };
    const baselineKey = createBaselineKey({ artifactId, profileBuildId: "profile-test", parserBuildId: "parser-test",
      catalogSchemaVersion: 1, indexSchemaVersion: BASELINE_INDEX_SCHEMA_VERSION, baselinePolicyVersion: BASELINE_POLICY_VERSION });
    const abort = new AbortController();
    await assert.rejects(indexBaselineV2(index, {
      abcPath: fixture, catalog, profileBuildId: "profile-test", parserBuildId: "parser-test",
      workerPath: worker, checkpointBatchSize: 1, signal: abort.signal,
    }, (progress) => { if (progress.completedFunctions === 1) abort.abort(new Error("controlled cancellation")); }),
    /controlled cancellation/);

    const failed = index.baseline(baselineKey);
    assert.equal(failed?.state, "failed");
    assert.equal(failed?.checkpointOrdinal, 1);

    const summary = await indexBaselineV2(index, {
      abcPath: fixture, catalog, profileBuildId: "profile-test", parserBuildId: "parser-test",
      workerPath: worker, resume: true,
    });
    assert.equal(summary.resumedAt, 1);
    assert.equal(summary.completedFunctions, methods.length);
    assert.equal(summary.totalFunctions, methods.length);
    assert.ok(summary.entities > methods.length);
    assert.ok(summary.strings > 0);
    assert.ok(summary.usageEdges > 0);
    assert.ok(summary.usageSites >= summary.usageEdges);
    assert.equal(index.baseline(summary.baselineKey)?.enumerationComplete, true);
    assert.equal(index.baselineSearch(summary.baselineKey, "func_main_0", "function")[0]?.displayName, "func_main_0");
    assert.ok(index.baselineSearch(summary.baselineKey, "Counter", "string").length > 0);
    const main = methods.find((method) => method.name === "func_main_0")!;
    const outgoing = index.baselineReferences(summary.baselineKey, main.entityKey!, "outgoing");
    assert.ok(outgoing.some((item) => item.relation === "function"));
    assert.ok(outgoing.some((item) => item.relation === "string"));
    const imported = index.baselineReferences(summary.baselineKey, methods[0]!.entityKey!, 'incoming', 200, { relation: 'import' });
    assert.ok(imported.some(item => item.sourceKey === catalog.units[1]!.sourceUnitKey && item.certainty === 'exact'),
      'resolved module imports must reach the actual exported entity');
    const completed = await indexBaselineV2(index, {
      abcPath: fixture, catalog, profileBuildId: "profile-test", parserBuildId: "parser-test",
      workerPath: worker, resume: true,
    });
    assert.deepEqual(completed, { ...summary, resumedAt: methods.length });
    await assert.rejects(indexBaselineV2(index, { abcPath: fixture, catalog: { ...catalog, catalogId: 'changed' },
      profileBuildId: 'profile-test', parserBuildId: 'parser-test', workerPath: worker, resume: true }), /different catalog/,
    'a completed checkpoint must not bypass catalog identity validation');
  } finally {
    index.close();
    await rm(root, { recursive: true, force: true });
  }
});
