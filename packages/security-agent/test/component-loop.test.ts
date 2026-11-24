import assert from "node:assert/strict";
import test from "node:test";
import {
  StateDatabase,
  runComponentLoop,
  riskFingerprint,
  riskIdFor,
  type ComponentRoundAgent,
  type DiscoverBatchInput,
  type DiscoverBatchResult,
  type RiskLocation,
  type TraceBatchInput,
  type TraceBatchResult,
} from "../src/index.js";

const runId = "run-1";
const taskId = "task-1";

function setup(): StateDatabase {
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

function loc(round: number, index: number): RiskLocation {
  return {
    snapshotId: "snap-1",
    artifactId: "artifact-1",
    functionEntityKey: `EntryAbility:flow${round}_${index}`,
    pc: round * 100 + index,
    operationKind: "file-read",
    dataRole: "read",
  };
}

class ScriptedAgent implements ComponentRoundAgent {
  readonly discoverCalls: number[] = [];
  readonly traceCalls: number[] = [];
  discoverScript: (input: DiscoverBatchInput) => Promise<DiscoverBatchResult> = async input => ({
    candidates: (this.discoverCounts[input.roundNo] ?? []).map((count, index) => loc(input.roundNo, index)),
    validSearch: true,
    pendingWork: [],
  });
  traceScript: (input: TraceBatchInput) => Promise<TraceBatchResult> = async () => ({
    candidates: [],
    validSearch: true,
    pendingWork: [],
  });
  discoverCounts: Record<number, readonly number[]> = {};
  traceCandidates: Record<number, readonly RiskLocation[]> = {};

  async discover(input: DiscoverBatchInput): Promise<DiscoverBatchResult> {
    this.discoverCalls.push(input.roundNo);
    return this.discoverScript(input);
  }

  async trace(input: TraceBatchInput): Promise<TraceBatchResult> {
    this.traceCalls.push(input.roundNo);
    return this.traceScript(input);
  }
}

function loopAgent(counts: readonly number[]): ScriptedAgent {
  const agent = new ScriptedAgent();
  counts.forEach((count, index) => {
    agent.discoverCounts[index + 1] = Array.from({ length: count }, (_, i) => i);
  });
  return agent;
}

const baseOptions = { database: undefined as never, runId, taskId, snapshotId: "snap-1", runConfigHash: "config-1" };

test("component loop converges on [6,0,2,0,0] without any finding input", async () => {
  const db = setup();
  const agent = loopAgent([6, 0, 2, 0, 0]);
  const result = await runComponentLoop({ ...baseOptions, database: db, agent });
  assert.deepEqual(result, {
    taskId,
    state: "converged",
    roundsCompleted: 5,
    emptyStreak: 2,
    stopReason: "converged",
    attempts: 0,
  });
  assert.equal(db.listEvents(runId).length, 5);
  db.close();
});

test("new operations found during trace count toward the round", async () => {
  const db = setup();
  const agent = loopAgent([0, 0, 0]);
  agent.traceScript = async input => ({
    candidates: input.roundNo === 1 ? [loc(1, 99)] : [],
    validSearch: true,
    pendingWork: [],
  });
  const result = await runComponentLoop({ ...baseOptions, database: db, agent });
  assert.equal(result.state, "converged");
  assert.equal(result.roundsCompleted, 3);
  assert.equal(db.getRound(taskId, 1)?.newRiskCount, 1);
  db.close();
});

test("failed attempts retry the same round without consuming it", async () => {
  const db = setup();
  const agent = loopAgent([1, 0, 0]);
  let failures = 1;
  agent.discoverScript = async input => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("provider timeout");
    }
    return {
      candidates: input.roundNo === 1 ? [loc(input.roundNo, 0)] : [],
      validSearch: true,
      pendingWork: [],
    };
  };
  const result = await runComponentLoop({ ...baseOptions, database: db, agent });
  assert.equal(result.state, "converged");
  assert.equal(result.roundsCompleted, 3);
  assert.equal(db.countAttempts(taskId, 1), 1);
  assert.equal(db.getRound(taskId, 1)?.newRiskCount, 1);
  db.close();
});

