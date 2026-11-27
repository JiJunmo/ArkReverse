import { randomUUID } from "node:crypto";
import { McpAdapterError } from "./errors.js";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TaskScheduler } from "@arkreverse/application";

export type McpJobState = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";

export interface McpJobSnapshot {
  readonly schemaVersion: 1;
  readonly kind: "arkreverse-job";
  readonly jobId: string;
  readonly projectId: string;
  readonly jobKind: "full-source-search" | "source-export" | "project-import" | "project-reindex";
  readonly state: McpJobState;
  readonly progress: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly reportUri: string;
}

interface JobRecord {
  snapshot: McpJobSnapshot;
  readonly abort: AbortController;
  result: unknown;
  completion: Promise<void>;
  executing: boolean;
}

export interface McpJobRegistryOptions {
  /** Completed/failed/cancelled jobs retained for later report reads. */
  readonly maxRetainedTerminalJobs?: number;
  readonly directory?: string;
  readonly scheduler?: TaskScheduler;
  readonly maximumRunningJobs?: number;
  readonly maximumQueuedJobs?: number;
}

export class McpJobRegistry {
  readonly #jobs = new Map<string, JobRecord>();
  readonly #maxRetainedTerminalJobs: number;
  private persistence = Promise.resolve();
  private readonly dirty = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private running = 0;
  private readonly queue: { record: JobRecord; action: (signal: AbortSignal, progress: (value: unknown) => void) => Promise<unknown>;
    settled: () => void }[] = [];

  constructor(private readonly options: McpJobRegistryOptions = {}) {
    const maximum = options.maxRetainedTerminalJobs ?? 256;
    if (!Number.isSafeInteger(maximum) || maximum < 0) {
      throw new Error("maxRetainedTerminalJobs must be a non-negative safe integer");
    }
    this.#maxRetainedTerminalJobs = maximum;
  }

