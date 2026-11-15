import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LegacyProjectMigrationService, PROJECT_ANALYSIS_STAGES, ProjectService } from "../src/index.js";

const pipelineId = "12345678-1234-1234-1234-123456789abc";
const occurrenceId = "abcdefab-1234-1234-1234-abcdefabcdef";

test("legacy migration requires an exact preview and preserves final source, index and recovery input", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-legacy-migration-"));
  const project = await ProjectService.create(join(temporary, "fixture.arkr"), { name: "fixture" });
  try {
    const input = await project.importBytes(Buffer.from("stored input"), "/samples/fixture.hap",
      { mediaKind: "application/vnd.harmony.hap" });
    const index = await project.openIndex(); index.close();
    const abcRoot = join(project.root, "analyses", pipelineId, "abc", occurrenceId);
    await mkdir(abcRoot, { recursive: true });
    await Promise.all([
      put(join(abcRoot, "raw/manifest.json"), "raw"), put(join(abcRoot, "graph/manifest.json"), "graph"),
      put(join(abcRoot, "cfg/manifest.json"), "cfg"), put(join(abcRoot, "sir/manifest.json"), "sir"),
      put(join(abcRoot, "source-units.json"), "source units"),
      put(join(abcRoot, "source-project/manifest.json"), "source manifest"),
      put(join(abcRoot, "source-project/source/Main.js"), "export function main() {}\n"),
      put(join(abcRoot, ".attempts/partial.json"), "temporary"),
    ]);
    const now = new Date().toISOString();
    await put(join(project.root, "analyses", pipelineId, "pipeline.json"), JSON.stringify({ schemaVersion: 1,
      kind: "project-analysis-pipeline", pipelineId, projectId: project.manifest.projectId, state: "completed",
      root: { occurrenceId: input.occurrence.occurrenceId, artifactId: input.artifact.artifactId,
        byteSize: input.artifact.byteSize, sourcePath: "/samples/fixture.hap", sourceName: "fixture.hap",
        inputKind: "hap", mediaKind: "application/vnd.harmony.hap" },
      abcArtifacts: [{ occurrenceId, occurrencePath: "entry/modules.abc",
        artifactId: input.artifact.artifactId, byteSize: input.artifact.byteSize }],
      stages: PROJECT_ANALYSIS_STAGES.map(name => ({ name, state: "completed", completedAt: now })),
      createdAt: now, updatedAt: now }));

    const migration = new LegacyProjectMigrationService(project); const preview = await migration.plan();
    assert.equal(preview.allowed, true); assert.ok(preview.reclaimableBytes > 0);
    assert.deepEqual(preview.pipelines[0]!.actions.map(item => item.category).sort(),
      ["attempts", "cfg", "graph", "sir"]);
    await assert.rejects(migration.execute({ planId: "sha256:stale" }), /MIGRATION_PLAN_STALE/);
    await access(join(abcRoot, "sir/manifest.json"));

    const executed = await migration.execute({ planId: preview.planId });
    assert.equal(executed.verified, true); assert.equal(executed.preservedDigestAfter, preview.preservedDigest);
    await Promise.all([access(join(abcRoot, "raw/manifest.json")), access(join(abcRoot, "source-units.json")),
      access(join(abcRoot, "source-project/source/Main.js")), access(join(project.root, "index.sqlite")),
      access(project.artifacts.objectPath(input.artifact.artifactId)), access(executed.reportPath),
      access(executed.metadataBackupPath)]);
    await Promise.all([assert.rejects(access(join(abcRoot, "graph"))), assert.rejects(access(join(abcRoot, "cfg"))),
      assert.rejects(access(join(abcRoot, "sir"))), assert.rejects(access(join(abcRoot, ".attempts")))]);
    const report = JSON.parse(await readFile(executed.reportPath, "utf8")) as { status: string; recovery: string };
    assert.equal(report.status, "completed"); assert.equal(report.recovery, "rebuild-from-stored-input");
    const backup = JSON.parse(await readFile(executed.metadataBackupPath, "utf8")) as {
      kind: string; pipelines: { pipelineId: string }[]; preservation: { digest: string } };
    assert.equal(backup.kind, "legacy-migration-metadata-backup");
    assert.equal(backup.pipelines[0]?.pipelineId, pipelineId);
    assert.equal(backup.preservation.digest, preview.preservedDigest);
  } finally { await project.close(); await rm(temporary, { recursive: true, force: true }); }
});

async function put(path: string, value: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, value);
}
