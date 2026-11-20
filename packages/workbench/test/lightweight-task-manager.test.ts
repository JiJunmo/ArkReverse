import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ProjectService } from "@arkreverse/application";
import { LightweightWorkbenchTaskManager } from "../src/lightweight-task-manager.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

for (const failFirstRefresh of [false, true]) test(failFirstRefresh
  ? "desktop task retries a failed directory refresh before publishing completion"
  : "desktop default task uses the lightweight baseline and publishes the project result", async context => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-lightweight-task-"));
  const project = await ProjectService.create(join(temporary, "fixture.arkr"), { name: "fixture" });
  let refreshes = 0;
  let published = false;
  const manager = new LightweightWorkbenchTaskManager(project, worker, async () => {
    refreshes += 1;
    if (failFirstRefresh && refreshes === 1) throw new Error("Directory refresh interrupted");
    published = true;
  });
  try {
    const started = await manager.import({ inputPath: fixture });
    assert.notEqual(started.pipelineId, project.manifest.projectId); assert.equal(started.resultProjectId, project.manifest.projectId); assert.equal(started.active, true);
    const completed = await waitForCompletion(manager);
    assert.equal(completed.state, "completed"); assert.equal(completed.overallProgress, 1);
    assert.equal(completed.abcFiles, 1);
    assert.equal(completed.canResume, false);
    assert.equal(published, true);
    assert.equal(refreshes, failFirstRefresh ? 2 : 1);
    assert.deepEqual(await readdir(join(project.root, "analyses")).catch(() => []), []);
  } finally { await manager.close(); await project.close(); await rm(temporary, { recursive: true, force: true }); }
});

test("an interrupted analysis presents a real error and can be retried after reopen", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-interrupted-task-"));
  const path = join(temporary, "interrupted.arkr");
  let project = await ProjectService.create(path);
  try {
    await project.beginRun({ kind: "lightweight-baseline-v1", config: { inputPath: fixture } });
    await project.close(); project = await ProjectService.open(path);
    const manager = new LightweightWorkbenchTaskManager(project, worker, async () => {});
    try {
      const latest = (await manager.list()).tasks[0]!;
      assert.equal(latest.state, "failed"); assert.equal(latest.active, false);
      assert.equal(latest.failure?.code, "ANALYSIS_INTERRUPTED"); assert.equal(latest.canResume, true);
      assert.equal(latest.canCancel, false);
    } finally { await manager.close(); }
  } finally { await project.close(); await rm(temporary, { recursive: true, force: true }); }
});

async function waitForCompletion(manager: LightweightWorkbenchTaskManager) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const task = (await manager.list()).tasks[0];
    if (task?.state === "completed" && !task.active) return task;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for lightweight workbench task");
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
}
