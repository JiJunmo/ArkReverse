import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import {
  StateDatabase,
  createRun,
  dispatchComponents,
  coordinateRun,
  type ComponentRoundAgent,
  type DiscoverBatchInput,
  type DiscoverBatchResult,
  type ReportInput,
  type RunComponentInput,
  type TraceBatchInput,
  type TraceBatchResult,
  riskFingerprint,
  riskIdFor,
  type AnalysisFinding,
  type AnalysisTrace,
} from "../src/index.js";

const limits = { maxRounds: 2, emptyRoundsToStop: 2, maxAttemptsPerRound: 3 };

function database(runId = "run-1", tasks?: readonly RunComponentInput[]): { db: StateDatabase; tasks: readonly RunComponentInput[] } {
  const db = StateDatabase.open(":memory:");
  const components = tasks ?? [
    { taskId: "task-1", componentId: "EntryAbility" },
    { taskId: "task-2", componentId: "ShareExtension" },
  ];
  createRun(db, {
    runId,
    projectId: "project-1",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    components,
  });
  return { db, tasks: components };
}

class EmptyAgent implements ComponentRoundAgent {
  async discover(_input: DiscoverBatchInput): Promise<DiscoverBatchResult> {
    return { candidates: [], validSearch: true, pendingWork: [] };
  }

  async trace(_input: TraceBatchInput): Promise<TraceBatchResult> {
    return { candidates: [], validSearch: true, pendingWork: [] };
  }
}

const report = (): ReportInput => ({
  runId: "run-1",
  projectId: "project-1",
  snapshotId: "snap-1",
  runConfigHash: "config-1",
  stopReason: "completed",
  toolVersion: "tool@1",
  modelVersion: "model@1",
  ruleVersion: "rules@1",
  components: [],
  risks: [],
  findings: [],
  coverage: { searchedFunctions: 0, totalFunctions: 0, truncated: false, gaps: [] },
});

