import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ProjectAnalysisPipeline, ProjectService, projectAnalysisMemoryLimits, type WorkerDefinition } from "../src/index.js";

const workerPath = fileURLToPath(new URL("../../test/fixtures/project-pipeline-worker.mjs", import.meta.url));

test("project pipeline memory limits scale conservatively with the Mac", () => {
  assert.deepEqual(projectAnalysisMemoryLimits(8 * 1024 ** 3), {
    perWorkerRssLimitBytes: 2 * 1024 ** 3, totalRssLimitBytes: 4 * 1024 ** 3,
  });
  assert.deepEqual(projectAnalysisMemoryLimits(24 * 1024 ** 3), {
    perWorkerRssLimitBytes: 4 * 1024 ** 3, totalRssLimitBytes: 8 * 1024 ** 3,
  });
});

test("project pipeline persists import, stage jobs, profile selection, and idempotent completion", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-pipeline-"));
  const projectPath = join(parent, "sample.arkr");
  const inputPath = join(parent, "sample.abc");
  const bytes = Buffer.alloc(64); bytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0]); bytes.set([24, 0, 0, 0], 12);
  await writeFile(inputPath, bytes);
  const service = await ProjectService.create(projectPath, { name: "Pipeline Test" });
  const index = await service.openIndex();
  const options = { workerDefinition: fakeWorkerDefinition(), supervisor: { maxConcurrency: 1 },
    storagePolicy: { mode: "debug" as const, minimumFreeBytes: 0 } };
  let pipeline = await ProjectAnalysisPipeline.create(service, index, inputPath, options);
  try {
    const prepared = await pipeline.prepare();
    assert.equal(prepared.state, "pending");
    assert.equal(prepared.stages[0]?.state, "completed");
    assert.equal(prepared.stages[1]?.state, "pending");
    assert.equal(prepared.abcArtifacts.length, 1);
    assert.equal(prepared.abcArtifacts[0]?.artifactId, prepared.root.artifactId);

    const completed = await pipeline.run();
    assert.equal(completed.state, "completed");
    assert.ok(completed.stages.every((stage) => stage.state === "completed"));
    assert.equal(completed.abcArtifacts[0]?.abcVersion, "24.0.0.0");
    assert.equal(completed.abcArtifacts[0]?.profileId, "openharmony-7.0-release-p0");
    assert.equal(index.jobs().length, 10);
    assert.equal(index.counts().artifacts, 1);

    await pipeline.close();
    pipeline = await ProjectAnalysisPipeline.open(service, index, completed.pipelineId, options);
    const rerun = await pipeline.run();
    assert.equal(rerun.state, "completed");
    assert.equal(index.jobs().length, 10);
    const listed = await ProjectAnalysisPipeline.list(service);
    assert.equal(listed[0]?.pipelineId, completed.pipelineId);
  } finally {
    await pipeline.close();
    index.close();
    await service.close();
    await rm(parent, { recursive: true, force: true });
  }
});

test("project pipeline resumes an interrupted persisted stage without duplicating completed stages", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-pipeline-resume-"));
  const projectPath = join(parent, "resume.arkr");
  const inputPath = join(parent, "resume.abc");
  const bytes = Buffer.alloc(64); bytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0]); bytes.set([24, 0, 0, 0], 12);
  await writeFile(inputPath, bytes);
  const service = await ProjectService.create(projectPath, { name: "Resume Test" });
  const index = await service.openIndex();
  const delayed = { workerDefinition: fakeWorkerDefinition("raw"), supervisor: { maxConcurrency: 1 },
    storagePolicy: { mode: "debug" as const, minimumFreeBytes: 0 } };
  let pipeline = await ProjectAnalysisPipeline.create(service, index, inputPath, delayed);
  try {
    await pipeline.run({ throughStage: "profile" });
    const running = pipeline.run({ throughStage: "raw" });
    const runningJob = await waitFor(() => index.jobs(["running"]).find((job) => job.kind === "project-analysis-stage"), 2_000);
    await pipeline.close();
    await assert.rejects(running);
    assert.equal(index.job(runningJob.jobId)?.state, "interrupted");

    pipeline = await ProjectAnalysisPipeline.open(service, index, pipeline.manifest.pipelineId,
      { workerDefinition: fakeWorkerDefinition(), supervisor: { maxConcurrency: 1 } });
    const resumed = await pipeline.run({ throughStage: "raw" });
    assert.equal(resumed.stages.find((stage) => stage.name === "raw")?.state, "completed");
    assert.deepEqual(index.jobAttempts(runningJob.jobId).map((attempt) => attempt.state),
      ["interrupted", "completed"]);
    assert.equal(index.jobs().filter((job) => job.kind === "project-analysis-stage").length, 3);
  } finally {
    await pipeline.close();
    index.close();
    await service.close();
    await rm(parent, { recursive: true, force: true });
  }
});

