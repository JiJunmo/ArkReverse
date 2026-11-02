import { basename, extname } from "node:path";
import { LightweightProjectPreparationService, type LightweightPreparationStage,
  type LightweightProjectPreparationProgress, type ProjectService } from "@arkreverse/application";
import type { ImportWorkbenchTaskInput, WorkbenchTaskList, WorkbenchTaskStage,
  WorkbenchTaskSummary } from "./task-manager.js";
import { WorkbenchTaskError } from "./task-manager.js";

const STAGES: readonly LightweightPreparationStage[] = ["inspect", "import", "catalog", "ready", "index", "complete"];

interface ActiveTask {
  readonly inputPath: string;
  readonly createdAt: string;
  readonly abort: AbortController;
  stage: LightweightPreparationStage;
  progress: number;
  artifacts: number;
  cancelling: boolean;
  completion: Promise<void>;
}

/** Desktop task facade for the compact baseline/on-demand pipeline. */
export class LightweightWorkbenchTaskManager {
  private active: ActiveTask | null = null;
  private closing = false;

  constructor(private readonly project: ProjectService, private readonly workerPath: string,
              private readonly refreshCatalog: () => Promise<void>) {}

  async list(): Promise<WorkbenchTaskList> {
    if (this.active !== null) {
      const task = this.activeSummary(this.active);
      return { schemaVersion: 1, kind: "workbench-task-list", tasks: [task], activeTaskId: task.pipelineId };
    }
    const run = (await this.project.runs()).find(item => item.kind === "lightweight-baseline-v1");
    if (run === undefined) return { schemaVersion: 1, kind: "workbench-task-list", tasks: [], activeTaskId: null };
    const inputPath = typeof run.config.inputPath === "string" ? run.config.inputPath : "<unknown>";
    const completed = run.status === "completed";
    const artifacts = completed ? (await this.project.state()).artifacts : {};
    const abcFiles = (run.resultArtifactIds ?? []).filter(id =>
      artifacts[id]?.mediaKind === "application/vnd.arkreverse.source-unit-catalog+json").length;
    const failure = run.failure ?? (run.status === "interrupted" ? {
      code: "ANALYSIS_INTERRUPTED", message: "上次分析进程未正常结束，任务已中断。可点击重试重新建立目录和索引，已导入的原包保留。",
    } : undefined);
    const stages = STAGES.map((name): WorkbenchTaskStage => ({ name,
      state: completed ? "completed" : name === "complete" && run.failure !== undefined ? "failed" : "pending",
      progress: completed ? 1 : 0, startedAt: run.createdAt,
      completedAt: completed ? run.completedAt ?? run.updatedAt : null,
      error: name === "complete" && run.failure !== undefined ? run.failure : null }));
    const task: WorkbenchTaskSummary = { pipelineId: this.project.manifest.projectId,
      inputName: basename(inputPath), inputPath, inputKind: inputKind(inputPath),
      state: run.status === "interrupted" ? "failed" : run.status, active: false,
      overallProgress: completed ? 1 : 0, currentStage: null,
      completedStages: completed ? STAGES.length : 0, totalStages: STAGES.length, abcFiles,
      createdAt: run.createdAt, updatedAt: run.updatedAt,
      failure: failure === undefined ? null : { stage: run.status === "interrupted" ? "process" : "complete", ...failure },
      canResume: !completed, canCancel: false, stages };
    return { schemaVersion: 1, kind: "workbench-task-list", tasks: [task], activeTaskId: null };
  }

  async import(input: ImportWorkbenchTaskInput): Promise<WorkbenchTaskSummary> {
    const inputPath = validateInputPath(input.inputPath); await this.ensureAvailable();
    return this.start(inputPath);
  }

  async resume(pipelineId: string, _throughStage?: unknown, _storageMode?: unknown): Promise<WorkbenchTaskSummary> {
    if (pipelineId !== this.project.manifest.projectId)
      throw new WorkbenchTaskError(404, "TASK_NOT_FOUND", "找不到该分析任务");
    await this.ensureAvailable();
    const run = (await this.project.runs()).find(item => item.kind === "lightweight-baseline-v1");
    if (run === undefined) throw new WorkbenchTaskError(404, "TASK_NOT_FOUND", "找不到该分析任务");
    if (run.status === "completed") throw new WorkbenchTaskError(409, "TASK_ALREADY_COMPLETE", "该分析已经完成，无需恢复");
    const inputPath = typeof run.config.inputPath === "string" ? run.config.inputPath : null;
    if (inputPath === null) throw new WorkbenchTaskError(409, "TASK_NOT_RESUMABLE", "任务缺少原始输入路径");
    return this.start(validateInputPath(inputPath));
  }

