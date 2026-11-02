import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { encodeSourceMappingPack, IndexService, SOURCE_MAPPING_PACK_CODEC,
  type EntityIndexRecord } from "../src/index.js";
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7 } from "../src/schema.js";

test("read-only index sessions coexist with a writer and reject writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-index-readonly-"));
  const path = join(root, "index.sqlite");
  try {
    const writer = await IndexService.open(path, { projectId: "shared-project" });
    writer.upsertArtifact({ artifactId: "sha256:artifact", objectHash: "sha256:artifact", byteSize: 1,
      mediaKind: "application/vnd.ark.abc" });
    const reader = await IndexService.open(path, { projectId: "shared-project", readOnly: true });
    assert.equal(reader.counts().artifacts, 1);
    assert.throws(() => reader.setProjectMeta("forbidden", "write"));
    reader.close();
    writer.setProjectMeta("writer", "active");
    writer.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite index keeps search and bidirectional references behind completed revisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-index-"));
  const path = join(root, "index.sqlite");
  try {
    const index = await IndexService.open(path, { projectId: "project-test" });
    index.upsertArtifact({ artifactId: "sha256:artifact", objectHash: "sha256:artifact", byteSize: 10,
      mediaKind: "application/vnd.ark.abc" });
    index.resetRawSnapshot({ snapshotId: "snapshot-1", artifactId: "sha256:artifact", parserBuildId: "parser",
      profileId: "profile", schemaVersion: 1, manifestObject: "manifest", status: "indexing" });
    const entities: EntityIndexRecord[] = [
      entity("function-a", "function", "A", "start", "/src/a.ts"),
      entity("function-b", "function", "B", "target", "/src/b.ts"),
    ];
    index.upsertEntities(entities);
    index.upsertStrings([{ snapshotId: "snapshot-1", stringKey: "string-log", artifactId: "sha256:artifact",
      originalEntityId: "3", displayText: "console.log", decodeStatus: "exact" }]);
    index.upsertReferences([
      { referenceId: "ref-call", revisionKey: "snapshot-1", sourceKey: "function-a", siteId: "pc:1",
        targetKey: "function-b", targetText: null, relation: "call", certainty: "exact", pc: "1", evidence: {} },
      { referenceId: "ref-string", revisionKey: "snapshot-1", sourceKey: "function-a", siteId: "pc:2",
        targetKey: "string-log", targetText: null, relation: "read", certainty: "exact", pc: "2", evidence: {} },
      { referenceId: "ref-api", revisionKey: "snapshot-1", sourceKey: "function-a", siteId: "pc:3",
        targetKey: null, targetText: "system.request", relation: "system-api", certainty: "candidate", pc: "3", evidence: {} },
    ]);
    assert.deepEqual(index.search("start"), []);
    index.completeRawSnapshot("snapshot-1");

    assert.equal(index.search("sta", { mode: "prefix" })[0]?.entityKey, "function-a");
    assert.equal(index.search("console", { mode: "fulltext" })[0]?.entityKey, "string-log");
    assert.equal(index.callers("function-b")[0]?.sourceKey, "function-a");
    assert.equal(index.callees("function-a").length, 3);
    assert.equal(index.entity("function-a")?.displayName, "start");
    assert.equal(index.references("function-a", { direction: "outgoing", certainty: "candidate" })[0]?.referenceId,
      "ref-api");
    assert.equal(index.references("function-a", { direction: "outgoing", certainty: "candidate" })[0]?.evidence !== undefined,
      true);
    assert.equal(index.referenceCount("function-a", { direction: "outgoing" }), 3);
    assert.equal(index.referencesToText("console.log")[0]?.targetName, "console.log");
    assert.equal(index.referencesToText("system.request")[0]?.certainty, "candidate");
    assert.deepEqual(index.counts(), { artifacts: 1, snapshots: 1, entities: 3, strings: 1, references: 3, diagnostics: 0 });
    index.upsertReferences([{ referenceId: "ref-extends", revisionKey: "snapshot-1", sourceKey: "function-a",
      siteId: "pc:class", targetKey: "function-b", targetText: null, relation: "extends", certainty: "exact",
      pc: "4", evidence: { source: "recovery-context" } }]);
    assert.equal(index.references("function-b", { direction: "incoming" })
      .find((item) => item.referenceId === "ref-extends")?.relation, "extends");
    index.addDiagnostic({ diagnosticId: "diagnostic-raw", revisionKey: "snapshot-1",
      artifactId: "sha256:artifact", functionKey: "function-a", stage: "decode", severity: "warning",
      code: "UNDECODED_CODE_TAIL", detail: { message: "one byte remains", pc: "9" } });
    assert.equal(index.diagnostics({ functionKey: "function-a" })[0]?.functionName, "start");
    assert.equal(index.diagnostics({ text: "one byte" })[0]?.code, "UNDECODED_CODE_TAIL");
    assert.equal(index.diagnosticCount({ severity: "warning" }), 1);

    index.resetAnalysisRun({ runKey: "run-1", artifactId: "sha256:artifact", backendBuildId: "backend",
      configObject: "config", status: "indexing" });
    index.upsertFunctionResults([{ runKey: "run-1", functionKey: "function-a", resultObject: "result-a",
      execution: "completed", decode: "complete", semantics: "complete", structure: "structured", sourceKind: "js" }]);
    index.upsertOriginSets([{ runKey: "run-1", originSetId: "origin-1", functionKey: "function-a",
      precision: "instruction_exact", instructionEntityKeys: ["instruction-1"],
      pcRanges: [{ startPc: "16", endPcExclusive: "20" }] }]);
    index.upsertPrintedSources([{ printedKey: "source-1", runKey: "run-1", sourcePath: "source/a.js",
      byteSize: 100, sha256: "source-1" }]);
    index.upsertGeneratedRanges([{ printedKey: "source-1", runKey: "run-1", generatedStart: 10,
      generatedEnd: 30, functionKey: "function-a", astNodeId: "operation-1", originSetId: "origin-1",
      view: "javascript" }]);
    index.addDiagnostic({ diagnosticId: "diagnostic-print", runKey: "run-1", artifactId: "sha256:artifact",
      functionKey: "function-a", stage: "print", severity: "warning", code: "PRINT_UNREPRESENTABLE",
      detail: { message: "unsupported form", recoveryAction: "open bytecode" } });
    assert.deepEqual(index.generatedAt("run-1", "source-1", 12), []);
    index.completeAnalysisRun("run-1");
    assert.equal(index.functionAnalyses("function-a")[0]?.runKey, "run-1");
    assert.equal(index.functionSources("run-1", "function-a")[0]?.sourcePath, "source/a.js");
    assert.equal(index.generatedAt("run-1", "source-1", 12)[0]?.instructionEntityKeys[0], "instruction-1");
    assert.equal(index.generatedForPc("run-1", "function-a", "0x12")[0]?.sourcePath, "source/a.js");
    assert.deepEqual(index.generatedForPc("run-1", "function-a", "20"), []);
    assert.deepEqual(index.analysisRuns().map((item) => [item.runKey, item.functions, item.sources, item.diagnostics]),
      [["run-1", 1, 1, 1]]);
    assert.equal(index.diagnosticCount({ functionKey: "function-a" }), 2);
    assert.equal(index.diagnostics({ runKey: "run-1", currentOnly: false })[0]?.detail.recoveryAction,
      "open bytecode");

    const identity = { entityKey: "function-a", artifactId: "sha256:artifact" as const,
      entityKind: "function" as const, originalEntityId: "A" };
    const renamed = index.setAnnotation(identity, "rename", "launchWallet");
    assert.equal(renamed.revision, 1);
    assert.equal(index.entity("function-a")?.displayName, "launchWallet");
    assert.equal(index.entity("function-a")?.originalDisplayName, "start");
    assert.equal(index.entity("function-a")?.overlayName, "launchWallet");
    assert.equal(index.references("function-a", { direction: "outgoing" })[0]?.sourceName, "launchWallet");
    assert.equal(index.overlayEntitiesByName("launchWallet")[0]?.entityKey, "function-a");
    assert.equal(index.search("launchWallet", { mode: "fulltext" })[0]?.entityKey, "function-a");
    assert.equal(index.renameConflict("function-a", "target"), null);
    index.setAnnotation(identity, "comment", "入口函数，名称由用户确认");
    index.setAnnotation(identity, "rename", "openWallet");
    assert.equal(index.undoAnnotation("function-a", "rename")?.value, "launchWallet");
    assert.equal(index.entity("function-a")?.displayName, "launchWallet");
    index.setAnnotation(identity, "comment", null);
    assert.equal(index.annotationState("function-a", "comment").length, 0);
    assert.equal(index.undoAnnotation("function-a", "comment")?.value, "入口函数，名称由用户确认");
    assert.equal(index.search("入口函数", { mode: "substring" })[0]?.kind, "annotation-comment");
    assert.equal(index.annotationSnapshot().annotations.length, 2);
    assert.ok(index.annotationHistory("function-a").length >= 6);

    index.resetRawSnapshot({ snapshotId: "snapshot-1", artifactId: "sha256:artifact", parserBuildId: "parser-2",
      profileId: "profile", schemaVersion: 1, manifestObject: "manifest-2", status: "indexing" });
    assert.equal(index.counts().references, 0);
    assert.equal(index.diagnosticCount({ code: "UNDECODED_CODE_TAIL", currentOnly: false }), 0);
    assert.deepEqual(index.search("start"), []);
    assert.equal(index.annotationState("function-a", "rename")[0]?.value, "launchWallet");
    index.resetAnalysisRun({ runKey: "run-1", artifactId: "sha256:artifact", backendBuildId: "backend",
      configObject: "config", status: "indexing" });
    assert.equal(index.diagnosticCount({ runKey: "run-1", currentOnly: false }), 0);
    index.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("packed production mappings keep bidirectional queries without expanded SQLite rows", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-packed-index-"));
  const databasePath = join(root, "index.sqlite");
  const functionKey = `sha256:${"11".repeat(32)}`;
  const sourceKey = `sha256:${"22".repeat(32)}`;
  const originKey = `sha256:${"33".repeat(32)}`;
  try {
    const index = await IndexService.open(databasePath, { projectId: "packed-project" });
    index.upsertArtifact({ artifactId: "sha256:artifact", objectHash: "sha256:artifact", byteSize: 10,
      mediaKind: "application/vnd.ark.abc" });
    index.resetAnalysisRun({ runKey: "packed-run", artifactId: "sha256:artifact", backendBuildId: "backend",
      configObject: "config", status: "indexing" });
    index.upsertFunctionResults([{ runKey: "packed-run", functionKey, resultObject: "result-a",
      execution: "completed", decode: "complete", semantics: "complete", structure: "structured", sourceKind: "js" }]);
    index.upsertPrintedSources([{ printedKey: sourceKey, runKey: "packed-run", sourcePath: "source/a.js",
      byteSize: 100, sha256: sourceKey }]);
    const encoded = encodeSourceMappingPack({ origins: [{ originSetId: originKey, functionKey,
      precision: "instruction_exact", instructionEntityKeys: [`${functionKey}@pc:16`],
      pcRanges: [{ startPc: "16", endPcExclusive: "20" }] }], ranges: [{ functionKey,
      generatedStart: 10, generatedEnd: 30, astNodeId: `${functionKey}@pc:16:op`, originSetIds: [originKey] }] });
    const packPath = join("mapping-packs", "pack.arkrmap.br");
    await mkdir(join(root, "mapping-packs")); await writeFile(join(root, packPath), encoded.bytes);
    index.upsertSourceMappingPack({ runKey: "packed-run", printedKey: sourceKey, packPath,
      packSha256: encoded.sha256, codec: SOURCE_MAPPING_PACK_CODEC,
      compressedByteSize: encoded.bytes.length, uncompressedByteSize: encoded.uncompressedByteSize,
      originSetCount: encoded.originSetCount, generatedRangeCount: encoded.generatedRangeCount,
      rangeOriginRelationCount: encoded.rangeOriginRelationCount, functionKeys: [...encoded.functionKeys, "function-missing"] });
    assert.deepEqual(index.generatedAt("packed-run", sourceKey, 12), []);
    index.completeAnalysisRun("packed-run");
    assert.equal(index.generatedAt("packed-run", sourceKey, 12)[0]?.instructionEntityKeys[0], `${functionKey}@pc:16`);
    assert.equal(index.generatedForPc("packed-run", functionKey, "0x12")[0]?.astNodeId, `${functionKey}@pc:16:op`);
    assert.deepEqual(index.generatedForPc("packed-run", functionKey, "20"), []);
    assert.equal(index.functionSources("packed-run", "function-missing")[0]?.sourcePath, "source/a.js");
    assert.deepEqual(index.analysisCounts("packed-run"), { functions: 1, sources: 1, originSets: 1,
      generatedRanges: 1, compactRanges: 1, mappingPacks: 1, compressedBytes: encoded.bytes.length,
      uncompressedBytes: encoded.uncompressedByteSize, mappingStorage: "packed" });
    index.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("schema 7 annotation rows migrate into the persistent overlay without losing identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-index-migration-"));
  const path = join(root, "index.sqlite"); const backups = join(root, "backups");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`${SCHEMA_V1}\n${SCHEMA_V2}\n${SCHEMA_V3}\n${SCHEMA_V4}\n${SCHEMA_V5}\n${SCHEMA_V6}\n${SCHEMA_V7}`);
    legacy.prepare("INSERT INTO objects(object_hash,kind,byte_size,created_at) VALUES(?,?,?,?)")
      .run("sha256:artifact", "abc", 1, "2026-10-26T00:00:00.000Z");
    legacy.prepare("INSERT INTO artifacts(artifact_id,byte_size,object_hash,media_kind) VALUES(?,?,?,?)")
      .run("sha256:artifact", 1, "sha256:artifact", "application/vnd.ark.abc");
    legacy.prepare("INSERT INTO entities(entity_key,artifact_id,raw_kind,original_entity_id) VALUES(?,?,?,?)")
      .run("function-legacy", "sha256:artifact", "function", "42");
    legacy.prepare(`INSERT INTO annotations(annotation_id,entity_key,kind,value,revision,updated_at)
      VALUES(?,?,?,?,?,?)`).run("legacy-annotation", "function-legacy", "rename", "confirmedName", 7,
        "2026-10-26T00:00:00.000Z");
    legacy.exec("PRAGMA user_version=7"); legacy.close();

    const index = await IndexService.open(path, { projectId: "migration-project", migrationBackupDirectory: backups });
    assert.equal(index.annotationRevision(), 7);
    assert.deepEqual(index.annotationState("function-legacy", "rename").map((item) => ({
      value: item.value, artifactId: item.artifactId, entityKind: item.entityKind,
      originalEntityId: item.originalEntityId })), [{ value: "confirmedName", artifactId: "sha256:artifact",
      entityKind: "function", originalEntityId: "42" }]);
    assert.equal(index.annotationHistory("function-legacy")[0]?.operation, "set");
    index.close();
    assert.equal((await readdir(backups)).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function entity(entityKey: string, kind: EntityIndexRecord["kind"], originalEntityId: string,
                displayName: string, sourcePath: string): EntityIndexRecord {
  return { snapshotId: "snapshot-1", entityKey, artifactId: "sha256:artifact", kind, originalEntityId,
    parentKey: null, displayName, sourcePath, codeSize: 1, hasBody: true, status: "decoded" };
}
