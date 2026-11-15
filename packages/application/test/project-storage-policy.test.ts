import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkProjectDisk,
  executeProjectCleanup,
  measureProjectStorage,
  planProjectCleanup,
  type StorageLayoutInput,
} from "../src/index.js";

const pipelineId = "12345678-1234-1234-1234-123456789abc";
const occurrenceId = "abcdefab-1234-1234-1234-abcdefabcdef";

test("storage cleanup previews safely and keeps evidence required by standard mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-storage-policy-"));
  const abcRoot = join(root, "analyses", pipelineId, "abc", occurrenceId);
  try {
    await mkdir(abcRoot, { recursive: true });
    await Promise.all([
      put(join(root, "objects/sha256/input"), 11),
      put(join(root, "index.sqlite"), 13),
      put(join(root, "analyses", pipelineId, "pipeline.json"), 17),
      put(join(abcRoot, "raw/manifest.json"), 19),
      put(join(abcRoot, "graph/manifest.json"), 23),
      put(join(abcRoot, "cfg/manifest.json"), 29),
      put(join(abcRoot, "sir/manifest.json"), 31),
      put(join(abcRoot, "source-units.json"), 33),
      put(join(abcRoot, "source-project/manifest.json"), 37),
      put(join(abcRoot, ".attempts/retry/partial.json"), 41),
    ]);
    const incomplete = layout(root, false);
    const refused = await planProjectCleanup(incomplete, "standard");
    assert.equal(refused.allowed, false);
    assert.ok(refused.actions.some((item) => item.category === "sir"));
    const notExecuted = await executeProjectCleanup(incomplete, "standard");
    assert.equal(notExecuted.reclaimedBytes, 0);
    await access(join(abcRoot, "sir/manifest.json"));

    const debug = await executeProjectCleanup(incomplete, "debug");
    assert.equal(debug.allowed, true);
    await assert.rejects(access(join(abcRoot, ".attempts")));

    const preview = await planProjectCleanup(layout(root, true), "standard");
    assert.equal(preview.allowed, true);
    assert.deepEqual(preview.actions.map((item) => item.category).sort(), ["cfg", "graph", "sir"]);
    await access(join(abcRoot, "sir/manifest.json"));

    const cleaned = await executeProjectCleanup(layout(root, true), "standard");
    assert.equal(cleaned.reclaimedBytes, cleaned.reclaimableBytes);
    await Promise.all([
      assert.rejects(access(join(abcRoot, "graph"))),
      assert.rejects(access(join(abcRoot, "cfg"))),
      assert.rejects(access(join(abcRoot, "sir"))),
      access(join(abcRoot, "raw/manifest.json")),
      access(join(abcRoot, "source-units.json")),
      access(join(abcRoot, "source-project/manifest.json")),
    ]);

    const measurement = await measureProjectStorage(layout(root, true));
    assert.ok(measurement.totalBytes > 0);
    assert.ok(measurement.availableBytes > 0);
    assert.ok(measurement.categories.some((item) => item.name === "raw"));
    assert.ok(measurement.categories.some((item) => item.name === "source-units"));
    assert.ok(measurement.categories.some((item) => item.name === "source"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("disk check blocks a stage before exceeding the configured project limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-storage-limit-"));
  try {
    await put(join(root, "project.json"), 128);
    const result = await checkProjectDisk(layout(root, false), {
      mode: "standard", minimumFreeBytes: 0, maximumProjectBytes: 1024,
    }, "sir", 64);
    assert.equal(result.allowed, false);
    assert.match(result.reason ?? "", /configured limit/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function layout(root: string, completed: boolean): StorageLayoutInput {
  return { projectRoot: root, pipelineId, occurrenceIds: [occurrenceId], completed };
}

async function put(path: string, bytes: number): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, Buffer.alloc(bytes, 0x61));
}
