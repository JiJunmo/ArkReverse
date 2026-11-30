import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProjectService } from "@arkreverse/application";
import { ProjectLibrary, assertProjectCanBeTrashed, projectDiskUsage, projectNeedsRetentionChoice,
  setProjectRetention } from "../src/main/project-library.js";

async function project(path: string, id: string) {
  await mkdir(path, { recursive: true }); await writeFile(join(path, "project.json"), JSON.stringify({ projectId: id, name: id }));
}

test("project catalogue survives restart, keeps more than eight projects and discovers old central projects", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-library-"));
  try {
    const file = join(root, "library.json"), library = new ProjectLibrary(file);
    const paths = [];
    for (let i = 0; i < 12; i++) { const path = join(root, `${i}.arkr`); paths.push(path); await project(path, String(i)); }
    await Promise.all(paths.map(path => library.add(path)));
    const legacy = join(root, "old", "hidden.arkr"); await project(legacy, "legacy");
    await writeFile(join(root, "unusable-legacy-root"), "not a directory");
    await library.discover([], join(root, "unusable-legacy-root"));
    await library.discover([], join(root, "old"));
    const reopened = new ProjectLibrary(file); assert.equal((await reopened.list()).length, 13);
    await rename(paths[0]!, `${paths[0]!}.moved`);
    assert.equal((await reopened.require(paths[0]!)).available, false);
    await assert.rejects(reopened.require(join(root, "unknown")), /未登记/);
    await reopened.remove(paths[0]!); assert.equal((await reopened.list()).length, 12);
    assert.equal((await reopened.require(legacy)).available, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("trash rejects live project owners but safely recovers a valid dead-process lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-trash-lock-")), path = join(root, "app.arkr");
  const owner = await ProjectService.create(path);
  try {
    const id = owner.manifest.projectId, lock = JSON.parse(await readFile(join(path, "project.lock"), "utf8"));
    await assert.rejects(assertProjectCanBeTrashed(path, id), /占用/);
    await owner.close();
    await writeFile(join(path, "project.lock"), JSON.stringify({ ...lock, pid: 2147483647 }));
    await assertProjectCanBeTrashed(path, id); await assert.rejects(access(join(path, "project.lock")));
  } finally { await owner.close(); await rm(root, { recursive: true, force: true }); }
});

test("retention choice persists; trash rejects locks, replacement identities and symlinks; size never follows links", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-retention-")), path = join(root, "app.arkr");
  try {
    await project(path, "owned"); assert.equal(await projectNeedsRetentionChoice(path), false);
    await setProjectRetention(path, "pending"); assert.equal(await projectNeedsRetentionChoice(path), true);
    await setProjectRetention(path, "keep"); assert.equal(await projectNeedsRetentionChoice(path), false);
    await assertProjectCanBeTrashed(path, "owned");
    await writeFile(join(path, "project.lock"), "occupied"); await assert.rejects(assertProjectCanBeTrashed(path, "owned"), /占用/);
    await rm(join(path, "project.lock")); await assert.rejects(assertProjectCanBeTrashed(path, "other"), /身份/);
    try {
      await symlink(root, join(path, "external"), process.platform === "win32" ? "junction" : undefined);
      const usage = await projectDiskUsage(path);
      assert.ok(usage.bytes > 0); assert.equal(usage.complete, false);
      await symlink(path, join(root, "alias.arkr"), process.platform === "win32" ? "junction" : undefined);
      await assert.rejects(assertProjectCanBeTrashed(join(root, "alias.arkr"), "owned"), /符号链接/);
    } catch (error) {
      if (!(process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")) throw error;
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
