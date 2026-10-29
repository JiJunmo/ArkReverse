import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectService, WorkerSupervisor } from "../packages/application/dist/src/index.js";

const workspace = resolve(fileURLToPath(new URL("..", import.meta.url)));
const manifestPath = resolve(process.argv[2] ?? join(workspace,
  "artifacts/analyses/hwwallet-wallet/modules-cfg/manifest.json"));
const outputPath = resolve(process.argv[3] ?? join(workspace,
  "artifacts/validation/worker-supervisor-hwwallet.json"));
const workerPath = join(workspace, "scripts/workers/json-shard-summary-worker.mjs");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
assert.equal(manifest.status?.result, "complete", "HwWallet CFG manifest must be complete");
assert.ok(Array.isArray(manifest.functions) && manifest.functions.length >= 3, "Need at least three real function shards");

const projectPath = await mkdtemp(join(tmpdir(), "arkreverse-supervisor-hwwallet-"));
const service = await ProjectService.create(projectPath, { name: "HwWallet Worker Validation" });
const index = await service.openIndex();
const supervisor = new WorkerSupervisor(index, service.artifacts, [{
  kind: "json-shard-summary",
  executable: process.execPath,
  arguments: (request, context) => [workerPath, JSON.stringify(request), String(context.attemptNumber)],
}], { maxConcurrency: 1, defaultTimeoutMs: 5_000, cancelGraceMs: 100, rssSampleIntervalMs: 100 });

try {
  const selected = manifest.functions.slice(0, 3);
  const job = supervisor.submit({ kind: "json-shard-summary", maxAttempts: 2,
    items: selected.map((entry, index) => ({
      itemKey: `${String(index).padStart(2, "0")}-${entry.functionEntityId}`,
      request: {
        path: resolve(dirname(manifestPath), entry.path),
        expectedSha256: entry.sha256,
        delayFirstAttempt: index === 0,
      },
    })),
  });
  const active = await waitFor(() => supervisor.activeProcesses()[0], 2_000);
  process.kill(active.pid, "SIGKILL");
  const finalJob = await supervisor.waitForJob(job.jobId, 10_000);
  const items = index.jobItems(job.jobId);
  const attempts = index.jobAttempts(job.jobId);
  const summaries = [];
  for (let position = 0; position < items.length; position += 1) {
    const item = items[position];
    assert.equal(item.state, "completed");
    const result = JSON.parse(await readFile(service.artifacts.objectPath(item.resultKey), "utf8"));
    assert.equal(result.sha256, selected[position].sha256);
    summaries.push(result);
  }
  assert.equal(items[0].attemptCount, 2);
  assert.deepEqual(items.slice(1).map((item) => item.attemptCount), [1, 1]);
  assert.equal(attempts.filter((attempt) => attempt.state === "failed").length, 1);

  const report = {
    schemaVersion: 1,
    kind: "worker-supervisor-validation",
    fixture: "HwWallet modules CFG",
    sourceManifest: manifestPath,
    sourceSnapshotId: manifest.snapshotId,
    sourceFunctionCount: manifest.functions.length,
    killedAttemptPid: active.pid,
    job: finalJob,
    items,
    attempts,
    summaries,
    assertions: {
      killedItemRetried: true,
      completedResultsPreserved: true,
      remainingItemsContinued: true,
      hashesMatchManifest: true,
    },
  };
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({ outputPath, jobId: job.jobId, states: items.map((item) => item.state),
    attempts: items.map((item) => item.attemptCount) }, null, 2)}\n`);
} finally {
  await supervisor.stop();
  index.close();
  await service.close();
  await rm(projectPath, { recursive: true, force: true });
}

async function waitFor(operation, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = operation();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for worker process");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
