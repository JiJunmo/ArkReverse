import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { archiveSourceExport, LightweightProjectPreparationService, ProjectService, TaskScheduler, type WorkSchedule } from "@arkreverse/application";
import { ProjectRootAuthorizer, type McpPermissionMode } from "./authorization.js";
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
    this.projects = new McpProjectRegistry(authorizer, options.workerPath);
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
    this.assertIdle(projectId); await this.projects.closeProject(projectId); this.resources.clear();
  }
  bulkSchedule(projectId: string, taskSignal: AbortSignal): WorkSchedule {
    return (key, action) => this.scheduler.run(`bulk:${projectId}:${randomUUID()}:${key}`, projectId, 2,
      async signal => { signal.throwIfAborted(); return action(); }, taskSignal);
  }
  async exportSources(input: { projectId: string; destination?: string | undefined; mode: "readable-js" | "low-level-js";
    concurrency?: number | undefined; resume?: boolean | undefined }) {
    this.assertRunning();
    this.authorizer.assertPermission("manage");
    const exportId = randomUUID(); const managed = input.destination === undefined;
    if (managed && this.options.dataDirectory === undefined)
      throw new McpAdapterError("INVALID_ARGUMENT", "destination is required without --data-dir");
    const destination = managed ? join(this.options.dataDirectory!, "exports", exportId) :
      (await this.authorizer.authorizeExistingProject(input.destination!, "manage")).realPath;
    if (managed) await mkdir(destination);
    const session = this.projects.require(input.projectId);
    const job = this.jobs.start(input.projectId, "source-export", async (signal, progress) => {
      const result = await session.exportSources({ destination, signal, mode: input.mode,
        schedule: this.bulkSchedule(input.projectId, signal), concurrency: Math.min(input.concurrency ?? 1, this.options.concurrency ?? 2),
        ...(input.resume === undefined ? {} : { resume: input.resume }) }, progress);
      if (!managed) return result;
      const archive = join(this.options.dataDirectory!, "exports", `${exportId}.tar.gz`);
      await archiveSourceExport(destination, archive, signal);
      return { ...result, downloadPath: `/exports/${exportId}`, archivePath: archive, format: "tar.gz" };
    });
    await this.jobs.flush(); return job;
  }
  async importArtifact(input: { inputPath?: string; artifactId?: string; projectPath?: string;
    projectName?: string; buildIndex?: boolean }) {
    this.assertRunning();
    this.authorizer.assertPermission("analysis-write");
    const workerPath = this.projects.rawWorkerPath;
    if (workerPath === undefined) throw new McpAdapterError("INVALID_ARGUMENT", "Import requires a configured native worker");
    if ((input.inputPath === undefined) === (input.artifactId === undefined))
      throw new McpAdapterError("INVALID_ARGUMENT", "Provide exactly one of inputPath or artifactId");
    const record = input.artifactId === undefined ? undefined : await this.artifacts?.get(input.artifactId);
    if (input.artifactId !== undefined && record === undefined) throw new McpAdapterError("INVALID_ARGUMENT", "Managed uploads require --data-dir");
    const inputPath = input.inputPath === undefined ? await this.artifacts!.path(input.artifactId!) :
      (await this.authorizer.authorizeExistingFile(input.inputPath, "analysis-write")).realPath;
    const name = input.projectName ?? basename(record?.name ?? inputPath, extname(record?.name ?? inputPath));
    const path = input.projectPath ?? (this.options.dataDirectory === undefined ? undefined :
      join(this.options.dataDirectory, "projects", `${randomUUID()}.arkr`));
    if (path === undefined) throw new McpAdapterError("INVALID_ARGUMENT", "projectPath is required without --data-dir");
    const destination = await this.authorizer.authorizeCreatableProject(path, "analysis-write");
    const project = await ProjectService.create(destination.realPath, { name, createdBy: "arkreverse-mcp",
      settings: { initialInputPath: inputPath, uploadedArtifactId: input.artifactId ?? null } });
    await project.close();
    this.assertRunning();
    const id = project.manifest.projectId;
    const job = this.jobs.start(id, "project-import", async (signal, progress) => {
      const writer = await ProjectService.open(destination.realPath);
      try {
        const result = await new LightweightProjectPreparationService(writer).prepare({ inputPath, workerPath,
          buildIndex: input.buildIndex !== false, signal,
          ...(record === undefined ? {} : { inputSourcePath: `arkreverse-upload://artifact/${record.sha256.slice(7)}/${record.name}` }) }, progress);
        await writer.close(); const summary = await this.projects.open(destination.realPath);
        return { ...result, summary, projectPath: destination.realPath };
      } finally { await writer.close(); }
    });
    await this.jobs.flush(); return { ...job, projectPath: destination.realPath };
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
