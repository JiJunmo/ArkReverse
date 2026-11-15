import { randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { nativeSubprocessEnv, resolveNativeInvocation } from "@arkreverse/abckit";
import { ArtifactStore } from "@arkreverse/storage";
import { IndexService, type JobItemRecord, type JobRecord } from "@arkreverse/index";

const execFileAsync = promisify(execFile);

export interface WorkerAttemptContext {
  readonly jobId: string;
  readonly itemKey: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
}

export interface WorkerDefinition {
  readonly kind: string;
  readonly executable: string;
  readonly arguments: (request: Readonly<Record<string, unknown>>, context: WorkerAttemptContext) => readonly string[];
  readonly cwd?: string;
  readonly environment?: Readonly<Record<string, string>>;
}

export interface SubmitJobSpec {
  readonly kind: string;
  readonly priority?: number;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly rssLimitBytes?: number;
  readonly items: readonly { readonly itemKey: string; readonly request: Readonly<Record<string, unknown>> }[];
}

export interface SupervisorOptions {
  readonly maxConcurrency?: number;
  readonly defaultTimeoutMs?: number;
  readonly defaultMaxAttempts?: number;
  readonly cancelGraceMs?: number;
  readonly rssSampleIntervalMs?: number;
  readonly perWorkerRssLimitBytes?: number;
  readonly totalRssLimitBytes?: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly rssSampler?: (pid: number) => Promise<number | null>;
}

export interface JobEvent {
  readonly sequence: number;
  readonly type: "queued" | "started" | "attempt" | "retry" | "item-completed" | "item-failed" |
    "cancelling" | "cancelled" | "completed" | "recovered";
  readonly job: JobRecord;
  readonly item?: JobItemRecord;
  readonly message?: string;
}

interface ActiveAttempt {
  readonly context: WorkerAttemptContext;
  readonly process: ChildProcessByStdio<null, Readable, Readable>;
  readonly timeout: ReturnType<typeof setTimeout>;
  readonly rssTimer: ReturnType<typeof setInterval>;
  readonly stdout: Buffer[];
  readonly stderr: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  rssBytes: number;
  termination: "cancelled" | "interrupted" | "timed_out" | "rss_limit" | "output_limit" | null;
  killTimer?: ReturnType<typeof setTimeout>;
}

export class WorkerSupervisor {
  private readonly definitions = new Map<string, WorkerDefinition>();
  private readonly events = new EventEmitter();
  private readonly active = new Map<string, ActiveAttempt>();
  private sequence = 0;
  private pumping = false;
  private started = false;
  private stopping = false;
  private readonly options: Required<Omit<SupervisorOptions, "rssSampler">> & {
    readonly rssSampler: (pid: number) => Promise<number | null>;
  };

  constructor(private readonly index: IndexService, private readonly artifacts: ArtifactStore,
              definitions: readonly WorkerDefinition[], options: SupervisorOptions = {}) {
    for (const definition of definitions) {
      if (this.definitions.has(definition.kind)) throw new Error(`Duplicate worker kind: ${definition.kind}`);
      this.definitions.set(definition.kind, definition);
    }
    this.options = {
      maxConcurrency: options.maxConcurrency ?? 2,
      defaultTimeoutMs: options.defaultTimeoutMs ?? 30_000,
      defaultMaxAttempts: options.defaultMaxAttempts ?? 2,
      cancelGraceMs: options.cancelGraceMs ?? 500,
      rssSampleIntervalMs: options.rssSampleIntervalMs ?? 1_000,
      perWorkerRssLimitBytes: options.perWorkerRssLimitBytes ?? Math.floor(1.5 * 1024 ** 3),
      totalRssLimitBytes: options.totalRssLimitBytes ?? 4 * 1024 ** 3,
      maxStdoutBytes: options.maxStdoutBytes ?? 64 * 1024 * 1024,
      maxStderrBytes: options.maxStderrBytes ?? 4 * 1024 * 1024,
      rssSampler: options.rssSampler ?? sampleProcessRss,
    };
    if (!Number.isSafeInteger(this.options.maxConcurrency) || this.options.maxConcurrency < 1) {
      throw new Error("Worker concurrency must be a positive integer");
    }
  }

  start(): void {
    if (this.started) return;
    this.stopping = false;
    this.started = true;
    const recovered = this.index.recoverInterruptedJobs();
    for (const jobId of recovered) this.emit("recovered", jobId, undefined, "Interrupted work was requeued");
    this.requestPump();
  }

  submit(spec: SubmitJobSpec): JobRecord {
    if (!this.started) this.start();
    if (!this.definitions.has(spec.kind)) throw new Error(`No worker is registered for job kind: ${spec.kind}`);
    if (spec.items.length === 0 || spec.items.some((item) => item.itemKey.length === 0) ||
        new Set(spec.items.map((item) => item.itemKey)).size !== spec.items.length) {
      throw new Error("Job item keys must be non-empty and unique");
    }
    const jobId = randomUUID();
    const request = {
      timeoutMs: boundedPositive(spec.timeoutMs ?? this.options.defaultTimeoutMs, "timeoutMs"),
      maxAttempts: boundedPositive(spec.maxAttempts ?? this.options.defaultMaxAttempts, "maxAttempts"),
      rssLimitBytes: boundedPositive(spec.rssLimitBytes ?? this.options.perWorkerRssLimitBytes, "rssLimitBytes"),
    };
    const job = this.index.createJob({ jobId, kind: spec.kind, priority: spec.priority ?? 0, request, items: spec.items });
    this.emit("queued", jobId);
    this.requestPump();
    return job;
  }

  cancel(jobId: string): boolean {
    const job = this.index.job(jobId);
    if (job === null || ["completed", "failed", "cancelled"].includes(job.state)) return false;
    this.index.setJobState(jobId, "cancelling");
    this.index.cancelQueuedJobItems(jobId);
    this.emit("cancelling", jobId);
    for (const attempt of this.active.values()) {
      if (attempt.context.jobId === jobId) this.terminate(attempt, "cancelled");
    }
    this.requestPump();
    return true;
  }

  activeProcesses(): readonly { readonly jobId: string; readonly itemKey: string; readonly attemptId: string;
    readonly pid: number }[] {
    return [...this.active.values()].flatMap((attempt) => attempt.process.pid === undefined ? [] : [{
      jobId: attempt.context.jobId, itemKey: attempt.context.itemKey, attemptId: attempt.context.attemptId,
      pid: attempt.process.pid,
    }]);
  }

  async *watch(jobId: string): AsyncGenerator<JobEvent> {
    const queue: JobEvent[] = [];
    let wake: (() => void) | undefined;
    const listener = (event: JobEvent) => {
      if (event.job.jobId !== jobId) return;
      queue.push(event); wake?.(); wake = undefined;
    };
    this.events.on("job", listener);
    try {
      const current = this.index.job(jobId);
      if (current === null) throw new Error(`Job is missing: ${jobId}`);
      yield { sequence: this.sequence, type: current.state === "queued" ? "queued" : "started", job: current };
      while (!terminal(this.index.job(jobId)?.state)) {
        if (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        while (queue.length > 0) yield queue.shift()!;
      }
    } finally {
      this.events.off("job", listener);
    }
  }

  async waitForJob(jobId: string, timeoutMs = 30_000): Promise<JobRecord> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const job = this.index.job(jobId);
      if (job === null) throw new Error(`Job is missing: ${jobId}`);
      if (terminal(job.state)) return job;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for job ${jobId}`);
      await waitForEventOrDelay(this.events, "job", Math.min(remaining, 100));
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const attempt of this.active.values()) this.terminate(attempt, "interrupted");
    const deadline = Date.now() + 2_000;
    while (this.active.size > 0 && Date.now() < deadline) await delay(10);
    this.started = false;
  }

  private requestPump(): void {
    if (this.pumping || this.stopping) return;
    this.pumping = true;
    queueMicrotask(() => {
      try { this.pump(); } finally { this.pumping = false; }
    });
  }

  private pump(): void {
    while (this.active.size < this.options.maxConcurrency && !this.stopping) {
      const candidate = this.nextItem();
      if (candidate === null) return;
      this.launch(candidate.job, candidate.item);
    }
  }

  private nextItem(): { readonly job: JobRecord; readonly item: JobItemRecord } | null {
    for (const job of this.index.jobs(["queued", "running"])) {
      const item = this.index.jobItems(job.jobId).find((candidate) => candidate.state === "queued");
      if (item !== undefined) return { job, item };
    }
    return null;
  }

  private launch(job: JobRecord, item: JobItemRecord): void {
    const definition = this.definitions.get(job.kind);
    if (definition === undefined) {
      this.index.setJobState(job.jobId, "failed"); this.emit("item-failed", job.jobId, item, "Worker kind is unavailable"); return;
    }
    const attemptId = randomUUID();
    const context: WorkerAttemptContext = { jobId: job.jobId, itemKey: item.itemKey, attemptId,
      attemptNumber: item.attemptCount + 1 };
    const args = [...definition.arguments(item.request, context)];
    if (args.some((value) => typeof value !== "string" || value.includes("\0"))) throw new Error("Worker arguments must be strings without NUL");
    const invocation = resolveNativeInvocation(definition.executable, args);
    const child = spawn(invocation.file, invocation.args, {
      cwd: definition.cwd,
      env: nativeSubprocessEnv(definition.environment),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const request = job.request;
    const timeoutMs = numeric(request.timeoutMs, this.options.defaultTimeoutMs);
    const attempt: ActiveAttempt = {
      context, process: child, stdout: [], stderr: [], stdoutBytes: 0, stderrBytes: 0, rssBytes: 0,
      termination: null,
      timeout: setTimeout(() => this.terminate(attempt, "timed_out"), timeoutMs),
      rssTimer: setInterval(() => void this.sampleRss(attempt, numeric(request.rssLimitBytes,
        this.options.perWorkerRssLimitBytes)), this.options.rssSampleIntervalMs),
    };
    this.active.set(attemptId, attempt);
    const started = this.index.startJobItem(job.jobId, item.itemKey, attemptId, child.pid ?? null);
    this.emit("attempt", job.jobId, started, `Attempt ${context.attemptNumber} started`);
    child.stdout.on("data", (chunk: Buffer) => this.collect(attempt, "stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => this.collect(attempt, "stderr", chunk));
    child.once("error", (error) => void this.finish(attempt, null, error));
    child.once("close", (code) => void this.finish(attempt, code, null));
  }

  private collect(attempt: ActiveAttempt, stream: "stdout" | "stderr", chunk: Buffer): void {
    const key = stream === "stdout" ? "stdoutBytes" : "stderrBytes";
    const limit = stream === "stdout" ? this.options.maxStdoutBytes : this.options.maxStderrBytes;
    const remaining = Math.max(0, limit - attempt[key]);
    if (remaining > 0) attempt[stream].push(chunk.subarray(0, remaining));
    attempt[key] += chunk.length;
    if (attempt[key] > limit) this.terminate(attempt, "output_limit");
  }

  private async sampleRss(attempt: ActiveAttempt, perWorkerLimit: number): Promise<void> {
    const pid = attempt.process.pid;
    if (pid === undefined || !this.active.has(attempt.context.attemptId)) return;
    const rss = await this.options.rssSampler(pid).catch(() => null);
    if (rss === null) return;
    attempt.rssBytes = rss;
    this.index.updateAttemptRss(attempt.context.attemptId, rss);
    const total = [...this.active.values()].reduce((sum, item) => sum + item.rssBytes, 0);
    if (rss > perWorkerLimit || total > this.options.totalRssLimitBytes) this.terminate(attempt, "rss_limit");
  }

  private terminate(attempt: ActiveAttempt, reason: ActiveAttempt["termination"]): void {
    if (attempt.termination !== null) return;
    attempt.termination = reason;
    attempt.process.kill("SIGTERM");
    attempt.killTimer = setTimeout(() => {
      if (this.active.has(attempt.context.attemptId)) attempt.process.kill("SIGKILL");
    }, this.options.cancelGraceMs);
  }

  private async finish(attempt: ActiveAttempt, exitCode: number | null, spawnError: Error | null): Promise<void> {
    if (!this.active.delete(attempt.context.attemptId)) return;
    clearTimeout(attempt.timeout); clearInterval(attempt.rssTimer); if (attempt.killTimer !== undefined) clearTimeout(attempt.killTimer);
    const { jobId, itemKey, attemptId } = attempt.context;
    const stderr = Buffer.concat(attempt.stderr).toString("utf8");
    const item = this.index.jobItems(jobId).find((value) => value.itemKey === itemKey);
    if (item === undefined) return;
    if (attempt.termination === "cancelled") {
      this.index.finishJobItem({ jobId, itemKey, attemptId, state: "cancelled", error: { code: "JOB_CANCELLED", stderr } });
      this.emit("cancelled", jobId, item); this.requestPump(); return;
    }
    if (attempt.termination === "interrupted") {
      this.index.interruptJobItem(jobId, itemKey, attemptId, { code: "SUPERVISOR_STOPPED", stderr });
      return;
    }
    if (attempt.termination === "timed_out") {
      this.index.finishJobItem({ jobId, itemKey, attemptId, state: "timed_out", error: { code: "WORKER_TIMEOUT", stderr } });
      this.emit("item-failed", jobId, item, "Worker timed out"); this.finishScheduling(jobId); return;
    }
    if (attempt.termination === "rss_limit" || attempt.termination === "output_limit") {
      this.index.finishJobItem({ jobId, itemKey, attemptId, state: "failed",
        error: { code: attempt.termination === "rss_limit" ? "WORKER_RSS_LIMIT" : "WORKER_OUTPUT_LIMIT", stderr } });
      this.emit("item-failed", jobId, item, "Worker exceeded a resource limit"); this.finishScheduling(jobId); return;
    }
    if (spawnError === null && exitCode === 0) {
      const bytes = Buffer.concat(attempt.stdout);
      const artifact = await this.artifacts.putBytes(bytes);
      this.index.registerObject(artifact.objectHash, "worker-result", artifact.byteSize);
      const accepted = this.index.finishJobItem({ jobId, itemKey, attemptId, state: "completed", resultKey: artifact.objectHash });
      if (accepted) this.emit("item-completed", jobId, item);
      this.finishScheduling(jobId); return;
    }
    const job = this.index.job(jobId);
    const maxAttempts = numeric(job?.request.maxAttempts, this.options.defaultMaxAttempts);
    const reported = parseReportedWorkerError(stderr);
    const error = { code: reported?.code ?? (spawnError === null ? "WORKER_EXIT" : "WORKER_SPAWN"), exitCode,
      message: reported?.message ?? spawnError?.message ?? `Worker exited with code ${exitCode}`, stderr,
      ...(reported === null ? {} : { retryable: reported.retryable }) };
    if (reported?.retryable !== false && item.attemptCount < maxAttempts &&
        this.index.requeueJobItem(jobId, itemKey, attemptId, error)) {
      this.emit("retry", jobId, item, `Retrying after attempt ${item.attemptCount}`);
    } else {
      this.index.finishJobItem({ jobId, itemKey, attemptId, state: "failed", error });
      this.emit("item-failed", jobId, item, error.message);
    }
    this.finishScheduling(jobId);
  }

  private finishScheduling(jobId: string): void {
    const job = this.index.job(jobId);
    if (job !== null && terminal(job.state)) this.emit("completed", jobId);
    this.requestPump();
  }

  private emit(type: JobEvent["type"], jobId: string, item?: JobItemRecord, message?: string): void {
    const job = this.index.job(jobId); if (job === null) return;
    this.events.emit("job", { sequence: ++this.sequence, type, job, ...(item === undefined ? {} : { item }),
      ...(message === undefined ? {} : { message }) } satisfies JobEvent);
  }
}

async function sampleProcessRss(pid: number): Promise<number | null> {
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8", timeout: 1_000, env: nativeSubprocessEnv(),
      });
      const match = /"([^"]+)"\s*$/.exec(stdout.trim());
      if (match === null) return null;
      const digits = match[1]!.replace(/[^0-9]/g, "");
      if (digits.length === 0) return null;
      const kib = Number(digits);
      return Number.isFinite(kib) && kib >= 0 ? kib * 1024 : null;
    } catch { return null; }
  }
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8", timeout: 1_000, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" },
    });
    const kib = Number(stdout.trim());
    return Number.isFinite(kib) && kib >= 0 ? kib * 1024 : null;
  } catch { return null; }
}

function numeric(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}
function boundedPositive(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}
function terminal(state: string | undefined): boolean {
  return state === "completed" || state === "failed" || state === "cancelled" || state === "interrupted";
}

function parseReportedWorkerError(stderr: string): { readonly code: string; readonly message: string;
  readonly retryable: boolean } | null {
  const lines = stderr.split(/\r?\n/).filter((line) => line.startsWith("ARKREVERSE_WORKER_ERROR "));
  const line = lines.at(-1); if (line === undefined) return null;
  try {
    const value: unknown = JSON.parse(line.slice("ARKREVERSE_WORKER_ERROR ".length));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    return typeof record.code === "string" && record.code.length > 0 && typeof record.message === "string" &&
      record.message.length > 0 && typeof record.retryable === "boolean"
      ? { code: record.code, message: record.message, retryable: record.retryable } : null;
  } catch { return null; }
}
function delay(milliseconds: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }

function waitForEventOrDelay(emitter: EventEmitter, event: string, milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const finish = () => {
      clearTimeout(timer);
      emitter.off(event, onEvent);
      resolvePromise();
    };
    const onEvent = () => finish();
    const timer = setTimeout(finish, milliseconds);
    emitter.once(event, onEvent);
  });
}