test("createRun validates unique components and persists task state", () => {
  const { db } = database();
  assert.equal(db.listComponents("run-1").length, 2);
  assert.equal(db.getRun("run-1")?.state, "preparing");
  assert.throws(
    () => createRun(StateDatabase.open(":memory:"), {
      runId: "run-2",
      projectId: "p",
      snapshotId: "s",
      runConfigHash: "c",
      components: [
        { taskId: "task-1", componentId: "A" },
        { taskId: "task-1", componentId: "B" },
      ],
    }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});

test("dispatcher converges all components with bounded concurrency", async () => {
  const { db, tasks } = database();
  let active = 0;
  let peak = 0;
  const agentFor = (): ComponentRoundAgent => ({
    discover: async (): Promise<DiscoverBatchResult> => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active -= 1;
      return { candidates: [], validSearch: true, pendingWork: [] };
    },
    trace: async (): Promise<TraceBatchResult> => ({ candidates: [], validSearch: true, pendingWork: [] }),
  });
  const result = await dispatchComponents({
    database: db,
    runId: "run-1",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    tasks,
    limits,
    concurrency: 2,
    agentFor,
  });
  assert.equal(result.cancelled, false);
  assert.equal(result.results.length, 2);
  assert.equal(result.results.every(entry => entry.state === "converged"), true);
  assert.equal(result.results.every(entry => entry.roundsCompleted === 2), true);
  assert.equal(peak <= 2, true);
  assert.equal(peak >= 2, true);
});

test("dispatcher marks fatal component failures as partial", async () => {
  const { db, tasks } = database();
  const agentFor = (): ComponentRoundAgent => ({
    discover: async () => {
      throw new Error("provider down");
    },
    trace: async () => ({ candidates: [], validSearch: true, pendingWork: [] }),
  });
  const result = await dispatchComponents({
    database: db,
    runId: "run-1",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    tasks: [tasks[0]!],
    limits,
    agentFor,
  });
  assert.equal(result.results[0]?.state, "partial");
  assert.equal(result.results[0]?.stopReason, "partial");
});

test("global budget exhaustion stops queued components without three identical retries or verification calls", async () => {
  const { db, tasks } = database();
  let starts = 0, verifications = 0;
  const result = await coordinateRun({ database: db, runId: "run-1", snapshotId: "snap-1", runConfigHash: "config-1", tasks, limits, concurrency: 1,
    agentFor: () => { starts++; return { discover: async () => { throw new PluginError("BUDGET_EXHAUSTED", "budget limit"); },
      trace: async () => ({ candidates: [], validSearch: true, pendingWork: [] }) }; },
    hooks: { verify: () => { verifications++; } }, buildReport: () => report() });
  assert.equal(starts, 1); assert.equal(verifications, 0);
  assert.equal(db.countAttempts(tasks[0]!.taskId, 1), 1);
  assert.equal(db.getComponent(tasks[1]!.taskId)?.state, "queued");
  assert.match(db.getDocument<string>(`${tasks[1]!.taskId}:error`)!, /尚未启动/);
  assert.equal(result.state, "partial"); assert.equal(result.dispatch.stopped?.code, "BUDGET_EXHAUSTED");
  db.close();
});

test("coordinator runs phases in order and reports completion", async () => {
  const { db, tasks } = database();
  const phases: string[] = [];
  const result = await coordinateRun({
    database: db,
    runId: "run-1",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    tasks,
    limits,
    agentFor: () => new EmptyAgent(),
    hooks: {
      correlate: () => {
        phases.push("correlate");
      },
      verify: () => {
        phases.push("verify");
      },
    },
    buildReport: () => report(),
  });
  assert.deepEqual(phases, ["correlate", "verify"]);
  assert.equal(result.state, "completed");
  assert.equal(db.getRun("run-1")?.state, "completed");
  assert.equal(db.getRun("run-1")?.revision, 6);
  assert.match(result.report.markdown, /## 统计/);
});

test("coordinator reports partial when a component cannot finish", async () => {
  const { db, tasks } = database();
  const failing: ComponentRoundAgent = {
    discover: async () => {
      throw new Error("provider down");
    },
    trace: async () => ({ candidates: [], validSearch: true, pendingWork: [] }),
  };
  const result = await coordinateRun({
    database: db,
    runId: "run-1",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    tasks: [tasks[0]!],
    limits,
    agentFor: () => failing,
    buildReport: () => report(),
  });
  assert.equal(result.state, "partial");
  assert.equal(db.getRun("run-1")?.state, "partial");
});

test("coordinator stops dispatching after cancellation", async () => {
  const { db, tasks } = database();
  const controller = new AbortController();
  controller.abort();
  const result = await coordinateRun({
    database: db,
    runId: "run-1",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    tasks,
    limits,
    agentFor: () => new EmptyAgent(),
    buildReport: () => report(),
    signal: controller.signal,
  });
  assert.equal(result.dispatch.cancelled, true);
  assert.equal(result.state, "partial");
});

test("cancelling an active component skips further rounds and post-analysis agents", async () => {
  const { db, tasks } = database();
  const controller = new AbortController();
  let discovers = 0, traces = 0, postCalls = 0;
  const result = await coordinateRun({ database: db, runId: "run-1", snapshotId: "snap-1", runConfigHash: "config-1", tasks, limits,
    concurrency: 1, signal: controller.signal, agentFor: () => ({
      discover: async input => {
        assert.equal(input.signal, controller.signal);
        discovers++; controller.abort(); return { candidates: [], validSearch: true };
      },
      trace: async () => { traces++; return { candidates: [], validSearch: true }; },
    }), hooks: { correlate: () => { postCalls++; }, verify: () => { postCalls++; } },
    buildReport: () => { postCalls++; return report(); },
  });
  assert.equal(result.state, "partial");
  assert.equal(result.dispatch.cancelled, true);
  assert.equal(discovers, 1);
  assert.equal(traces, 0);
  assert.equal(postCalls, 0);
  assert.equal(db.getRound("task-1", 1), undefined);
  db.close();
});

test("persisted trace evidence and candidate findings reach verification and the report", async () => {
  const { db, tasks } = database();
  const location = { snapshotId: "snap-1", artifactId: "artifact", functionEntityKey: "EntryAbility:onCreate", pc: 16,
    operationKind: "file-read" as const, dataRole: "read" as const };
  const riskId = riskIdFor(riskFingerprint(location));
  const evidence = [{ evidenceId: "source-1", hash: `sha256:${"a".repeat(64)}` }];
  const trace: AnalysisTrace = { traceId: "trace-1", riskIds: [riskId], steps: [{ ...location, description: "untrusted file path" }],
    conclusion: "possible path traversal", evidence, counterEvidence: [] };
  const finding: AnalysisFinding = { findingId: "finding-1", title: "Path traversal", status: "candidate",
    rootCauseLocation: "EntryAbility:onCreate@16", missingControl: "path containment", impactBoundary: "private files",
    rootCause: "untrusted path", impact: "file disclosure", preconditions: ["exported ability"], traceIds: ["trace-1"], evidence, counterEvidence: [] };
  let verified = false;
  const result = await coordinateRun({ database: db, runId: "run-1", snapshotId: "snap-1", runConfigHash: "config-1",
    tasks: [tasks[0]!], limits, agentFor: () => ({
      discover: async input => ({ candidates: input.roundNo === 1 ? [location] : [], validSearch: true, pendingWork: [] }),
      trace: async input => ({ candidates: [], validSearch: true, pendingWork: [], completedRiskIds: input.riskIds,
        traces: input.roundNo === 1 ? [trace] : [], findings: input.roundNo === 1 ? [finding] : [] }),
    }), hooks: { verify: analysis => {
      assert.deepEqual(analysis.components[0]?.traces, [trace]);
      assert.deepEqual(analysis.components[0]?.findings, [finding]);
      verified = true;
    } }, buildReport: (_dispatch, analysis) => {
      assert.equal(analysis.components[0]?.findings.length, 1);
      return report();
    },
  });
  assert.equal(verified, true);
  assert.equal(result.report.counts.findingsByStatus.candidate, 1);
  assert.match(result.report.markdown, /Path traversal/);
  assert.deepEqual(db.listAnalysis("task-1").findings[0]?.evidence, evidence);
  db.close();
});

test("dispatcher re-queues converged components when cross-component leads arrive within maxRounds", async () => {
  const { db, tasks } = database();
  const pendingLeads = new Map<string, boolean>([["task-1", false], ["task-2", false]]);
  let leadDelivered = false;
  const result = await dispatchComponents({
    database: db,
    runId: "run-1",
    snapshotId: "snap-1",
    runConfigHash: "config-1",
    tasks,
    limits: { maxRounds: 6, emptyRoundsToStop: 2, maxAttemptsPerRound: 2 },
    concurrency: 2,
    hasPendingLeads: taskId => pendingLeads.get(taskId) === true,
    onRequeueForLeads: taskId => db.requeueComponentForLeads(taskId),
    agentFor: task => ({
      discover: async input => {
        if (task.taskId === "task-2" && input.roundNo === 1 && !leadDelivered) {
          leadDelivered = true;
          pendingLeads.set("task-1", true);
        }
        if (task.taskId === "task-1" && pendingLeads.get("task-1")) {
          pendingLeads.set("task-1", false);
          return {
            candidates: [{ snapshotId: "snap-1", artifactId: "art-1", functionEntityKey: "fn-lead", pc: 24, operationKind: "file-read", dataRole: "read" }],
            validSearch: true,
            pendingWork: [],
          };
        }
        return { candidates: [], validSearch: true, pendingWork: [] };
      },
      trace: async input => ({ candidates: [], validSearch: true, pendingWork: [], completedRiskIds: input.riskIds }),
    }),
  });
  const task1 = result.results.find(item => item.taskId === "task-1")!;
  assert.equal(task1.stopReason, "converged");
  assert.ok(task1.roundsCompleted >= 4, "task-1 should run additional rounds after re-queueing for lead");
  assert.equal(db.listRisks("run-1").length, 1);
  db.close();
});
