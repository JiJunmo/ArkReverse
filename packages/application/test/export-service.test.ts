import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PROJECT_ANALYSIS_STAGES, ProjectExportService, ProjectService, verifyProjectExport } from "../src/index.js";

test("exports an atomic mixed project snapshot and verifies every declared file", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-export-"));
  const projectPath = join(root, "wallet.arkr");
  const output = join(root, "wallet-export");
  let service: ProjectService | undefined;
  try {
    service = await ProjectService.create(projectPath, { name: "Wallet" });
    const imported = await service.importBytes(Buffer.from("abc"), join(root, "modules.abc"), {
      mediaKind: "application/vnd.ark.abc",
    });
    const pipelineId = "11111111-1111-1111-1111-111111111111";
    const occurrenceId = imported.occurrence.occurrenceId;
    const abcRoot = join(projectPath, "analyses", pipelineId, "abc", occurrenceId);
    await mkdir(join(abcRoot, "source-project/source/demo"), { recursive: true });
    await mkdir(join(abcRoot, "source-project/reports"), { recursive: true });
    await mkdir(join(abcRoot, "source-project/results"), { recursive: true });
    for (const directory of ["raw/functions", "graph/functions", "cfg/functions", "sir/functions"])
      await mkdir(join(abcRoot, directory), { recursive: true });
    await writeFile(join(abcRoot, "source-project/source/demo/Main.js"), "function main() { return 1; }\n");
    await writeFile(join(abcRoot, "source-project/reports/1.json"), "{\"status\":\"partial\"}\n");
    await writeFile(join(abcRoot, "source-project/results/1.json"), "{\"origins\":[]}\n");
    await writeFile(join(abcRoot, "source-project/manifest.json"), JSON.stringify({
      schemaVersion: 2, kind: "javascript-source-project", status: "partial",
      coverage: { functions: 2, emittedFunctions: 1, unsupportedFunctions: 1, failedFunctions: 0,
        operations: 4, representedOperations: 3 }, files: [{ sourcePath: "source/demo/Main.js" }],
    }));
    for (const directory of ["raw", "graph", "cfg", "sir"]) {
      await writeFile(join(abcRoot, directory, "manifest.json"), JSON.stringify({ kind: `${directory}-manifest` }));
      await writeFile(join(abcRoot, directory, "functions/1.json"), JSON.stringify({ kind: directory }));
    }
    await writeFile(join(abcRoot, "module-bindings.json"), "{\"bindings\":[]}\n");
    await writeFile(join(abcRoot, "recovery-context.json"), "{\"functions\":[]}\n");
    const now = new Date().toISOString();
    await mkdir(join(projectPath, "analyses", pipelineId), { recursive: true });
    await writeFile(join(projectPath, "analyses", pipelineId, "pipeline.json"), JSON.stringify({
      schemaVersion: 1, kind: "project-analysis-pipeline", pipelineId,
      projectId: service.manifest.projectId, state: "completed",
      root: { occurrenceId, artifactId: imported.artifact.artifactId, byteSize: imported.artifact.byteSize,
        sourcePath: join(root, "modules.abc"), sourceName: "modules.abc", inputKind: "abc",
        mediaKind: "application/vnd.ark.abc" }, packageKind: "abc",
      abcArtifacts: [{ occurrenceId, occurrencePath: "modules.abc", artifactId: imported.artifact.artifactId,
        byteSize: imported.artifact.byteSize, abcVersion: "24.0.0.0", profileId: "test-profile" }],
      stages: PROJECT_ANALYSIS_STAGES.map((name) => ({ name, state: "completed" })), createdAt: now, updatedAt: now,
    }));
    const projectIndex = await service.openIndex();
    projectIndex.setAnnotation({ entityKey: "function-main", artifactId: imported.artifact.artifactId,
      entityKind: "function", originalEntityId: "main" }, "rename", "walletMain");
    projectIndex.setAnnotation({ entityKey: "function-main", artifactId: imported.artifact.artifactId,
      entityKind: "function", originalEntityId: "main" }, "comment", "用户确认的入口函数");
    projectIndex.close();

    const exportService = new ProjectExportService(service);
    const plan = await exportService.plan({ pipelineId, contents: "mixed" });
    assert.equal(plan.pipelineId, pipelineId);
    assert.equal(plan.pipelineState, "completed");
    assert.equal(plan.contents, "mixed");
    assert.ok(plan.estimatedFiles > 0);
    assert.ok(plan.estimatedBytes > 0);
    assert.deepEqual(plan.missing, []);
    assert.deepEqual(plan.quality, { modules: 1, sourceFiles: 1, functions: 2,
      emittedFunctions: 1, unsupportedFunctions: 1, failedFunctions: 0, operations: 4, representedOperations: 3 });

    const result = await exportService.export({ outputDirectory: output, contents: "mixed" });
    assert.equal(result.manifest.contents, "mixed");
    assert.deepEqual(result.manifest.overlay, { revision: 2, annotations: 2 });
    assert.deepEqual(result.manifest.quality, { modules: 1, sourceFiles: 1, functions: 2,
      emittedFunctions: 1, unsupportedFunctions: 1, failedFunctions: 0, operations: 4, representedOperations: 3 });
    assert.ok(result.manifest.files.some((item) => item.path.endsWith("/source/demo/Main.js")));
    assert.ok(result.manifest.files.some((item) => item.path.endsWith("/results/1.json")));
    assert.ok(result.manifest.files.some((item) => item.path.endsWith("/analysis/raw/manifest.json")));
    assert.ok(result.manifest.files.some((item) => item.path === "annotations.json"));
    assert.match(await readFile(join(output, "annotations.json"), "utf8"), /walletMain/);
    assert.ok(!result.manifest.files.some((item) => item.path.endsWith("/analysis/raw/functions/1.json")));
    assert.equal((await verifyProjectExport(output)).valid, true);
    await assert.rejects(() => new ProjectExportService(service!).export({ outputDirectory: output }),
      /destination already exists/);

    const sourcePath = result.manifest.files.find((item) => item.path.endsWith("/source/demo/Main.js"))!.path;
    await writeFile(join(output, sourcePath), "tampered\n");
    const tampered = await verifyProjectExport(output);
    assert.equal(tampered.valid, false);
    assert.ok(tampered.errors.some((item) => item.includes("size mismatch") || item.includes("hash mismatch")));

    const analysisOutput = join(root, "analysis-export");
    const analysis = await new ProjectExportService(service).export({ outputDirectory: analysisOutput,
      contents: "analysis", pipelineId });
    assert.ok(analysis.manifest.files.some((item) => item.path.endsWith("/analysis/raw/functions/1.json")));
    assert.ok(!analysis.manifest.files.some((item) => item.path.endsWith("/source/demo/Main.js")));
    assert.match(await readFile(join(analysisOutput, "report.md"), "utf8"), /不声称是可直接编译/);
    await writeFile(join(analysisOutput, "undeclared.txt"), "extra");
    const extra = await verifyProjectExport(analysisOutput);
    assert.equal(extra.valid, false);
    assert.ok(extra.errors.some((item) => item.includes("not declared by manifest")));
  } finally {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});
