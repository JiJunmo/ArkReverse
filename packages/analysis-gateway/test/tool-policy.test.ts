import assert from "node:assert/strict";
import test from "node:test";
import { PluginError, type PluginCapability } from "@arkreverse/plugin-sdk";
import { ToolPolicy } from "../src/index.js";

const policy = new ToolPolicy();
const identity = { attachmentEpoch: "epoch-1", snapshotId: "snap-1" };
const allCapabilities: readonly PluginCapability[] = [
  "project.read",
  "source.generate",
  "navigation.open",
  "plugin.storage",
  "models.invoke",
];

function context(tool: string, overrides: Partial<Parameters<ToolPolicy["assertInvocation"]>[0]> = {}) {
  return {
    tool,
    args: {},
    capabilities: allCapabilities,
    identity,
    active: identity,
    ...overrides,
  };
}

test("tool policy resolves declared capabilities per tool", () => {
  assert.equal(policy.assertInvocation(context("arkreverse_get_app_info")), "arkreverse_get_app_info");
  assert.equal(policy.assertInvocation(context("arkreverse_get_function")), "arkreverse_get_function");
  assert.throws(
    () => policy.assertInvocation(context("arkreverse_get_source_file", { capabilities: ["project.read"] })),
    (error: unknown) => error instanceof PluginError && error.code === "CAPABILITY_DENIED",
  );
});

test("tool policy rejects unknown and host-only tools", () => {
  assert.throws(
    () => policy.assertInvocation(context("exec_shell")),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => policy.assertInvocation(context("arkreverse_artifact_import")),
    (error: unknown) => error instanceof PluginError && error.code === "CAPABILITY_DENIED",
  );
});

test("tool policy pins attachment epoch and snapshot", () => {
  assert.throws(
    () => policy.assertInvocation(context("arkreverse_get_app_info", { active: undefined })),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_DETACHED",
  );
  assert.throws(
    () =>
      policy.assertInvocation(
        context("arkreverse_get_app_info", { active: { attachmentEpoch: "epoch-2", snapshotId: "snap-1" } }),
      ),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_DETACHED",
  );
  assert.throws(
    () =>
      policy.assertInvocation(
        context("arkreverse_get_app_info", { active: { attachmentEpoch: "epoch-1", snapshotId: "snap-2" } }),
      ),
    (error: unknown) => error instanceof PluginError && error.code === "SNAPSHOT_CHANGED",
  );
});

test("tool policy honours per-run allowlists and payload limits", () => {
  const restricted = new ToolPolicy({ allowedTools: ["arkreverse_get_app_info"], maxPayloadBytes: 32 });
  assert.doesNotThrow(() => restricted.assertInvocation(context("arkreverse_get_app_info")));
  assert.throws(
    () => restricted.assertInvocation(context("arkreverse_search")),
    (error: unknown) => error instanceof PluginError && error.code === "CAPABILITY_DENIED",
  );
  assert.throws(
    () => restricted.assertInvocation(context("arkreverse_get_app_info", { args: { text: "x".repeat(64) } })),
    (error: unknown) => error instanceof PluginError && error.code === "PAYLOAD_TOO_LARGE",
  );
});