test("project pipeline replaces a terminal failed stage job when resumed", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-pipeline-failed-resume-"));
  const projectPath = join(parent, "failed-resume.arkr");
  const inputPath = join(parent, "failed-resume.abc");
  const bytes = Buffer.alloc(64); bytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0]); bytes.set([24, 0, 0, 0], 12);
  await writeFile(inputPath, bytes);
  const service = await ProjectService.create(projectPath, { name: "Failed Resume Test" });
  const index = await service.openIndex();
  let pipeline = await ProjectAnalysisPipeline.create(service, index, inputPath,
    { workerDefinition: fakeWorkerDefinition(undefined, "raw"), supervisor: { maxConcurrency: 1 },
      storagePolicy: { mode: "debug", minimumFreeBytes: 0 } });
  try {
    await assert.rejects(pipeline.run({ throughStage: "raw" }), /controlled stage failure/);
    assert.match(pipeline.manifest.stages.find((stage) => stage.name === "raw")?.error?.message ?? "",
      /controlled stage failure/);
    const failedJobId = pipeline.manifest.stages.find((stage) => stage.name === "raw")?.jobId;
    await pipeline.close();

    pipeline = await ProjectAnalysisPipeline.open(service, index, pipeline.manifest.pipelineId,
      { workerDefinition: fakeWorkerDefinition(), supervisor: { maxConcurrency: 1 },
        storagePolicy: { mode: "debug", minimumFreeBytes: 0 } });
    const resumed = await pipeline.run({ throughStage: "raw" });
    const stage = resumed.stages.find((item) => item.name === "raw");
    assert.equal(stage?.state, "completed");
    assert.notEqual(stage?.jobId, failedJobId);
  } finally {
    await pipeline.close();
    index.close();
    await service.close();
    await rm(parent, { recursive: true, force: true });
  }
});

test("project pipeline migrates the legacy raw-graph stage to raw", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-pipeline-legacy-stage-"));
  const projectPath = join(parent, "legacy.arkr");
  const inputPath = join(parent, "legacy.abc");
  const bytes = Buffer.alloc(64); bytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0]); bytes.set([24, 0, 0, 0], 12);
  await writeFile(inputPath, bytes);
  const service = await ProjectService.create(projectPath, { name: "Legacy Stage Test" });
  const index = await service.openIndex();
  const options = { workerDefinition: fakeWorkerDefinition(), supervisor: { maxConcurrency: 1 },
    storagePolicy: { mode: "debug" as const, minimumFreeBytes: 0 } };
  let pipeline = await ProjectAnalysisPipeline.create(service, index, inputPath, options);
  try {
    const manifestPath = join(projectPath, "analyses", pipeline.manifest.pipelineId, "pipeline.json");
    await pipeline.close();
    const legacy = JSON.parse(await readFile(manifestPath, "utf8"));
    legacy.stages[2].name = "raw-graph";
    await writeFile(manifestPath, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");

    pipeline = await ProjectAnalysisPipeline.open(service, index, legacy.pipelineId, options);
    assert.equal(pipeline.manifest.stages[2]?.name, "raw");
    const completed = await pipeline.run({ throughStage: "raw" });
    assert.equal(completed.stages[2]?.state, "completed");
  } finally {
    await pipeline.close();
    index.close();
    await service.close();
    await rm(parent, { recursive: true, force: true });
  }
});

function fakeWorkerDefinition(delayFirstStage?: string, failStage?: string): WorkerDefinition {
  return {
    kind: "project-analysis-stage",
    executable: process.execPath,
    arguments: (request, context) => [workerPath, JSON.stringify({ ...request,
      ...(delayFirstStage === undefined ? {} : { delayFirstStage }),
      ...(failStage === undefined ? {} : { failStage }) }), String(context.attemptNumber)],
  };
}

async function waitFor<T>(operation: () => T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = operation(); if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for pipeline state");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
