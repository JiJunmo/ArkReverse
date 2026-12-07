import { app, ipcMain, Menu, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMcpSetup, checkMcpSetup } from "./mcp-setup.js";
import { DESKTOP_CHANNELS, type DesktopProjectDeletionResult, type DesktopState } from "../shared/protocol.js";
import { chooseExportDirectory, chooseImportFile, chooseImportFiles, chooseNewProject, chooseProject } from "./file-access.js";
import { applyWindowTitleBarTheme } from "./window.js";

export interface DesktopIpcActions {
  readonly window: () => BrowserWindow | null;
  readonly state: () => DesktopState;
  readonly defaultProjectRoot: () => string;
  readonly openProject: (path: string, createProjectName?: string) => void;
  readonly importApplication: () => void;
  readonly takePendingImport: () => string | readonly string[] | null;
  readonly deleteProject: (projectId: string) => Promise<DesktopProjectDeletionResult>;
  readonly listProjects: () => Promise<readonly import("./project-library.js").LibraryProjectStatus[]>;
  readonly projectAction: (path: string, action: string) => Promise<unknown>;
  readonly closeProject: () => Promise<void>;
  readonly securityRequest: (method: string, payload: unknown) => Promise<unknown>;
}

export function registerDesktopIpc(actions: DesktopIpcActions): () => void {
  const setup = (options: unknown) => {
    const value = options as { root?: unknown; permission?: unknown } | undefined;
    if (value !== undefined && (typeof value !== "object" || value === null ||
      value.root !== undefined && typeof value.root !== "string" || value.permission !== undefined && typeof value.permission !== "string"))
      throw new Error("MCP 设置参数无效");
    return buildMcpSetup({ packaged: app.isPackaged, executable: process.execPath, resourcesPath: process.resourcesPath,
      desktopRoot: fileURLToPath(new URL("../../../", import.meta.url)),
      defaultRoot: actions.state().projectRoot === null ? actions.defaultProjectRoot() : dirname(actions.state().projectRoot!),
      ...(typeof value?.root === "string" ? { root: value.root } : {}),
      ...(typeof value?.permission === "string" ? { permission: value.permission } : {}) });
  };
  const trusted = (event: IpcMainInvokeEvent) => {
    const window = actions.window();
    if (window === null || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("拒绝来自非工作台页面的桌面请求");
    const state = actions.state();
    if (state.serviceUrl === null || new URL(event.senderFrame.url).origin !== new URL(state.serviceUrl).origin)
      throw new Error("拒绝来自非本地工作台的桌面请求");
  };
  ipcMain.handle(DESKTOP_CHANNELS.getState, (event) => { trusted(event); return actions.state(); });
  ipcMain.handle(DESKTOP_CHANNELS.securityRequest, (event, value: unknown) => {
    trusted(event);
    const request = value as { method?: unknown; payload?: unknown } | null;
    if (!request || typeof request.method !== "string") throw new Error("安全分析请求无效");
    return actions.securityRequest(request.method, request.payload);
  });
  ipcMain.handle(DESKTOP_CHANNELS.listProjects, event => { trusted(event); return actions.listProjects(); });
  ipcMain.handle(DESKTOP_CHANNELS.closeProject, event => { trusted(event); return actions.closeProject(); });
  ipcMain.handle(DESKTOP_CHANNELS.projectAction, (event, value: unknown) => {
    trusted(event);
    const input = value as { path?: unknown; action?: unknown } | null;
    if (typeof input?.path !== "string" || typeof input.action !== "string") throw new Error("项目操作参数无效");
    return actions.projectAction(input.path, input.action);
  });
  ipcMain.handle(DESKTOP_CHANNELS.mcpSetup, (event, options: unknown) => { trusted(event); return setup(options); });
  ipcMain.handle(DESKTOP_CHANNELS.mcpSelfCheck, async (event) => { trusted(event); return checkMcpSetup(setup(undefined)); });
  ipcMain.handle(DESKTOP_CHANNELS.openProject, async (event) => {
    trusted(event); const window = actions.window(); if (window === null) return null;
    const path = await chooseProject(window);
    if (path !== null) setImmediate(() => actions.openProject(path));
    return path;
  });
  ipcMain.handle(DESKTOP_CHANNELS.createProject, async (event) => {
    trusted(event); const window = actions.window(); if (window === null) return null;
    const project = await chooseNewProject(window, actions.defaultProjectRoot());
    if (project !== null) setImmediate(() => actions.openProject(project.path, project.name));
    return project?.path ?? null;
  });
  ipcMain.handle(DESKTOP_CHANNELS.importApplication, (event) => {
    trusted(event); actions.importApplication();
  });
  ipcMain.handle(DESKTOP_CHANNELS.chooseImport, async (event) => {
    trusted(event); const window = actions.window(); return window === null ? null : chooseImportFile(window);
  });
  ipcMain.handle(DESKTOP_CHANNELS.chooseImportFiles, async (event) => {
    trusted(event); const window = actions.window(); return window === null ? [] : chooseImportFiles(window);
  });
  ipcMain.handle(DESKTOP_CHANNELS.chooseExportDirectory, async (event) => {
    trusted(event); const window = actions.window(); return window === null ? null : chooseExportDirectory(window);
  });
  ipcMain.handle(DESKTOP_CHANNELS.deleteProject, async (event, projectId: unknown) => {
    trusted(event);
    if (typeof projectId !== "string" || projectId.length === 0) throw new Error("缺少要删除的分析项目标识");
    return actions.deleteProject(projectId);
  });
  ipcMain.handle(DESKTOP_CHANNELS.takePendingImport, (event) => {
    trusted(event); return actions.takePendingImport();
  });
  ipcMain.handle(DESKTOP_CHANNELS.showMenu, (event, value: unknown) => {
    trusted(event);
    const window = actions.window();
    const menu = Menu.getApplicationMenu();
    if (window === null || menu === null) return;
    const position = value as { x?: unknown; y?: unknown } | undefined;
    const x = typeof position?.x === "number" && Number.isFinite(position.x) ? Math.round(position.x) : undefined;
    const y = typeof position?.y === "number" && Number.isFinite(position.y) ? Math.round(position.y) : undefined;
    menu.popup({ window, ...(x === undefined ? {} : { x }), ...(y === undefined ? {} : { y }) });
  });
  ipcMain.handle(DESKTOP_CHANNELS.setTheme, (event, theme: unknown) => {
    trusted(event);
    const window = actions.window();
    if (window === null || (theme !== "light" && theme !== "dark")) return;
    applyWindowTitleBarTheme(window, theme);
  });
  return () => { for (const channel of [DESKTOP_CHANNELS.getState, DESKTOP_CHANNELS.openProject,
    DESKTOP_CHANNELS.createProject, DESKTOP_CHANNELS.importApplication, DESKTOP_CHANNELS.chooseImport, DESKTOP_CHANNELS.chooseImportFiles,
    DESKTOP_CHANNELS.chooseExportDirectory, DESKTOP_CHANNELS.deleteProject, DESKTOP_CHANNELS.takePendingImport,
    DESKTOP_CHANNELS.mcpSetup, DESKTOP_CHANNELS.mcpSelfCheck, DESKTOP_CHANNELS.listProjects,
    DESKTOP_CHANNELS.projectAction, DESKTOP_CHANNELS.closeProject, DESKTOP_CHANNELS.securityRequest,
    DESKTOP_CHANNELS.showMenu, DESKTOP_CHANNELS.setTheme])
    ipcMain.removeHandler(channel); };
}
