import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from "@arkreverse/application";
import { startWorkbenchServer } from "../src/server.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("workbench HTTP API serves a lightweight project and streaming export end to end", async context => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-headless-server-"));
  const projectRoot = join(temporary, "fixture.arkr"); const webRoot = join(temporary, "web");
  await mkdir(webRoot); await writeFile(join(webRoot, "index.html"), "<!doctype html><title>headless</title>");
  const project = await ProjectService.create(projectRoot, { name: "fixture" }); const index = await project.openIndex();
  let projectId: string; let functionKey: string; let functionName: string;
  try {
    await new LightweightProjectPreparationService(project).prepare({ inputPath: fixture, workerPath: worker });
    const session = await HeadlessProjectSession.attach(project, index, { workerPath: worker });
    const fn = session.sourceUnits().flatMap(unit => [...unit.classes.flatMap(item =>
      [item.constructor, ...item.methods]), ...unit.functions, ...unit.internalFunctions])[0]!;
    projectId = project.manifest.projectId; functionKey = fn.entityKey; functionName = fn.displayName;
  } finally { index.close(); await project.close(); }

  let running;
  try {
    running = await startWorkbenchServer({ analysesRoot: join(projectRoot, "analyses"), projectRoot,
      host: "127.0.0.1", port: 0, webRoot });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") { context.skip("当前沙箱禁止监听本地端口"); return; }
    throw error;
  }
  try {
    const capabilities = await get<{ mutationToken: string }>(running.url, "api/capabilities");
    const projects = await get<{ projects: { id: string }[] }>(running.url, "api/projects");
    assert.ok(projects.projects.some(item => item.id === projectId));
    const summary = await get<{ units: { id: string }[] }>(running.url, `api/projects/${projectId}`);
    const unitId = summary.units[0]!.id;
    const initialPlan = await get<{ estimatedBytes: number; quality: { emittedFunctions: number; functions: number } }>(
      running.url, `api/exports/plan?pipeline=${projectId}&contents=source`);
    assert.ok(Number.isSafeInteger(initialPlan.estimatedBytes) && initialPlan.estimatedBytes > 0);
    assert.ok(initialPlan.quality.functions > 0);
    assert.equal(initialPlan.quality.emittedFunctions, 0, "an unopened project must not claim successful decompilation");
    const tree = await get<{ files: { id: string }[] }>(running.url,
      `api/projects/${projectId}/units/${unitId}/tree`);
    const fileId = tree.files[0]!.id;
    const source = await get<{ content: string; sourceId: string; quality: unknown }>(running.url,
      `api/projects/${projectId}/units/${unitId}/files/${encodeURIComponent(fileId)}/view/source`);
    assert.match(source.content, /function|class|return/);
    const generatedPlan = await get<{ quality: { emittedFunctions: number } }>(running.url,
      `api/exports/plan?pipeline=${projectId}&contents=source`);
    assert.ok(generatedPlan.quality.emittedFunctions > 0);
    const directSession = await HeadlessProjectSession.open(projectRoot, { readOnly: true, workerPath: worker });
    try {
      const direct = await directSession.getSource({ sourceUnitKey: fileId });
      assert.equal(source.content, direct.view.text); assert.equal(source.sourceId, direct.view.sourceId);
      assert.deepEqual(source.quality, direct.view.coverage);
    } finally { await directSession.close(); }
    const search = await get<{ items: { entityKey: string }[] }>(running.url,
      `api/query/search?q=${encodeURIComponent(functionName)}&pipeline=${projectId}`);
    assert.ok(search.items.some(item => item.entityKey === functionKey));
    const xref = await get<{ resolution: string }>(running.url,
      `api/query/xref/${encodeURIComponent(functionKey)}?pipeline=${projectId}`);
    assert.equal(xref.resolution, "found");
    const graph = await get<{ scopeComplete: boolean; dynamicDispatchComplete: boolean;
      coverage: { referenceEngine: string }; snapshotRevision: string; edges: { relation: string; certainty: string }[] }>(running.url,
      `api/query/call-graph/${encodeURIComponent(functionKey)}?pipeline=${projectId}&certainty=exact`);
    assert.equal(graph.scopeComplete, true);
    assert.equal(graph.dynamicDispatchComplete, false);
    assert.equal(graph.coverage.referenceEngine, 'ssa-value-flow-v1');
    assert.ok(graph.snapshotRevision.startsWith('sha256:'));
    assert.ok(graph.edges.every(edge => ['call', 'construct'].includes(edge.relation) && edge.certainty === 'exact'));
    const outputPath = join(temporary, "export");
    const exported = await post<{ verification: { valid: boolean }; contents: string }>(running.url, "api/exports",
      capabilities.mutationToken, { pipelineId: projectId, contents: "source", outputPath });
    assert.equal(exported.contents, "source"); assert.equal(exported.verification.valid, true);
    const verified = await post<{ valid: boolean }>(running.url, "api/exports/verify",
      capabilities.mutationToken, { outputPath });
    assert.equal(verified.valid, true);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ??
      ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code);
    if (code === "EPERM" || code === "EACCES") { context.skip("当前沙箱禁止本地回环连接"); return; }
    throw error;
  } finally { await running.close(); await rm(temporary, { recursive: true, force: true }); }
});

async function get<T>(root: string, path: string): Promise<T> {
  const response = await fetch(new URL(path, root)); const text = await response.text();
  assert.equal(response.status, 200, text); return JSON.parse(text) as T;
}

async function post<T>(root: string, path: string, token: string, body: unknown): Promise<T> {
  const response = await fetch(new URL(path, root), { method: "POST",
    headers: { "content-type": "application/json", "x-arkreverse-token": token }, body: JSON.stringify(body) });
  const text = await response.text(); assert.ok(response.status >= 200 && response.status < 300, text);
  return JSON.parse(text) as T;
}
