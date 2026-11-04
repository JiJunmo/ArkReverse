export class TaskQueueError extends Error {
  constructor(readonly code: "QUEUE_FULL" | "SERVICE_CLOSING", message: string) { super(message); }
}
export type WorkSchedule = <T>(key: string, action: () => Promise<T>) => Promise<T>;

interface Work<T = unknown> {
  readonly key: string; readonly project: string; readonly priority: number;
  readonly abort: AbortController; readonly action: (signal: AbortSignal) => Promise<T>;
  readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: unknown) => void;
  waiters: number; running: boolean;
}

/** Bounded, priority ordered work; one writer/expensive operation per project, shared query leases. */
export class TaskScheduler {
  private readonly work = new Map<string, Work>();
  private readonly runningProjects = new Set<string>();
  private running = 0;
  private closing = false;

  constructor(readonly concurrency = 2, readonly maximumQueued = 64) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16 ||
        !Number.isSafeInteger(maximumQueued) || maximumQueued < 1) throw new Error("Invalid scheduler limits");
  }

  get snapshot() { return { running: this.running, queued: [...this.work.values()].filter(item => !item.running).length,
    concurrency: this.concurrency, maximumQueued: this.maximumQueued }; }
  async waitFor(key: string): Promise<void> {
    const work = this.work.get(key); if (work !== undefined) await work.promise.catch(() => undefined);
  }

  run<T>(key: string, project: string, priority: number, action: (signal: AbortSignal) => Promise<T>,
         signal?: AbortSignal): Promise<T> {
    if (this.closing) return Promise.reject(new TaskQueueError("SERVICE_CLOSING", "Service is closing"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    let entry = this.work.get(key) as Work<T> | undefined;
    if (entry === undefined) {
      if (this.work.size - this.running >= this.maximumQueued)
        return Promise.reject(new TaskQueueError("QUEUE_FULL", "Analysis queue is full; retry later"));
      let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
      const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
      entry = { key, project, priority, action, promise, resolve, reject, abort: new AbortController(), waiters: 0, running: false };
      this.work.set(key, entry as Work);
    }
    const current = entry; current.waiters++;
    const result = new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (error: unknown, value?: T) => {
        if (settled) return; settled = true; signal?.removeEventListener("abort", cancel);
        current.waiters--;
        if (!current.waiters && !current.abort.signal.aborted) {
          current.abort.abort(new Error("No active task waiters"));
          if (!current.running && this.work.get(key) === current) {
            this.work.delete(key); current.reject(current.abort.signal.reason); this.pump();
          }
        }
        if (error !== undefined) reject(error); else resolve(value as T);
      };
      const cancel = () => finish(signal?.reason ?? new Error("Task cancelled"));
      signal?.addEventListener("abort", cancel, { once: true });
      current.promise.then(value => finish(undefined, value), error => finish(error));
    });
    this.pump(); return result;
  }

  async close(): Promise<void> {
    this.closing = true;
    const entries = [...this.work.values()];
    for (const entry of entries) {
      entry.abort.abort(new Error("Service is closing"));
      if (!entry.running) { this.work.delete(entry.key); entry.reject(entry.abort.signal.reason); }
    }
    await Promise.allSettled(entries.map(entry => entry.promise));
  }

  private pump(): void {
    if (this.closing) return;
    while (this.running < this.concurrency) {
      const next = [...this.work.values()].filter(item => !item.running && !this.runningProjects.has(item.project))
        .sort((a, b) => a.priority - b.priority)[0];
      if (next === undefined) return;
      next.running = true; this.running++; this.runningProjects.add(next.project);
      void Promise.resolve().then(() => next.action(next.abort.signal)).then(next.resolve, next.reject).finally(() => {
        if (this.work.get(next.key) === next) this.work.delete(next.key);
        this.running--; this.runningProjects.delete(next.project); this.pump();
      });
    }
  }
}
