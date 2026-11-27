import type {
  PluginExitInfo,
  PluginProcessHandle,
  PluginProcessSpawnContext,
  ProcessFactory,
} from "../src/index.js";

export type FakeBehavior = "ready" | "silent";

export class FakeProcess implements PluginProcessHandle {
  readonly sent: unknown[] = [];
  readonly #messages = new Set<(message: unknown) => void>();
  readonly #exits = new Set<(info: PluginExitInfo) => void>();
  readonly #behavior: FakeBehavior;
  exited = false;

  constructor(behavior: FakeBehavior) {
    this.#behavior = behavior;
  }

  postMessage(message: unknown): void {
    this.sent.push(message);
    const value = message as { type?: string; pluginId?: string; requestId?: string; payload?: unknown };
    if (value.type === "hello" && this.#behavior === "ready") {
      queueMicrotask(() =>
        this.emit({
          type: "ready",
          protocolMajor: 1,
          pluginId: value.pluginId,
          protocolMinor: 0,
        }),
      );
      return;
    }
    if (value.type === "shutdown") {
      queueMicrotask(() => this.exit(0));
      return;
    }
    if (value.type === "request") {
      const payload = value.payload as { mode?: string } | undefined;
      if (payload?.mode === "hang") return;
      queueMicrotask(() => {
        if (payload?.mode === "fail") {
          this.emit({
            type: "response",
            protocolMajor: 1,
            requestId: value.requestId,
            ok: false,
            error: {
              schemaVersion: 1,
              kind: "arkreverse-plugin-error",
              code: "INVALID_ARGUMENT",
              message: "fake failure",
              retryable: false,
            },
          });
          return;
        }
        this.emit({
          type: "response",
          protocolMajor: 1,
          requestId: value.requestId,
          ok: true,
          payload: { echo: value.payload },
        });
      });
    }
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.#messages.add(listener);
    return () => this.#messages.delete(listener);
  }

  onExit(listener: (info: PluginExitInfo) => void): () => void {
    this.#exits.add(listener);
    return () => this.#exits.delete(listener);
  }

  kill(): void {
    this.exit(null, "SIGTERM");
  }

  emit(message: unknown): void {
    for (const listener of [...this.#messages]) listener(message);
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exits]) listener({ code, signal });
  }
}

export class FakeProcessFactory implements ProcessFactory {
  readonly handles: FakeProcess[] = [];
  readonly #behavior: FakeBehavior;
  readonly #crashAfterSpawn: boolean;

  constructor(options: { behavior?: FakeBehavior; crashAfterSpawn?: boolean } = {}) {
    this.#behavior = options.behavior ?? "ready";
    this.#crashAfterSpawn = options.crashAfterSpawn ?? false;
  }

  async spawn(context: PluginProcessSpawnContext): Promise<PluginProcessHandle> {
    void context;
    const handle = new FakeProcess(this.#behavior);
    this.handles.push(handle);
    if (this.#crashAfterSpawn) setTimeout(() => handle.exit(1), 0);
    return handle;
  }
}
