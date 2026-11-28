import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { atomicWriteJson, readTextFileWithRetry, retryWindowsTransientFs } from "../src/atomic-file.js";

test("retryWindowsTransientFs retries transient Windows sharing errors and succeeds", async () => {
  const codes = ["EPERM", "EBUSY", "EACCES"] as const;
  let attempts = 0;
  const result = await retryWindowsTransientFs(async () => {
    const code = codes[attempts];
    attempts += 1;
    if (code !== undefined) {
      const error = Object.assign(new Error(`transient ${code}`), { code });
      throw error;
    }
    return "ok";
  }, { platform: "win32", delaysMs: [1, 1, 1, 1] });
  assert.equal(result, "ok");
  assert.equal(attempts, 4);
});

test("retryWindowsTransientFs does not retry non-transient errors or non-Windows platforms", async () => {
  let enoentAttempts = 0;
  await assert.rejects(
    retryWindowsTransientFs(async () => {
      enoentAttempts += 1;
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }, { platform: "win32", delaysMs: [1, 1] }),
    /missing/,
  );
  assert.equal(enoentAttempts, 1);

  let posixAttempts = 0;
  await assert.rejects(
    retryWindowsTransientFs(async () => {
      posixAttempts += 1;
      throw Object.assign(new Error("eperm"), { code: "EPERM" });
    }, { platform: "darwin", delaysMs: [1, 1] }),
    /eperm/,
  );
  assert.equal(posixAttempts, 1);
});

test("atomicWriteJson and readTextFileWithRetry handle rapid concurrent writes and reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-atomic-file-"));
  const target = join(root, "pipeline.json");
  try {
    await atomicWriteJson(target, { step: 0 });
    let writing = true;
    const reader = (async () => {
      let reads = 0;
      while (writing) {
        const parsed = JSON.parse(await readTextFileWithRetry(target)) as { step: number };
        assert.equal(typeof parsed.step, "number");
        reads += 1;
      }
      return reads;
    })();
    for (let step = 1; step <= 25; step += 1) {
      await atomicWriteJson(target, { step });
    }
    writing = false;
    const reads = await reader;
    assert.ok(reads >= 1);
    assert.deepEqual(JSON.parse(await readTextFileWithRetry(target)), { step: 25 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
