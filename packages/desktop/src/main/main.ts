import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, shell } from "electron";
import { chooseImportFile, chooseNewProject, chooseProject } from "./file-access.js";
import { registerDesktopIpc } from "./ipc-router.js";
import { installApplicationMenu } from "./menu.js";
import { parseDesktopArgs, type DesktopCliOptions } from "./options.js";
import { resolveProjectDeletionTarget } from "./project-deletion.js";
import { automaticProjectForImport } from "./project-selection.js";
import { RecentProjectsStore } from "./recent-projects.js";
import { WorkbenchServiceHost } from "./service-host.js";
import { createMainWindow, loadWorkbench } from "./window.js";
import { DESKTOP_CHANNELS, type DesktopState, type WorkbenchServiceOptions } from "../shared/protocol.js";

app.setName("ArkReverse");

async function boot(): Promise<void> {
  const options = parseArguments(process.argv, app.isPackaged);
  const desktop = new DesktopApplication(options);
  app.on("second-instance", (_event, argv) => {
    const incoming = tryParseArguments(argv, app.isPackaged);
    if (incoming?.projectRoot !== undefined) desktop.scheduleOpenProject(incoming.projectRoot);
    desktop.focus();
  });
  await app.whenReady();
  await desktop.start();
  app.on("activate", () => { void desktop.activate(); });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  let quitting = false;
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault(); quitting = true;
    void desktop.close().finally(() => app.quit());
  });
}

