import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AnnotationService, HeadlessProjectSession, LightweightProjectPreparationService,
  ProjectService } from "@arkreverse/application";
import { HeadlessWorkbenchCatalog } from "../src/headless-catalog.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("headless workbench exposes a compact tree and generates source, Panda and CFG views on demand", async context => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-headless-workbench-"));
  const project = await ProjectService.create(join(temporary, "fixture.arkr"), { name: "fixture" });
  const index = await project.openIndex();
  try {
    await new LightweightProjectPreparationService(project).prepare({ inputPath: fixture, workerPath: worker });
    const catalog = new HeadlessWorkbenchCatalog(() => HeadlessProjectSession.attach(project, index, { workerPath: worker }));
    await catalog.refresh();
    const inputs = (await project.state()).occurrences.filter(item => item.parentOccurrenceId === undefined).map(item => item.artifactId);
    assert.deepEqual(catalog.projectSnapshot()!.inputArtifacts, [...new Set(inputs)].sort());
    const summary = catalog.listProjects()[0]!;
    assert.equal(summary.id, project.manifest.projectId);
    assert.deepEqual(summary.units[0]!.availableViews, ["source", "runtime", "bytecode", "cfg", "details"]);
    const tree = await catalog.getSourceTree(summary.id, "on-demand");
    assert.equal(tree.lazyFiles, true); assert.ok(tree.files.length > 0);
    const firstPage = await catalog.listSourceFiles({ limit: 1 });
    assert.equal(firstPage.files.length, 1);
    assert.equal("imports" in firstPage.files[0]!, false);
    assert.equal(firstPage.hasMore, firstPage.total > 1);
    assert.equal((await catalog.listSourceFiles({ query: firstPage.files[0]!.path })).files.some(file => file.id === firstPage.files[0]!.id), true);
    const file = await catalog.getSourceFile(summary.id, "on-demand", tree.files[0]!.id);
    assert.equal(file.lazy, false); assert.ok(file.functionCount > 0);
    const fn = [...file.classes.flatMap(item => [item.constructor, ...item.methods]),
      ...file.functions, ...file.internalFunctions].find(item => item.instructions !== 0)!;
    const source = await catalog.getSourceFileView(summary.id, "on-demand", file.id);
    assert.match(source.content, /ArkReverse 可读源码视图/);
    assert.match(source.content, /function|class|return/);
    assert.match(source.content, /\b(?:constructor|[A-Za-z_$][\w$]*)\([^)]*\)\s*\{/);
    assert.equal((await catalog.sourceResult(tree.files[0]!.path)).sourceId, source.sourceId);
    const hits = catalog.searchIndex(fn.symbolName, { kind: "function", mode: "substring", limit: 20 });
    for (const hit of hits.items) if (hit.sourcePath === tree.files[0]!.path) assert.equal("fileId" in hit ? hit.fileId : undefined, tree.files[0]!.id);
    const runtime = await catalog.getSourceFileView(summary.id, "on-demand", file.id, "runtime");
    assert.match(runtime.content, /__ark_/);
    const functionSource = await catalog.getFunctionView(summary.id, "on-demand", fn.id, "source");
    assert.equal(functionSource.view, "source"); assert.ok(functionSource.content.length > 0);
    const bytecode = await catalog.getFunctionView(summary.id, "on-demand", fn.id, "bytecode");
    assert.equal(bytecode.view, "bytecode"); assert.match(bytecode.content, /function/);
    const cfg = await catalog.getFunctionView(summary.id, "on-demand", fn.id, "cfg");
    assert.equal(cfg.view, "cfg"); assert.ok(cfg.graph?.nodes.length !== 0);
    const annotations = new AnnotationService(index, key => catalog.queryEntity(key));
    annotations.set({ entityKey: fn.id, kind: "rename", value: "userChosenName" });
    const renamed = await catalog.getSourceFile(summary.id, "on-demand", file.id, annotations.renameMap());
    assert.ok(renamed.classes.some(item => item.name === "userChosenName") ||
      [...renamed.classes.flatMap(item => item.methods), ...renamed.functions, ...renamed.internalFunctions]
        .some(item => item.symbolName === "userChosenName"));
  } finally {
    index.close(); await project.close(); await rm(temporary, { recursive: true, force: true });
  }
});
