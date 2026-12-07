import { access } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, shell } from "electron";
import { PluginError, SECURITY_PLUGIN_METHODS, type PluginCapability, type RpcRequest, type SecurityModelSave } from "@arkreverse/plugin-sdk";
import { ModelSettingsStore } from "./model-settings.js";
import { chooseImportFiles, chooseNewProject, chooseProject } from "./file-access.js";
import { registerDesktopIpc } from "./ipc-router.js";
import { installApplicationMenu } from "./menu.js";
import { parseDesktopArgs, type DesktopCliOptions } from "./options.js";
import { resolveProjectDeletionTarget } from "./project-deletion.js";
import { automaticProjectForImport } from "./project-selection.js";
import { RecentProjectsStore } from "./recent-projects.js";
import { ProjectLibrary, assertProjectCanBeTrashed, projectDiskUsage, projectNeedsRetentionChoice,
  readProjectIdentity, setProjectRetention } from "./project-library.js";
import { WorkbenchServiceHost } from "./service-host.js";
import { BuiltInSecurityPlugin } from "./plugin-runtime.js";
import { createMainWindow, loadWorkbench } from "./window.js";
import { DESKTOP_CHANNELS, type DesktopState, type WorkbenchServiceOptions } from "../shared/protocol.js";

app.setName("ArkReverse");

