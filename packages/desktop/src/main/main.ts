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
import { ProjectLibrary, assertProjectCanBeTrashed, projectDiskUsage, projectNeedsRetentionChoice,
  readProjectIdentity, setProjectRetention } from "./project-library.js";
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
    void desktop.close().then(accepted => { if (accepted) app.quit(); else quitting = false; })
      .catch(error => { quitting = false; dialog.showErrorBox("无法退出", messageOf(error)); });
  });
}

class DesktopApplication {
  readonly #service = new WorkbenchServiceHost(fileURLToPath(new URL("../service/utility-entry.js", import.meta.url)),
    error => dialog.showErrorBox("分析任务中断", error.message));
  readonly #recent = new RecentProjectsStore(join(app.getPath("userData"), "recent-projects.json"));
  readonly #library = new ProjectLibrary(join(app.getPath("userData"), "project-library.json"));
  readonly #options: DesktopCliOptions;
  #window: BrowserWindow | null = null;
  #projectRoot: string | null = null;
  #recentProjects: readonly string[] = [];
  #pendingImportPath: string | null = null;
  #switchQueue: Promise<void> = Promise.resolve();
  #disposeIpc: (() => void) | null = null;
  #closingApp = false;
  #allowWindowClose = false;
  #windowClosed: Promise<void> = Promise.resolve();

  constructor(options: DesktopCliOptions) { this.#options = options; }

  async start(): Promise<void> {
    this.#recentProjects = await this.#recent.list();
    await this.#discoverProjects();
    this.#createWindow();
    this.#disposeIpc = registerDesktopIpc({
      window: () => this.#window,
      state: () => this.state(),
      defaultProjectRoot: () => join(homedir(), "Documents"),
      openProject: (path, name) => this.scheduleOpenProject(path, name),
      importApplication: () => { void this.#chooseImport(); },
      takePendingImport: () => this.takePendingImport(),
      deleteProject: (projectId) => this.#deleteProject(projectId),
      listProjects: async () => { await this.#discoverProjects(); return this.#library.list(); },
      projectAction: (path, action) => this.#projectAction(path, action),
      closeProject: () => this.#enqueue(async () => { await this.#switch(null); }),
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
    return this.#enqueue(async () => {
    await this.#windowClosed;
    if (this.#window === null) {
      this.#createWindow();
      const window = this.#window;
      if (window === null) return;
      if (this.#service.url !== null) await loadWorkbench(window, this.#service.url);
      else await this.#switch(this.#projectRoot);
    } else this.focus();
    });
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
    void this.#enqueue(() => this.#switch(path, createProjectName))
      .catch((error: unknown) => dialog.showErrorBox("无法打开项目", messageOf(error)));
  }

  async close(): Promise<boolean> {
    return this.#enqueue(async () => {
      if (!await this.#settleProject()) return false;
      await this.#service.stop(); this.#closingApp = true;
      this.#disposeIpc?.(); this.#disposeIpc = null;
      return true;
    });
  }

  #enqueue<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#switchQueue.catch(() => undefined).then(action);
    this.#switchQueue = result.then(() => {}, () => {}); return result;
  }

  async #discoverProjects(): Promise<void> {
    await this.#library.discover(this.#recentProjects, join(homedir(), "Documents", "ArkReverse Projects"));
  }

  #createWindow(): void {
    const preloadPath = fileURLToPath(new URL("../preload/index.cjs", import.meta.url));
    this.#window = createMainWindow(preloadPath, () => this.#service.url === null ? null : new URL(this.#service.url).origin);
    this.#allowWindowClose = false;
    this.#window.on("close", event => {
      if (this.#closingApp || this.#allowWindowClose) return;
      event.preventDefault();
      void this.#enqueue(async () => {
        if (!await this.#settleProject()) return;
        this.#allowWindowClose = true;
        const window = this.#window;
        if (window) await new Promise<void>(resolve => {
          const contents = window.webContents;
          const done = () => { window.off("closed", done); contents.off("will-prevent-unload", done); resolve(); };
          window.once("closed", done); contents.once("will-prevent-unload", done); window.close();
        });
      }).catch(error => dialog.showErrorBox("无法关闭项目", messageOf(error)));
    });
    this.#window.webContents.on("will-prevent-unload", () => { this.#allowWindowClose = false; });
    this.#window.on("closed", () => {
      this.#window = null;
      if (!this.#closingApp) this.#windowClosed = this.#service.stop().then(() => { this.#projectRoot = null; })
        .catch(error => { this.#projectRoot = null; dialog.showErrorBox("分析服务关闭异常", messageOf(error)); });
    });
  }

  async #switch(projectRoot: string | null, createProjectName?: string, createProjectInputPath?: string): Promise<boolean> {
    await this.#windowClosed;
    if (projectRoot !== null && createProjectName === undefined) await readProjectIdentity(projectRoot);
    if (projectRoot !== this.#projectRoot && !await this.#settleProject()) return false;
    this.#pendingImportPath = null;
    const serviceOptions = this.#serviceOptions(projectRoot, createProjectName, createProjectInputPath);
    let url: string;
    try { url = await this.#service.start(serviceOptions); }
    catch (error) {
      if (projectRoot !== null && createProjectName !== undefined) {
        try { await this.#library.add(projectRoot, false);
          if (createProjectInputPath !== undefined) await setProjectRetention(projectRoot, "pending"); } catch { /* Creation may have failed before a project existed. */ }
      }
      // Restore a usable workspace when the new location is not writable or its backend fails.
      try {
        const restored = await this.#service.start(this.#serviceOptions(this.#projectRoot));
        if (this.#window) await loadWorkbench(this.#window, restored);
      } catch { this.#projectRoot = null; }
      throw error;
    }
    this.#projectRoot = projectRoot;
    if (projectRoot !== null) {
      await this.#library.add(projectRoot);
      if (createProjectInputPath !== undefined) await setProjectRetention(projectRoot, "pending");
      this.#recentProjects = await this.#recent.add(projectRoot);
    }
    this.#installMenu();
    if (this.#window !== null) {
      this.#window.setTitle(projectRoot === null ? "ArkReverse" : `${basename(projectRoot, ".arkr")} — ArkReverse`);
      await loadWorkbench(this.#window, url);
    }
    return true;
  }

  async #settleProject(): Promise<boolean> {
    const path = this.#projectRoot;
    if (path === null || !await projectNeedsRetentionChoice(path)) return true;
    const manifest = await readProjectIdentity(path);
    const options = { type: "question" as const, title: "保留分析项目", message: `是否保留“${manifest.name}”的分析数据？`,
      detail: `保存位置：${path}\n\n数据已写入该项目，包含原包副本、分析索引及重命名和批注。保留后可直接重新打开；不保留会将整个项目移到废纸篓，原始应用文件不受影响。正在运行的任务会停止。`,
      buttons: ["保留项目", "不保留，移到废纸篓", "取消"], defaultId: 0, cancelId: 2, noLink: true };
    const result = this.#window === null ? await dialog.showMessageBox(options) : await dialog.showMessageBox(this.#window, options);
    if (result.response === 2) return false;
    if (result.response === 0) { await setProjectRetention(path, "keep"); return true; }
    await this.#service.stop();
    try { await assertProjectCanBeTrashed(path, manifest.projectId); await shell.trashItem(path); }
    catch (error) { await this.#service.start(this.#serviceOptions(path)); throw error; }
    await this.#library.remove(path); this.#recentProjects = await this.#recent.remove(path);
    this.#projectRoot = null; this.#installMenu(); return true;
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
    const exe = (name: string) => process.platform === "win32" ? `${name}.exe` : name;
    const analysisRuntime = app.isPackaged ? {
      rootPath: runtimeRoot,
      stageWorkerPath: join(runtimeRoot, "scripts", "workers", "project-analysis-stage-worker.mjs"),
      rawInspectorPath: join(runtimeRoot, "native", "bin", exe("arkr-raw-inspect")),
      graphInspectorPath: join(runtimeRoot, "native", "bin", exe("arkr-abckit-inspect")),
      disassemblerPath: join(runtimeRoot, "native", "bin", exe("ark_disasm")),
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
      closeProject: () => { void this.#enqueue(() => this.#switch(null)).catch(error => dialog.showErrorBox("无法关闭项目", messageOf(error))); },
      revealProject: () => { if (this.#projectRoot) shell.showItemInFolder(this.#projectRoot); },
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
    void this.#enqueue(async () => {
      let plan: Awaited<ReturnType<typeof automaticProjectForImport>>;
      try { plan = await automaticProjectForImport(path, join(homedir(), "Documents"), (await this.#library.list()).map(item => item.path)); }
      catch (error) {
        if (!/EACCES|EPERM|EROFS|permission|read.only/i.test(messageOf(error))) throw error;
        const choice = await dialog.showMessageBox(this.#window!, { type: "warning", message: "无法访问原包旁的项目位置",
          detail: `${dirname(path)}\n${messageOf(error)}\n请选择项目保存位置。`, buttons: ["选择位置", "取消"], cancelId: 1 });
        if (choice.response !== 0) return;
        const target = await chooseNewProject(this.#window!, dirname(path)); if (!target) return;
        plan = { ...target, create: true, analyze: true };
      }
      if (this.#projectRoot !== plan.path || this.#service.url === null) {
        try {
          if (!await this.#switch(plan.path, plan.create ? plan.name : undefined, plan.create ? path : undefined)) return;
        } catch (error) {
          if (!plan.create || !/EACCES|EPERM|EROFS|permission|read.only/i.test(messageOf(error))) throw error;
          const choice = await dialog.showMessageBox(this.#window!, { type: "warning", message: "无法在原包旁创建分析项目",
            detail: `${plan.path}\n${messageOf(error)}\n请选择项目保存位置。`, buttons: ["选择位置", "取消"], cancelId: 1 });
          if (choice.response !== 0) return;
          const target = await chooseNewProject(this.#window!, dirname(path), plan.name);
          if (!target || !await this.#switch(target.path, target.name, path)) return;
        }
      }
      this.#pendingImportPath = plan.analyze ? path : null;
      if (plan.analyze && this.#window !== null && !this.#window.isDestroyed())
        this.#window.webContents.send(DESKTOP_CHANNELS.importReady);
      else this.#window?.webContents.send(DESKTOP_CHANNELS.sourceCommand, "project-reused");
    }).catch((error: unknown) => dialog.showErrorBox("无法导入应用", messageOf(error)));
  }

  async #projectAction(path: string, action: string): Promise<unknown> {
    const item = await this.#library.require(path);
    if (action === "forget") {
      if (item.available) throw new Error("项目仍在磁盘上，请使用移到废纸篓；失效记录才能移除");
      await this.#library.remove(item.path); this.#recentProjects = await this.#recent.remove(item.path); this.#installMenu(); return {};
    }
    if (!item.available) throw new Error(item.reason ?? "项目不可用");
    if (action === "open") { this.scheduleOpenProject(item.path); return {}; }
    if (action === "reveal") { shell.showItemInFolder(item.path); return {}; }
    if (action === "measure") return projectDiskUsage(item.path);
    if (action !== "trash") throw new Error("未知项目操作");
    return this.#enqueue(async () => {
      const result = await dialog.showMessageBox(this.#window!, { type: "warning", message: `将“${item.name}”移到废纸篓？`,
        detail: `${item.path}\n整个项目的分析数据、索引和批注将一起移走。原始应用文件不会删除。`,
        buttons: ["移到废纸篓", "取消"], defaultId: 1, cancelId: 1 });
      if (result.response !== 0) return { deleted: false };
      const current = this.#projectRoot === item.path;
      if (current) await this.#service.stop();
      try { await assertProjectCanBeTrashed(item.path, item.projectId); await shell.trashItem(item.path); }
      catch (error) { if (current) await this.#service.start(this.#serviceOptions(item.path)); throw error; }
      await this.#library.remove(item.path); this.#recentProjects = await this.#recent.remove(item.path); this.#installMenu();
      if (current) { this.#projectRoot = null; setImmediate(() => this.scheduleWelcome()); }
      return { deleted: true };
    });
  }

  private scheduleWelcome(): void { void this.#enqueue(() => this.#switch(null)).catch(error => dialog.showErrorBox("无法关闭项目", messageOf(error))); }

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
        try { await assertProjectCanBeTrashed(target.path, target.projectId); await shell.trashItem(target.path); }
        catch (error) { await this.#switch(target.path); throw error; }
        this.#recentProjects = await this.#recent.remove(target.path);
        await this.#library.remove(target.path); this.#projectRoot = null;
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
