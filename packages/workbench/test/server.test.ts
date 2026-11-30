import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PROJECT_ANALYSIS_STAGES, ProjectService } from "@arkreverse/application";
import { parseWorkbenchArgs } from "../src/main.js";
import { startWorkbenchServer } from "../src/server.js";

test("derives the formal analysis directory when a project is opened", () => {
  assert.deepEqual(parseWorkbenchArgs(["--project", "Wallet.arkr", "--no-open"], "/workspace"), {
    projectRoot: "/workspace/Wallet.arkr",
    analysesRoot: "/workspace/Wallet.arkr/analyses",
    host: "127.0.0.1",
    port: 4310,
    open: false,
  });
  assert.equal(parseWorkbenchArgs(["--project", "Wallet.arkr", "--analyses-root", "legacy"], "/workspace")
    .analysesRoot, "/workspace/legacy");
});

test("serves the local workbench, project queries, and source navigation", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-server-"));
  try {
    const projectRoot = join(root, "demo.arkr"); const web = join(root, "web");
    const pipelineId = "11111111-1111-1111-1111-111111111111";
    const occurrenceId = "22222222-2222-2222-2222-222222222222";
    const artifactId = "sha256:artifact"; const functionKey = "sha256:function-a";
    const service = await ProjectService.create(projectRoot, { name: "Demo" });
    const projectId = service.manifest.projectId; const index = await service.openIndex();
    index.upsertArtifact({ artifactId, objectHash: artifactId, byteSize: 10,
      mediaKind: "application/vnd.ark.abc" });
    index.resetRawSnapshot({ snapshotId: "snapshot-1", artifactId, parserBuildId: "parser",
      profileId: "profile", schemaVersion: 1, manifestObject: "manifest", status: "indexing" });
    index.upsertEntities([
      { snapshotId: "snapshot-1", entityKey: functionKey, artifactId, kind: "function",
        originalEntityId: "1", parentKey: null, displayName: "onCreate", sourcePath: "phone/Main.js",
        codeSize: 2, hasBody: true, status: "decoded" },
      { snapshotId: "snapshot-1", entityKey: "sha256:function-b", artifactId, kind: "function",
        originalEntityId: "2", parentKey: null, displayName: "helper", sourcePath: "phone/Main.js",
        codeSize: 1, hasBody: true, status: "decoded" },
    ]);
    index.upsertReferences([{ referenceId: "ref-1", revisionKey: "snapshot-1", sourceKey: functionKey,
      siteId: "pc:1", targetKey: "sha256:function-b", targetText: null, relation: "call",
      certainty: "exact", pc: "1", evidence: { opcode: "call" } }]);
    index.completeRawSnapshot("snapshot-1");
    index.resetAnalysisRun({ runKey: "run-1", artifactId, backendBuildId: "backend",
      configObject: "config", status: "indexing" });
    index.upsertFunctionResults([{ runKey: "run-1", functionKey, resultObject: "result-a",
      execution: "completed", decode: "complete", semantics: "complete", structure: "structured",
      sourceKind: "js" }]);
    index.upsertPrintedSources([{ printedKey: "source-a", runKey: "run-1", sourcePath: "source/phone/Main.js",
      byteSize: 42, sha256: "sha256:source-a" }]);
    index.addDiagnostic({ diagnosticId: "diagnostic-1", runKey: "run-1", artifactId, functionKey,
      stage: "structure", severity: "warning", code: "UNRESOLVED_PHI",
      detail: { message: "merge remains", originalPc: "1", recoveryAction: "kept temporary" } });
    index.completeAnalysisRun("run-1");
    index.close(); await service.close();

    const pipeline = join(projectRoot, "analyses", pipelineId); const abcRoot = join(pipeline, "abc", occurrenceId);
    const sourceProject = join(abcRoot, "source-project");
    await mkdir(join(sourceProject, "source/phone"), { recursive: true });
    await mkdir(join(sourceProject, "reports")); await mkdir(join(sourceProject, "results"));
    await mkdir(join(abcRoot, "raw/functions/000"), { recursive: true }); await mkdir(web);
    await writeFile(join(web, "index.html"), "<!doctype html><title>test</title>");
    const now = new Date().toISOString();
    await writeFile(join(pipeline, "pipeline.json"), JSON.stringify({ schemaVersion: 1,
      kind: "project-analysis-pipeline", pipelineId, projectId, state: "failed",
      root: { occurrenceId: "33333333-3333-3333-3333-333333333333", artifactId, byteSize: 10,
        sourcePath: "/samples/Demo.hap", sourceName: "Demo.hap", inputKind: "hap",
        mediaKind: "application/vnd.harmony.hap" },
      abcArtifacts: [{ occurrenceId, occurrencePath: "phone/ets/modules.abc", artifactId, byteSize: 10 }],
      stages: PROJECT_ANALYSIS_STAGES.map((name) => name === "index" ? ({ name, state: "failed",
        error: { code: "PIPELINE_STAGE_FAILED", message: "index fixture failure" }, completedAt: now }) :
        ({ name, state: "completed" })),
      createdAt: now, updatedAt: now }));
    const coverage = { functions: 1, emittedFunctions: 1, unsupportedFunctions: 0,
      operations: 1, representedOperations: 1 };
    await writeFile(join(sourceProject, "manifest.json"), JSON.stringify({ schemaVersion: 2,
      kind: "javascript-source-project", status: "complete", analysis: { runKey: "run-1" }, coverage,
      files: [{ classEntityId: "1", moduleName: "L&phone/Main&;", sourcePath: "source/phone/Main.js",
        reportPath: "reports/1.json", resultPath: "results/1.json", sourceId: "sha256:source-a",
        functionKeys: [functionKey], status: "complete", syntaxStatus: "valid", coverage }] }));
    await writeFile(join(sourceProject, "source/phone/Main.js"), "function onCreate() { return helper(); }\n");
    await writeFile(join(sourceProject, "reports/1.json"), JSON.stringify({ status: "complete", coverage,
      functions: [{ functionId: functionKey, rawFunctionEntityKey: functionKey, displayName: "onCreate",
        emittedName: "onCreate", status: "emitted", reasons: [] }], navigation: { functions: [{
          rawEntityKey: functionKey, entityId: "1", functionId: functionKey, moduleName: "L&phone/Main&;",
          name: "onCreate", role: "top-level", definitionSites: [] }], classBuffers: [], modules: [] } }));
    await writeFile(join(sourceProject, "results/1.json"), JSON.stringify({ results: [{ functionKey,
      diagnostics: [{ code: "UNRESOLVED_PHI", stage: "structure", severity: "warning", functionKey,
        originalPc: "1", message: "merge remains", recoveryAction: "kept temporary", backendBuildId: "test" }] }],
      origins: { originSets: [{ originSetId: "origin-1", functionEntityKey: functionKey,
        precision: "instruction_exact", instructionEntityKeys: [`${functionKey}@pc:1`],
        pcRanges: [{ startPc: "1", endPcExclusive: "2" }] }], generatedRanges: [{ functionKey,
          spanId: "span-1", sourceEntityId: "op-1", sourceStart: 0, sourceEnd: 40,
          originSetIds: ["origin-1"] }] } }));
    await writeFile(join(abcRoot, "raw/manifest.json"), JSON.stringify({ functions: [{ entityId: "1",
      entityKey: functionKey, name: "onCreate", path: "functions/000/1.json", instructionCount: 1 }] }));
    await writeFile(join(abcRoot, "raw/functions/000/1.json"), JSON.stringify({ entityId: "1", name: "onCreate",
      code: { byteLength: "1", decode: { instructions: [{ pc: "1", opcode: { name: "RETURN", value: 80 },
        operands: [], terminator: true }] } } }));
    let running;
    try {
      running = await startWorkbenchServer({ analysesRoot: join(projectRoot, "analyses"), projectRoot,
        host: "127.0.0.1", port: 0, webRoot: web });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") { context.skip("当前沙箱禁止监听本地端口"); return; }
      throw error;
    }
    try {
      const page = await fetch(running.url); assert.equal(page.status, 200); assert.match(await page.text(), /<title>test/);
      const response = await fetch(`${running.url}api/projects`); assert.equal(response.status, 200);
      const payload = await response.json() as { projects: { id: string }[] };
      assert.deepEqual(payload.projects.map((item) => item.id), [pipelineId]);
      assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'self'/);
      const capabilities = await fetch(`${running.url}api/capabilities`).then((value) => value.json()) as
        { projectQueries: boolean; taskControl: boolean; exportControl: boolean; annotationControl: boolean;
          projectId: string; mutationToken: string };
      assert.equal(capabilities.projectQueries, true); assert.equal(capabilities.taskControl, true);
      assert.equal(capabilities.exportControl, true);
      assert.equal(capabilities.annotationControl, true);
      assert.equal(capabilities.projectId, projectId); assert.equal(typeof capabilities.mutationToken, "string");
      const exportPlan = await fetch(`${running.url}api/exports/plan?pipeline=${pipelineId}&contents=mixed`)
        .then((value) => value.json()) as { contents: string; estimatedFiles: number; estimatedBytes: number;
          quality: { functions: number }; missing: string[] };
      assert.equal(exportPlan.contents, "mixed"); assert.ok(exportPlan.estimatedFiles > 0);
      assert.ok(exportPlan.estimatedBytes > 0); assert.equal(exportPlan.quality.functions, 1);
      assert.ok(exportPlan.missing.includes("phone/ets/modules.abc:cfg-manifest"));
      const search = await fetch(`${running.url}api/query/search?q=onCreate&mode=fulltext&pipeline=${pipelineId}`)
        .then((value) => value.json()) as { items: { entityKey: string }[] };
      assert.equal(search.items[0]?.entityKey, functionKey);
      const detail = await fetch(`${running.url}api/query/function/${encodeURIComponent(functionKey)}?pipeline=${pipelineId}`)
        .then((value) => value.json()) as { function: { entity: { displayName: string } } };
      assert.equal(detail.function.entity.displayName, "onCreate");
      const xref = await fetch(`${running.url}api/query/xref/${encodeURIComponent(functionKey)}?pipeline=${pipelineId}`)
        .then((value) => value.json()) as { total: number };
      assert.equal(xref.total, 1);
      const callGraph = await fetch(`${running.url}api/query/call-graph/${encodeURIComponent(functionKey)}?pipeline=${pipelineId}&depth=2`)
        .then((value) => value.json()) as { root: { entityKey: string }; nodes: unknown[]; edges: unknown[] };
      assert.equal(callGraph.root.entityKey, functionKey); assert.equal(callGraph.nodes.length, 2);
      assert.equal(callGraph.edges.length, 1);
      const encodedFunction = encodeURIComponent(functionKey);
      const diagnostics = await fetch(`${running.url}api/query/diagnostics?pipeline=${pipelineId}&function=${encodedFunction}`)
        .then((value) => value.json()) as { total: number; items: { title: string; pc: string }[] };
      assert.equal(diagnostics.total, 1); assert.equal(diagnostics.items[0]?.title, "分支合并值未能消除");
      assert.equal(diagnostics.items[0]?.pc, "1");
      const pipelineDiagnostics = await fetch(`${running.url}api/query/diagnostics?pipeline=${pipelineId}&severity=error`)
        .then((value) => value.json()) as { pipelineDiagnostics: { code: string; stage: string }[] };
      assert.deepEqual(pipelineDiagnostics.pipelineDiagnostics[0], {
        pipelineId, inputName: "Demo.hap", pipelineState: "failed", stage: "index", severity: "error",
        code: "PIPELINE_STAGE_FAILED", message: "index fixture failure", createdAt: now,
      });
      const history = await fetch(`${running.url}api/query/history?pipeline=${pipelineId}`)
        .then((value) => value.json()) as { pipelines: { selected: boolean }[]; analysisRuns: { runKey: string }[] };
      assert.equal(history.pipelines[0]?.selected, true); assert.equal(history.analysisRuns[0]?.runKey, "run-1");
      const location = await fetch(`${running.url}api/navigation/functions/${encodeURIComponent(functionKey)}?project=${pipelineId}`)
        .then((value) => value.json()) as { unitId: string; function: { symbolName: string } };
      assert.equal(location.unitId, occurrenceId); assert.equal(location.function.symbolName, "onCreate");
      const encodedFile = encodeURIComponent("source-file:phone/Main.js");
      const runtime = await fetch(`${running.url}api/projects/${pipelineId}/units/${occurrenceId}/functions/${encodedFunction}/view/runtime`)
        .then((value) => value.json()) as { mapping: { source: { contentOffset: number; exact: boolean } } };
      assert.deepEqual(runtime.mapping.source, { fileId: "source-file:phone/Main.js", contentOffset: 0, exact: true });
      const bytecode = await fetch(`${running.url}api/projects/${pipelineId}/units/${occurrenceId}/functions/${encodedFunction}/view/bytecode`)
        .then((value) => value.json()) as { mapping: { instructions: { pc: string }[] } };
      assert.equal(bytecode.mapping.instructions[0]?.pc, "1");
      const origins = await fetch(`${running.url}api/projects/${pipelineId}/units/${occurrenceId}/files/${encodedFile}/origins?offset=5`)
        .then((value) => value.json()) as { origins: { precision: string }[] };
      assert.equal(origins.origins[0]?.precision, "instruction_exact");
      const generated = await fetch(`${running.url}api/projects/${pipelineId}/units/${occurrenceId}/functions/${encodedFunction}/generated?pc=1`)
        .then((value) => value.json()) as { ranges: { sourceStart: number }[] };
      assert.equal(generated.ranges[0]?.sourceStart, 0);
      const shardDiagnostics = await fetch(`${running.url}api/projects/${pipelineId}/units/${occurrenceId}/functions/${encodedFunction}/diagnostics`)
        .then((value) => value.json()) as { diagnostics: { code: string }[] };
      assert.equal(shardDiagnostics.diagnostics[0]?.code, "UNRESOLVED_PHI");

      const unauthorizedAnnotation = await fetch(`${running.url}api/annotations`, { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entityKey: functionKey, kind: "rename", value: "walletOnCreate" }) });
      assert.equal(unauthorizedAnnotation.status, 403);
      const renamedResponse = await fetch(`${running.url}api/annotations`, { method: "POST",
        headers: { "content-type": "application/json", "x-arkreverse-token": capabilities.mutationToken },
        body: JSON.stringify({ entityKey: functionKey, kind: "rename", value: "walletOnCreate" }) });
      assert.equal(renamedResponse.status, 200);
      const renamed = await renamedResponse.json() as { revision: number; current: { kind: string; value: string }[] };
      assert.equal(renamed.revision, 1); assert.equal(renamed.current[0]?.value, "walletOnCreate");
      await fetch(`${running.url}api/annotations`, { method: "POST",
        headers: { "content-type": "application/json", "x-arkreverse-token": capabilities.mutationToken },
        body: JSON.stringify({ entityKey: functionKey, kind: "comment", value: "用户确认的入口" }) });
      const renamedDetail = await fetch(`${running.url}api/query/function/walletOnCreate?pipeline=${pipelineId}`)
        .then((value) => value.json()) as { resolution: string; function: { entity: { displayName: string;
          originalDisplayName: string } } };
      assert.equal(renamedDetail.resolution, "found");
      assert.equal(renamedDetail.function.entity.displayName, "walletOnCreate");
      assert.equal(renamedDetail.function.entity.originalDisplayName, "onCreate");
      const overlaidSource = await fetch(
        `${running.url}api/projects/${pipelineId}/units/${occurrenceId}/functions/${encodedFunction}/view/source`)
        .then((value) => value.json()) as { content: string; filename: string };
      assert.match(overlaidSource.content, /function walletOnCreate\(\)/);
      assert.equal(overlaidSource.filename, "walletOnCreate.js");
      const annotationDetail = await fetch(`${running.url}api/annotations?entity=${encodedFunction}`)
        .then((value) => value.json()) as { revision: number; current: unknown[]; history: unknown[] };
      assert.equal(annotationDetail.revision, 2); assert.equal(annotationDetail.current.length, 2);
      assert.equal(annotationDetail.history.length, 2);

      const exportPath = join(root, "server-export");
      const unauthorizedExport = await fetch(`${running.url}api/exports`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ outputPath: exportPath }) });
      assert.equal(unauthorizedExport.status, 403);
      const exportedResponse = await fetch(`${running.url}api/exports`, { method: "POST",
        headers: { "content-type": "application/json", "x-arkreverse-token": capabilities.mutationToken },
        body: JSON.stringify({ outputPath: exportPath, pipelineId, contents: "mixed" }) });
      assert.equal(exportedResponse.status, 201);
      const exported = await exportedResponse.json() as { snapshotId: string; files: number;
        verification: { valid: boolean; checkedFiles: number } };
      assert.match(exported.snapshotId, /^sha256:[0-9a-f]{64}$/);
      assert.equal(exported.verification.valid, true); assert.equal(exported.verification.checkedFiles, exported.files);
      assert.match(await readFile(join(exportPath, "annotations.json"), "utf8"), /walletOnCreate/);
      const verifiedResponse = await fetch(`${running.url}api/exports/verify`, { method: "POST",
        headers: { "content-type": "application/json", "x-arkreverse-token": capabilities.mutationToken },
        body: JSON.stringify({ outputPath: exportPath }) });
      assert.equal(verifiedResponse.status, 200);
      assert.equal(((await verifiedResponse.json()) as { valid: boolean }).valid, true);

      const importPath = join(root, "imported.abc"); const abcBytes = Buffer.alloc(64);
      abcBytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0]); abcBytes.set([24, 0, 0, 0], 12);
      await writeFile(importPath, abcBytes);
      const unauthorized = await fetch(`${running.url}api/tasks/import`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ inputPath: importPath }) });
      assert.equal(unauthorized.status, 403);
      const importedResponse = await fetch(`${running.url}api/tasks/import`, { method: "POST",
        headers: { "content-type": "application/json", "x-arkreverse-token": capabilities.mutationToken },
        body: JSON.stringify({ inputPath: importPath }) });
      assert.equal(importedResponse.status, 202);
      const imported = await importedResponse.json() as { task: { pipelineId: string } };
      const importedTask = await waitFor(async () => {
        const value = await fetch(`${running.url}api/tasks`).then((response) => response.json()) as
          { tasks: { pipelineId: string; active: boolean; state: string; completedStages: number;
            canResume: boolean; failure: { code: string; message: string } | null }[] };
        const task = value.tasks.find((item) => item.pipelineId === imported.task.pipelineId);
        return task !== undefined && !task.active ? task : undefined;
      }, 5_000);
      // Lightweight import continues through baseline preparation. This fabricated ABC must fail
      // validation and retain a retryable diagnostic rather than claiming a usable analysis.
      assert.equal(importedTask.state, "failed");
      assert.equal(importedTask.canResume, true);
      assert.equal(importedTask.failure?.code, "LIGHTWEIGHT_PREPARATION_FAILED");
      assert.ok((importedTask.failure?.message.length ?? 0) > 0);
    } finally { await running.close(); }
  } catch (error) {
    if (isLoopbackSandboxError(error)) { context.skip("当前沙箱禁止本地回环连接"); return; }
    throw error;
  } finally { await rm(root, { recursive: true, force: true }); }
});

function isLoopbackSandboxError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ??
    ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code);
  return code === "EPERM" || code === "EACCES";
}

async function waitFor<T>(operation: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await operation(); if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for workbench server task");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
