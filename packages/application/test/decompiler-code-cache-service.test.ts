import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeRawAbcFile } from "@arkreverse/abckit";
import { createBaselineKey } from "@arkreverse/protocol";
import { buildRecoveryContextV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import { buildSourceUnitCatalog } from "@arkreverse/source";
import { CodeCacheStore } from "@arkreverse/storage";
import { createDecompilerCodeCacheKey, DecompilerCodeCacheService,
  type DecompilerCacheIdentity } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("final source cache serves memory and disk hits and invalidates every build dependency", async (context) => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const root = await mkdtemp(join(tmpdir(), "arkreverse-decompiler-cache-"));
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
      rawSnapshotId: canonicalHash({ kind: "cache-test-raw", artifactId }),
      recoveryContextId: recovery.contextId,
      classes: raw.classes.map((sourceClass) => ({ entityId: sourceClass.entityId,
        name: sourceClass.name, module: sourceClass.module })),
      functions: methods.map(({ method }) => ({ entityId: method.entityId, entityKey: method.entityKey!,
        classEntityId: method.classEntityId, name: method.name, hasBody: method.code !== null,
        instructionCount: method.code?.decode.instructions.length ?? 0,
        totalCodeBytes: method.code?.byteLength ?? "0",
        debug: { sourceFile: method.debug.sourceFile?.displayText ?? null, lineStart: method.debug.lineStart } })),
      context: recovery });
    const unit = catalog.units[0]!;
    const cache = new CodeCacheStore(root, { memoryEntries: 2, memoryBytes: 4 * 1024 * 1024 });
    const service = new DecompilerCodeCacheService(cache);
    const identity = cacheIdentity(artifactId, catalog.catalogId);
    const input = { abcPath: fixture, catalog, sourceUnitKey: unit.sourceUnitKey, workerPath: worker,
      cacheIdentity: identity };

    const generated = await service.getSource(input);
    assert.equal(generated.cacheStatus, "generated");
    assert.equal(generated.result.syntax.status, "valid");
    const memory = await service.getSource(input);
    assert.equal(memory.cacheStatus, "memory-hit");
    assert.deepEqual(memory.result, generated.result);
    const direct = await service.getSource({ ...input, outputMode: "readable-js" });
    assert.notEqual(direct.cacheKey, generated.cacheKey);
    assert.equal(direct.result.readableSource?.metrics.inputParses, 0);
    assert.equal(direct.result.generation?.engine, "semantic-bindings-v1");
    const restored = await new DecompilerCodeCacheService(new CodeCacheStore(root)).getSource({
      ...input, outputMode: "readable-js", workerPath: join(root, "absent-native-worker"),
    });
    assert.equal(restored.cacheStatus, "disk-hit");
    assert.deepEqual(restored.result, direct.result);
    assert.notEqual(createDecompilerCodeCacheKey(unit.sourceUnitKey, identity, "readable-js", "legacy"), direct.cacheKey);
    cache.clearMemory();
    const disk = await service.getSource(input);
    assert.equal(disk.cacheStatus, "disk-hit");
    assert.deepEqual(disk.result, generated.result);

    const originalKey = createDecompilerCodeCacheKey(unit.sourceUnitKey, identity);
    const renameTarget = generated.result.functions.find((item) => item.status === "emitted" &&
      item.rawFunctionEntityKey !== null)?.rawFunctionEntityKey;
    assert.ok(renameTarget);
    const renamed = await service.getSource({ ...input, nameOverlays: { [renameTarget]: "userChosenName" } });
    assert.equal(renamed.cacheStatus, "generated-overlay");
    assert.ok(renamed.overlayId);
    assert.equal(renamed.cacheKey, originalKey);
    assert.equal(renamed.result.functions.find((item) => item.rawFunctionEntityKey === renameTarget)?.displayName,
      "userChosenName");
    assert.match(renamed.result.text, /userChosenName/);
    assert.notEqual(renamed.result.sourceId, generated.result.sourceId);
    const unchangedBase = await service.getSource(input);
    assert.equal(unchangedBase.cacheStatus, "memory-hit");
    assert.equal(unchangedBase.overlayId, null);
    assert.equal(unchangedBase.result.sourceId, generated.result.sourceId);
    assert.doesNotMatch(unchangedBase.result.text, /userChosenName/);
    assert.equal((await cache.get(originalKey))?.value.sourceId, generated.result.sourceId);
    await assert.rejects(service.getSource({ ...input,
      nameOverlays: { "entity:not-in-this-source-unit": "validName" } }), /does not belong to source unit/);
    await assert.rejects(service.getSource({ ...input,
      nameOverlays: { [renameTarget]: "class" } }), /not an exact JavaScript identifier/);

    const fields: (keyof DecompilerCacheIdentity)[] = ["packageContextHash", "coreBuildId", "semanticsBuildId",
      "recoveryRulesBuildId", "passConfigHash", "printerBuildId"];
    for (const field of fields) {
      const changed = { ...identity, [field]: field.endsWith("Hash") ? canonicalHash({ field }) : `${field}@2` };
      assert.notEqual(createDecompilerCodeCacheKey(unit.sourceUnitKey, changed), originalKey, field);
    }
    const uncachedIdentity = { ...identity, printerBuildId: "printer@read-only" };
    assert.equal((await service.getSource({ ...input, cacheIdentity: uncachedIdentity, writeCache: false })).cacheStatus,
      "generated-uncached");

    const failedIdentity = { ...identity, coreBuildId: "core@failure" };
    const failedKey = createDecompilerCodeCacheKey(unit.sourceUnitKey, failedIdentity);
    await assert.rejects(service.getSource({ ...input, abcPath: join(root, "missing.abc"),
      cacheIdentity: failedIdentity }));
    assert.equal(await cache.get(failedKey), null);
    assert.equal((await service.getSource({ ...input, cacheIdentity: uncachedIdentity, writeCache: false })).cacheStatus,
      "generated-uncached");

    const files = await readdir(root, { recursive: true });
    assert.ok(files.some((item) => item.endsWith("source.js")));
    assert.ok(files.some((item) => item.endsWith("metadata.json.br")));
    assert.ok(files.every((item) => !/(raw|cfg|sir|ast)/i.test(item)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

function cacheIdentity(artifactId: string, packageContextHash: string): DecompilerCacheIdentity {
  return { baselineKey: createBaselineKey({ artifactId, profileBuildId: "profile@1", parserBuildId: "parser@1",
    catalogSchemaVersion: 1, indexSchemaVersion: 9, baselinePolicyVersion: 1 }),
    packageContextHash, coreBuildId: "core@1", semanticsBuildId: "semantics@1",
    recoveryRulesBuildId: "recovery@1", passConfigHash: canonicalHash({ passes: "default" }),
    printerBuildId: "printer@1", sourceMode: "readable-js" };
}
