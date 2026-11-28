import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ProjectService, type WorkerDefinition } from "@arkreverse/application";
import { LightweightWorkbenchTaskManager } from "../src/lightweight-task-manager.js";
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
    assert.equal(prepared.state, "pending", JSON.stringify({ state: prepared.state, failure: prepared.failure, stages: prepared.stages }));
    assert.equal(prepared.completedStages, 1);
    const resumed = await manager.resume(imported.pipelineId, undefined, "source");
    assert.equal(resumed.active, true);
    const completed = await waitForTask(manager, imported.pipelineId, (task) => !task.active);
    assert.equal(completed.state, "completed", JSON.stringify({ state: completed.state, failure: completed.failure, stages: completed.stages }));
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

test("lightweight workbench task manager reports encryption failure directly in task card failure state", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-lightweight-encrypted-"));
  const encryptedAbcPath = join(root, "modules.abc");
  const abcBytes = Buffer.alloc(5000);
  abcBytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0], 0);
  abcBytes.set([13, 0, 1, 0], 12);
  abcBytes.writeUInt32LE(abcBytes.length, 16);
  abcBytes.writeUInt32LE(1010, 28);
  abcBytes.writeUInt32LE(60, 32);
  abcBytes.writeUInt32LE(1, 52);
  abcBytes.writeUInt32LE(4100, 56);
  for (let i = 0; i < 1009; i++) {
    abcBytes.writeUInt32LE(0x861d0bb8, 60 + i * 4);
  }
  // Write a valid class descriptor at offset 4140 for slot 1009 (at byte 4096)
  abcBytes.writeUInt32LE(4140, 4096);
  abcBytes.set(Buffer.from([0x0b, 0x4c, 0x41, 0x3b, 0x00]), 4140);
  await writeFile(encryptedAbcPath, abcBytes);

  const service = await ProjectService.create(join(root, "encrypted.arkr"), { name: "encrypted" });
  const manager = new LightweightWorkbenchTaskManager(service, "/not-launched", async () => undefined);
  try {
    const started = await manager.import({ inputPath: encryptedAbcPath });
    const deadline = Date.now() + 5_000;
    let settled = (await manager.list()).tasks.find(item => item.pipelineId === started.pipelineId);
    while ((settled === undefined || settled.active) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
      settled = (await manager.list()).tasks.find(item => item.pipelineId === started.pipelineId);
    }
    assert.ok(settled !== undefined);
    assert.equal(settled.state, "failed");
    assert.equal(settled.stages[0]?.state, "failed");
    assert.equal(settled.failure?.code, "ABC_ENCRYPTED");
    assert.equal(settled.failure?.stage, "inspect");
    assert.match(settled.failure?.message ?? "", /检测到应用字节码已加密（modules\.abc），已停止逆向分析。请使用未加密/);
  } finally {
    await manager.close();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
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
