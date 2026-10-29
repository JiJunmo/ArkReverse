import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RecentProjectsStore } from "../src/main/recent-projects.js";

test("stores a bounded, de-duplicated recent project list", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-desktop-recent-"));
  try {
    const path = join(root, "recent.json");
    const store = new RecentProjectsStore(path, 2);
    assert.deepEqual(await store.list(), []);
    await store.add(join(root, "One.arkr"));
    await store.add(join(root, "Two.arkr"));
    await store.add(join(root, "One.arkr"));
    assert.deepEqual(await store.list(), [join(root, "One.arkr"), join(root, "Two.arkr")]);
    await store.remove(join(root, "One.arkr"));
    assert.deepEqual(await store.list(), [join(root, "Two.arkr")]);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [join(root, "Two.arkr")]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("treats a corrupt recent-project file as empty", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-desktop-corrupt-"));
  try {
    const path = join(root, "recent.json"); await writeFile(path, "not-json");
    assert.deepEqual(await new RecentProjectsStore(path).list(), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