test("exhausted attempts stop the component as partial", async () => {
  const db = setup();
  const agent = loopAgent([]);
  agent.discoverScript = async () => {
    throw new Error("provider unavailable");
  };
  const result = await runComponentLoop({ ...baseOptions, database: db, agent });
  assert.equal(result.state, "partial");
  assert.equal(result.stopReason, "partial");
  assert.equal(result.roundsCompleted, 0);
  assert.equal(db.countAttempts(taskId, 1), 3);
  db.close();
});

test("completed phase receipts skip re-running the agent", async () => {
  const db = setup();
  const location = loc(1, 0);
  const fingerprint = riskFingerprint(location);
  db.stageRisk({
    runId,
    taskId,
    roundNo: 1,
    riskId: riskIdFor(fingerprint),
    fingerprint,
    artifactId: location.artifactId,
    functionEntityKey: location.functionEntityKey,
    pc: location.pc,
    operationKind: location.operationKind,
    dataRole: location.dataRole,
  });
  for (const phase of ["discover", "trace"] as const) {
    const stepKeyValue = `${runId}:${taskId}:r1:${phase}:b1`;
    db.recordIntent({
      stepKey: stepKeyValue,
      runId,
      taskId,
      roundNo: 1,
      phase,
      snapshotId: "snap-1",
      runConfigHash: "config-1",
      startCheckpointRef: null,
    });
    db.completeReceipt({
      stepKey: stepKeyValue,
      outcome: "complete",
      outputRef: null,
      endCheckpointRef: null,
      coverage: { validSearch: true, pendingWork: [] },
      revision: 1,
      acceptedActionRefs: [riskIdFor(fingerprint)],
    });
  }
  const agent = loopAgent([0, 0, 0]);
  const result = await runComponentLoop({ ...baseOptions, database: db, agent });
  assert.equal(result.state, "converged");
  assert.equal(db.getRound(taskId, 1)?.newRiskCount, 1);
  assert.equal(agent.discoverCalls.includes(1), false);
  assert.equal(agent.traceCalls.includes(1), false);
  assert.equal(agent.discoverCalls.length, 2);
  db.close();
});

test("maxRounds stops a component that never converges", async () => {
  const db = setup();
  const agent = loopAgent([0, 0, 0]);
  agent.discoverScript = async () => ({ candidates: [], validSearch: false, pendingWork: ["cursor-1"] });
  const result = await runComponentLoop({
    ...baseOptions,
    database: db,
    agent,
    limits: { maxRounds: 2, emptyRoundsToStop: 2, maxAttemptsPerRound: 3 },
  });
  assert.equal(result.state, "max-rounds");
  assert.equal(result.stopReason, "max-rounds");
  assert.equal(result.roundsCompleted, 2);
  db.close();
});

test("unresolved discovery work is passed on and cannot silently disappear", async () => {
  const db = setup();
  const received: string[][] = [];
  const agent: ComponentRoundAgent = {
    discover: async input => {
      received.push([...input.pendingWork]);
      return { candidates: [], validSearch: true, ...(input.roundNo === 1 ? { pendingWork: ["unread-function"] } : {}) };
    },
    trace: async () => ({ candidates: [], validSearch: true }),
  };
  const result = await runComponentLoop({ ...baseOptions, database: db, agent,
    limits: { maxRounds: 3, emptyRoundsToStop: 2, maxAttemptsPerRound: 3 } });
  assert.equal(result.state, "max-rounds");
  assert.deepEqual(received, [[], ["unread-function"], ["unread-function"]]);
  assert.deepEqual(db.getPendingWork(taskId, "discover"), ["unread-function"]);
  db.close();
});

