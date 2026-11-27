import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { Asset, ScanScope } from "./contracts.js";
import { AssetStore } from "./store.js";

export { scopeRevision } from "./contracts.js";

export class ApiAssetService {
  #store?: AssetStore;
  #active: { key: string; worker: Worker; done: Promise<void> } | undefined;
  #closed = false;

  constructor(private readonly options: {
    readonly projectRoot: string;
    readonly database: string;
    readonly scope: () => ScanScope | null;
    readonly workerPath?: string;
    readonly entry?: string;
  }) {}

  get busy(): boolean { return this.#active !== undefined; }

  status() {
    const scope = this.options.scope();
    const key = scope && this.key(scope);
    const status = key && this.store().status(key);
    const run = status && status.state === "running" && this.#active?.key !== key
      ? { ...status, state: "paused" as const } : status;
    return { ready: scope !== null, analysisKey: key, projectId: scope?.projectId ?? null, run, busy: this.busy };
  }

  start(resume: boolean) {
    if (this.#closed) throw new Error("API 资产服务正在关闭");
    const scope = this.requireScope(), key = this.key(scope), store = this.store();
    if (this.#active) {
      if (this.#active.key === key) return this.status();
      throw new Error("上一次扫描仍在结束，请稍后重试");
    }
    const previous = store.status(key);
    if (resume && (!previous || previous.state === "complete" || previous.state === "partial"))
      throw new Error("当前索引没有可继续的扫描");
    store.start(key, !resume);
    try {
      const worker = new Worker(this.options.entry ?? new URL("./worker.js", import.meta.url), {
        workerData: { projectRoot: this.options.projectRoot, database: this.options.database,
          key, scope, workerPath: this.options.workerPath },
      });
      const done = new Promise<void>(resolve => {
        worker.on("error", error => store.finish(key, "failed", error.message.slice(0, 500)));
        worker.once("exit", code => {
          const current = store.status(key);
          if (current?.state === "running") store.finish(key, "paused",
            code === 0 ? undefined : `扫描进程退出（${code}），可从检查点继续`);
          this.#active = undefined;
          resolve();
        });
      });
      this.#active = { key, worker, done };
    } catch (error) {
      store.finish(key, "failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
    return this.status();
  }

  pause() {
    this.#active?.worker.postMessage("pause");
    return this.status();
  }

  history() {
    return this.store().history().map(run => run.state === "running" && this.#active?.key !== run.analysisKey
      ? { ...run, state: "paused" as const } : run);
  }

  list(kind: Asset["kind"], query: string, cursor: string | null, limit: number, historicalKey?: string) {
    const scope = this.options.scope(), key = this.reportKey(historicalKey);
    const identity = createHash("sha256").update(JSON.stringify([key, kind, query])).digest("hex");
    if (cursor !== null && (!cursor.startsWith(identity + ".") || !/^[0-9a-f]{64}$/.test(cursor.slice(65))))
      throw new Error("列表范围已变化，请刷新");
    const result = this.store().list(key, kind, query, cursor?.slice(65) ?? null, limit);
    const run = historicalKey === undefined ? this.status().run : this.store().status(key);
    return { ...result, nextCursor: result.nextCursor === null ? null : `${identity}.${result.nextCursor}`,
      analysisKey: key, projectId: scope?.projectId ?? null, run };
  }

  report(historicalKey?: string) { return this.store().report(this.reportKey(historicalKey)); }

  private reportKey(historicalKey?: string): string {
    if (historicalKey === undefined) return this.key(this.requireScope());
    if (!/^[0-9a-f]{64}$/.test(historicalKey) || !this.store().status(historicalKey)) throw new Error("分析记录不存在");
    return historicalKey;
  }

  async close() {
    this.#closed = true;
    const active = this.#active;
    if (active) {
      active.worker.postMessage("pause");
      const timer = setTimeout(() => { void active.worker.terminate().catch(() => {}); }, 3000);
      try { await active.done; } finally { clearTimeout(timer); }
    }
    this.#store?.close();
  }

  private store(): AssetStore { return this.#store ??= new AssetStore(this.options.database); }
  private requireScope(): ScanScope {
    const scope = this.options.scope();
    if (!scope) throw new Error("项目索引尚未就绪");
    return scope;
  }
  private key(scope: ScanScope): string {
    return createHash("sha256").update(JSON.stringify(["harmony-http@1", scope])).digest("hex");
  }
}