  async initialize(): Promise<void> {
    const directory = this.options.directory; if (directory === undefined) return;
    await mkdir(directory, { recursive: true });
    for (const name of (await readdir(directory)).filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).slice(0, 1024)) {
      const saved = JSON.parse(await readFile(join(directory, name), "utf8")) as { snapshot: McpJobSnapshot; result: unknown };
      if (saved.snapshot?.kind !== "arkreverse-job" || saved.snapshot.jobId !== name.slice(0, -5)) continue;
      const snapshot = ["running", "queued", "cancelling"].includes(saved.snapshot.state) ? { ...saved.snapshot,
        state: "failed" as const, updatedAt: new Date().toISOString(), error: {
          code: "SERVICE_INTERRUPTED", message: "Service stopped during this task; retry from project history/checkpoints." } } : saved.snapshot;
      this.#jobs.set(snapshot.jobId, { snapshot, result: saved.result, abort: new AbortController(),
        executing: false, completion: Promise.resolve() }); this.markDirty(snapshot.jobId);
    }
    this.pruneTerminalJobs(); await this.flush();
  }
  list(projectId?: string) { return [...this.#jobs.values()].map(record => record.snapshot)
    .filter(snapshot => projectId === undefined || snapshot.projectId === projectId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  active(projectId?: string): boolean { return [...this.#jobs.values()].some(record => record.executing &&
    (projectId === undefined || record.snapshot.projectId === projectId)); }
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#jobs.values()].map(record => record.completion)); await this.flush();
  }
  async flush(): Promise<void> {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    const ids = [...this.dirty]; this.dirty.clear(); const directory = this.options.directory;
    if (directory === undefined) return;
    this.persistence = this.persistence.then(async () => {
      for (const id of ids) {
        const path = join(directory, `${id}.json`); const record = this.#jobs.get(id);
        if (record === undefined) { await rm(path, { force: true }); continue; }
        const partial = `${path}.partial`;
        await writeFile(partial, JSON.stringify({ snapshot: record.snapshot, result: record.result }), { mode: 0o600 });
        await rename(partial, path);
      }
    });
    await this.persistence;
  }
  private markDirty(id: string): void {
    if (this.options.directory === undefined) return;
    this.dirty.add(id);
    this.timer ??= setTimeout(() => { this.timer = undefined;
      void this.flush().catch(error => process.stderr.write(`MCP job persistence: ${String(error)}\n`)); }, 100).unref();
  }

  start(projectId: string, jobKind: McpJobSnapshot["jobKind"],
        action: (signal: AbortSignal, progress: (value: unknown) => void) => Promise<unknown>,
        onProgress?: (progress: unknown) => void): McpJobSnapshot {
    if (this.active(projectId)) throw new McpAdapterError("CONFLICT", "Project already has an active or cancelling background task");
    if (this.queue.length >= (this.options.maximumQueuedJobs ?? 64))
      throw new McpAdapterError("CONFLICT", "Background task queue is full", { retryable: true });
    const jobId = randomUUID();
    const now = new Date().toISOString();
    const record: JobRecord = { abort: new AbortController(), result: null, executing: true, completion: Promise.resolve(),
      snapshot: { schemaVersion: 1, kind: "arkreverse-job", jobId, projectId, jobKind, state: "queued",
        progress: null, createdAt: now, updatedAt: now, error: null, reportUri: jobReportUri(projectId, jobId) } };
    this.#jobs.set(jobId, record);
    this.markDirty(jobId);
    const wrappedAction: typeof action = (signal, report) => action(signal, value => {
      const normalized = normalizeJobProgress(value);
      report(normalized);
      onProgress?.(normalized);
    });
    record.completion = new Promise<void>(settled => { this.queue.push({ record, action: wrappedAction, settled }); });
    this.pump();
    return record.snapshot;
  }

  async waitFor(projectId: string, jobId: string, timeoutMs: number): Promise<McpJobSnapshot> {
    const record = this.require(projectId, jobId);
    if (timeoutMs <= 0 || isTerminal(record.snapshot.state)) return record.snapshot;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        record.completion,
        new Promise<void>(resolveTimer => { timer = setTimeout(resolveTimer, timeoutMs); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return record.snapshot;
  }

  status(projectId: string, jobId: string): McpJobSnapshot {
    return this.require(projectId, jobId).snapshot;
  }

  result(projectId: string, jobId: string): unknown {
    const record = this.require(projectId, jobId);
    if (record.snapshot.state !== "completed") {
      throw new McpAdapterError("CONFLICT", `Job result is not available while state is ${record.snapshot.state}`,
        { retryable: record.snapshot.state === "queued" || record.snapshot.state === "running" });
    }
    return record.result;
  }

  cancel(projectId: string, jobId: string): McpJobSnapshot {
    const record = this.require(projectId, jobId);
    if (record.snapshot.state === "queued" || record.snapshot.state === "running") {
      record.abort.abort(new Error("ArkReverse MCP job cancelled"));
      this.update(record, { state: record.snapshot.state === "running" ? "cancelling" : "cancelled" });
      this.pump();
    }
    return record.snapshot;
  }

  cancelAll(reason: unknown = new Error("ArkReverse MCP server is closing")): void {
    for (const record of this.#jobs.values()) {
      if (record.snapshot.state !== "queued" && record.snapshot.state !== "running") continue;
      record.abort.abort(reason);
      this.update(record, { state: record.snapshot.state === "running" ? "cancelling" : "cancelled" });
    }
    this.pruneTerminalJobs();
    this.pump();
  }

  private pump(): void {
    for (let index = this.queue.length - 1; index >= 0; index--) {
      if (this.queue[index]!.record.abort.signal.aborted) {
        const [item] = this.queue.splice(index, 1); item!.record.executing = false; item!.settled();
      }
    }
    this.queue.sort((a, b) => Number(["project-import", "project-reindex"].includes(b.record.snapshot.jobKind)) -
      Number(["project-import", "project-reindex"].includes(a.record.snapshot.jobKind)));
    while (this.running < (this.options.maximumRunningJobs ?? 2) && this.queue.length) {
      const item = this.queue.shift()!; this.running++;
      void this.run(item.record, item.action).finally(() => { this.running--; item.settled(); this.pump(); });
    }
  }

  private async run(record: JobRecord,
                    action: (signal: AbortSignal, progress: (value: unknown) => void) => Promise<unknown>): Promise<void> {
    if (record.snapshot.state === "cancelled") return;
    try {
      const execute = async (signal: AbortSignal) => {
        signal.throwIfAborted(); this.update(record, { state: "running" });
        return action(signal, progress => {
          if (record.snapshot.state === "running") this.update(record, { progress });
        });
      };
      let result: unknown;
      const scheduler = this.options.scheduler, key = `job:${record.snapshot.jobId}`;
      const isPreparation = record.snapshot.jobKind === "project-import" || record.snapshot.jobKind === "project-reindex";
      try { result = await (scheduler === undefined || !isPreparation ? execute(record.abort.signal) :
        scheduler.run(key, record.snapshot.projectId, 1, execute, record.abort.signal)); }
      finally { await scheduler?.waitFor(key); }
      if (record.abort.signal.aborted) { this.update(record, { state: "cancelled" }); return; }
      record.result = result;
      this.update(record, { state: "completed", progress: null });
    } catch (error) {
      if (record.abort.signal.aborted) {
        this.update(record, { state: "cancelled" });
      } else {
        this.update(record, { state: "failed", error: { code: "JOB_FAILED",
          message: error instanceof Error ? error.message : String(error) } });
      }
    } finally {
      record.executing = false;
      this.pruneTerminalJobs();
    }
  }

  private update(record: JobRecord, patch: Partial<Pick<McpJobSnapshot, "state" | "progress" | "error">>): void {
    record.snapshot = { ...record.snapshot, ...patch, updatedAt: new Date().toISOString() };
    this.markDirty(record.snapshot.jobId);
  }

  private require(projectId: string, jobId: string): JobRecord {
    const record = this.#jobs.get(jobId);
    if (record === undefined || record.snapshot.projectId !== projectId) {
      throw new McpAdapterError("NOT_FOUND", `Job is not available for project: ${jobId}`);
    }
    return record;
  }


  private pruneTerminalJobs(): void {
    let terminalCount = 0;
    for (const record of this.#jobs.values()) {
      if (isTerminal(record.snapshot.state) && !record.executing) terminalCount += 1;
    }
    for (const [jobId, record] of this.#jobs) {
      if (terminalCount <= this.#maxRetainedTerminalJobs) break;
      if (!isTerminal(record.snapshot.state) || record.executing) continue;
      this.#jobs.delete(jobId);
      this.markDirty(jobId);
      terminalCount -= 1;
    }
  }
}

function isTerminal(state: McpJobState): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

function normalizeJobProgress(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const completed = typeof record.completed === "number" ? record.completed :
    typeof record.completedUnits === "number" ? record.completedUnits :
    typeof record.completedFunctions === "number" ? record.completedFunctions : undefined;
  const total = typeof record.total === "number" ? record.total :
    typeof record.totalUnits === "number" ? record.totalUnits :
    typeof record.totalFunctions === "number" ? record.totalFunctions : undefined;
  if (completed !== undefined && total !== undefined && total > 0 && record.percent === undefined) {
    return { ...record, percent: Math.min(100, Math.max(0, Math.round((completed / total) * 100))) };
  }
  return value;
}

export function jobReportUri(projectId: string, jobId: string): string {
  return `arkreverse://project/${encodeURIComponent(projectId)}/job/${encodeURIComponent(jobId)}/report`;
}
