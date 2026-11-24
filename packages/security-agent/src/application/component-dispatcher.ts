import { PluginError } from "@arkreverse/plugin-sdk";
import type { ComponentTaskState, RoundLimits } from "../domain/round.js";
import type { ComponentRoundAgent, ComponentLoopResult } from "./component-loop.js";
import { runComponentLoop } from "./component-loop.js";
import type { StateDatabase } from "../storage/state-database.js";
import type { RunComponentInput } from "./create-run.js";

export interface DispatchComponentsOptions {
  readonly database: StateDatabase;
  readonly runId: string;
  readonly snapshotId: string;
  readonly runConfigHash: string;
  readonly tasks: readonly RunComponentInput[];
  readonly limits: RoundLimits;
  readonly concurrency?: number;
  readonly agentFor: (task: RunComponentInput) => ComponentRoundAgent;
  readonly hasOutstandingWork?: () => boolean;
  readonly hasPendingLeads?: (taskId: string) => boolean;
  readonly onRequeueForLeads?: (taskId: string) => void;
  readonly signal?: AbortSignal;
}

export interface DispatchResult {
  readonly results: readonly ComponentLoopResult[];
  readonly cancelled: boolean;
  readonly stopped?: { readonly code: string; readonly message: string };
}

export async function dispatchComponents(options: DispatchComponentsOptions): Promise<DispatchResult> {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, options.tasks.length));
  const queue = [...options.tasks];
  const resultsByTaskId = new Map<string, ComponentLoopResult>();
  let cancelled = false;
  let stopped: DispatchResult["stopped"];

  const worker = async (): Promise<void> => {
    for (;;) {
      if (stopped) return;
      if (options.signal?.aborted === true) {
        cancelled = true;
        return;
      }
      const task = queue.shift();
      if (task === undefined) return;
      try {
        const result = await runComponentLoop({
          database: options.database,
          runId: options.runId,
          taskId: task.taskId,
          snapshotId: options.snapshotId,
          runConfigHash: options.runConfigHash,
          agent: options.agentFor(task),
          limits: options.limits,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.hasOutstandingWork === undefined
            ? {}
            : { hasOutstandingWork: options.hasOutstandingWork }),
        });
        resultsByTaskId.set(task.taskId, result);
        if (result.stopReason === "cancelled") cancelled = true;
      } catch (error) {
        options.database.setComponentState(task.taskId, "partial");
        options.database.setDocument(`${task.taskId}:error`, error instanceof Error ? error.message : String(error));
        if (error instanceof PluginError && ["BUDGET_EXHAUSTED", "PROVIDER_AUTH"].includes(error.code)) stopped = { code: error.code, message: error.message };
        const component = options.database.getComponent(task.taskId);
        resultsByTaskId.set(task.taskId, {
          taskId: task.taskId,
          state: (component?.state ?? "failed") as ComponentTaskState,
          roundsCompleted: component?.roundsCompleted ?? 0,
          emptyStreak: component?.emptyStreak ?? 0,
          stopReason: "partial",
          attempts: 0,
        });
        if (!(error instanceof PluginError) && !(error instanceof Error)) throw error;
      }
    }
  };

  for (;;) {
    await Promise.all(Array.from({ length: concurrency }, async () => worker()));
    if (stopped || cancelled || !options.hasPendingLeads) break;
    const requeued: RunComponentInput[] = [];
    for (const task of options.tasks) {
      const last = resultsByTaskId.get(task.taskId);
      if (last?.stopReason !== "converged") continue;
      const rounds = options.database.getComponent(task.taskId)?.roundsCompleted ?? 0;
      if (rounds >= options.limits.maxRounds || !options.hasPendingLeads(task.taskId)) continue;
      options.onRequeueForLeads?.(task.taskId);
      requeued.push(task);
    }
    if (!requeued.length) break;
    queue.push(...requeued);
  }
  if (stopped) for (const task of queue) options.database.setDocument(`${task.taskId}:error`, `组件尚未启动：${stopped.message}`);
  const results = options.tasks.map(task => resultsByTaskId.get(task.taskId)).filter((r): r is ComponentLoopResult => r !== undefined);
  return { results, cancelled, ...(stopped === undefined ? {} : { stopped }) };
}
