import { isAbsolute } from "node:path";
import {
  ProjectAnalysisPipeline,
  type CreateProjectAnalysisOptions,
  type ProjectAnalysisManifest,
  type ProjectAnalysisStageName,
  type LightweightPreparationStage,
  type ProjectService,
} from "@arkreverse/application";
import type { IndexService } from "@arkreverse/index";

export interface WorkbenchTaskStage {
  readonly name: WorkbenchTaskStageName;
  readonly state: string;
  readonly progress: number;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export type WorkbenchTaskStageName = ProjectAnalysisStageName | LightweightPreparationStage;

export interface WorkbenchTaskSummary {
  readonly pipelineId: string;
  readonly resultProjectId?: string;
  readonly sourceReady?: boolean;
  readonly retryKind?: "restart-preparation-with-index-checkpoints";
  readonly inputName: string;
  readonly inputPath: string;
  readonly inputKind: string;
  readonly state: ProjectAnalysisManifest["state"];
  readonly active: boolean;
  readonly overallProgress: number;
  readonly currentStage: WorkbenchTaskStageName | null;
  readonly completedStages: number;
  readonly totalStages: number;
  readonly abcFiles: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly failure: { readonly stage: string; readonly code: string; readonly message: string } | null;
  readonly canResume: boolean;
  readonly canCancel: boolean;
  readonly stages: readonly WorkbenchTaskStage[];
}

export interface WorkbenchTaskList {
  readonly schemaVersion: 1;
  readonly kind: "workbench-task-list";
  readonly tasks: readonly WorkbenchTaskSummary[];
  readonly activeTaskId: string | null;
}

export interface ImportWorkbenchTaskInput {
  readonly inputPath: string;
  readonly throughStage?: ProjectAnalysisStageName;
  readonly storageMode?: "source" | "standard" | "debug";
}

export class WorkbenchTaskError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

interface ActiveTask {
  readonly pipeline: ProjectAnalysisPipeline;
  readonly completion: Promise<void>;
}

/** Owns mutable analysis operations while the workbench holds the project's exclusive lock. */
export class WorkbenchTaskManager {
  private readonly active = new Map<string, ActiveTask>();
  private closing = false;

  constructor(
    private readonly project: ProjectService,
    private readonly index: IndexService,
    private readonly refreshCatalog: () => Promise<void>,
    private readonly pipelineOptions: CreateProjectAnalysisOptions = {},
  ) {}

  async list(): Promise<WorkbenchTaskList> {
    const manifests = await ProjectAnalysisPipeline.list(this.project);
    const tasks = manifests.map((manifest) => this.summarize(manifest));
    return { schemaVersion: 1, kind: "workbench-task-list", tasks,
      activeTaskId: tasks.find((task) => task.active)?.pipelineId ?? null };
  }

