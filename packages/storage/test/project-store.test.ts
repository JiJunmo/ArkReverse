import assert from "node:assert/strict";
import { hostname } from "node:os";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  ProjectLockError,
  ProjectStore,
  StorageError,
  projectLayout,
  type AnalysisRunRecord,
  type ProjectLockRecord,
} from "../src/index.js";

test("project identity persists and a second writer is refused", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-project-"));
  const path = join(parent, "sample.arkr");
  try {
    const first = await ProjectStore.create(path, { name: "Sample", createdBy: "test" });
    const projectId = first.manifest.projectId;
    await assert.rejects(() => ProjectStore.open(path), (error: unknown) => {
      assert.ok(error instanceof ProjectLockError);
      return true;
    });
    await first.close();

    const reopened = await ProjectStore.open(path);
    assert.equal(reopened.manifest.projectId, projectId);
    assert.equal(reopened.manifest.name, "Sample");
    await reopened.close();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("a read-only project session can coexist with the writer and cannot mutate state", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-project-readonly-"));
  const path = join(parent, "sample.arkr");
  try {
    const writer = await ProjectStore.create(path, { name: "Shared" });
    const reader = await ProjectStore.open(path, { readOnly: true });
    assert.equal(reader.readOnly, true);
    assert.equal(reader.manifest.projectId, writer.manifest.projectId);
    assert.equal((await reader.readState()).revision, 0);
    await assert.rejects(reader.beginRun({ kind: "forbidden" }), (error: unknown) =>
      error instanceof StorageError && error.code === "PROJECT_READ_ONLY");
    await reader.close();
    await writer.beginRun({ kind: "writer-still-active" });
    await writer.close();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("run history is durable and unfinished work becomes interrupted", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-runs-"));
  const path = join(parent, "sample.arkr");
  try {
    const project = await ProjectStore.create(path);
    const run = await project.beginRun({ kind: "raw-analysis", config: { profile: "test" } });
    await project.close();

    const reopened = await ProjectStore.open(path);
    const recovered = await reopened.readRun(run.runId);
    assert.equal(recovered.status, "interrupted");
    assert.equal(recovered.interruption?.reason, "project-session-closed");
    await assert.rejects(() => reopened.finishRun(run.runId, "completed"), (error: unknown) => {
      assert.equal((error as StorageError).code, "RUN_NOT_ACTIVE");
      return true;
    });
    await reopened.close();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("a confirmed dead lock is archived and stale running records are recovered", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-recovery-"));
  const path = join(parent, "sample.arkr");
  try {
    const project = await ProjectStore.create(path);
    const run = await project.beginRun({ kind: "graph-analysis" });
    const layout = projectLayout(path);
    await project.close();

    const runPath = join(layout.runs, `${run.runId}.json`);
    const running = JSON.parse(await readFile(runPath, "utf8")) as AnalysisRunRecord;
    await writeFile(runPath, `${JSON.stringify({ ...running, status: "running", completedAt: undefined, interruption: undefined }, null, 2)}\n`);
    const staleLock: ProjectLockRecord = {
      schemaVersion: 1,
      projectId: project.manifest.projectId,
      hostname: hostname(),
      pid: 2_147_483_647,
      processStartId: "definitely-dead",
      sessionId: "dead-session",
      acquiredAt: new Date(0).toISOString(),
    };
    await writeFile(layout.lock, `${JSON.stringify(staleLock, null, 2)}\n`);

    const recoveredProject = await ProjectStore.open(path);
    const recovered = await recoveredProject.readRun(run.runId);
    assert.equal(recovered.status, "interrupted");
    assert.equal(recovered.interruption?.reason, "stale-session");
    assert.ok((await readdir(layout.logs)).some((name) => name.startsWith("stale-lock-")));
    await recoveredProject.close();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("opening a newer project schema fails before a write lock is created", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-schema-"));
  const path = join(parent, "future.arkr");
  try {
    await writeFile(path, "", { flag: "wx" }).catch(async () => {
      // Kept only for platforms with unusual temporary directory behavior.
    });
    await rm(path, { force: true });
    await import("node:fs/promises").then(({ mkdir }) => mkdir(path));
    await writeFile(join(path, "project.json"), JSON.stringify({ schemaVersion: 99 }));
    await assert.rejects(() => ProjectStore.open(path), (error: unknown) => {
      assert.equal((error as StorageError).code, "PROJECT_SCHEMA_NEWER");
      return true;
    });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("schema zero is backed up and migrated while holding the project lock", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-migration-"));
  const path = join(parent, "legacy.arkr");
  try {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path);
    await writeFile(join(path, "project.json"), `${JSON.stringify({ schemaVersion: 0, name: "Legacy" }, null, 2)}\n`);
    const project = await ProjectStore.open(path);
    assert.equal(project.manifest.schemaVersion, 1);
    assert.equal(project.manifest.name, "Legacy");
    const backups = await readdir(join(path, "migration-backups"));
    assert.equal(backups.length, 1);
    assert.equal(JSON.parse(await readFile(join(path, "migration-backups", backups[0]!, "project.json"), "utf8")).schemaVersion, 0);
    await project.close();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
