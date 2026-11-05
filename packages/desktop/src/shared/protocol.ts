export const DESKTOP_CHANNELS = {
  mcpSetup: "desktop:mcp-setup",
  mcpSelfCheck: "desktop:mcp-self-check",
  getState: "desktop:get-state",
  openProject: "desktop:open-project",
  createProject: "desktop:create-project",
  importApplication: "desktop:import-application",
  chooseImport: "desktop:choose-import",
  chooseExportDirectory: "desktop:choose-export-directory",
  deleteProject: "desktop:delete-project",
  listProjects: "desktop:list-projects",
  projectAction: "desktop:project-action",
  closeProject: "desktop:close-project",
  importReady: "desktop:import-ready",
  takePendingImport: "desktop:take-pending-import",
  sourceCommand: "desktop:source-command",
} as const;

export interface DesktopState {
  readonly projectRoot: string | null;
  readonly serviceUrl: string | null;
  readonly platform: NodeJS.Platform;
}

export interface DesktopProjectDeletionResult {
  readonly deleted: boolean;
  readonly scope: "analysis" | "workspace";
  readonly name: string;
}

export interface WorkbenchServiceOptions {
  readonly analysesRoot: string;
  readonly projectRoot?: string;
  readonly webRoot: string;
  readonly createProjectName?: string;
  readonly createProjectInputPath?: string;
  readonly analysisRuntime?: AnalysisRuntimeOptions;
}

export interface AnalysisRuntimeOptions {
  readonly rootPath: string;
  readonly stageWorkerPath: string;
  readonly rawInspectorPath: string;
  readonly graphInspectorPath: string;
  readonly disassemblerPath: string;
}

export type UtilityMessage =
  | { readonly type: "ready"; readonly url: string }
  | { readonly type: "stopped" }
  | { readonly type: "error"; readonly message: string; readonly stack?: string };

export type UtilityCommand = { readonly type: "shutdown" };

export function isUtilityMessage(value: unknown): value is UtilityMessage {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  const type = (value as { readonly type?: unknown }).type;
  if (type === "ready") return typeof (value as { readonly url?: unknown }).url === "string";
  if (type === "stopped") return true;
  if (type === "error") return typeof (value as { readonly message?: unknown }).message === "string";
  return false;
}
