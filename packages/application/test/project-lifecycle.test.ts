import assert from "node:assert/strict";
import { mkdtemp, readFile, mkdir, rename, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ProjectService, ProjectImportService, ProjectCleanupService, trashProjectDirectory,
  inputContentIdentity, TaskScheduler, archiveSourceExport, LightweightProjectPreparationService } from "../src/index.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("project identity is content based; same-path updates and mixed inputs cannot replace results", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-input-policy-"));
  const path = join(root, "entry.hap"); await writeFile(path, "first");
  const project = await ProjectService.create(join(root, "app.arkr"));
  try {
    const policy = new ProjectImportService(project);
    assert.equal((await policy.assertInput(path)).decision, "new");
    const imported = await project.importFile(path, { mediaKind: "application/vnd.harmony.hap" });
    await project.importBytes(Buffer.from("nested"), "entry.hap!/ets/modules.abc", {
      parentOccurrenceId: imported.occurrence.occurrenceId, mediaKind: "application/vnd.ark.abc" });
    assert.equal((await policy.assertInput(path)).decision, "same-input");
    const other = join(root, "moved.hap"); await writeFile(other, "first");
    assert.equal((await policy.assertInput(other)).decision, "same-input");
    const state = await project.state(); await writeFile(path, "updated");
    await assert.rejects(policy.assertInput(path), /新项目|不同/); assert.deepEqual(await project.state(), state);
    await project.importFile(path, { mediaKind: "application/vnd.harmony.hap" });
    await assert.rejects(policy.assertInput(path), /多个顶层/);
    assert.notEqual(await inputContentIdentity(path), imported.artifact.artifactId);
  } finally { await project.close(); await rm(root, { recursive: true, force: true }); }
});

test("mixed-project browsing does not acquire a second writer or recover the existing writer's runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-mixed-readonly-"));
  const writer = await ProjectService.create(join(root, "legacy.arkr"));
  try {
    await writer.importBytes(Buffer.from("app-a"), "a.hap", { mediaKind: "application/vnd.harmony.hap" });
    await writer.importBytes(Buffer.from("app-b"), "b.hap", { mediaKind: "application/vnd.harmony.hap" });
    const run = await writer.beginRun({ kind: "legacy-operation" });
    const lock = await readFile(join(writer.root, "project.lock"), "utf8");
    const browser = await ProjectService.openForAnalysis(writer.root);
    try { assert.equal(browser.readOnly, true); assert.equal((await browser.runs())[0]!.status, "running"); }
    finally { await browser.close(); }
    assert.equal(await readFile(join(writer.root, "project.lock"), "utf8"), lock);
    await writer.cancelRun(run.runId);
  } finally { await writer.close(); await rm(root, { recursive: true, force: true }); }
});

test("changing the input during staging cannot bind a different artifact or publish a mixed context", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-input-staging-")), input = join(root, "input.abc");
  await writeFile(input, "first"); const project = await ProjectService.create(join(root, "app.arkr"));
  const put = project.artifacts.putFile.bind(project.artifacts);
  project.artifacts.putFile = async path => { await writeFile(path, "changed during import"); return put(path); };
  try {
    await assert.rejects(new LightweightProjectPreparationService(project).prepare({ inputPath: input, workerPath: "/not-launched" }), /INPUT_CHANGED/);
    assert.equal((await project.state()).occurrences.length, 0);
    assert.equal((await project.runs())[0]!.status, "failed");
    await assert.rejects(access(join(project.root, ".arkreverse", "headless-context.json")));
  } finally { await project.close(); await rm(root, { recursive: true, force: true }); }
});

test("cleanup preserves transitive/current/index roots and refuses stale or modified plans", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-gc-roots-"));
  const project = await ProjectService.create(join(root, "app.arkr")), index = await project.openIndex();
  try {
    const input = await project.importBytes(Buffer.from("input"), "input.abc", { mediaKind: "application/vnd.ark.abc" });
    const child = await project.importBytes(Buffer.from("child"), "arkreverse:child", { mediaKind: "application/vnd.arkreverse.context+json" });
    const parent = await project.importBytes(Buffer.from(JSON.stringify({ child: child.artifact.artifactId })), "arkreverse:parent", { mediaKind: "application/vnd.arkreverse.context+json" });
    const orphan = await project.importBytes(Buffer.from("orphan"), "arkreverse:orphan", { mediaKind: "application/vnd.arkreverse.context+json" });
    const indexedConfig = await project.importBytes(Buffer.from("indexed config"), "arkreverse:index-config", { mediaKind: "application/vnd.arkreverse.context+json" });
    index.upsertArtifact(input.artifact);
    index.resetAnalysisRun({ runKey: "legacy-analysis", artifactId: input.artifact.artifactId,
      backendBuildId: "fixture", configObject: indexedConfig.artifact.artifactId, status: "complete" });
    await mkdir(join(project.root, ".arkreverse"), { recursive: true });
    await writeFile(join(project.root, ".arkreverse", "headless-context.json"), JSON.stringify({ parent: parent.artifact.artifactId }));
    index.setAnnotation({ entityKey: "exact-function", artifactId: input.artifact.artifactId,
      entityKind: "function", originalEntityId: "1" }, "comment", "keep user notes");
    const service = new ProjectCleanupService(project, index);
    const plan = await service.preview(); assert.deepEqual(plan.files.map(file => file.artifactId), [orphan.artifact.artifactId]);
    await writeFile(join(project.root, ".arkreverse", "extra.json"), JSON.stringify({ newRoot: orphan.artifact.artifactId }));
    await assert.rejects(service.execute(plan.planId, plan.digest), /changed/);
    await rm(join(project.root, ".arkreverse", "extra.json"));
    const fresh = await service.preview();
    const planPath = join(project.root, ".arkreverse", "cleanup-plans", `${fresh.planId}.json`);
    await writeFile(planPath, JSON.stringify({ ...fresh, reclaimableBytes: 999 }));
    await assert.rejects(service.execute(fresh.planId, fresh.digest), /changed/);
    const confirmed = await service.preview(); await service.execute(confirmed.planId, confirmed.digest);
    await assert.rejects(access(project.artifacts.objectPath(orphan.artifact.artifactId)));
    for (const artifact of [input, parent, child, indexedConfig]) await project.artifacts.verify(artifact.artifact);
    assert.equal(index.annotationSnapshot().annotations[0]!.value, "keep user notes");
    const active = await project.beginRun({ kind: "preparation" }); await assert.rejects(service.preview(), /active/);
    await project.cancelRun(active.runId);
  } finally { index.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});