async function boot(options: DesktopCliOptions): Promise<void> {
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
  readonly #securityPlugin = new BuiltInSecurityPlugin({
    storageRoot: join(app.getPath("userData"), "security-agent"),
    onPluginRequest: (pluginId, request) => this.#handlePluginRequest(pluginId, request),
  });
  readonly #models = new ModelSettingsStore(join(app.getPath("userData"), "security-agent", "models.json"));
  readonly #recent = new RecentProjectsStore(join(app.getPath("userData"), "recent-projects.json"));
  readonly #library = new ProjectLibrary(join(app.getPath("userData"), "project-library.json"));
  readonly #options: DesktopCliOptions;
  #window: BrowserWindow | null = null;
  #projectRoot: string | null = null;
  #recentProjects: readonly string[] = [];
  #pendingImportPath: string | readonly string[] | null = null;
  #switchQueue: Promise<void> = Promise.resolve();
  #disposeIpc: (() => void) | null = null;
  #closingApp = false;
  #pluginStart: Promise<void> = Promise.resolve();
  #allowWindowClose = false;
  #windowClosed: Promise<void> = Promise.resolve();

  constructor(options: DesktopCliOptions) { this.#options = options; }

  async start(): Promise<void> {
    this.#recentProjects = await this.#recent.list();
    await this.#discoverProjects();
    this.#createWindow();
    this.#pluginStart = this.#startSecurityPlugin();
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
      securityRequest: (method, payload) => this.#securityRequest(method, payload),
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

  takePendingImport(): string | readonly string[] | null {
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
      await this.#pluginStart.catch(() => undefined);
      await this.#securityPlugin.stop().catch(() => undefined);
      await this.#service.stop(); this.#closingApp = true;
      this.#disposeIpc?.(); this.#disposeIpc = null;
      return true;
    });
  }

  #enqueue<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#switchQueue.catch(() => undefined).then(action);
    this.#switchQueue = result.then(() => {}, () => {}); return result;
  }

  async #handlePluginRequest(pluginId: string, request: RpcRequest): Promise<unknown> {
    if (pluginId !== "arkreverse.security-agent") {
      throw new PluginError("PLUGIN_NOT_FOUND", `Unknown plugin ${pluginId}`);
    }
    if (request.method === "secrets.resolve") {
      const ref = (request.payload as { credentialRef?: unknown } | null)?.credentialRef;
      if (typeof ref !== "string") throw new PluginError("INVALID_ARGUMENT", "Credential reference is required");
      return this.#models.secret(ref);
    }
    if (request.method === "project.check") {
      const expected = request.payload as { snapshotId?: unknown; attachmentEpoch?: unknown };
      let current = this.#service.pluginAttachment;
      if (current === null && this.#service.url !== null) {
        current = await this.#service.refreshPluginAttachment().catch(() => null);
      }
      if (!current || this.#service.url === null || current.attachmentEpoch !== expected?.attachmentEpoch) throw new PluginError("PROJECT_DETACHED", "项目已切换，安全分析已停止");
      if (current.snapshotId !== expected.snapshotId) throw new PluginError("SNAPSHOT_CHANGED", "项目快照已变化，请新建安全分析");
      return current;
    }
    if (request.method !== "tools.invoke") {
      throw new PluginError("INVALID_ARGUMENT", `Unsupported plugin host method ${request.method}`);
    }
    const payload = request.payload;
    if (typeof payload !== "object" || payload === null) {
      throw new PluginError("INVALID_ARGUMENT", "tools.invoke requires an object payload");
    }
    const record = payload as Record<string, unknown>;
    if (typeof record.tool !== "string") throw new PluginError("INVALID_ARGUMENT", "tools.invoke requires tool");
    const identity = record.identity;
    if (typeof identity !== "object" || identity === null) {
      throw new PluginError("INVALID_ARGUMENT", "tools.invoke requires identity");
    }
    const identityRecord = identity as Record<string, unknown>;
    if (typeof identityRecord.attachmentEpoch !== "string" || typeof identityRecord.snapshotId !== "string") {
      throw new PluginError("INVALID_ARGUMENT", "tools.invoke requires attachmentEpoch and snapshotId");
    }
    const capabilities: PluginCapability[] = ["project.read", "source.generate"];
    return this.#service.invokePluginTool({
      tool: record.tool,
      args: record.args,
      identity: {
        attachmentEpoch: identityRecord.attachmentEpoch,
        snapshotId: identityRecord.snapshotId,
      },
      capabilities,
    });
  }

  async #securityRequest(method: string, payload: unknown): Promise<unknown> {
    const input = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    if (method === "models.list") return this.#models.list();
    if (method === "models.save") return this.#models.save(input as unknown as SecurityModelSave);
    if (method === "models.remove") return this.#models.remove(String(input.modelId ?? ""));
    if (method === "models.default") return this.#models.setDefault(String(input.modelId ?? ""));
    await this.#ensureSecurityPlugin();
    if (method === "runtime.status") return { ...this.#securityPlugin.status(), attachment: await this.#service.refreshPluginAttachment() };
    if (!(SECURITY_PLUGIN_METHODS as readonly string[]).includes(method)) throw new PluginError("INVALID_ARGUMENT", "不支持的安全分析操作");
    const peer = this.#securityPlugin.peer();
    if (!peer || peer.disposed || this.#securityPlugin.status().state !== "ready") throw new PluginError("NOT_READY", this.#securityPlugin.status().lastError ?? "安全分析插件正在启动或恢复，请稍后刷新");
    const needsFreshAttachment = method === "runtime.status" || method === "entries.list" || method === "runs.start";
    const attachment = needsFreshAttachment || this.#service.pluginAttachment === null
      ? await this.#service.refreshPluginAttachment().catch(() => this.#service.pluginAttachment)
      : this.#service.pluginAttachment;
    const context = attachment === null ? undefined : { ...attachment, storageRoot: join(app.getPath("userData"), "security-agent") };
    const forwarded = { ...input, ...(method === "models.test" || method === "runs.start"
      ? { profile: await this.#models.profile(String(input.modelId ?? "")) } : {}) };
    return peer.request(method, { input: forwarded, ...(context === undefined ? {} : { context }) },
      { attachmentEpoch: attachment?.attachmentEpoch ?? "settings", timeoutMs: method === "models.test" ? 75_000 : 120_000 });
  }

  async #detachSecurity(): Promise<void> {
    const peer = this.#securityPlugin.peer(), attachment = this.#service.pluginAttachment;
    if (!peer || peer.disposed || !attachment) return;
    await peer.request("runs.detach", { input: {}, context: { ...attachment, storageRoot: join(app.getPath("userData"), "security-agent") } },
      { attachmentEpoch: attachment.attachmentEpoch, timeoutMs: 5_000 }).catch(() => {});
  }

  async #ensureSecurityPlugin(): Promise<void> {
    await this.#pluginStart;
    const state = this.#securityPlugin.status().state;
    if (state === "ready" && this.#securityPlugin.peer() !== undefined && !this.#securityPlugin.peer()!.disposed) return;
    if (state === "starting") return;
    this.#pluginStart = this.#startSecurityPlugin();
    await this.#pluginStart;
  }

  async #startSecurityPlugin(): Promise<void> {
    const root = process.env.ARKREVERSE_SECURITY_PLUGIN_ROOT ?? (app.isPackaged
      ? join(process.resourcesPath, "analysis-runtime", "packages", "security-agent")
      : fileURLToPath(new URL("../../../../security-agent/", import.meta.url)));
    const started = await this.#securityPlugin.start(root);
    if (!started) {
      const status = this.#securityPlugin.status();
      if (status.lastError !== undefined) console.error(`Security plugin unavailable: ${status.lastError}`);
    }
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
    await this.#detachSecurity();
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
    return { analysesRoot, webRoot, apiAssetsStateRoot: app.getPath("userData"), ...(projectRoot === null ? {} : { projectRoot }),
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
    const paths = await chooseImportFiles(this.#window);
    if (paths.length === 0) return;
    const primary = paths.find(p => /\.(hap|app)$/i.test(p)) ?? paths[0]!;
    const orderedPaths = paths.length > 1
      ? [primary, ...paths.filter(p => p !== primary)]
      : paths;
    const path = primary;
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
      const shouldAnalyze = plan.analyze || orderedPaths.length > 1;
      this.#pendingImportPath = shouldAnalyze ? (orderedPaths.length > 1 ? orderedPaths : path) : null;
      if (shouldAnalyze && this.#window !== null && !this.#window.isDestroyed())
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

function startupError(error: unknown): void {
  console.error("ArkReverse failed to start", error);
  dialog.showErrorBox("ArkReverse 启动失败", messageOf(error));
  app.quit();
}

try {
  const options = parseArguments(process.argv, app.isPackaged);
  if (options.userDataRoot !== undefined) {
    mkdirSync(options.userDataRoot, { recursive: true, mode: 0o700 });
    app.setPath("userData", options.userDataRoot);
  }
  if (options.remoteDebuggingPort !== undefined) app.commandLine.appendSwitch("remote-debugging-port", String(options.remoteDebuggingPort));
  if (!app.requestSingleInstanceLock()) app.quit();
  else void boot(options).catch(startupError);
} catch (error) { startupError(error); }
