import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { StateDatabase, digestOf, riskFingerprint, riskIdFor, type RiskLocation } from "../src/index.js";

const runId = "run-1";
const taskId = "task-1";

function openMemory(): StateDatabase {
  const db = StateDatabase.open(":memory:");
  db.createRun({
    runId,
    projectId: "project-1",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    state: "analyzing",
    revision: 1,
    createdAt: new Date().toISOString(),
  });
  db.createComponent({
    taskId,
    runId,
    componentId: "component-1",
    state: "queued",
    roundsCompleted: 0,
    emptyStreak: 0,
  });
  return db;
}

function location(index: number): RiskLocation {
  return {
    snapshotId: "snap-1",
    artifactId: "artifact-1",
    functionEntityKey: `EntryAbility:method${index}`,
    pc: index * 4,
    operationKind: "file-read",
    dataRole: "read",
  };
}

test("phase acceptance rolls back risks, analysis and actions when receipt persistence fails", () => {
  const db = openMemory();
  const value = location(1);
  const fingerprint = riskFingerprint(value);
  const stepKey = "run-1:task-1:r1:trace:b1";
  assert.throws(() => db.commitPhase({ taskId,
    candidates: [{ ...value, runId, taskId, roundNo: 1, riskId: riskIdFor(fingerprint), fingerprint }],
    receipt: { stepKey, outcome: "complete", outputRef: null, endCheckpointRef: null,
      coverage: { validSearch: true, pendingWork: [] }, revision: 1 },
  }), /intent/);
  assert.deepEqual(db.getStagedRiskIds(taskId, 1), []);
  assert.deepEqual(db.listAnalysis(taskId), { traces: [], findings: [] });
  assert.equal(db.getAction(`action:${digestOf(stepKey)}`), undefined);
  db.close();
});

function stage(db: StateDatabase, roundNo: number, index: number): string {
  const fingerprint = riskFingerprint(location(index));
  const riskId = riskIdFor(fingerprint);
  const loc = location(index);
  db.stageRisk({
    runId,
    taskId,
    roundNo,
    riskId,
    fingerprint,
    artifactId: loc.artifactId,
    functionEntityKey: loc.functionEntityKey,
    pc: loc.pc,
    operationKind: loc.operationKind,
    dataRole: loc.dataRole,
  });
  return riskId;
}

function commit(db: StateDatabase, roundNo: number, validSearch = true, hasOutstandingWork = false) {
  return db.commitRound({
    runId,
    taskId,
    roundNo,
    validSearch,
    hasPendingWork: false,
    hasOutstandingWork,
    maxRounds: 12,
    emptyRoundsToStop: 2,
    maxAttemptsPerRound: 3,
  });
}

test("round commit reproduces [6,0,2,0,0] convergence", () => {
  const db = openMemory();
  for (let index = 0; index < 6; index += 1) stage(db, 1, index);
  assert.equal(commit(db, 1).newRiskCount, 6);
  assert.equal(commit(db, 2).emptyStreak, 1);
  stage(db, 3, 6);
  stage(db, 3, 7);
  const third = commit(db, 3);
  assert.equal(third.newRiskCount, 2);
  assert.equal(third.emptyStreak, 0);
  assert.equal(commit(db, 4).emptyStreak, 1);
  const fifth = commit(db, 5);
  assert.equal(fifth.emptyStreak, 2);
  assert.equal(fifth.stopReason, "converged");
  assert.equal(fifth.componentState, "converged");
  assert.equal(db.getComponent(taskId)?.roundsCompleted, 5);
  assert.equal(db.listEvents(runId).length, 5);
  db.close();
});

test("duplicate risk locations count once per component", () => {
  const db = openMemory();
  stage(db, 1, 1);
  stage(db, 1, 1);
  assert.equal(commit(db, 1).newRiskCount, 1);
  db.close();
});

test("replaying a committed round does not double count or duplicate events", () => {
  const db = openMemory();
  stage(db, 1, 1);
  stage(db, 1, 2);
  const first = commit(db, 1);
  const replay = commit(db, 1);
  assert.deepEqual(replay, { ...first, replayed: true });
  assert.equal(db.getComponent(taskId)?.roundsCompleted, 1);
  assert.equal(db.listEvents(runId).length, 1);
  db.close();
});

