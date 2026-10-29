import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { readTopLevelValues, streamTopLevelArray } from "../src/json-stream.js";

test("streaming JSON helpers select top-level values and yield arrays one object at a time", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-json-stream-"));
  const path = join(root, "large.json");
  try {
    await writeFile(path, JSON.stringify({ artifact: { id: "a", nested: [1, { value: "escaped \\\" value" }] },
      classes: [{ id: 1, name: "one" }, { id: 2, name: "two" }], ignored: [{ huge: true }],
      snapshotId: "sha256:test" }));
    const selected = await readTopLevelValues(path, ["artifact", "snapshotId"]);
    assert.deepEqual(selected.artifact, { id: "a", nested: [1, { value: "escaped \\\" value" }] });
    assert.equal(selected.snapshotId, "sha256:test");
    const classes = [];
    for await (const item of streamTopLevelArray(path, "classes")) classes.push(item);
    assert.deepEqual(classes, [{ id: 1, name: "one" }, { id: 2, name: "two" }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
