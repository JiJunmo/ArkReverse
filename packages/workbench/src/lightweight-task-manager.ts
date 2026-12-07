import { randomUUID } from "node:crypto";
import { basename, extname, isAbsolute } from "node:path";
import { LightweightProjectPreparationService, ProjectImportService, type LightweightPreparationStage,
  type LightweightProjectPreparationProgress, type ProjectService } from "@arkreverse/application";
import type { ImportWorkbenchTaskInput, WorkbenchTaskList, WorkbenchTaskStage,
  WorkbenchTaskSummary } from "./task-manager.js";
import { WorkbenchTaskError } from "./task-manager.js";

const STAGES: readonly LightweightPreparationStage[] = ["inspect", "import", "catalog", "ready", "index", "link", "complete"];

interface ActiveTask {
  readonly taskId: string;
  readonly inputPath: string;
  readonly createdAt: string;
  readonly abort: AbortController;
  stage: LightweightPreparationStage;
  progress: number;
  artifacts: number;
  sourceReady: boolean;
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
    const runs = (await this.project.runs()).filter(item => item.kind === "lightweight-baseline-v1");
    const tasks = await Promise.all(runs.filter(run => this.active === null || run.config.taskId !== this.active.taskId)
      .map(run => this.historicalSummary(run)));
    if (this.active !== null) tasks.unshift(this.activeSummary(this.active));
    return { schemaVersion: 1, kind: "workbench-task-list", tasks, activeTaskId: this.active?.taskId ?? null };
  }

  private async historicalSummary(run: Awaited<ReturnType<ProjectService["runs"]>>[number]): Promise<WorkbenchTaskSummary> {
    const inputPath = typeof run.config.inputPath === "string" ? run.config.inputPath : "<unknown>";
    const completed = run.status === "completed";
    const failure = run.failure ?? (run.status === "interrupted" ? {
      code: "ANALYSIS_INTERRUPTED", message: "分析已中断；重试将重新准备目录并复用匹配的索引检查点。原始输入和批注保留。",
    } : undefined);
    return { pipelineId: typeof run.config.taskId === "string" ? run.config.taskId : run.runId,
      resultProjectId: this.project.manifest.projectId, retryKind: "restart-preparation-with-index-checkpoints",
      inputName: basename(inputPath), inputPath, inputKind: inputKind(inputPath),
      state: run.status === "interrupted" ? "failed" : run.status, active: false,
      overallProgress: completed ? 1 : 0, currentStage: null, completedStages: completed ? STAGES.length : 0,
      totalStages: STAGES.length, abcFiles: (run.resultArtifactIds?.length ?? 0) / 2,
      createdAt: run.createdAt, updatedAt: run.updatedAt,
      failure: failure === undefined ? null : { stage: failure.code === "ABC_ENCRYPTED" ? "inspect" : "preparation", ...failure },
      canResume: !completed && !this.project.readOnly, canCancel: false,
      stages: STAGES.map(name => ({ name, state: completed ? "completed" : failure !== undefined && name === "inspect" ? "failed" : "pending", progress: completed ? 1 : 0,
        startedAt: run.createdAt, completedAt: run.completedAt ?? null, error: failure !== undefined && name === "inspect" ? failure : null })) };
  }

  async import(input: ImportWorkbenchTaskInput & { readonly inputPaths?: readonly string[]; readonly append?: boolean }): Promise<WorkbenchTaskSummary> {
    const rawList = input.inputPaths && input.inputPaths.length > 0 ? input.inputPaths : [input.inputPath];
    const paths = [...new Set(rawList.map(validateInputPath))];
    await this.ensureAvailable();
    const allowAppend = input.append === true || paths.length > 1;
    const importService = new ProjectImportService(this.project);
    for (const candidate of paths) {
      await importService.assertInput(candidate, undefined, { allowAppend });
    }
    return this.start(paths[0]!, undefined, undefined, paths, allowAppend);
  }

  async removePackage(rootArtifactId: string): Promise<void> {
    await this.ensureAvailable();
    await new LightweightProjectPreparationService(this.project).removePackage({
      rootArtifactId,
      workerPath: this.workerPath,
    });
    await this.refreshCatalog();
  }

  async resume(pipelineId: string, _throughStage?: unknown, _storageMode?: unknown): Promise<WorkbenchTaskSummary> {
    await this.ensureAvailable();
    const runs = (await this.project.runs()).filter(item => item.kind === "lightweight-baseline-v1");
    const run = runs.find(item => item.runId === pipelineId || item.config.taskId === pipelineId) ??
      (pipelineId === this.project.manifest.projectId ? runs[0] : undefined);
    if (run === undefined) throw new WorkbenchTaskError(404, "TASK_NOT_FOUND", "找不到该分析任务");
    if (run.status === "completed") throw new WorkbenchTaskError(409, "TASK_ALREADY_COMPLETE", "该分析已经完成");
    const state = await this.project.state();
    const root = state.occurrences.find(item => item.parentOccurrenceId === undefined &&
      item.artifactId === run.config.inputIdentity);
    const original = typeof run.config.inputPath === "string" ? run.config.inputPath : null;
    if (original === null) throw new WorkbenchTaskError(409, "TASK_NOT_RESUMABLE", "任务缺少输入身份");
    if (root === undefined) await new ProjectImportService(this.project).assertInput(original);
    return this.start(validateInputPath(original), run.runId, root?.artifactId);

  }

  async cancel(pipelineId: string): Promise<{ readonly accepted: boolean; readonly task: WorkbenchTaskSummary }> {
    if (pipelineId !== this.active?.taskId && pipelineId !== this.project.manifest.projectId &&
        !(await this.list()).tasks.some(task => task.pipelineId === pipelineId))
      throw new WorkbenchTaskError(404, "TASK_NOT_FOUND", "找不到该分析任务");
    if (this.active === null || (pipelineId !== this.active.taskId && pipelineId !== this.project.manifest.projectId)) {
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

  private start(
    inputPath: string,
    retryOf?: string,
    inputArtifactId?: `sha256:${string}`,
    inputPaths?: readonly string[],
    append?: boolean,
  ): WorkbenchTaskSummary {
    const displayInput = inputPaths && inputPaths.length > 1
      ? `${basename(inputPaths[0]!)} 等 ${inputPaths.length} 个包`
      : inputPath;
    const active: ActiveTask = { taskId: randomUUID(), inputPath: displayInput, createdAt: new Date().toISOString(), abort: new AbortController(),
      stage: "inspect", progress: 0, artifacts: 0, sourceReady: false, cancelling: false, completion: Promise.resolve() };
    let sourceRefresh: Promise<void> | undefined;
    let shouldRefreshOnFinish = false;
    active.completion = new LightweightProjectPreparationService(this.project).prepare({
      inputPath,
      ...(inputPaths && inputPaths.length > 0 ? { inputPaths } : {}),
      ...(append === true ? { append: true } : {}),
      workerPath: this.workerPath, buildIndex: true, signal: active.abort.signal, taskId: active.taskId,
      ...(retryOf === undefined ? {} : { retryOf }), ...(inputArtifactId === undefined ? {} : { inputArtifactId }),
    }, progress => {
      this.update(active, progress);
      if (progress.stage === "link") shouldRefreshOnFinish = true;
      if (progress.stage === "ready" && !this.closing) {
        sourceRefresh = this.refreshCatalog().then(() => { active.sourceReady = true; }, () => undefined);
      }
    }).then(() => undefined, () => undefined).finally(async () => {
      try {
        await sourceRefresh;
        // Refresh on finish if the initial catalog refresh did not succeed yet,
        // or if cross-package linking / multi-package append updated workspace links.
        if (!this.closing && (!active.sourceReady || shouldRefreshOnFinish || append === true || (inputPaths && inputPaths.length > 1))) {
          await this.refreshCatalog();
        }
      } finally {
        if (this.active === active) this.active = null;
      }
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
    return { pipelineId: active.taskId, resultProjectId: this.project.manifest.projectId,
      sourceReady: active.sourceReady,
      retryKind: "restart-preparation-with-index-checkpoints", inputName: basename(active.inputPath),
      inputPath: active.inputPath, inputKind: inputKind(active.inputPath),
      state: active.cancelling ? "cancelling" : "running", active: true,
      overallProgress: Math.max(0, Math.min(1, (Math.max(0, currentIndex) + active.progress) / STAGES.length)),
      currentStage: active.stage, completedStages: Math.max(0, currentIndex), totalStages: STAGES.length,
      abcFiles: active.artifacts, createdAt: active.createdAt, updatedAt: new Date().toISOString(), failure: null,
      canResume: false, canCancel: !active.cancelling, stages };
  }

  private async ensureAvailable(): Promise<void> {
    if (this.project.readOnly) throw new WorkbenchTaskError(409, "PROJECT_READ_ONLY", "旧混合项目仅允许只读浏览，请新建独立项目");
    if (this.closing) throw new WorkbenchTaskError(409, "TASK_MANAGER_CLOSING", "工作台正在关闭");
    if (this.active !== null) throw new WorkbenchTaskError(409, "TASK_BUSY", "已有分析任务正在运行");
  }
}

function validateInputPath(value: string): string {
  const path = value.trim();
  if (path.length === 0 || path.length > 4_096 || path.includes("\0") || !isAbsolute(path))
    throw new WorkbenchTaskError(400, "INVALID_INPUT_PATH", "请输入有效的本地绝对路径");
  if (!/\.(?:abc|hap|app|hsp|zip)$/i.test(path))
    throw new WorkbenchTaskError(400, "UNSUPPORTED_INPUT", "仅支持 ABC、HAP、APP、HSP 或 ZIP 文件");
  return path;
}

function inputKind(path: string): string { return extname(path).slice(1).toLocaleLowerCase() || "unknown"; }