  async import(input: ImportWorkbenchTaskInput): Promise<WorkbenchTaskSummary> {
    await this.ensureAvailable();
    const inputPath = validateInputPath(input.inputPath);
    let pipeline: ProjectAnalysisPipeline;
    try {
      pipeline = await ProjectAnalysisPipeline.create(this.project, this.index, inputPath, {
        ...this.pipelineOptions,
        storagePolicy: { ...this.pipelineOptions.storagePolicy, mode: input.storageMode ?? "standard" },
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new WorkbenchTaskError(400, "INPUT_NOT_FOUND", "找不到指定的本地文件");
      if (code === "EACCES" || code === "EPERM")
        throw new WorkbenchTaskError(400, "INPUT_NOT_READABLE", "没有权限读取指定的本地文件");
      throw error;
    }
    this.start(pipeline, input.throughStage);
    return this.summarize(pipeline.manifest);
  }

  async resume(pipelineId: string, throughStage?: ProjectAnalysisStageName,
               storageMode?: ImportWorkbenchTaskInput["storageMode"]): Promise<WorkbenchTaskSummary> {
    const id = validatePipelineId(pipelineId); await this.ensureAvailable(id);
    const pipeline = await this.open(id);
    if (pipeline.manifest.state === "completed") {
      await pipeline.close();
      throw new WorkbenchTaskError(409, "TASK_ALREADY_COMPLETE", "该分析已经完成，无需恢复");
    }
    if (storageMode !== undefined) await pipeline.setStorageMode(storageMode);
    this.start(pipeline, throughStage);
    return this.summarize(pipeline.manifest);
  }

  async cancel(pipelineId: string): Promise<{ readonly accepted: boolean; readonly task: WorkbenchTaskSummary }> {
    const running = this.active.get(pipelineId);
    if (running !== undefined) {
      const accepted = await running.pipeline.cancel();
      return { accepted, task: this.summarize(running.pipeline.manifest) };
    }
    const pipeline = await this.open(pipelineId);
    try {
      if (pipeline.manifest.state !== "running" && pipeline.manifest.state !== "cancelling") {
        return { accepted: false, task: this.summarize(pipeline.manifest) };
      }
      const accepted = await pipeline.cancel();
      return { accepted, task: this.summarize(pipeline.manifest) };
    } finally { await pipeline.close(); }
  }

  async close(): Promise<void> {
    this.closing = true;
    const running = [...this.active.values()];
    await Promise.allSettled(running.map((task) => task.pipeline.close()));
    await Promise.allSettled(running.map((task) => task.completion));
  }

  private start(pipeline: ProjectAnalysisPipeline, throughStage?: ProjectAnalysisStageName): void {
    const pipelineId = pipeline.manifest.pipelineId;
    const completion = pipeline.run(throughStage === undefined ? {} : { throughStage })
      .then(() => undefined, () => undefined)
      .finally(async () => {
        try { await pipeline.close(); }
        finally {
          this.active.delete(pipelineId);
          if (!this.closing) await this.refreshCatalog();
        }
      }).then(() => undefined, () => undefined);
    this.active.set(pipelineId, { pipeline, completion });
  }

  private async ensureAvailable(resumingPipelineId?: string): Promise<void> {
    if (this.closing) throw new WorkbenchTaskError(409, "TASK_MANAGER_CLOSING", "工作台正在关闭");
    const running = this.active.keys().next().value as string | undefined;
    if (running !== undefined) throw new WorkbenchTaskError(409, "TASK_BUSY", `已有分析任务正在运行：${running}`);
    const interrupted = (await ProjectAnalysisPipeline.list(this.project)).find((pipeline) =>
      (pipeline.state === "running" || pipeline.state === "cancelling") &&
      pipeline.pipelineId !== resumingPipelineId);
    if (interrupted !== undefined) throw new WorkbenchTaskError(409, "TASK_RECOVERY_REQUIRED",
      `任务 ${interrupted.root.sourceName} 上次未正常结束，请先恢复或取消该任务`);
  }

  private async open(pipelineId: string): Promise<ProjectAnalysisPipeline> {
    try { return await ProjectAnalysisPipeline.open(this.project, this.index, validatePipelineId(pipelineId),
      this.pipelineOptions); }
    catch (error) {
      if (error instanceof WorkbenchTaskError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("Pipeline not found") || (error as NodeJS.ErrnoException).code === "ENOENT")
        throw new WorkbenchTaskError(404, "TASK_NOT_FOUND", "找不到该分析任务");
      throw error;
    }
  }

  private summarize(manifest: ProjectAnalysisManifest): WorkbenchTaskSummary {
    const active = this.active.has(manifest.pipelineId);
    const stages = manifest.stages.map((stage): WorkbenchTaskStage => {
      const job = stage.jobId === undefined ? null : this.index.job(stage.jobId);
      return { name: stage.name, state: stage.state,
        progress: stage.state === "completed" ? 1 : stage.state === "pending" ? 0 : job?.progress ?? 0,
        startedAt: stage.startedAt ?? null, completedAt: stage.completedAt ?? null, error: stage.error ?? null };
    });
    const completedStages = stages.filter((stage) => stage.state === "completed").length;
    const current = stages.find((stage) => stage.state === "running" || stage.state === "queued") ?? null;
    const progress = (completedStages + (current?.progress ?? 0)) / Math.max(1, stages.length);
    const failed = stages.find((stage) => stage.error !== null);
    return { pipelineId: manifest.pipelineId, inputName: manifest.root.sourceName,
      inputPath: manifest.root.sourcePath, inputKind: manifest.root.inputKind, state: manifest.state, active,
      overallProgress: Math.max(0, Math.min(1, progress)), currentStage: current?.name ?? null,
      completedStages, totalStages: stages.length, abcFiles: manifest.abcArtifacts.length,
      createdAt: manifest.createdAt, updatedAt: manifest.updatedAt,
      failure: failed?.error === null || failed === undefined ? null : { stage: failed.name, ...failed.error },
      canResume: !active && manifest.state !== "completed", canCancel: active || manifest.state === "running" ||
        manifest.state === "cancelling", stages };
  }
}

function validateInputPath(value: string): string {
  const path = value.trim();
  if (path.length === 0 || path.length > 4_096 || path.includes("\0"))
    throw new WorkbenchTaskError(400, "INVALID_INPUT_PATH", "请输入有效的本地文件路径");
  if (!isAbsolute(path)) throw new WorkbenchTaskError(400, "INVALID_INPUT_PATH", "请输入绝对路径");
  if (!/\.(?:abc|hap|app|hsp|zip)$/i.test(path))
    throw new WorkbenchTaskError(400, "UNSUPPORTED_INPUT", "仅支持 ABC、HAP、APP、HSP 或 ZIP 文件");
  return path;
}

function validatePipelineId(value: string): string {
  if (!/^[0-9a-f-]{36}$/.test(value)) throw new WorkbenchTaskError(400, "INVALID_TASK_ID", "分析任务编号无效");
  return value;
}
