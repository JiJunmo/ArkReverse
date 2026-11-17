import { PluginError } from "@arkreverse/plugin-sdk";

export type QueryKind = "heavy" | "light";

export interface QueryRequest {
  readonly projectHandle: string;
  readonly key: string;
  readonly kind: QueryKind;
  readonly signal?: AbortSignal;
}

export interface QuerySchedulerOptions {
  readonly maxHeavyPerProject?: number;
  readonly maxLightPerProject?: number;
}

interface QueueEntry {
  readonly key: string;
  readonly kind: QueryKind;
  readonly signal: AbortSignal | undefined;
  readonly work: (signal: AbortSignal) => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  abortListener: (() => void) | undefined;
}

interface ProjectState {
  readonly handle: string;
  heavyRunning: number;
  lightRunning: number;
  readonly queue: QueueEntry[];
}

const DEFAULT_MAX_HEAVY = 1;
const DEFAULT_MAX_LIGHT = 4;

export class QueryScheduler {
  readonly #maxHeavy: number;
  readonly #maxLight: number;
  readonly #projects = new Map<string, ProjectState>();
  readonly #inflight = new Map<string, Promise<unknown>>();

  constructor(options: QuerySchedulerOptions = {}) {
    this.#maxHeavy = options.maxHeavyPerProject ?? DEFAULT_MAX_HEAVY;
    this.#maxLight = options.maxLightPerProject ?? DEFAULT_MAX_LIGHT;
  }

  get inflight(): number {
    return this.#inflight.size;
  }

  schedule<T>(request: QueryRequest, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const dedupeKey = `${request.projectHandle}\u0000${request.kind}\u0000${request.key}`;
    const existing = this.#inflight.get(dedupeKey);
    if (existing !== undefined) return existing as Promise<T>;
    if (request.signal?.aborted === true) {
      return Promise.reject(new PluginError("CANCELLED", "Query was cancelled before scheduling"));
    }

    const promise = new Promise<T>((resolve, reject) => {
      const state = this.#project(request.projectHandle);
      const entry: QueueEntry = {
        key: request.key,
        kind: request.kind,
        signal: request.signal,
        work: work as (signal: AbortSignal) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        abortListener: undefined,
      };
      if (request.signal !== undefined) {
        const onAbort = (): void => {
          const index = state.queue.indexOf(entry);
          if (index >= 0) state.queue.splice(index, 1);
          entry.reject(new PluginError("CANCELLED", `Query ${request.key} was cancelled while queued`));
          this.#pump(state);
        };
        entry.abortListener = onAbort;
        request.signal.addEventListener("abort", onAbort, { once: true });
      }
      state.queue.push(entry);
      this.#pump(state);
    });

    this.#inflight.set(dedupeKey, promise);
    const cleanup = (): void => {
      this.#inflight.delete(dedupeKey);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  #project(projectHandle: string): ProjectState {
    const existing = this.#projects.get(projectHandle);
    if (existing !== undefined) return existing;
    const state: ProjectState = { handle: projectHandle, heavyRunning: 0, lightRunning: 0, queue: [] };
    this.#projects.set(projectHandle, state);
    return state;
  }

  #pump(state: ProjectState): void {
    for (let index = 0; index < state.queue.length; ) {
      const entry = state.queue[index];
      if (entry === undefined) break;
      if (entry.signal?.aborted === true) {
        state.queue.splice(index, 1);
        entry.reject(new PluginError("CANCELLED", `Query ${entry.key} was cancelled while queued`));
        continue;
      }
      const capacity = entry.kind === "heavy" ? this.#maxHeavy : this.#maxLight;
      const running = entry.kind === "heavy" ? state.heavyRunning : state.lightRunning;
      if (running >= capacity) {
        index += 1;
        continue;
      }
      state.queue.splice(index, 1);
      this.#run(state, entry);
    }
  }

  #run(state: ProjectState, entry: QueueEntry): void {
    if (entry.signal !== undefined && entry.abortListener !== undefined) {
      entry.signal.removeEventListener("abort", entry.abortListener);
      entry.abortListener = undefined;
    }
    if (entry.kind === "heavy") state.heavyRunning += 1;
    else state.lightRunning += 1;
    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    if (entry.signal !== undefined) {
      if (entry.signal.aborted) controller.abort();
      else entry.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    const finish = (): void => {
      if (entry.kind === "heavy") state.heavyRunning -= 1;
      else state.lightRunning -= 1;
      if (entry.signal !== undefined) {
        entry.signal.removeEventListener("abort", forwardAbort);
        if (entry.abortListener !== undefined) entry.signal.removeEventListener("abort", entry.abortListener);
      }
      this.#pump(state);
    };
    void entry
      .work(controller.signal)
      .then(entry.resolve, entry.reject)
      .finally(finish);
  }
}
