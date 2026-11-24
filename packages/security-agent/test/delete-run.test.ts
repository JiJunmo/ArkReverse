import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginError, type SecurityProjectContext } from "@arkreverse/plugin-sdk";
import { StateDatabase, SecurityAnalysisService, createRun, sha256Hex, openCheckpointStore, deleteRunCheckpoints } from "../src/index.js";
import { appInfo, disassembly, startModelFixture } from "./fixtures/model-http-fixture.js";

test("run deletion removes scoped records and histories while preserving another run and shared output", () => {
  const db = StateDatabase.open(":memory:");
  try {
    for (const runId of ["run_1", "run_10"]) {
      const taskId = `${runId}:0`, stepKey = `${runId}:step`;
      createRun(db, { runId, projectId: "project", snapshotId: "snapshot", runConfigHash: "config", components: [{ taskId, componentId: "Ability" }] });
      db.appendActivity({ eventId: `chat:${runId}`, runId, taskId, componentTaskId: taskId, messageId: "model", kind: "reasoning", text: "visible" });
      db.setDocument(runId, { runId }); db.setDocument(`${taskId}:error`, "test error");
      db.recordIntent({ runId, taskId, stepKey, roundNo: 1, phase: "discover", snapshotId: "snapshot", runConfigHash: "config", startCheckpointRef: null });
      db.beginExecution({ stepKey, requestHash: "hash", threadId: `thread:${taskId}:component:0`, startCheckpointRef: null });
      db.completeExecution(stepKey, "result", "checkpoint");
      db.putOutput(`request:${runId}`, "input", { taskId });
      db.putOutput(`response:request:${runId}`, "response", { taskId });
      db.setDocument(`context:request:${runId}`, { runId, taskId, stepKey });
      db.setDocument(`summary:${runId}`, { taskId, stepKey });
      db.recordEvidence({ evidenceId: `evidence:${runId}`, runId, taskId, phase: "discover", tool: "source", args: {}, hash: "hash", content: "source", coverage: {} });
      db.putOutput(`correction:${runId}`, JSON.stringify({ taskId }), { kind: "phase-correction", repair: 1 });
      db.putOutput(`verifier:${runId}`, JSON.stringify({ finding: { findingId: `${runId}:finding` } }), {});
      db.setDocument(`history:/conversation_history/${runId}.md`, { content: "old conversation" });
      db.setDocument(`${taskId}:context-status`, { historyPath: `/conversation_history/${runId}.md` });
      db.setDocument(`history:/conversation_history/${runId}-pending.md`, { content: "uncommitted summary" });
      db.setDocument(`history:owner:/conversation_history/${runId}-pending.md`, { runId, taskId, historyPath: `/conversation_history/${runId}-pending.md` });
    }
    db.setDocument("history:__index__", ["/conversation_history/run_1.md", "/conversation_history/run_10.md", "/conversation_history/run_1-pending.md", "/conversation_history/run_10-pending.md"]);
    db.putOutput("shared-output", "shared payload", { taskId: "run_1:0" });
    for (const runId of ["run_1", "run_10"]) db.commitPhase({ taskId: `${runId}:0`, candidates: [],
      receipt: { stepKey: `${runId}:step`, outcome: "complete", outputRef: "shared-output", endCheckpointRef: "checkpoint", revision: 1, coverage: { validSearch: true } } });
    assert.equal(db.deleteRun("run_1"), true);
    assert.equal(db.deleteRun("run_1"), false);
    assert.equal(db.getRun("run_1"), undefined);
    assert.equal(db.activityPage("run_1", 0).events.length, 0);
    assert.equal(db.activityPage("run_10", 0).events.length, 1);
    assert.equal(db.getExecution("run_1:step"), undefined);
    assert.equal(db.getReceipt("run_1:step"), undefined);
    assert.equal(db.evidence("run_1", "evidence:run_1"), undefined);
    for (const key of ["run_1", "run_1:0:error", "context:request:run_1", "summary:run_1", "history:/conversation_history/run_1.md", "history:/conversation_history/run_1-pending.md"]) assert.equal(db.getDocument(key), undefined, key);
    for (const ref of ["request:run_1", "response:request:run_1", "correction:run_1", "verifier:run_1"]) assert.equal(db.getOutput(ref), undefined, ref);
    assert.ok(db.getRun("run_10")); assert.ok(db.getExecution("run_10:step")); assert.ok(db.getDocument("summary:run_10"));
    assert.equal(db.getOutput("shared-output"), "shared payload");
    assert.deepEqual(db.getDocument("history:__index__"), ["/conversation_history/run_10.md", "/conversation_history/run_10-pending.md"]);
    assert.equal(db.deleteRun("run_10"), true);
    assert.equal(db.getOutput("shared-output"), undefined);
  } finally { db.close(); }
});