  async cancel(pipelineId: string): Promise<{ readonly accepted: boolean; readonly task: WorkbenchTaskSummary }> {
    if (pipelineId !== this.project.manifest.projectId)
      throw new WorkbenchTaskError(404, "TASK_NOT_FOUND", "找不到该分析任务");
    if (this.active === null) {
      const task = (await this.list()).tasks[0];
      if (task === undefined) throw new WorkbenchTaskError(404, "TASK_NOT_FOUND", "找不到该分析任务");
      return { accepted: false, task };
    }
    this.active.cancelling = true;
    this.active.abort.abort(new Error("用户取消了分析"));
    return { accepted: true, task: this.activeSummary(this.active) };
  }

  async close(): Promise<void> {
    this.closing = true;
    const active = this.active;
    if (active === null) return;
    active.cancelling = true; active.abort.abort(new Error("工作台正在关闭"));
    await active.completion;
  }

  private start(inputPath: string): WorkbenchTaskSummary {
    const active: ActiveTask = { inputPath, createdAt: new Date().toISOString(), abort: new AbortController(),
      stage: "inspect", progress: 0, artifacts: 0, cancelling: false, completion: Promise.resolve() };
    active.completion = new LightweightProjectPreparationService(this.project).prepare({ inputPath,
      workerPath: this.workerPath, buildIndex: true, signal: active.abort.signal }, progress => {
        this.update(active, progress);
        if (progress.stage === "ready" && !this.closing) void this.refreshCatalog();
      }).then(() => undefined, () => undefined).finally(async () => {
        if (this.active === active) this.active = null;
        if (!this.closing) await this.refreshCatalog();
      }).then(() => undefined, () => undefined);
    this.active = active;
    return this.activeSummary(active);
  }

  private update(active: ActiveTask, value: LightweightProjectPreparationProgress): void {
    active.stage = value.stage; active.artifacts = Math.max(active.artifacts, value.artifacts);
    active.progress = value.total <= 0 ? 0 : Math.max(0, Math.min(1, value.completed / value.total));
  }

  private activeSummary(active: ActiveTask): WorkbenchTaskSummary {
    const currentIndex = STAGES.indexOf(active.stage);
    const stages = STAGES.map((name, index): WorkbenchTaskStage => ({ name,
      state: index < currentIndex ? "completed" : index === currentIndex ? active.cancelling ? "cancelling" : "running" : "pending",
      progress: index < currentIndex ? 1 : index === currentIndex ? active.progress : 0,
      startedAt: index <= currentIndex ? active.createdAt : null, completedAt: null, error: null }));
    return { pipelineId: this.project.manifest.projectId, inputName: basename(active.inputPath),
      inputPath: active.inputPath, inputKind: inputKind(active.inputPath),
      state: active.cancelling ? "cancelling" : "running", active: true,
      overallProgress: Math.max(0, Math.min(1, (Math.max(0, currentIndex) + active.progress) / STAGES.length)),
      currentStage: active.stage, completedStages: Math.max(0, currentIndex), totalStages: STAGES.length,
      abcFiles: active.artifacts, createdAt: active.createdAt, updatedAt: new Date().toISOString(), failure: null,
      canResume: false, canCancel: !active.cancelling, stages };
  }

  private async ensureAvailable(): Promise<void> {
    if (this.closing) throw new WorkbenchTaskError(409, "TASK_MANAGER_CLOSING", "工作台正在关闭");
    if (this.active !== null) throw new WorkbenchTaskError(409, "TASK_BUSY", "已有分析任务正在运行");
  }
}

function validateInputPath(value: string): string {
  const path = value.trim();
  if (path.length === 0 || path.length > 4_096 || path.includes("\0") || !path.startsWith("/"))
    throw new WorkbenchTaskError(400, "INVALID_INPUT_PATH", "请输入有效的本地绝对路径");
  if (!/\.(?:abc|hap|app|hsp|zip)$/i.test(path))
    throw new WorkbenchTaskError(400, "UNSUPPORTED_INPUT", "仅支持 ABC、HAP、APP、HSP 或 ZIP 文件");
  return path;
}

function inputKind(path: string): string { return extname(path).slice(1).toLocaleLowerCase() || "unknown"; }
