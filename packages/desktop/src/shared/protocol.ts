import type { PluginCapability, PluginErrorBody, ToolEnvelope } from "@arkreverse/plugin-sdk";

export const DESKTOP_CHANNELS = {
  mcpSetup: "desktop:mcp-setup",
  mcpSelfCheck: "desktop:mcp-self-check",
  getState: "desktop:get-state",
  openProject: "desktop:open-project",
  createProject: "desktop:create-project",
  importApplication: "desktop:import-application",
  chooseImport: "desktop:choose-import",
  chooseImportFiles: "desktop:choose-import-files",
  chooseExportDirectory: "desktop:choose-export-directory",
  deleteProject: "desktop:delete-project",
  listProjects: "desktop:list-projects",
  projectAction: "desktop:project-action",
  closeProject: "desktop:close-project",
  importReady: "desktop:import-ready",
  takePendingImport: "desktop:take-pending-import",
  sourceCommand: "desktop:source-command",
  securityRequest: "desktop:security-request",
  showMenu: "desktop:show-menu",
  setTheme: "desktop:set-theme",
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
  readonly apiAssetsStateRoot?: string;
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

export interface PluginAttachment {
  readonly projectHandle: string;
  readonly attachmentEpoch: string;
  readonly snapshotId: string;
}

export interface PluginToolIdentity {
  readonly attachmentEpoch: string;
  readonly snapshotId: string;
}

export interface PluginToolRequestCommand {
  readonly type: "plugin-tool-request";
  readonly requestId: string;
  readonly tool: string;
  readonly args: unknown;
  readonly identity: PluginToolIdentity;
  readonly capabilities: readonly PluginCapability[];
}

export type PluginToolResponseMessage =
  | {
    readonly type: "plugin-tool-response";
    readonly requestId: string;
    readonly ok: true;
    readonly envelope: ToolEnvelope<unknown>;
  }
  | {
    readonly type: "plugin-tool-response";
    readonly requestId: string;
    readonly ok: false;
    readonly error: PluginErrorBody;
  };

export type UtilityMessage =
  | { readonly type: "ready"; readonly url: string; readonly pluginAttachment?: PluginAttachment }
  | { readonly type: "stopped" }
  | PluginToolResponseMessage
  | { readonly type: "error"; readonly message: string; readonly stack?: string };

export type UtilityCommand = { readonly type: "shutdown" } | PluginToolRequestCommand;

export function isUtilityMessage(value: unknown): value is UtilityMessage {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  const type = (value as { readonly type?: unknown }).type;
  if (type === "ready") {
    if (typeof (value as { readonly url?: unknown }).url !== "string") return false;
    const attachment = (value as { readonly pluginAttachment?: unknown }).pluginAttachment;
    return attachment === undefined || isPluginAttachment(attachment);
  }
  if (type === "stopped") return true;
  if (type === "plugin-tool-response") {
    const message = value as { readonly requestId?: unknown; readonly ok?: unknown };
    return typeof message.requestId === "string" && typeof message.ok === "boolean";
  }
  if (type === "error") return typeof (value as { readonly message?: unknown }).message === "string";
  return false;
}

export function isPluginAttachment(value: unknown): value is PluginAttachment {
  if (typeof value !== "object" || value === null) return false;
  const attachment = value as Record<string, unknown>;
  return typeof attachment.projectHandle === "string"
    && typeof attachment.attachmentEpoch === "string"
    && typeof attachment.snapshotId === "string";
}
