import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { IndexService, JobItemRecord } from "@arkreverse/index";
import type { Sha256Hash } from "@arkreverse/storage";
import { ProjectService, WorkerSupervisor, type SupervisorOptions } from "../src/index.js";

const workerPath = fileURLToPath(new URL("../../test/fixtures/test-worker.mjs", import.meta.url));

test("WorkerSupervisor retries a crashed item and preserves content-addressed results", async () => {
  await withHarness(async ({ supervisor, index, service }) => {
    const job = supervisor.submit({ kind: "test", maxAttempts: 2, items: [
      { itemKey: "01-crash", request: { mode: "crash-once", value: "recovered" } },
      { itemKey: "02-next", request: { mode: "success", value: "continued" } },
    ] });
    const completed = await supervisor.waitForJob(job.jobId, 5_000);
    assert.equal(completed.state, "completed");
    assert.equal(completed.progress, 1);
    const items = index.jobItems(job.jobId);
    assert.deepEqual(items.map((item) => item.state), ["completed", "completed"]);
    assert.equal(items[0]?.attemptCount, 2);
    assert.equal(items[1]?.attemptCount, 1);
    assert.deepEqual(index.jobAttempts(job.jobId).map((attempt) => attempt.state),
      ["failed", "completed", "completed"]);
    const acceptedAttempt = index.jobAttempts(job.jobId).find((attempt) =>
      attempt.itemKey === "01-crash" && attempt.state === "completed")!;
    assert.equal(index.finishJobItem({ jobId: job.jobId, itemKey: "01-crash",
      attemptId: acceptedAttempt.attemptId, state: "failed", error: { code: "LATE_RESULT" } }), false);
    assert.equal(index.jobItems(job.jobId)[0]?.state, "completed");
    assert.deepEqual(await readResult(service, items[0]!),
      { mode: "crash-once", attemptNumber: 2, value: "recovered" });
    assert.deepEqual(await readResult(service, items[1]!),
      { mode: "success", attemptNumber: 1, value: "continued" });
  });
});

test("WorkerSupervisor survives an externally killed worker and continues remaining items", async () => {
  await withHarness(async ({ supervisor, index }) => {
    const job = supervisor.submit({ kind: "test", maxAttempts: 2, items: [
      { itemKey: "01-killed", request: { mode: "external-retry" } },
      { itemKey: "02-next", request: { mode: "success" } },
    ] });
    const active = await waitFor(() => supervisor.activeProcesses()[0], 2_000);
    process.kill(active.pid, "SIGKILL");
    await supervisor.waitForJob(job.jobId, 5_000);
    assert.deepEqual(index.jobItems(job.jobId).map((item) => [item.state, item.attemptCount]),
      [["completed", 2], ["completed", 1]]);
    assert.deepEqual(index.jobAttempts(job.jobId).map((attempt) => attempt.state),
      ["failed", "completed", "completed"]);
  });
});

test("WorkerSupervisor preserves a reported non-retryable worker error", async () => {
  await withHarness(async ({ supervisor, index }) => {
    const job = supervisor.submit({ kind: "test", maxAttempts: 3, items: [
      { itemKey: "reported", request: { mode: "reported-failure" } },
    ] });
    await supervisor.waitForJob(job.jobId, 5_000);
    const item = index.jobItems(job.jobId)[0]!;
    assert.equal(item.state, "failed");
    assert.equal(item.attemptCount, 1);
    assert.equal(item.error?.code, "CONTROLLED_FAILURE");
    assert.equal(item.error?.message, "受控的明确错误");
  });
});

