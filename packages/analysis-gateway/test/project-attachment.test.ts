import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { AttachmentRegistry } from "../src/index.js";

const attachment = { projectHandle: "handle-1", attachmentEpoch: "epoch-1", snapshotId: "snap-1" };

test("attachments expose the active identity and validate stale epochs", () => {
  const registry = new AttachmentRegistry();
  assert.equal(registry.current(), undefined);
  registry.attach(attachment);
  assert.deepEqual(registry.current(), attachment);
  assert.doesNotThrow(() => registry.assertActive({ attachmentEpoch: "epoch-1", snapshotId: "snap-1" }));
  assert.throws(
    () => registry.assertActive({ attachmentEpoch: "epoch-0", snapshotId: "snap-1" }),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_DETACHED",
  );
  assert.throws(
    () => registry.assertActive({ attachmentEpoch: "epoch-1", snapshotId: "snap-2" }),
    (error: unknown) => error instanceof PluginError && error.code === "SNAPSHOT_CHANGED",
  );
});

test("analysis leases block project mutations until released", () => {
  const registry = new AttachmentRegistry();
  registry.attach(attachment);
  const release = registry.acquireLease({ attachmentEpoch: "epoch-1", snapshotId: "snap-1" });
  assert.equal(registry.leaseCount, 1);
  assert.throws(
    () => registry.assertMutable("import"),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_BUSY",
  );
  release();
  release();
  assert.equal(registry.leaseCount, 0);
  assert.doesNotThrow(() => registry.assertMutable("import"));
});

test("detach invalidates leases and new attachments require an idle registry", () => {
  const registry = new AttachmentRegistry();
  registry.attach(attachment);
  const release = registry.acquireLease({ attachmentEpoch: "epoch-1", snapshotId: "snap-1" });
  assert.throws(
    () => registry.attach({ projectHandle: "handle-2", attachmentEpoch: "epoch-2", snapshotId: "snap-2" }),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_BUSY",
  );
  registry.detach("epoch-1");
  assert.equal(registry.current(), undefined);
  assert.throws(
    () => registry.assertActive({ attachmentEpoch: "epoch-1", snapshotId: "snap-1" }),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_DETACHED",
  );
  release();
  registry.attach({ projectHandle: "handle-2", attachmentEpoch: "epoch-2", snapshotId: "snap-2" });
  assert.equal(registry.current()?.projectHandle, "handle-2");
});