test("deletion stops active writers, removes SDK checkpoints, preserves other runs and recovers interrupted cleanup", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ark-delete-run-"));
  const model = await startModelFixture();
  const context: SecurityProjectContext = { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: directory };
  const host = { requestHost: async (method: string, payload: unknown) => {
    if (method === "secrets.resolve") return "fixture-key-not-real";
    if (method === "project.check") return context;
    const name = (payload as { tool: string }).tool;
    return { schemaVersion: 1, snapshotId: "snapshot", queryKey: name, evidence: [], coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
      data: name === "arkreverse_get_app_info" ? appInfo() : disassembly() };
  } };
  let service = new SecurityAnalysisService({ storageRoot: directory, host });
  let db: StateDatabase | undefined;
  let sdk: ReturnType<typeof openCheckpointStore> | undefined;
  try {
    const profile = { id: "default", revision: 1, provider: "openai-compatible", modelId: "mock-agent", endpoint: model.url,
      credentialRef: "fixture", contextWindow: 128000, capabilities: { tools: true, streaming: true }, limits: { concurrency: 1 } };
    const entries = await service.request("entries.list", {}, context) as { components: { componentId: string }[] };
    const start = async () => (await service.request("runs.start", { profile, componentIds: [entries.components[0]!.componentId] }, context) as { runId: string }).runId;
    const wait = async (runId: string, predicate: (run: any) => boolean) => {
      for (let i = 0; i < 300; i++) {
        const run = await service.request("runs.get", { runId }, context) as Record<string, any>;
        if (predicate(run)) return run;
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      throw new Error("Expected analysis state was not reached");
    };
    const first = await start(); await wait(first, run => run.state === "completed");
    const second = await start(); await wait(second, run => run.state === "completed");
    const report = await service.request("runs.report", { runId: second, format: "json" }, context);
    const root = join(directory, "projects", sha256Hex(context.projectHandle));
    db = StateDatabase.open(join(root, "state.sqlite")); sdk = openCheckpointStore(join(root, "sdk.sqlite"));
    const firstThreads = db.runThreadIds(first), secondThreads = db.runThreadIds(second);
    assert.ok(firstThreads.length >= 2);
    await sdk.saver.getTuple({ configurable: { thread_id: firstThreads[0]! } });
    const orphan = `thread:${first}:orphan:0`;
    sdk.saver.db.prepare("INSERT INTO writes (thread_id,checkpoint_ns,checkpoint_id,task_id,idx,channel,type,value) VALUES (?,?,?,?,?,?,?,?)")
      .run(orphan, "", "checkpoint", "task", 0, "test", "json", Buffer.from("{}"));
    assert.deepEqual(await service.request("runs.delete", { runId: first }, context), { runId: first, deleted: true });
    assert.equal(db.getRun(first), undefined);
    assert.equal(db.getDocument(first), undefined);
    assert.equal(db.evidenceSummary(first).length, 0);
    for (const threadId of firstThreads) assert.equal(await sdk.saver.getTuple({ configurable: { thread_id: threadId } }), undefined);
    assert.equal((sdk.saver.db.prepare("SELECT count(*) AS n FROM writes WHERE thread_id = ?").get(orphan) as { n: number }).n, 0);
    assert.ok(await sdk.saver.getTuple({ configurable: { thread_id: secondThreads[0]! } }));
    assert.deepEqual(await service.request("runs.report", { runId: second, format: "json" }, context), report);
    assert.deepEqual(await service.request("runs.delete", { runId: first }, context), { runId: first, deleted: false });
    model.setDelay(5000);
    const active = await start(); await wait(active, run => run.components[0].context?.contextId);
    const deleting = service.request("runs.delete", { runId: active }, context);
    await assert.rejects(service.request("runs.resume", { runId: active }, context), (error: unknown) => error instanceof PluginError && ["PROJECT_BUSY", "INVALID_ARGUMENT"].includes(error.code));
    const duplicate = service.request("runs.delete", { runId: active }, context);
    await Promise.all([deleting, duplicate]);
    assert.equal(db.getRun(active), undefined);
    assert.equal(db.getDocument(`${active}:report`), undefined);
    await service.close();
    sdk.close(); sdk = undefined;
    // Failed SDK cleanup keeps the record visible and blocks resume; the rest
    // of its report remains readable until cleanup can be retried.
    db.setDocument(`${second}:deletion`, { runId: second });
    const checkpointPath = join(root, "sdk.sqlite"), backup = join(root, "sdk-backup.sqlite");
    await rename(checkpointPath, backup); await mkdir(checkpointPath);
    service = new SecurityAnalysisService({ storageRoot: directory, host });
    const failedCleanup = await service.request("runs.list", {}, context) as { runs: { deletionPending: boolean; canResume: boolean }[] };
    assert.equal(failedCleanup.runs.length, 1);
    assert.equal(failedCleanup.runs[0]!.deletionPending, true);
    assert.equal(failedCleanup.runs[0]!.canResume, false);
    assert.deepEqual(await service.request("runs.report", { runId: second, format: "json" }, context), report);
    await rm(checkpointPath, { recursive: true }); await rename(backup, checkpointPath);
    // Crash between checkpoint deletion and the domain transaction: repeating
    // SDK cleanup is harmless and the durable intent completes the deletion.
    await deleteRunCheckpoints(checkpointPath, second, secondThreads);
    assert.deepEqual(await service.request("runs.list", {}, context), { runs: [] });
    assert.equal(db.getRun(second), undefined);
    sdk = openCheckpointStore(checkpointPath);
    assert.equal(await sdk.saver.getTuple({ configurable: { thread_id: secondThreads[0]! } }), undefined);
  } finally { await service.close(); sdk?.close(); db?.close(); await model.close(); await rm(directory, { recursive: true, force: true }); }
});
