import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ProjectService, type WorkerDefinition } from "@arkreverse/application";
import { WorkbenchTaskError, WorkbenchTaskManager } from "../src/task-manager.js";

const workerPath = fileURLToPath(new URL("../../../application/test/fixtures/project-pipeline-worker.mjs", import.meta.url));

test("workbench tasks import, report persisted progress, and resume to completion", async () => {
  const fixture = await createFixture("resume"); let refreshes = 0;
  const manager = new WorkbenchTaskManager(fixture.service, fixture.index, async () => { refreshes += 1; },
    options(fakeWorkerDefinition()));
  try {
    const imported = await manager.import({ inputPath: fixture.input, throughStage: "inspect", storageMode: "debug" });
    assert.equal(imported.active, true);
    const prepared = await waitForTask(manager, imported.pipelineId, (task) => !task.active);
    assert.equal(prepared.state, "pending"); assert.equal(prepared.completedStages, 1);
    const resumed = await manager.resume(imported.pipelineId, undefined, "source");
    assert.equal(resumed.active, true);
    const completed = await waitForTask(manager, imported.pipelineId, (task) => task.state === "completed" && !task.active);
    assert.equal(completed.overallProgress, 1); assert.equal(completed.completedStages, 10);
    assert.equal(completed.canResume, false); assert.ok(refreshes >= 2);
    const manifest = JSON.parse(await readFile(join(fixture.service.root, "analyses", imported.pipelineId,
      "pipeline.json"), "utf8")) as { storage: { policy: { mode: string } } };
    assert.equal(manifest.storage.policy.mode, "source");
  } finally { await manager.close(); await fixture.close(); }
});

test("workbench tasks reject concurrent analysis and cancel the actual worker", async () => {
  const fixture = await createFixture("cancel");
  const manager = new WorkbenchTaskManager(fixture.service, fixture.index, async () => undefined,
    options(fakeWorkerDefinition("inspect")));
  try {
    const imported = await manager.import({ inputPath: fixture.input, throughStage: "inspect" });
    await waitForTask(manager, imported.pipelineId, (task) => task.currentStage === "inspect");
    await assert.rejects(manager.import({ inputPath: fixture.input }),
      (error) => error instanceof WorkbenchTaskError && error.code === "TASK_BUSY");
    const cancelled = await manager.cancel(imported.pipelineId); assert.equal(cancelled.accepted, true);
    const terminal = await waitForTask(manager, imported.pipelineId, (task) => !task.active);
    assert.equal(terminal.state, "cancelled");
    assert.equal(terminal.stages[0]?.error?.code, "PIPELINE_CANCELLED");
  } finally { await manager.close(); await fixture.close(); }
});

function fakeWorkerDefinition(delayFirstStage?: string): WorkerDefinition {
  return { kind: "project-analysis-stage", executable: process.execPath,
    arguments: (request, context) => [workerPath, JSON.stringify({ ...request,
      ...(delayFirstStage === undefined ? {} : { delayFirstStage }) }), String(context.attemptNumber)] };
}

function options(workerDefinition: WorkerDefinition) {
  return { workerDefinition, supervisor: { maxConcurrency: 1, cancelGraceMs: 20 },
    storagePolicy: { mode: "debug" as const, minimumFreeBytes: 0 } };
}

async function createFixture(name: string) {
  const root = await mkdtemp(join(tmpdir(), `arkreverse-workbench-task-${name}-`));
  const input = join(root, `${name}.abc`); const bytes = Buffer.alloc(64);
  bytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0]); bytes.set([24, 0, 0, 0], 12);
  await writeFile(input, bytes);
  const service = await ProjectService.create(join(root, `${name}.arkr`), { name });
  const index = await service.openIndex();
  return { root, input, service, index, close: async () => {
    index.close(); await service.close(); await rm(root, { recursive: true, force: true });
  } };
}

async function waitForTask(manager: WorkbenchTaskManager, pipelineId: string,
                           predicate: (task: Awaited<ReturnType<WorkbenchTaskManager["list"]>>["tasks"][number]) => boolean) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const task = (await manager.list()).tasks.find((item) => item.pipelineId === pipelineId);
    if (task !== undefined && predicate(task)) return task;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for workbench task");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
