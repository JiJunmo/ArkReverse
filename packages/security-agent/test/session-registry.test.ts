import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { SessionRegistry } from "../src/index.js";

const identity = {
  snapshotId: "snap-1",
  modelProfileRevision: "profile-1",
  promptVersion: "prompt-1",
};

test("session registry keeps a stable thread for identical identity", () => {
  const registry = new SessionRegistry();
  const first = registry.ensure({ ...identity, sessionKey: "EntryAbility:component", taskId: "task-1", role: "component" });
  const second = registry.ensure({ ...identity, sessionKey: "EntryAbility:component", taskId: "task-1", role: "component" });
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(first.threadId, second.threadId);
  assert.equal(first.epoch, 0);
  assert.equal(registry.get("EntryAbility:component")?.sessionId, first.sessionId);
});

test("identity changes bump the epoch and thread without losing the logical key", () => {
  const registry = new SessionRegistry();
  const first = registry.ensure({ ...identity, sessionKey: "EntryAbility:component", taskId: "task-1", role: "component" });
  const changed = registry.ensure({
    ...identity,
    snapshotId: "snap-2",
    sessionKey: "EntryAbility:component",
    taskId: "task-1",
    role: "component",
  });
  assert.equal(changed.epoch, 1);
  assert.notEqual(changed.sessionId, first.sessionId);
  assert.notEqual(changed.threadId, first.threadId);
  assert.equal(changed.branchReason, "identity-changed");
  assert.equal(registry.get("EntryAbility:component")?.sessionId, changed.sessionId);
});

test("forked sessions keep the parent link for auditing", () => {
  const registry = new SessionRegistry();
  const parent = registry.ensure({ ...identity, sessionKey: "EntryAbility:component", taskId: "task-1", role: "component" });
  const child = registry.fork(parent.sessionId, {
    ...identity,
    sessionKey: "EntryAbility:verifier:risk-1",
    taskId: "task-1",
    role: "verifier",
    branchReason: "verify-risk-1",
  });
  assert.equal(child.parentSessionId, parent.sessionId);
  assert.equal(child.branchReason, "verify-risk-1");
  assert.notEqual(child.threadId, parent.threadId);
});

test("checkpoint, summary and committed sequence are tracked independently", () => {
  const registry = new SessionRegistry();
  const session = registry.ensure({ ...identity, sessionKey: "k", taskId: "task-1", role: "component" });
  registry.setCheckpoint(session.sessionId, "checkpoint-1");
  registry.setSummary(session.sessionId, "summary-1");
  registry.markCommitted(session.sessionId, 4);
  registry.markCommitted(session.sessionId, 2);
  const updated = registry.require(session.sessionId);
  assert.equal(updated.checkpointRef, "checkpoint-1");
  assert.equal(updated.activeSummaryId, "summary-1");
  assert.equal(updated.lastCommittedMessageSeq, 4);
  assert.throws(
    () => registry.require("missing"),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});
