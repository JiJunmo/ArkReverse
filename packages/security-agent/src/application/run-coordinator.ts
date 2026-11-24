import type { RoundLimits } from "../domain/round.js";
import type { StateDatabase } from "../storage/state-database.js";
import type { ComponentRoundAgent } from "./component-loop.js";
import { dispatchComponents, type DispatchResult } from "./component-dispatcher.js";
import type { RunComponentInput } from "./create-run.js";
import { renderReport, type ReportInput, type RenderedReport } from "./report-service.js";
import type { AnalysisTrace, AnalysisFinding } from "../domain/analysis-result.js";

export interface RunAnalysis {
  readonly components: readonly { readonly taskId: string; readonly componentId: string;
    readonly traces: readonly AnalysisTrace[]; readonly findings: readonly AnalysisFinding[] }[];
}

export type RunState =
  | "preparing"
  | "analyzing"
  | "correlating"
  | "verifying"
  | "reporting"
  | "completed"
  | "partial";

export interface RunCoordinatorHooks {
  readonly correlate?: (analysis: RunAnalysis, signal?: AbortSignal) => Promise<void> | void;
  readonly verify?: (analysis: RunAnalysis, signal?: AbortSignal) => Promise<void> | void;
}

export interface CoordinateRunOptions {
  readonly database: StateDatabase;
  readonly runId: string;
  readonly snapshotId: string;
  readonly runConfigHash: string;
  readonly tasks: readonly RunComponentInput[];
  readonly limits: RoundLimits;
  readonly concurrency?: number;
  readonly agentFor: (task: RunComponentInput) => ComponentRoundAgent;
  readonly hasPendingLeads?: (taskId: string) => boolean;
  readonly onRequeueForLeads?: (taskId: string) => void;
  readonly hooks?: RunCoordinatorHooks;
  readonly buildReport: (dispatch: DispatchResult, analysis: RunAnalysis) => Promise<ReportInput> | ReportInput;
  readonly signal?: AbortSignal;
}

export interface CoordinateRunResult {
  readonly state: RunState;
  readonly revision: number;
  readonly dispatch: DispatchResult;
  readonly report: RenderedReport;
}

export async function coordinateRun(options: CoordinateRunOptions): Promise<CoordinateRunResult> {
  const db = options.database;
  db.updateRunState(options.runId, "analyzing", 2);
  const dispatch = await dispatchComponents({
    database: db,
    runId: options.runId,
    snapshotId: options.snapshotId,
    runConfigHash: options.runConfigHash,
    tasks: options.tasks,
    limits: options.limits,
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    agentFor: options.agentFor,
    ...(options.hasPendingLeads === undefined ? {} : { hasPendingLeads: options.hasPendingLeads }),
    ...(options.onRequeueForLeads === undefined ? {} : { onRequeueForLeads: options.onRequeueForLeads }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  const analysis: RunAnalysis = { components: db.listComponents(options.runId).map(component => ({
    taskId: component.taskId, componentId: component.componentId, ...db.listAnalysis(component.taskId),
  })) };
  const cancelled = () => dispatch.cancelled || options.signal?.aborted === true;
  try {
    if (!cancelled()) {
      db.updateRunState(options.runId, "correlating", 3);
      await options.hooks?.correlate?.(analysis, options.signal);
    }
    if (!cancelled() && !dispatch.stopped) {
      db.updateRunState(options.runId, "verifying", 4);
      await options.hooks?.verify?.(analysis, options.signal);
    }
  } catch (error) {
    if (!cancelled()) throw error;
  }
  db.updateRunState(options.runId, "reporting", 5);
  const reportInput = cancelled() ? cancelledReport(options, analysis) : await options.buildReport(dispatch, analysis);
  const reportFindings = new Map(reportInput.findings.map(finding => [finding.findingId, finding]));
  for (const component of analysis.components) for (const finding of component.findings) {
    if (!reportFindings.has(finding.findingId)) reportFindings.set(finding.findingId, finding);
  }
  const report = renderReport({ ...reportInput, findings: [...reportFindings.values()] });

  const incomplete = cancelled() || dispatch.stopped !== undefined || dispatch.results.some(result =>
    result.state === "partial" || result.state === "failed" || result.stopReason === "partial");
  const state: RunState = incomplete ? "partial" : "completed";
  const revision = 6;
  db.updateRunState(options.runId, state, revision);
  return { state, revision, dispatch, report };
}

function cancelledReport(options: CoordinateRunOptions, analysis: RunAnalysis): ReportInput {
  const run = options.database.getRun(options.runId);
  return {
    runId: options.runId, projectId: run?.projectId ?? "unknown", snapshotId: options.snapshotId,
    runConfigHash: options.runConfigHash, stopReason: "cancelled", toolVersion: "unknown", modelVersion: "unknown", ruleVersion: "unknown",
    components: options.database.listComponents(options.runId).map(component => ({ ...component,
      perRoundNew: Array.from({ length: component.roundsCompleted }, (_, i) => options.database.getRound(component.taskId, i + 1)?.newRiskCount ?? 0),
      stopReason: "cancelled", coverageGaps: ["analysis-cancelled"],
    })),
    risks: [], findings: analysis.components.flatMap(component => component.findings),
    coverage: { searchedFunctions: 0, totalFunctions: null, truncated: true, gaps: ["analysis-cancelled; coverage not computed"] },
  };
}