test("WorkerSupervisor bounds timeout, cancellation, output, and RSS failures without stopping the queue", async () => {
  let forceHighRss = false;
  await withHarness(async ({ supervisor, index }) => {
    const timeoutJob = supervisor.submit({ kind: "test", timeoutMs: 150, items: [
      { itemKey: "01-timeout", request: { mode: "sleep", delayMs: 1_000 } },
      { itemKey: "02-next", request: { mode: "success" } },
    ] });
    await supervisor.waitForJob(timeoutJob.jobId, 5_000);
    assert.deepEqual(index.jobItems(timeoutJob.jobId).map((item) => item.state), ["timed_out", "completed"]);

    const outputJob = supervisor.submit({ kind: "test", items: [
      { itemKey: "01-output", request: { mode: "large-output", byteCount: 8_192 } },
      { itemKey: "02-next", request: { mode: "success" } },
    ] });
    await supervisor.waitForJob(outputJob.jobId, 5_000);
    assert.deepEqual(index.jobItems(outputJob.jobId).map((item) => item.state), ["failed", "completed"]);
    assert.equal(index.jobItems(outputJob.jobId)[0]?.error?.code, "WORKER_OUTPUT_LIMIT");

    forceHighRss = true;
    const rssJob = supervisor.submit({ kind: "test", rssLimitBytes: 1_024, items: [
      { itemKey: "01-rss", request: { mode: "sleep", delayMs: 500 } },
      { itemKey: "02-next", request: { mode: "success" } },
    ] });
    await supervisor.waitForJob(rssJob.jobId, 5_000);
    assert.deepEqual(index.jobItems(rssJob.jobId).map((item) => item.state), ["failed", "completed"]);
    assert.equal(index.jobItems(rssJob.jobId)[0]?.error?.code, "WORKER_RSS_LIMIT");

    const cancelJob = supervisor.submit({ kind: "test", items: [
      { itemKey: "01-running", request: { mode: "ignore-term" } },
      { itemKey: "02-queued", request: { mode: "success" } },
    ] });
    const active = await waitFor(() => supervisor.activeProcesses()[0], 2_000);
    assert.equal(supervisor.cancel(cancelJob.jobId), true);
    const cancelled = await supervisor.waitForJob(cancelJob.jobId, 5_000);
    assert.equal(cancelled.state, "cancelled");
    assert.deepEqual(index.jobItems(cancelJob.jobId).map((item) => item.state), ["cancelled", "cancelled"]);
    await waitFor(() => processExists(active.pid) ? undefined : true, 2_000);
  }, {
    maxStdoutBytes: 1_024,
    rssSampleIntervalMs: 10,
    rssSampler: async () => {
      if (forceHighRss) { forceHighRss = false; return 2_048; }
      return 128;
    },
  });
});

test("WorkerSupervisor persists an interrupted attempt and resumes it after restart", async () => {
  await withHarness(async ({ supervisor, index, service, replaceSupervisor }) => {
    const job = supervisor.submit({ kind: "test", maxAttempts: 2, items: [
      { itemKey: "01-interrupted", request: { mode: "external-retry" } },
      { itemKey: "02-next", request: { mode: "success" } },
    ] });
    await waitFor(() => supervisor.activeProcesses()[0], 2_000);
    await supervisor.stop();
    assert.equal(index.job(job.jobId)?.state, "interrupted");
    assert.equal(index.jobItems(job.jobId)[0]?.state, "interrupted");

    const resumed = replaceSupervisor(createSupervisor(index, service));
    resumed.start();
    await resumed.waitForJob(job.jobId, 5_000);
    assert.deepEqual(index.jobItems(job.jobId).map((item) => [item.state, item.attemptCount]),
      [["completed", 2], ["completed", 1]]);
    assert.deepEqual(index.jobAttempts(job.jobId).map((attempt) => attempt.state),
      ["interrupted", "completed", "completed"]);
  });
});

interface Harness {
  readonly supervisor: WorkerSupervisor;
  readonly index: IndexService;
  readonly service: ProjectService;
  readonly replaceSupervisor: (next: WorkerSupervisor) => WorkerSupervisor;
}

async function withHarness(operation: (harness: Harness) => Promise<void>, options: SupervisorOptions = {}): Promise<void> {
  const projectPath = join(tmpdir(), `arkreverse-supervisor-${process.pid}-${crypto.randomUUID()}.arkr`);
  const service = await ProjectService.create(projectPath, { name: "Supervisor Test" });
  const index = await service.openIndex();
  let supervisor = createSupervisor(index, service, options);
  try {
    await operation({ supervisor, index, service, replaceSupervisor(next) { supervisor = next; return next; } });
  } finally {
    await supervisor.stop();
    index.close();
    await service.close();
    await rm(projectPath, { recursive: true, force: true });
  }
}

function createSupervisor(index: IndexService, service: ProjectService,
                          options: SupervisorOptions = {}): WorkerSupervisor {
  return new WorkerSupervisor(index, service.artifacts, [{
    kind: "test",
    executable: process.execPath,
    arguments: (request, context) => [workerPath, JSON.stringify(request), String(context.attemptNumber)],
  }], { maxConcurrency: 1, cancelGraceMs: 25, rssSampleIntervalMs: 20, rssSampler: async () => 128,
    ...options });
}

async function readResult(service: ProjectService, item: JobItemRecord): Promise<unknown> {
  assert.notEqual(item.resultKey, null);
  return JSON.parse(await readFile(service.artifacts.objectPath(item.resultKey as Sha256Hash), "utf8"));
}

async function waitFor<T>(operation: () => T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = operation();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
