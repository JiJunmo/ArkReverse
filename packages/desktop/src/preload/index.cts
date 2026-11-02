import { contextBridge, ipcRenderer } from "electron";
import type { ArkReverseDesktopBridge } from "./bridge.js";

const channels = {
  getState: "desktop:get-state",
  openProject: "desktop:open-project",
  createProject: "desktop:create-project",
  importApplication: "desktop:import-application",
  chooseImport: "desktop:choose-import",
  chooseExportDirectory: "desktop:choose-export-directory",
  deleteProject: "desktop:delete-project",
  importReady: "desktop:import-ready",
  takePendingImport: "desktop:take-pending-import",
} as const;

const bridge: ArkReverseDesktopBridge = {
  isDesktop: true,
  getState: () => ipcRenderer.invoke(channels.getState),
  openProject: () => ipcRenderer.invoke(channels.openProject),
  createProject: () => ipcRenderer.invoke(channels.createProject),
  importApplication: () => ipcRenderer.invoke(channels.importApplication),
  chooseImport: () => ipcRenderer.invoke(channels.chooseImport),
  chooseExportDirectory: () => ipcRenderer.invoke(channels.chooseExportDirectory),
  deleteProject: (projectId) => ipcRenderer.invoke(channels.deleteProject, projectId),
  takePendingImport: () => ipcRenderer.invoke(channels.takePendingImport),
  onImportReady(callback) {
    const listener = () => { callback(); };
    ipcRenderer.on(channels.importReady, listener);
    return () => ipcRenderer.removeListener(channels.importReady, listener);
  },
};

contextBridge.exposeInMainWorld("arkreverseDesktop", bridge);
