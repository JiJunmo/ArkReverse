import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { archiveSourceExport, type HeadlessProjectSession, LightweightProjectPreparationService, ProjectService, TaskScheduler, type WorkSchedule } from "@arkreverse/application";
import { assertSupportedHarmonyArtifactExtension, ProjectRootAuthorizer, type McpPermissionMode } from "./authorization.js";
import { McpArtifactStore } from "./artifact-store.js";
import { McpAdapterError } from "./errors.js";
import { McpJobRegistry } from "./jobs.js";
import { McpProjectRegistry } from "./project-registry.js";
import { McpTextResourceStore } from "./resource-store.js";

export interface ServiceRuntimeOptions {
  readonly transport?: "stdio" | "streamable-http";
  readonly allowedProjectRoots?: readonly string[];
  readonly permission?: McpPermissionMode;
  readonly workerPath?: string;
  readonly dataDirectory?: string;
  readonly concurrency?: number;
  readonly maximumQueued?: number;
  readonly maximumUploadBytes?: number;
}

/** Process lifetime state, shared by HTTP connections and independent of protocol session close. */
export class McpServiceRuntime {
  readonly resources = new McpTextResourceStore();
  readonly scheduler: TaskScheduler;
  readonly jobs: McpJobRegistry;
  readonly projects: McpProjectRegistry;
  readonly artifacts: McpArtifactStore | undefined;
  private readonly operations = new Map<string, number>();
  private closePromise: Promise<void> | undefined;
  private constructor(readonly authorizer: ProjectRootAuthorizer, readonly options: ServiceRuntimeOptions) {
    this.scheduler = new TaskScheduler(options.concurrency, options.maximumQueued);
    const stateFile = options.dataDirectory !== undefined
      ? join(options.dataDirectory, "open-projects.json")
      : (process.env.ARKREVERSE_MCP_STATE_FILE ?? (authorizer.explicitLocalPaths ? join(homedir(), ".arkreverse", "mcp-recent-projects.json") : undefined));
    this.projects = new McpProjectRegistry(authorizer, options.workerPath, stateFile);
    this.jobs = new McpJobRegistry({ scheduler: this.scheduler, maximumRunningJobs: options.concurrency ?? 2,
      maximumQueuedJobs: options.maximumQueued ?? 64,
      ...(options.dataDirectory === undefined ? {} : { directory: join(options.dataDirectory, "jobs") }) });
    this.artifacts = options.dataDirectory === undefined ? undefined :
      new McpArtifactStore(join(options.dataDirectory, "artifacts"), options.maximumUploadBytes);
  }
  static async create(options: ServiceRuntimeOptions = {}): Promise<McpServiceRuntime> {
    const dataDirectory = options.dataDirectory === undefined ? undefined : resolve(options.dataDirectory);
    if (dataDirectory !== undefined) {
      for (const directory of [dataDirectory, join(dataDirectory, "projects"), join(dataDirectory, "exports")])
        await mkdir(directory, { recursive: true });
      const lockPath = join(dataDirectory, ".service.lock");
      try {
        const lock = await open(lockPath, "wx", 0o600); await lock.writeFile(JSON.stringify({ pid: process.pid })); await lock.close();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const lock = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number };
        if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0) throw new McpAdapterError("CONFLICT", "Invalid service lock");
        try { process.kill(lock.pid, 0); throw new McpAdapterError("CONFLICT", "Data directory is used by another service"); }
        catch (probe) { if ((probe as NodeJS.ErrnoException).code !== "ESRCH") throw probe; }
        await rm(lockPath); return this.create(options);
      }
    }
    let runtime: McpServiceRuntime | undefined;
    try {
      const authorizer = await ProjectRootAuthorizer.create({ allowedRoots: [...options.allowedProjectRoots ?? [],
        ...dataDirectory === undefined ? [] : [dataDirectory]], permission: options.permission ?? "read-only",
        explicitLocalPaths: options.transport === "stdio" && dataDirectory === undefined });
      runtime = new McpServiceRuntime(authorizer, { ...options, ...(dataDirectory === undefined ? {} : { dataDirectory }) });
      await runtime.projects.initialize();
      await runtime.artifacts?.initialize(); await runtime.jobs.initialize(); return runtime;
    } catch (error) {
      if (dataDirectory !== undefined) await rm(join(dataDirectory, ".service.lock"), { force: true });
      throw error;
    }
  }
  async query<T>(projectId: string, key: string, action: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.assertRunning();
    this.operations.set(projectId, (this.operations.get(projectId) ?? 0) + 1);
    try { return await this.scheduler.run(`query:${projectId}:${key}`, projectId, 0, action, signal); }
    finally { const count = (this.operations.get(projectId) ?? 1) - 1;
      if (count) this.operations.set(projectId, count); else this.operations.delete(projectId); }
  }
  assertIdle(projectId: string): void {
    if (this.jobs.active(projectId) || this.operations.has(projectId))
      throw new McpAdapterError("CONFLICT", "Project has active or cancelling work; finish or cancel it first");
  }
  async closeProject(projectId: string): Promise<void> {
    this.assertIdle(projectId); await this.projects.closeProject(projectId, true); this.resources.clear();
  }
  async ensureProject(projectId: string, projectPath?: string): Promise<HeadlessProjectSession> {
    this.assertRunning();
    if (projectPath !== undefined) {
      const summary = await this.projects.open(projectPath);
      if (summary.projectId !== projectId) {
        throw new McpAdapterError("INVALID_ARGUMENT", `Provided projectPath belongs to projectId ${summary.projectId}, not ${projectId}`, {
          details: { expectedProjectId: projectId, actualProjectId: summary.projectId },
        });
      }
      return this.projects.require(projectId);
    }
    if (this.projects.has(projectId)) return this.projects.require(projectId);
    if (!this.projects.isExplicitlyClosed(projectId)) {
      const remembered = this.projects.rememberedPath(projectId);
      let candidatePath = remembered;
      if (candidatePath === undefined) {
        try { candidatePath = await this.projectPath(projectId); } catch { /* Project not found in configured roots. */ }
      }
      if (candidatePath !== undefined) {
        try {
          const summary = await this.projects.open(candidatePath);
          if (summary.projectId === projectId) return this.projects.require(projectId);
        } catch { /* Fall through to structured PROJECT_CLOSED error below. */ }
      }
    }
    return this.projects.require(projectId);
  }
  resolveEntityKey(session: HeadlessProjectSession, input: {
    readonly entityKey?: string;
    readonly symbol?: string;
    readonly sourcePath?: string;
    readonly kind?: string;
  }): string {
    if (input.entityKey !== undefined) return input.entityKey;
    if (input.symbol === undefined) {
      throw new McpAdapterError("INVALID_ARGUMENT", "Provide either entityKey (or functionEntityKey) or symbol");
    }
    const resolved = session.resolveSymbolByName(input.symbol, {
      ...(input.sourcePath === undefined ? {} : { sourcePath: input.sourcePath }),
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      limit: 10,
    });
    if (resolved.exactMatches.length === 1) return resolved.exactMatches[0]!.entityKey;
    if (resolved.items.length === 1) return resolved.items[0]!.entityKey;
    if (resolved.items.length === 0) {
      throw new McpAdapterError("NOT_FOUND", `No symbol matched "${input.symbol}"`, {
        details: { symbol: input.symbol, ...(input.sourcePath === undefined ? {} : { sourcePath: input.sourcePath }) },
      });
    }
    throw new McpAdapterError("INVALID_ARGUMENT", `Symbol "${input.symbol}" matched multiple candidates; pass an exact entityKey or narrow with ClassName.methodName / sourcePath`, {
      details: { candidates: resolved.items.slice(0, 10) },
    });
  }
  bulkSchedule(projectId: string, taskSignal: AbortSignal): WorkSchedule {
    return (key, action) => this.scheduler.run(`bulk:${projectId}:${randomUUID()}:${key}`, projectId, 2,
      async signal => { signal.throwIfAborted(); return action(); }, taskSignal);
  }
  async exportSources(input: { projectId: string; projectPath?: string | undefined; destination?: string | undefined; mode: "readable-js" | "low-level-js";
    concurrency?: number | undefined; resume?: boolean | undefined }, onProgress?: (progress: unknown) => void) {
    this.assertRunning();
    this.authorizer.assertPermission("manage");
    const exportId = randomUUID(); const managed = input.destination === undefined;
    if (managed && this.options.dataDirectory === undefined)
      throw new McpAdapterError("INVALID_ARGUMENT", "destination is required without --data-dir");
    const destination = managed ? join(this.options.dataDirectory!, "exports", exportId) :
      (await this.authorizer.authorizeExistingProject(input.destination!, "manage")).realPath;
    if (managed) await mkdir(destination);
    const session = await this.ensureProject(input.projectId, input.projectPath);
    const job = this.jobs.start(input.projectId, "source-export", async (signal, progress) => {
      const result = await session.exportSources({ destination, signal, mode: input.mode,
        schedule: this.bulkSchedule(input.projectId, signal), concurrency: Math.min(input.concurrency ?? 1, this.options.concurrency ?? 2),
        ...(input.resume === undefined ? {} : { resume: input.resume }) }, progress);
      if (!managed) return result;
      const archive = join(this.options.dataDirectory!, "exports", `${exportId}.tar.gz`);
      await archiveSourceExport(destination, archive, signal);
      return { ...result, downloadPath: `/exports/${exportId}`, archivePath: archive, format: "tar.gz" };
    }, onProgress);
    await this.jobs.flush(); return job;
  }
  async importArtifact(input: { inputPath?: string; inputPaths?: readonly string[]; artifactId?: string; projectPath?: string;
    projectName?: string; buildIndex?: boolean; append?: boolean }, onProgress?: (progress: unknown) => void) {
    this.assertRunning();
    this.authorizer.assertPermission("analysis-write");
    const workerPath = this.projects.rawWorkerPath;
    if (workerPath === undefined) throw new McpAdapterError("INVALID_ARGUMENT", "Import requires a configured native worker");
    const rawInputs = input.inputPaths && input.inputPaths.length > 0
      ? [...input.inputPaths]
      : input.inputPath !== undefined ? [input.inputPath] : [];
    const hasLocal = rawInputs.length > 0;
    const hasUpload = input.artifactId !== undefined;
    if (hasLocal === hasUpload)
      throw new McpAdapterError("INVALID_ARGUMENT", "Provide exactly one of inputPath/inputPaths or artifactId");
    const record = input.artifactId === undefined ? undefined : await this.artifacts?.get(input.artifactId);
    if (input.artifactId !== undefined && record === undefined) throw new McpAdapterError("INVALID_ARGUMENT", "Managed uploads require --data-dir");
    if (record !== undefined) assertSupportedHarmonyArtifactExtension(record.name, "Uploaded artifact");
    const resolvedInputs = hasLocal
      ? await Promise.all(rawInputs.map(async item => (await this.authorizer.authorizeExistingFile(item, "analysis-write")).realPath))
      : [await this.artifacts!.path(input.artifactId!)];
    const primary = resolvedInputs.find(item => /\.(hap|app)$/i.test(item)) ?? resolvedInputs[0]!;
    const orderedInputs = resolvedInputs.length > 1
      ? [primary, ...resolvedInputs.filter(item => item !== primary)]
      : resolvedInputs;
    const inputPath = primary;
    const path = input.projectPath ?? (this.options.dataDirectory === undefined ? undefined :
      join(this.options.dataDirectory, "projects", `${randomUUID()}.arkr`));
    if (path === undefined) throw new McpAdapterError("INVALID_ARGUMENT", "projectPath is required without --data-dir");

    let targetRoot: string;
    let id: string;
    if (input.append === true) {
      const existing = await this.authorizer.authorizeExistingProject(path, "analysis-write");
      targetRoot = existing.realPath;
      const reader = await ProjectService.open(targetRoot, { readOnly: true });
      try { id = reader.manifest.projectId; } finally { await reader.close(); }
      this.assertIdle(id);
      if (this.projects.has(id)) await this.projects.closeProject(id, false);
    } else {
      const name = input.projectName ?? basename(record?.name ?? inputPath, extname(record?.name ?? inputPath));
      const destination = await this.authorizer.authorizeCreatableProject(path, "analysis-write");
      const project = await ProjectService.create(destination.realPath, { name, createdBy: "arkreverse-mcp",
        settings: { initialInputPath: inputPath, uploadedArtifactId: input.artifactId ?? null } });
      await project.close();
      targetRoot = destination.realPath;
      id = project.manifest.projectId;
    }

    this.assertRunning();
    const shouldAppend = input.append === true || orderedInputs.length > 1;
    const job = this.jobs.start(id, "project-import", async (signal, progress) => {
      const writer = await ProjectService.openForAnalysis(targetRoot);
      try {
        const result = await new LightweightProjectPreparationService(writer).prepare({
          inputPath,
          ...(orderedInputs.length > 1 ? { inputPaths: orderedInputs } : {}),
          ...(shouldAppend ? { append: true } : {}),
          workerPath,
          buildIndex: input.buildIndex !== false,
          signal,
          ...(record === undefined ? {} : { inputSourcePath: `arkreverse-upload://artifact/${record.sha256.slice(7)}/${record.name}` }),
        }, progress);
        await writer.close(); const summary = await this.projects.open(targetRoot);
        return { ...result, summary, projectPath: targetRoot };
      } finally { await writer.close(); }
    }, onProgress);
    await this.jobs.flush(); return { ...job, projectPath: targetRoot };
  }
  async reindexProject(projectId: string, projectPath?: string, onProgress?: (progress: unknown) => void) {
    this.assertRunning();
    this.authorizer.assertPermission("analysis-write");
    this.assertIdle(projectId);
    const workerPath = this.projects.rawWorkerPath;
    if (workerPath === undefined) throw new McpAdapterError("INVALID_ARGUMENT", "Reindexing requires a configured native worker");
    const root = projectPath !== undefined
      ? (await this.authorizer.authorizeExistingProject(projectPath, "analysis-write")).realPath
      : (this.projects.rememberedPath(projectId) ?? await this.projectPath(projectId));
    if (this.projects.has(projectId)) await this.projects.closeProject(projectId, false);
    const job = this.jobs.start(projectId, "project-reindex", async (signal, progress) => {
      const writer = await ProjectService.open(root);
      try {
        const result = await new LightweightProjectPreparationService(writer).reindex({ workerPath, signal }, progress);
        await writer.close();
        const summary = await this.projects.open(root);
        return { ...result, summary, projectPath: root };
      } finally {
        await writer.close();
        await this.projects.open(root).catch(() => undefined);
      }
    }, onProgress);
    await this.jobs.flush();
    return { ...job, projectPath: root };
  }
  async retryPreparation(projectId: string, runId: string) {
    this.assertRunning();
    this.authorizer.assertPermission("analysis-write"); this.assertIdle(projectId);
    const root = await this.projectPath(projectId);
    const reader = this.projects.has(projectId) ? this.projects.require(projectId).project :
      await ProjectService.open(root, { readOnly: true });
    let runs: Awaited<ReturnType<ProjectService["runs"]>>, state: Awaited<ReturnType<ProjectService["state"]>>;
    try { runs = await reader.runs(); state = await reader.state(); }
    finally { if (!this.projects.has(projectId)) await reader.close(); }
    const run = runs.find(run => run.runId === runId && run.kind === "lightweight-baseline-v1");
    if (run === undefined || run.status === "running" || run.status === "completed")
      throw new McpAdapterError("CONFLICT", "Select a failed, cancelled or interrupted preparation attempt");
    const inputPath = run.config.inputPath;
    if (typeof inputPath !== "string" || this.projects.rawWorkerPath === undefined)
      throw new McpAdapterError("INVALID_ARGUMENT", "Retry requires recorded input and native worker");
    const stored = state.occurrences.find(occurrence =>
      occurrence.parentOccurrenceId === undefined && occurrence.artifactId === run.config.inputIdentity);
    if (stored === undefined && this.authorizer.explicitLocalPaths)
      throw new McpAdapterError("INVALID_ARGUMENT", "Retry without project roots requires an input stored in the project");
    const workerPath = this.projects.rawWorkerPath;
    if (this.projects.has(projectId)) await this.closeProject(projectId);
    const job = this.jobs.start(projectId, "project-import", async (signal, progress) => {
      const writer = await ProjectService.open(root);
      try { return await new LightweightProjectPreparationService(writer).prepare({ inputPath, workerPath,
        buildIndex: run.config.buildIndex !== false, signal, retryOf: runId,
        ...(typeof run.config.inputSourcePath === "string" ? { inputSourcePath: run.config.inputSourcePath } : {}),
        ...(stored === undefined ? {} : { inputArtifactId: stored.artifactId }) }, progress); }
      finally { await writer.close(); await this.projects.open(root).catch(() => undefined); }
    });
    await this.jobs.flush(); return job;
  }
  async projectPath(projectId: string): Promise<string> {
    if (this.projects.has(projectId)) return this.projects.require(projectId).project.root;
    const item = (await this.projects.listAvailable()).items.find(item => item.projectId === projectId);
    if (item === undefined) throw new McpAdapterError("NOT_FOUND", "Project is not available in configured roots");
    return item.path;
  }
  async projectHistory(projectId: string) {
    if (this.projects.has(projectId)) return this.projects.require(projectId).project.runs();
    const reader = await ProjectService.open(await this.projectPath(projectId), { readOnly: true });
    try { return await reader.runs(); } finally { await reader.close(); }
  }
  close(): Promise<void> {
    return this.closePromise ??= this.closeRuntime();
  }
  private assertRunning(): void {
    if (this.closePromise !== undefined) throw new McpAdapterError("CONFLICT", "Service is closing");
  }
  private async closeRuntime(): Promise<void> {
    this.jobs.cancelAll();
    try { await this.scheduler.close(); await this.jobs.settled(); }
    finally {
      this.resources.clear(); await this.projects.close();
      if (this.options.dataDirectory !== undefined) await rm(join(this.options.dataDirectory, ".service.lock"), { force: true });
    }
  }
}