test("staged risks survive a crash and are counted after reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "security-agent-"));
  const path = join(dir, "state.sqlite");
  try {
    const first = openMemoryFile(path);
    stage(first, 1, 1);
    stage(first, 1, 2);
    first.close();

    const second = StateDatabase.open(path);
    const commitResult = second.commitRound({
      runId,
      taskId,
      roundNo: 1,
      validSearch: true,
      hasPendingWork: false,
      hasOutstandingWork: false,
      maxRounds: 12,
      emptyRoundsToStop: 2,
      maxAttemptsPerRound: 3,
    });
    assert.equal(commitResult.newRiskCount, 2);
    assert.equal(commitResult.replayed, false);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attempts are recorded without consuming a round", () => {
  const db = openMemory();
  assert.equal(db.recordAttemptFailure(taskId, 1, "timeout", "deadline"), 1);
  assert.equal(db.recordAttemptFailure(taskId, 1, "timeout", "deadline"), 2);
  assert.equal(db.countAttempts(taskId, 1), 2);
  assert.equal(db.getComponent(taskId)?.roundsCompleted, 0);
  db.close();
});

test("intents pin the snapshot and receipts are immutable", () => {
  const db = openMemory();
  const intent = db.recordIntent({
    stepKey: "step-1",
    runId,
    taskId,
    roundNo: 1,
    phase: "discover",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    startCheckpointRef: "checkpoint-0",
  });
  assert.deepEqual(db.recordIntent(intent), intent);
  assert.throws(
    () => db.recordIntent({ ...intent, snapshotId: "snap-2" }),
    (error: unknown) => error instanceof PluginError && error.code === "SNAPSHOT_CHANGED",
  );
  assert.throws(
    () =>
      db.completeReceipt({
        stepKey: "step-missing",
        outcome: "complete",
        outputRef: null,
        endCheckpointRef: null,
        coverage: {},
        revision: 1,
        acceptedActionRefs: [],
      }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  const receipt = db.completeReceipt({
    stepKey: "step-1",
    outcome: "complete",
    outputRef: "blob-1",
    endCheckpointRef: "checkpoint-1",
    coverage: { complete: true },
    revision: 1,
    acceptedActionRefs: ["action-1"],
  });
  assert.deepEqual(
    db.completeReceipt({
      stepKey: "step-1",
      outcome: "complete",
      outputRef: "different",
      endCheckpointRef: null,
      coverage: {},
      revision: 9,
      acceptedActionRefs: [],
    }),
    receipt,
  );
  db.close();
});

test("domain actions are idempotent and reject payload conflicts", () => {
  const db = openMemory();
  const action = db.recordAction({
    actionId: "action-1",
    stepKey: "step-1",
    commandFingerprint: "propose-risk:abc",
    payloadHash: "sha256:1111",
    result: { riskId: "risk-1" },
  });
  assert.deepEqual(
    db.recordAction({
      actionId: "action-1",
      stepKey: "step-1",
      commandFingerprint: "propose-risk:abc",
      payloadHash: "sha256:1111",
      result: { ignored: true },
    }).result,
    action.result,
  );
  assert.throws(
    () =>
      db.recordAction({
        actionId: "action-1",
        stepKey: "step-1",
        commandFingerprint: "propose-risk:abc",
        payloadHash: "sha256:2222",
        result: {},
      }),
    (error: unknown) => error instanceof PluginError && error.code === "REVISION_CONFLICT",
  );
  const reused = db.recordAction({
    actionId: "action-2",
    stepKey: "step-1",
    commandFingerprint: "propose-risk:abc",
    payloadHash: "sha256:1111",
    result: {},
  });
  assert.equal(reused.actionId, "action-1");
  assert.throws(
    () =>
      db.recordAction({
        actionId: "action-3",
        stepKey: "step-1",
        commandFingerprint: "propose-risk:abc",
        payloadHash: "sha256:3333",
        result: {},
      }),
    (error: unknown) => error instanceof PluginError && error.code === "REVISION_CONFLICT",
  );
  db.close();
});

test("event append is deduplicated by eventId", () => {
  const db = openMemory();
  const event = {
    eventId: "event-1",
    runId,
    aggregateId: taskId,
    revision: 1,
    type: "risk.linked",
    payload: { riskId: "risk-1" },
    occurredAt: new Date().toISOString(),
  };
  assert.equal(db.appendEvent(event), true);
  assert.equal(db.appendEvent(event), false);
  assert.equal(db.listEvents(runId).length, 1);
  assert.equal(db.listEvents(runId, 1).length, 0);
  db.close();
});

function openMemoryFile(path: string): StateDatabase {
  const db = StateDatabase.open(path);
  db.createRun({
    runId,
    projectId: "project-1",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    state: "analyzing",
    revision: 1,
    createdAt: new Date().toISOString(),
  });
  db.createComponent({
    taskId,
    runId,
    componentId: "component-1",
    state: "queued",
    roundsCompleted: 0,
    emptyStreak: 0,
  });
  return db;
}
