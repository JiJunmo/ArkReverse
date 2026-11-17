import { PluginError } from "@arkreverse/plugin-sdk";
import type { StateDatabase } from "../storage/state-database.js";

export interface RunComponentInput {
  readonly taskId: string;
  readonly componentId: string;
}

export interface CreateRunInput {
  readonly runId: string;
  readonly projectId: string;
  readonly snapshotId: string;
  readonly runConfigHash: string;
  readonly components: readonly RunComponentInput[];
}

export interface CreatedRun {
  readonly runId: string;
  readonly tasks: readonly RunComponentInput[];
}

export function createRun(database: StateDatabase, input: CreateRunInput): CreatedRun {
  if (input.components.length === 0) {
    throw new PluginError("INVALID_ARGUMENT", "A run requires at least one component");
  }
  const taskIds = new Set<string>();
  const componentIds = new Set<string>();
  for (const component of input.components) {
    if (component.taskId.length === 0 || component.componentId.length === 0) {
      throw new PluginError("INVALID_ARGUMENT", "Component ids must not be empty");
    }
    if (taskIds.has(component.taskId)) {
      throw new PluginError("INVALID_ARGUMENT", `Duplicate component task ${component.taskId}`);
    }
    if (componentIds.has(component.componentId)) {
      throw new PluginError("INVALID_ARGUMENT", `Duplicate component ${component.componentId}`);
    }
    taskIds.add(component.taskId);
    componentIds.add(component.componentId);
  }
  const now = new Date().toISOString();
  database.createRun({
    runId: input.runId,
    projectId: input.projectId,
    snapshotId: input.snapshotId,
    runConfigHash: input.runConfigHash,
    state: "preparing",
    revision: 1,
    createdAt: now,
  });
  for (const component of input.components) {
    database.createComponent({
      taskId: component.taskId,
      runId: input.runId,
      componentId: component.componentId,
      state: "queued",
      roundsCompleted: 0,
      emptyStreak: 0,
    });
  }
  return { runId: input.runId, tasks: [...input.components] };
}
