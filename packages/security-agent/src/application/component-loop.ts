import { PluginError } from "@arkreverse/plugin-sdk";
import { riskFingerprint, riskIdFor, type RiskLocation } from "../domain/risk.js";
import {
  DEFAULT_ROUND_LIMITS,
  recordFailedAttempt,
  type ComponentTaskState,
  type RoundLimits,
} from "../domain/round.js";
import type { StateDatabase } from "../storage/state-database.js";
import type { AnalysisTrace, AnalysisFinding } from "../domain/analysis-result.js";
import type { StageRiskInput } from "../storage/types.js";

export interface DiscoverBatchInput {
  readonly runId: string;
  readonly taskId: string;
  readonly roundNo: number;
  readonly snapshotId: string;
  readonly knownRiskIds: readonly string[];
  readonly pendingWork: readonly string[];
  readonly signal?: AbortSignal;
}

export interface PhaseExecution {
  readonly outputRef?: string;
  readonly checkpointRef?: string;
  readonly startCheckpointRef?: string;
}

export interface DiscoverBatchResult {
  readonly candidates: readonly RiskLocation[];
  readonly validSearch: boolean;
  readonly pendingWork?: readonly string[];
  readonly execution?: PhaseExecution;
}

export interface TraceBatchInput {
  readonly runId: string;
  readonly taskId: string;
  readonly roundNo: number;
  readonly snapshotId: string;
  readonly riskIds: readonly string[];
  readonly batchNo?: number;
  readonly batchCount?: number;
  readonly pendingWork?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface TraceBatchResult {
  readonly candidates: readonly RiskLocation[];
  readonly validSearch: boolean;
  readonly pendingWork?: readonly string[];
  readonly completedRiskIds?: readonly string[];
  readonly traces?: readonly AnalysisTrace[];
  readonly findings?: readonly AnalysisFinding[];
  readonly execution?: PhaseExecution;
}

export interface ComponentRoundAgent {
  discover(input: DiscoverBatchInput): Promise<DiscoverBatchResult>;
  trace(input: TraceBatchInput): Promise<TraceBatchResult>;
}

export interface ComponentLoopOptions {
  readonly database: StateDatabase;
  readonly runId: string;
  readonly taskId: string;
  readonly snapshotId: string;
  readonly runConfigHash: string;
  readonly agent: ComponentRoundAgent;
  readonly limits?: RoundLimits;
  readonly traceBatchSize?: number;
  readonly hasOutstandingWork?: () => boolean;
  readonly signal?: AbortSignal;
}

export interface ComponentLoopResult {
  readonly taskId: string;
  readonly state: ComponentTaskState;
  readonly roundsCompleted: number;
  readonly emptyStreak: number;
  readonly stopReason: "converged" | "max-rounds" | "partial" | "already-stopped" | "cancelled";
  readonly attempts: number;
}

interface PhaseCoverage {
  readonly validSearch: boolean;
  readonly pendingWork: readonly string[];
}

const DEFAULT_LOOP_LIMITS = DEFAULT_ROUND_LIMITS;

export async function runComponentLoop(options: ComponentLoopOptions): Promise<ComponentLoopResult> {
  const limits = options.limits ?? DEFAULT_LOOP_LIMITS;
  const component = options.database.getComponent(options.taskId);
  if (component === undefined) {
    throw new PluginError("INVALID_ARGUMENT", `component ${options.taskId} does not exist`);
  }
  if (component.state === "converged" || component.state === "max-rounds" || component.state === "partial") {
    return {
      taskId: options.taskId,
      state: component.state as ComponentTaskState,
      roundsCompleted: component.roundsCompleted,
      emptyStreak: component.emptyStreak,
      stopReason: "already-stopped",
      attempts: 0,
    };
  }

  for (;;) {
    const current = options.database.getComponent(options.taskId);
    if (current === undefined) throw new PluginError("INVALID_ARGUMENT", "component disappeared");
    if (options.signal?.aborted === true) return cancelLoop(options);
    if (current.state === "converged" || current.state === "max-rounds" || current.state === "partial") {
      return resultFor(current, "already-stopped", 0);
    }

    const roundNo = current.roundsCompleted + 1;
    const existing = options.database.getRound(options.taskId, roundNo);
    if (existing !== undefined) {
      if (existing.stopReason !== "continue") {
        const componentAfter = options.database.getComponent(options.taskId);
        if (componentAfter === undefined) throw new PluginError("INVALID_ARGUMENT", "component disappeared");
        return resultFor(componentAfter, existing.stopReason === "converged" ? "converged" : "max-rounds", 0);
      }
      options.database.setComponentState(options.taskId, "queued");
      continue;
    }

    const attempt = async (): Promise<"committed" | "retry" | "exhausted"> => {
      const discoverStep = stepKey(options.runId, options.taskId, roundNo, "discover");
      const traceStep = stepKey(options.runId, options.taskId, roundNo, "trace");

      const discoverCoverage = await runDiscoverPhase(options, roundNo, discoverStep);
      const discoverValid = discoverCoverage.validSearch;
      const pendingWork = [...discoverCoverage.pendingWork];

      const traceCoverage = await runTracePhase(options, roundNo, traceStep);
      pendingWork.push(...traceCoverage.pendingWork);

      const commit = options.database.commitRound({
        runId: options.runId,
        taskId: options.taskId,
        roundNo,
        validSearch: discoverValid && traceCoverage.validSearch,
        hasPendingWork: pendingWork.length > 0 || options.database.getPendingTraceRiskIds(options.taskId, roundNo).length > 0,
        hasOutstandingWork: options.hasOutstandingWork?.() ?? false,
        maxRounds: limits.maxRounds,
        emptyRoundsToStop: limits.emptyRoundsToStop,
        maxAttemptsPerRound: limits.maxAttemptsPerRound,
      });
      if (commit.stopReason === "continue") options.database.setComponentState(options.taskId, "queued");
      return "committed";
    };

    try {
      await attempt();
    } catch (error) {
      if (Boolean(options.signal?.aborted) || (error instanceof PluginError && error.code === "CANCELLED")
        || (error instanceof Error && error.name === "AbortError")) return cancelLoop(options);
      const attemptsBefore = options.database.countAttempts(options.taskId, roundNo);
      const failed = recordFailedAttempt(attemptsBefore, limits);
      options.database.recordAttemptFailure(
        options.taskId,
        roundNo,
        "failed",
        error instanceof Error ? error.message : String(error),
      );
      if (error instanceof PluginError && !error.retryable) {
        options.database.setComponentState(options.taskId, "partial");
        throw error;
      }
      if (failed.exhausted) {
        options.database.setComponentState(options.taskId, "partial");
        const stopped = options.database.getComponent(options.taskId);
        if (stopped === undefined) throw new PluginError("INVALID_ARGUMENT", "component disappeared");
        return resultFor(stopped, "partial", failed.attempts);
      }
      continue;
    }

    const after = options.database.getComponent(options.taskId);
    if (after === undefined) throw new PluginError("INVALID_ARGUMENT", "component disappeared");
    if (after.state === "converged" || after.state === "max-rounds") {
      return resultFor(after, after.state, options.database.countAttempts(options.taskId, roundNo));
    }
  }
}

async function runDiscoverPhase(
  options: ComponentLoopOptions,
  roundNo: number,
  stepKeyValue: string,
): Promise<PhaseCoverage> {
  const receipt = options.database.getReceipt(stepKeyValue);
  assertIntentIdentity(options, stepKeyValue);
  if (receipt !== undefined) return coverageFromReceipt(receipt.coverage);
  options.database.recordIntent({
    stepKey: stepKeyValue,
    runId: options.runId,
    taskId: options.taskId,
    roundNo,
    phase: "discover",
    snapshotId: options.snapshotId,
    runConfigHash: options.runConfigHash,
    startCheckpointRef: null,
  });
  throwIfCancelled(options);
  const pendingWork = options.database.getPendingWork(options.taskId, "discover");
  const result = await options.agent.discover({
    runId: options.runId,
    taskId: options.taskId,
    roundNo,
    snapshotId: options.snapshotId,
    knownRiskIds: options.database.getComponentRiskIds(options.taskId),
    pendingWork,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  throwIfCancelled(options);
  const staged = riskInputs(options, roundNo, result.candidates);
  const coverage: PhaseCoverage = { validSearch: result.validSearch, pendingWork: result.pendingWork ?? pendingWork };
  options.database.commitPhase({
    taskId: options.taskId,
    candidates: staged,
    ...(result.execution?.startCheckpointRef === undefined ? {} : { startCheckpointRef: result.execution.startCheckpointRef }),
    receipt: {
      stepKey: stepKeyValue,
      outcome: "complete",
      outputRef: result.execution?.outputRef ?? null,
      endCheckpointRef: result.execution?.checkpointRef ?? null,
      coverage,
      revision: roundNo,
    },
  });
  return coverage;
}

async function runTracePhase(
  options: ComponentLoopOptions,
  roundNo: number,
  stepKeyValue: string,
): Promise<PhaseCoverage> {
  const db = options.database;
  const completeKey = stepKeyValue.replace(/:b1$/, ":complete");
  assertIntentIdentity(options, completeKey);
  const complete = db.getReceipt(completeKey);
  if (complete) return coverageFromReceipt(complete.coverage);
  const planKey = `${completeKey}:plan`;
  let plan = db.getDocument<{ riskIds: string[]; pendingWork: string[]; batchSize: number; snapshotId: string; runConfigHash: string }>(planKey);
  if (plan && (plan.snapshotId !== options.snapshotId || plan.runConfigHash !== options.runConfigHash)) {
    throw new PluginError("SNAPSHOT_CHANGED", "Trace batch plan belongs to a different snapshot or run configuration");
  }
  // Old-format receipts described the entire phase, before batch plans existed.
  if (!plan && db.getReceipt(stepKeyValue)) return coverageFromReceipt(db.getReceipt(stepKeyValue)!.coverage);
  if (!plan) {
    const batchSize = options.traceBatchSize ?? 6;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new PluginError("INVALID_ARGUMENT", "traceBatchSize must be positive");
    plan = { riskIds: db.getPendingTraceRiskIds(options.taskId, roundNo), snapshotId: options.snapshotId, runConfigHash: options.runConfigHash,
      pendingWork: db.getPendingWork(options.taskId, "trace"), batchSize };
    db.setDocument(planKey, plan);
  }
  db.recordIntent({ stepKey: completeKey, runId: options.runId, taskId: options.taskId, roundNo, phase: "trace",
    snapshotId: options.snapshotId, runConfigHash: options.runConfigHash, startCheckpointRef: null });
  const count = Math.max(1, Math.ceil(plan.riskIds.length / plan.batchSize));
  const coverages: PhaseCoverage[] = [];
  for (let index = 0; index < count; index++) {
    throwIfCancelled(options);
    const key = stepKeyValue.replace(/:b1$/, `:b${index + 1}`);
    coverages.push(await runTraceBatch(options, roundNo, key,
      plan.riskIds.slice(index * plan.batchSize, (index + 1) * plan.batchSize),
      index === 0 ? plan.pendingWork : [], index + 1, count));
  }
  const coverage = { validSearch: coverages.every(item => item.validSearch),
    pendingWork: [...new Set(coverages.flatMap(item => item.pendingWork))] };
  db.completeReceipt({ stepKey: completeKey, outcome: "complete", outputRef: null, endCheckpointRef: null,
    coverage, revision: roundNo, acceptedActionRefs: [] });
  return coverage;
}

async function runTraceBatch(
  options: ComponentLoopOptions, roundNo: number, stepKeyValue: string, riskIds: readonly string[],
  pendingWork: readonly string[], batchNo: number, batchCount: number,
): Promise<PhaseCoverage> {
  const receipt = options.database.getReceipt(stepKeyValue);
  assertIntentIdentity(options, stepKeyValue);
  if (receipt !== undefined) return coverageFromReceipt(receipt.coverage);
  options.database.recordIntent({
    stepKey: stepKeyValue,
    runId: options.runId,
    taskId: options.taskId,
    roundNo,
    phase: "trace",
    snapshotId: options.snapshotId,
    runConfigHash: options.runConfigHash,
    startCheckpointRef: null,
  });
  throwIfCancelled(options);
  const result = await options.agent.trace({
    runId: options.runId,
    taskId: options.taskId,
    roundNo,
    snapshotId: options.snapshotId,
    riskIds,
    batchNo,
    batchCount,
    pendingWork,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  throwIfCancelled(options);
  const staged = riskInputs(options, roundNo, result.candidates);
  const coverage: PhaseCoverage = { validSearch: result.validSearch, pendingWork: result.pendingWork ?? pendingWork };
  const completedRiskIds = result.completedRiskIds ?? (result.validSearch && coverage.pendingWork.length === 0 ? riskIds : []);
  if (completedRiskIds.some(riskId => !riskIds.includes(riskId))) {
    throw new PluginError("INVALID_ARGUMENT", "Trace completed a risk that was not assigned to this batch");
  }
  options.database.commitPhase({
    taskId: options.taskId,
    candidates: staged,
    completedRiskIds,
    ...(result.execution?.startCheckpointRef === undefined ? {} : { startCheckpointRef: result.execution.startCheckpointRef }),
    traces: result.traces ?? [],
    findings: result.findings ?? [],
    receipt: {
      stepKey: stepKeyValue,
      outcome: "complete",
      outputRef: result.execution?.outputRef ?? null,
      endCheckpointRef: result.execution?.checkpointRef ?? null,
      coverage,
      revision: roundNo,
    },
  });
  return coverage;
}

function riskInputs(
  options: ComponentLoopOptions,
  roundNo: number,
  candidates: readonly RiskLocation[],
): StageRiskInput[] {
  const staged: StageRiskInput[] = [];
  for (const location of candidates) {
    const fingerprint = riskFingerprint(location);
    const riskId = riskIdFor(fingerprint);
    if (location.snapshotId !== options.snapshotId) throw new PluginError("SNAPSHOT_CHANGED", "Risk belongs to another snapshot");
    staged.push({
      runId: options.runId,
      taskId: options.taskId,
      roundNo,
      riskId,
      fingerprint,
      artifactId: location.artifactId,
      functionEntityKey: location.functionEntityKey,
      pc: location.pc,
      operationKind: location.operationKind,
      dataRole: location.dataRole,
    });
  }
  return staged;
}

function assertIntentIdentity(options: ComponentLoopOptions, stepKeyValue: string): void {
  const intent = options.database.getIntent(stepKeyValue);
  if (intent !== undefined && (intent.snapshotId !== options.snapshotId || intent.runConfigHash !== options.runConfigHash)) {
    throw new PluginError("SNAPSHOT_CHANGED", "Phase receipt belongs to another snapshot or run configuration");
  }
}

function throwIfCancelled(options: ComponentLoopOptions): void {
  if (options.signal?.aborted === true) throw new PluginError("CANCELLED", "Component analysis was cancelled");
}

function cancelLoop(options: ComponentLoopOptions): ComponentLoopResult {
  options.database.setComponentState(options.taskId, "queued");
  const component = options.database.getComponent(options.taskId);
  if (component === undefined) throw new PluginError("INVALID_ARGUMENT", "component disappeared");
  return resultFor(component, "cancelled", 0);
}

function coverageFromReceipt(coverage: unknown): PhaseCoverage {
  if (typeof coverage !== "object" || coverage === null) return { validSearch: false, pendingWork: [] };
  const record = coverage as { validSearch?: unknown; pendingWork?: unknown };
  return {
    validSearch: record.validSearch === true,
    pendingWork: Array.isArray(record.pendingWork)
      ? record.pendingWork.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

function stepKey(runId: string, taskId: string, roundNo: number, phase: string): string {
  return `${runId}:${taskId}:r${roundNo}:${phase}:b1`;
}

function resultFor(
  component: { readonly taskId: string; readonly state: string; readonly roundsCompleted: number; readonly emptyStreak: number },
  stopReason: ComponentLoopResult["stopReason"],
  attempts: number,
): ComponentLoopResult {
  return {
    taskId: component.taskId,
    state: component.state as ComponentTaskState,
    roundsCompleted: component.roundsCompleted,
    emptyStreak: component.emptyStreak,
    stopReason,
    attempts,
  };
}
