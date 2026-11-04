import { randomUUID } from "node:crypto";
import type {
  SourceSearchProgress,
  SourceSearchResultV1,
} from "./source-search-service.js";
export interface SourceSearchTask {
  readonly id: string;
  readonly query: string;
  readonly scope: "cached" | "full";
  state: "running" | "cancelling" | "cancelled" | "completed" | "failed";
  progress: SourceSearchProgress | null;
  result: SourceSearchResultV1 | null;
  error: string | null;
}
export class SourceSearchTaskService {
  private readonly tasks = new Map<
    string,
    { value: SourceSearchTask; abort: AbortController; done: Promise<void> }
  >();
  constructor(
    private readonly search: (
      query: string,
      full: boolean,
      signal: AbortSignal,
      progress: (value: SourceSearchProgress) => void,
    ) => Promise<SourceSearchResultV1>,
  ) {}
  start(query: string, scope: "cached" | "full") {
    if (!query.trim() || query.length > 1000)
      throw new Error("搜索内容不能为空或超过 1000 字符");
    if (
      [...this.tasks.values()].some((task) =>
        ["running", "cancelling"].includes(task.value.state),
      )
    )
      throw new Error("已有源码搜索在执行，请等待或取消");
    const value: SourceSearchTask = {
      id: randomUUID(),
      query,
      scope,
      state: "running",
      progress: null,
      result: null,
      error: null,
    };
    const abort = new AbortController();
    const done = new Promise<void>((accept) => setImmediate(accept)).then(
      async () => {
        try {
          value.result = await this.search(
            query,
            scope === "full",
            abort.signal,
            (progress) => {
              value.progress = progress;
            },
          );
          value.state = abort.signal.aborted ? "cancelled" : "completed";
        } catch (error) {
          value.state = abort.signal.aborted ? "cancelled" : "failed";
          value.error = error instanceof Error ? error.message : String(error);
        }
      },
    );
    this.tasks.set(value.id, { value, abort, done });
    while (this.tasks.size > 8)
      this.tasks.delete(this.tasks.keys().next().value!);
    return value;
  }
  get(id: string) {
    const task = this.tasks.get(id);
    if (!task) throw new Error("搜索任务不存在");
    return task.value;
  }
  get busy(): boolean { return [...this.tasks.values()].some(task => ["running", "cancelling"].includes(task.value.state)); }
  cancel(id: string) {
    const task = this.tasks.get(id);
    if (!task) throw new Error("搜索任务不存在");
    if (task.value.state === "running") {
      task.value.state = "cancelling";
      task.abort.abort(new Error("用户取消源码搜索"));
    }
    return task.value;
  }
  async close() {
    for (const task of this.tasks.values())
      task.abort.abort(new Error("项目关闭"));
    await Promise.all([...this.tasks.values()].map((task) => task.done));
  }
}
