import { randomUUID } from "node:crypto";
import { McpAdapterError } from "./errors.js";

export type McpJobState = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface McpJobSnapshot {
  readonly schemaVersion: 1;
  readonly kind: "arkreverse-job";
  readonly jobId: string;
  readonly projectId: string;
  readonly jobKind: "full-source-search" | "source-export" | "project-import";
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
}

export interface McpJobRegistryOptions {
  /** Completed/failed/cancelled jobs retained for later report reads. */
  readonly maxRetainedTerminalJobs?: number;
}

export class McpJobRegistry {
  readonly #jobs = new Map<string, JobRecord>();
  readonly #maxRetainedTerminalJobs: number;

  constructor(options: McpJobRegistryOptions = {}) {
    const maximum = options.maxRetainedTerminalJobs ?? 256;
    if (!Number.isSafeInteger(maximum) || maximum < 0) {
      throw new Error("maxRetainedTerminalJobs must be a non-negative safe integer");
    }
    this.#maxRetainedTerminalJobs = maximum;
  }

  start(projectId: string, jobKind: McpJobSnapshot["jobKind"],
        action: (signal: AbortSignal, progress: (value: unknown) => void) => Promise<unknown>): McpJobSnapshot {
    const jobId = randomUUID();
    const now = new Date().toISOString();
    const record: JobRecord = { abort: new AbortController(), result: null,
      snapshot: { schemaVersion: 1, kind: "arkreverse-job", jobId, projectId, jobKind, state: "queued",
        progress: null, createdAt: now, updatedAt: now, error: null, reportUri: jobReportUri(projectId, jobId) } };
    this.#jobs.set(jobId, record);
    void this.run(record, action);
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
      this.update(record, { state: "cancelled" });
    }
    return record.snapshot;
  }

  cancelAll(reason: unknown = new Error("ArkReverse MCP server is closing")): void {
    for (const record of this.#jobs.values()) {
      if (record.snapshot.state !== "queued" && record.snapshot.state !== "running") continue;
      record.abort.abort(reason);
      this.update(record, { state: "cancelled" });
    }
    this.pruneTerminalJobs();
  }

  private async run(record: JobRecord,
                    action: (signal: AbortSignal, progress: (value: unknown) => void) => Promise<unknown>): Promise<void> {
    if (record.snapshot.state === "cancelled") return;
    this.update(record, { state: "running" });
    try {
      const result = await action(record.abort.signal, progress => {
        if (record.snapshot.state === "running") this.update(record, { progress });
      });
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
      this.pruneTerminalJobs();
    }
  }

  private update(record: JobRecord, patch: Partial<Pick<McpJobSnapshot, "state" | "progress" | "error">>): void {
    record.snapshot = { ...record.snapshot, ...patch, updatedAt: new Date().toISOString() };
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
      if (isTerminal(record.snapshot.state)) terminalCount += 1;
    }
    for (const [jobId, record] of this.#jobs) {
      if (terminalCount <= this.#maxRetainedTerminalJobs) break;
      if (!isTerminal(record.snapshot.state)) continue;
      this.#jobs.delete(jobId);
      terminalCount -= 1;
    }
  }
}

function isTerminal(state: McpJobState): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

export function jobReportUri(projectId: string, jobId: string): string {
  return `arkreverse://project/${encodeURIComponent(projectId)}/job/${encodeURIComponent(jobId)}/report`;
}
