import { contextBridge, ipcRenderer } from "electron";
import type { ArkReverseDesktopBridge } from "./bridge.js";

const channels = {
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

const bridge: ArkReverseDesktopBridge = {
  isDesktop: true,
  securityRequest: (method, payload = {}) => ipcRenderer.invoke(channels.securityRequest, { method, payload }),
  mcpSetup: options => ipcRenderer.invoke(channels.mcpSetup, options),
  mcpSelfCheck: () => ipcRenderer.invoke(channels.mcpSelfCheck),
  getState: () => ipcRenderer.invoke(channels.getState),
  openProject: () => ipcRenderer.invoke(channels.openProject),
  createProject: () => ipcRenderer.invoke(channels.createProject),
  importApplication: () => ipcRenderer.invoke(channels.importApplication),
  chooseImport: () => ipcRenderer.invoke(channels.chooseImport),
  chooseImportFiles: () => ipcRenderer.invoke(channels.chooseImportFiles),
  chooseExportDirectory: () => ipcRenderer.invoke(channels.chooseExportDirectory),
  deleteProject: (projectId) => ipcRenderer.invoke(channels.deleteProject, projectId),
  listProjects: () => ipcRenderer.invoke(channels.listProjects),
  projectAction: input => ipcRenderer.invoke(channels.projectAction, input),
  closeProject: () => ipcRenderer.invoke(channels.closeProject),
  takePendingImport: () => ipcRenderer.invoke(channels.takePendingImport),
  showMenu: (position) => ipcRenderer.invoke(channels.showMenu, position),
  setTheme: (theme) => ipcRenderer.invoke(channels.setTheme, theme),
  onImportReady(callback) {
    const listener = () => { callback(); };
    ipcRenderer.on(channels.importReady, listener);
    return () => ipcRenderer.removeListener(channels.importReady, listener);
  },
  onSourceCommand(callback) {
    const listener = (_event: unknown, command: unknown) => { if (typeof command === "string") callback(command); };
    ipcRenderer.on(channels.sourceCommand, listener);
    return () => ipcRenderer.removeListener(channels.sourceCommand, listener);
  },
};

contextBridge.exposeInMainWorld("arkreverseDesktop", bridge);