test("new risks found by tracing are queued for the next trace batch", async () => {
  const db = setup();
  const traceInputs: string[][] = [];
  const location = loc(1, 99);
  const riskId = riskIdFor(riskFingerprint(location));
  const agent: ComponentRoundAgent = {
    discover: async () => ({ candidates: [], validSearch: true, pendingWork: [] }),
    trace: async input => {
      traceInputs.push([...input.riskIds]);
      return { candidates: input.roundNo === 1 ? [location] : [], validSearch: true, pendingWork: [] };
    },
  };
  await runComponentLoop({ ...baseOptions, database: db, agent });
  assert.deepEqual(traceInputs, [[], [riskId], []]);
  assert.equal(db.getPendingTraceRiskIds(taskId, 3).length, 0);
  db.close();
});

test("trace pending work survives receipts until explicitly completed", async () => {
  const db = setup();
  const received: string[][] = [];
  const agent: ComponentRoundAgent = {
    discover: async () => ({ candidates: [], validSearch: true, pendingWork: [] }),
    trace: async input => {
      received.push([...(input.pendingWork ?? [])]);
      return { candidates: [], validSearch: true, pendingWork: input.roundNo === 1 ? ["caller-page-2"] : [] };
    },
  };
  const result = await runComponentLoop({ ...baseOptions, database: db, agent });
  assert.equal(result.roundsCompleted, 3);
  assert.deepEqual(received, [[], ["caller-page-2"], []]);
  db.close();
});

test("cancellation preserves the interrupted round for resuming without a failed attempt", async () => {
  const db = setup();
  const controller = new AbortController();
  let traces = 0;
  const result = await runComponentLoop({ ...baseOptions, database: db, signal: controller.signal, agent: {
    discover: async () => { controller.abort(); return { candidates: [], validSearch: true }; },
    trace: async () => { traces++; return { candidates: [], validSearch: true }; },
  } });
  assert.equal(result.stopReason, "cancelled");
  assert.equal(result.roundsCompleted, 0);
  assert.equal(db.countAttempts(taskId, 1), 0);
  assert.equal(traces, 0);
  assert.equal(db.getComponent(taskId)?.state, "queued");
  db.close();
});

test("trace batches commit independently and a failed later batch cannot replay a completed one", async () => {
  const db = setup();
  try {
    const calls: Array<{ round: number; batch: number; risks: readonly string[] }> = [];
    let failSecond = true;
    const agent: ComponentRoundAgent = {
      discover: async input => ({ candidates: input.roundNo === 1 ? [0, 1, 2, 3, 4].map(i => loc(1, i)) : [], validSearch: true, pendingWork: [] }),
      trace: async input => {
        calls.push({ round: input.roundNo, batch: input.batchNo!, risks: input.riskIds });
        if (input.roundNo === 1 && input.batchNo === 2 && failSecond) {
          failSecond = false;
          assert.equal(db.listAnalysis(taskId).traces.length, 1, "Earlier batch must already be durable");
          throw new Error("connection interrupted after first batch");
        }
        return { candidates: [], validSearch: true, pendingWork: [], completedRiskIds: input.riskIds,
          traces: input.riskIds.length ? [{ traceId: `r${input.roundNo}:b${input.batchNo}`, riskIds: input.riskIds,
            steps: [{ ...loc(1, 0), description: "safe chain" }], conclusion: "Safe", evidence: [], counterEvidence: [] }] : [] };
      },
    };
    const result = await runComponentLoop({ ...baseOptions, database: db, traceBatchSize: 2, agent });
    assert.equal(result.state, "converged");
    assert.deepEqual(calls.filter(call => call.round === 1).map(call => [call.batch, call.risks.length]), [[1, 2], [2, 2], [2, 2], [3, 1]]);
    assert.equal(db.listAnalysis(taskId).traces.length, 3);
    assert.equal(db.getRound(taskId, 1)?.newRiskCount, 5);
    assert.equal(db.getComponent(taskId)?.roundsCompleted, 3);
    assert.ok(db.getReceipt(`${runId}:${taskId}:r1:trace:complete`));
  } finally { db.close(); }
});