class DesktopApplication {
  readonly #service = new WorkbenchServiceHost(fileURLToPath(new URL("../service/utility-entry.js", import.meta.url)),
    error => dialog.showErrorBox("分析任务中断", error.message));
  readonly #recent = new RecentProjectsStore(join(app.getPath("userData"), "recent-projects.json"));
  readonly #options: DesktopCliOptions;
  #window: BrowserWindow | null = null;
  #projectRoot: string | null = null;
  #recentProjects: readonly string[] = [];
  #pendingImportPath: string | null = null;
  #switchQueue: Promise<void> = Promise.resolve();
  #disposeIpc: (() => void) | null = null;

  constructor(options: DesktopCliOptions) { this.#options = options; }

  async start(): Promise<void> {
    this.#recentProjects = await this.#recent.list();
    this.#createWindow();
    this.#disposeIpc = registerDesktopIpc({
      window: () => this.#window,
      state: () => this.state(),
      defaultProjectRoot: () => join(homedir(), "Documents"),
      openProject: (path, name) => this.scheduleOpenProject(path, name),
      importApplication: () => { void this.#chooseImport(); },
      takePendingImport: () => this.takePendingImport(),
      deleteProject: (projectId) => this.#deleteProject(projectId),
    });
    this.#installMenu();
    if (this.#options.projectRoot !== undefined) {
      try { await this.#switch(this.#options.projectRoot); }
      catch (error) {
        console.error(`Unable to open requested project ${this.#options.projectRoot}:`, error);
        dialog.showErrorBox("无法打开项目", messageOf(error));
        await this.#switch(null);
      }
    } else await this.#openFirstRecentProject();
  }

  async activate(): Promise<void> {
    if (this.#window === null) {
      this.#createWindow();
      const window = this.#window;
      if (window === null) return;
      if (this.#service.url !== null) await loadWorkbench(window, this.#service.url);
      else await this.#switch(this.#projectRoot);
    } else this.focus();
  }

  focus(): void {
    if (this.#window === null) return;
    if (this.#window.isMinimized()) this.#window.restore();
    this.#window.show(); this.#window.focus();
  }

  state(): DesktopState {
    return { projectRoot: this.#projectRoot, serviceUrl: this.#service.url, platform: process.platform };
  }

  takePendingImport(): string | null {
    const path = this.#pendingImportPath;
    this.#pendingImportPath = null;
    return path;
  }

  scheduleOpenProject(path: string, createProjectName?: string): void {
    this.#switchQueue = this.#switchQueue.catch(() => undefined).then(() => this.#switch(path, createProjectName))
      .catch((error: unknown) => dialog.showErrorBox("无法打开项目", messageOf(error)));
  }

  async close(): Promise<void> {
    this.#disposeIpc?.(); this.#disposeIpc = null;
    await this.#service.stop();
  }

  #createWindow(): void {
    const preloadPath = fileURLToPath(new URL("../preload/index.cjs", import.meta.url));
    this.#window = createMainWindow(preloadPath, () => this.#service.url === null ? null : new URL(this.#service.url).origin);
    this.#window.on("closed", () => { this.#window = null; });
  }

  async #switch(projectRoot: string | null, createProjectName?: string, createProjectInputPath?: string): Promise<void> {
    if (projectRoot !== null && createProjectName === undefined) await access(join(projectRoot, "project.json"));
    const serviceOptions = this.#serviceOptions(projectRoot, createProjectName, createProjectInputPath);
    const url = await this.#service.start(serviceOptions);
    this.#projectRoot = projectRoot;
    if (projectRoot !== null) this.#recentProjects = await this.#recent.add(projectRoot);
    this.#installMenu();
    if (this.#window !== null) {
      this.#window.setTitle(projectRoot === null ? "ArkReverse" : `${basename(projectRoot, ".arkr")} — ArkReverse`);
      await loadWorkbench(this.#window, url);
    }
  }

  async #openFirstRecentProject(): Promise<void> {
    for (const path of this.#recentProjects) {
      try {
        await access(join(path, "project.json"));
        await this.#switch(path);
        return;
      } catch (error) {
        console.error(`Unable to open recent project ${path}:`, error);
        /* A stale, locked, or incompatible recent project must not block the next one. */
      }
    }
    await this.#switch(null);
  }

  #serviceOptions(projectRoot: string | null, createProjectName?: string,
                  createProjectInputPath?: string): WorkbenchServiceOptions {
    const webRoot = app.isPackaged
      ? join(process.resourcesPath, "web")
      : fileURLToPath(new URL("../../../../workbench/web/", import.meta.url));
    const analysesRoot = projectRoot === null
      ? this.#options.analysesRoot ?? join(app.getPath("userData"), "analyses")
      : join(projectRoot, "analyses");
    const runtimeRoot = join(process.resourcesPath, "analysis-runtime");
    const analysisRuntime = app.isPackaged ? {
      rootPath: runtimeRoot,
      stageWorkerPath: join(runtimeRoot, "scripts", "workers", "project-analysis-stage-worker.mjs"),
      rawInspectorPath: join(runtimeRoot, "native", "bin", "arkr-raw-inspect"),
      graphInspectorPath: join(runtimeRoot, "native", "bin", "arkr-abckit-inspect"),
      disassemblerPath: join(runtimeRoot, "native", "bin", "ark_disasm"),
    } : undefined;
    return { analysesRoot, webRoot, ...(projectRoot === null ? {} : { projectRoot }),
      ...(createProjectName === undefined ? {} : { createProjectName }),
      ...(createProjectInputPath === undefined ? {} : { createProjectInputPath }),
      ...(analysisRuntime === undefined ? {} : { analysisRuntime }) };
  }

  #installMenu(): void {
    installApplicationMenu({
      window: () => this.#window,
      recentProjects: this.#recentProjects,
      newProject: () => { void this.#newProject(); },
      openProject: () => { void this.#openProject(); },
      openRecentProject: (path) => this.scheduleOpenProject(path),
      chooseImport: () => { void this.#chooseImport(); },
      clearRecentProjects: () => { void this.#recent.clear().then(() => { this.#recentProjects = []; this.#installMenu(); }); },
    });
  }

  async #newProject(): Promise<void> {
    if (this.#window === null) return;
    const project = await chooseNewProject(this.#window, join(homedir(), "Documents"));
    if (project !== null) this.scheduleOpenProject(project.path, project.name);
  }

  async #openProject(): Promise<void> {
    if (this.#window === null) return;
    const path = await chooseProject(this.#window);
    if (path !== null) this.scheduleOpenProject(path);
  }

  async #chooseImport(): Promise<void> {
    if (this.#window === null) return;
    const path = await chooseImportFile(this.#window);
    if (path === null) return;
    this.#pendingImportPath = path;
    this.#switchQueue = this.#switchQueue.catch(() => undefined).then(async () => {
      const plan = await automaticProjectForImport(path, join(homedir(), "Documents"));
      if (this.#projectRoot !== plan.path || this.#service.url === null)
        await this.#switch(plan.path, plan.create ? plan.name : undefined, plan.create ? path : undefined);
      if (this.#window !== null && !this.#window.isDestroyed())
        this.#window.webContents.send(DESKTOP_CHANNELS.importReady);
    }).catch((error: unknown) => dialog.showErrorBox("无法导入应用", messageOf(error)));
  }

  async #deleteProject(projectId: string): Promise<import("../shared/protocol.js").DesktopProjectDeletionResult> {
    const projectRoot = this.#projectRoot;
    const window = this.#window;
    if (projectRoot === null || window === null) throw new Error("请先打开包含该分析结果的 ArkReverse 项目");
    const target = await resolveProjectDeletionTarget(projectRoot, projectId);
    const workspace = target.scope === "workspace";
    let cleanupPlan: { planId: string; digest: string; reclaimableBytes: number; files: readonly unknown[] } | undefined;
    const mutate = async (path: string, body: unknown) => {
      const serviceUrl = this.#service.url; if (serviceUrl === null) throw new Error("本地分析服务未运行");
      const capabilities = await (await fetch(new URL("/api/capabilities", serviceUrl))).json() as { mutationToken: string };
      const response = await fetch(new URL(path, serviceUrl), { method: "POST", headers: {
        "Content-Type": "application/json", "x-arkreverse-token": capabilities.mutationToken }, body: JSON.stringify(body) });
      const value: unknown = await response.json();
      if (!response.ok) throw new Error((value as { error?: { message: string } }).error?.message ?? "清理失败"); return value;
    };
    if (!workspace) cleanupPlan = await mutate("/api/cleanup/preview", { scope: "analysis", analysisId: projectId }) as typeof cleanupPlan;
    const confirmation = await dialog.showMessageBox(window, {
      type: "warning",
      title: workspace ? "删除 ArkReverse 项目" : "删除分析结果",
      message: workspace ? `将整个“${target.name}”项目移到废纸篓？` : `移除“${target.name}”的历史分析结果？`,
      detail: workspace
        ? "该项目中的分析结果、索引、批注和缓存都会被移走。原始 HAP / APP 文件不会删除。"
        : `按预览计划移除 ${cleanupPlan!.files.length} 个文件，可回收 ${(cleanupPlan!.reclaimableBytes / 1024 ** 2).toFixed(2)} MiB。仍被引用的文件、原始输入和批注保留。该清理不进入废纸篓。`,
      buttons: [workspace ? "移到废纸篓" : "执行清理", "取消"], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (confirmation.response !== 0) return { deleted: false, scope: target.scope, name: target.name };
    if (!workspace) {
      await mutate("/api/cleanup/execute", { planId: cleanupPlan!.planId, digest: cleanupPlan!.digest });
      return { deleted: true, scope: target.scope, name: target.name };
    }
    setImmediate(() => {
      this.#switchQueue = this.#switchQueue.catch(() => undefined).then(async () => {
        if (this.#projectRoot !== target.path) throw new Error("当前项目已经切换，已取消删除");
        await this.#service.stop();
        try { await shell.trashItem(target.path); }
        catch (error) { await this.#switch(target.path); throw error; }
        this.#recentProjects = await this.#recent.remove(target.path);
        await this.#switch(null);
      }).catch((error: unknown) => dialog.showErrorBox("无法删除项目", messageOf(error)));
    });
    return { deleted: true, scope: target.scope, name: target.name };
  }
}

function parseArguments(argv: readonly string[], packaged: boolean): DesktopCliOptions {
  return parseDesktopArgs(argv.slice(packaged ? 1 : 2));
}

function tryParseArguments(argv: readonly string[], packaged: boolean): DesktopCliOptions | null {
  try { return parseArguments(argv, packaged); }
  catch { return null; }
}

function messageOf(error: unknown): string {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return "所选目录不是 ArkReverse 项目，缺少 project.json。";
  return error instanceof Error ? error.message : String(error);
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();
else void boot().catch((error: unknown) => {
  console.error("ArkReverse failed to start", error);
  dialog.showErrorBox("ArkReverse 启动失败", messageOf(error));
  app.quit();
});