test("interrupted cleanup restores uncommitted moves, while project trash preserves the complete directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-gc-recovery-")), path = join(root, "app.arkr");
  let project = await ProjectService.create(path); const index = await project.openIndex();
  try {
    const orphan = await project.artifacts.putBytes(Buffer.from("recover me"));
    const plan = await new ProjectCleanupService(project, index).preview(); assert.equal(plan.files.length, 1);
    const quarantine = join(path, ".arkreverse", "cleanup-quarantine", plan.planId, plan.files[0]!.path);
    await mkdir(dirname(quarantine), { recursive: true }); await rename(project.artifacts.objectPath(orphan.artifactId), quarantine);
    await mkdir(join(path, ".arkreverse", "cleanup-reports"), { recursive: true });
    await writeFile(join(path, ".arkreverse", "cleanup-reports", `${plan.planId}.json`), JSON.stringify({ status: "moving", plan }));
    index.close(); await project.close(); project = await ProjectService.open(path);
    await project.artifacts.verify(orphan);
    await assert.rejects(trashProjectDirectory(path, project.manifest.projectId, join(root, "trash")), /Close/);
    const id = project.manifest.projectId; await project.close();
    const trashed = await trashProjectDirectory(path, id, join(root, "trash"));
    assert.equal(JSON.parse(await readFile(join(trashed.destination, "project.json"), "utf8")).projectId, id);
    await assert.rejects(access(path));
  } finally { await project.close(); await rm(root, { recursive: true, force: true }); }
});

test("cleanup recovery recognizes a committed state even if the journal update was interrupted", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-gc-commit-window-")), path = join(root, "app.arkr");
  let project = await ProjectService.create(path); const index = await project.openIndex();
  try {
    const orphan = await project.importBytes(Buffer.from("unused"), "arkreverse:unused", { mediaKind: "application/vnd.arkreverse.context+json" });
    const plan = await new ProjectCleanupService(project, index).preview(); assert.equal(plan.files.length, 1);
    const quarantine = join(path, ".arkreverse", "cleanup-quarantine", plan.planId, plan.files[0]!.path);
    await mkdir(dirname(quarantine), { recursive: true }); await rename(project.artifacts.objectPath(orphan.artifact.artifactId), quarantine);
    await mkdir(join(path, ".arkreverse", "cleanup-reports"), { recursive: true });
    await writeFile(join(path, ".arkreverse", "cleanup-reports", `${plan.planId}.json`), JSON.stringify({ status: "moving", plan }));
    await project.pruneUnreferencedArtifacts(plan.stateRevision, [orphan.artifact.artifactId]);
    index.close(); await project.close(); project = await ProjectService.open(path);
    await assert.rejects(access(quarantine)); await assert.rejects(access(project.artifacts.objectPath(orphan.artifact.artifactId)));
    assert.equal((await project.state()).artifacts[orphan.artifact.artifactId], undefined);
  } finally { await project.close(); await rm(root, { recursive: true, force: true }); }
});

test("scheduler prioritizes interactive queries and one waiter cannot cancel shared work", async () => {
  const scheduler = new TaskScheduler(1); const order: string[] = []; let release!: () => void;
  const first = scheduler.run("first", "a", 2, async () => { await new Promise<void>(resolve => { release = resolve; }); order.push("first"); });
  await new Promise(resolve => setImmediate(resolve));
  const bulk = scheduler.run("bulk", "a", 2, async () => { order.push("bulk"); });
  const query = scheduler.run("query", "a", 0, async () => { order.push("query"); });
  release(); await Promise.all([first, bulk, query]); assert.deepEqual(order, ["first", "query", "bulk"]);
  const abort = new AbortController(); let finish!: () => void;
  const action = async (signal: AbortSignal) => { await new Promise<void>(resolve => { finish = resolve; }); assert.equal(signal.aborted, false); return 42; };
  const cancelled = scheduler.run("shared", "b", 0, action, abort.signal);
  const retained = scheduler.run("shared", "b", 0, action);
  await new Promise(resolve => setImmediate(resolve)); abort.abort(new Error("one viewer left"));
  await assert.rejects(cancelled, /one viewer/); finish(); assert.equal(await retained, 42); await scheduler.close();
});

test("streaming export archive retains long Unicode paths and contents", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-tar-"));
  try {
    const directory = join(root, "sources"), name = `${"中文目录".repeat(15)}/Entry.js`;
    await mkdir(dirname(join(directory, name)), { recursive: true }); await writeFile(join(directory, name), "export const value = 42;\n");
    const archive = join(root, "result.tar.gz"); await archiveSourceExport(directory, archive);
    const { stdout } = await promisify(execFile)("tar", ["-xOzf", archive, name]);
    assert.equal(stdout, "export const value = 42;\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});
