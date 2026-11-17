import { randomUUID } from "node:crypto";
import {
  PluginError,
  RPC_PROTOCOL_MAJOR,
  parseRpcMessage,
  pluginErrorBody,
  pluginErrorFromBody,
  type PluginErrorBody,
  type RpcMessage,
} from "@arkreverse/plugin-sdk";

export interface PluginTransport {
  post(message: RpcMessage): void;
  onMessage(listener: (message: unknown) => void): () => void;
  exit(code: number): void;
}

export interface PluginBackendInfo {
  readonly id: string;
  readonly version: string;
}

export type PluginMethodHandler = (
  payload: unknown,
  context: { readonly requestId: string; readonly attachmentEpoch: string },
) => unknown | Promise<unknown>;

export interface SecurityPluginBackendOptions {
  readonly info: PluginBackendInfo;
  readonly methods?: Readonly<Record<string, PluginMethodHandler>>;
  readonly onShutdown?: () => Promise<void>;
}

export interface HostRequestOptions {
  readonly attachmentEpoch: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface PendingHostRequest {
  readonly resolve: (payload: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

export class SecurityPluginBackend {
  readonly #transport: PluginTransport;
  readonly #info: PluginBackendInfo;
  readonly #methods: Map<string, PluginMethodHandler>;
  readonly #hostPending = new Map<string, PendingHostRequest>();
  #detach: (() => void) | undefined;
  #disposed = false;
  #shutdownStarted = false;
  readonly #onShutdown: (() => Promise<void>) | undefined;

  constructor(transport: PluginTransport, options: SecurityPluginBackendOptions) {
    this.#transport = transport;
    this.#info = options.info;
    this.#onShutdown = options.onShutdown;
    this.#methods = new Map(Object.entries(options.methods ?? {}));
    this.#methods.set("ping", () => ({ pong: true, at: new Date().toISOString() }));
    this.#methods.set("status", () => ({
      pluginId: this.#info.id,
      version: this.#info.version,
      protocolMajor: RPC_PROTOCOL_MAJOR,
      methods: [...this.#methods.keys()].sort(),
    }));
  }

  start(): void {
    if (this.#detach !== undefined) return;
    this.#detach = this.#transport.onMessage(message => {
      void this.handle(message);
    });
  }

  async handle(input: unknown): Promise<void> {
    if (this.#disposed) return;
    let message: RpcMessage;
    try {
      message = parseRpcMessage(input);
    } catch {
      return;
    }
    if (message.type === "response") {
      if (message.ok) this.#settleHostSuccess(message.requestId, message.payload);
      else this.#settleHostFailure(message.requestId, message.error);
      return;
    }
    if (message.type === "cancel") {
      this.#settleHostCancel(message.requestId);
      return;
    }
    if (message.type === "hello") {
      if (message.pluginId !== this.#info.id) return;
      this.#transport.post({
        type: "ready",
        protocolMajor: RPC_PROTOCOL_MAJOR,
        pluginId: this.#info.id,
        protocolMinor: 0,
      });
      return;
    }
    if (message.type === "shutdown") {
      if (message.pluginId !== this.#info.id) return;
      if (this.#shutdownStarted) return;
      this.#shutdownStarted = true;
      try { if (this.#onShutdown !== undefined) await this.#onShutdown(); }
      finally { this.dispose(); this.#transport.exit(0); }
      return;
    }
    if (this.#shutdownStarted) return;
    if (message.type !== "request") return;
    if (message.pluginId !== this.#info.id) return;
    const handler = this.#methods.get(message.method);
    if (handler === undefined) {
      this.#respondError(
        message.requestId,
        new PluginError("INVALID_ARGUMENT", `Unknown plugin method ${message.method}`, {
          details: { method: message.method },
        }),
      );
      return;
    }
    try {
      const payload = await handler(message.payload, {
        requestId: message.requestId,
        attachmentEpoch: message.attachmentEpoch,
      });
      if (this.#disposed) return;
      this.#transport.post({
        type: "response",
        protocolMajor: RPC_PROTOCOL_MAJOR,
        requestId: message.requestId,
        ok: true,
        payload,
      });
    } catch (error) {
      this.#respondError(message.requestId, error);
    }
  }

  requestHost(method: string, payload: unknown, options: HostRequestOptions): Promise<unknown> {
    if (this.#disposed) {
      return Promise.reject(new PluginError("PLUGIN_CRASHED", "Plugin backend is disposed"));
    }
    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? 30_000;
      const timer = setTimeout(() => {
        this.#hostPending.delete(requestId);
        reject(new PluginError("TIMEOUT", `Host request ${method} timed out after ${timeoutMs}ms`, { requestId }));
      }, timeoutMs);
      const signal = options.signal;
      const onAbort = (): void => {
        this.#hostPending.delete(requestId);
        clearTimeout(timer);
        reject(new PluginError("CANCELLED", `Host request ${method} was cancelled`, { requestId }));
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new PluginError("CANCELLED", `Host request ${method} was cancelled`, { requestId }));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const cleanup = (): void => {
        clearTimeout(timer);
        if (signal !== undefined) signal.removeEventListener("abort", onAbort);
        this.#hostPending.delete(requestId);
      };
      this.#hostPending.set(requestId, { resolve, reject, cleanup });
      try {
        this.#transport.post({
          type: "request",
          protocolMajor: RPC_PROTOCOL_MAJOR,
          requestId,
          pluginId: this.#info.id,
          method,
          attachmentEpoch: options.attachmentEpoch,
          payload,
        });
      } catch (error) {
        cleanup();
        reject(new PluginError("PROTOCOL_ERROR", `Failed to send host request ${method}`, { requestId, cause: error }));
      }
    });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#detach?.();
    this.#detach = undefined;
    for (const pending of this.#hostPending.values()) {
      pending.cleanup();
      pending.reject(new PluginError("CANCELLED", "Plugin backend was disposed"));
    }
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  #settleHostSuccess(requestId: string, payload: unknown): void {
    const pending = this.#hostPending.get(requestId);
    if (pending === undefined) return;
    pending.cleanup();
    pending.resolve(payload);
  }

  #settleHostFailure(requestId: string, error: PluginErrorBody): void {
    const pending = this.#hostPending.get(requestId);
    if (pending === undefined) return;
    pending.cleanup();
    pending.reject(pluginErrorFromBody(error));
  }

  #settleHostCancel(requestId: string): void {
    const pending = this.#hostPending.get(requestId);
    if (pending === undefined) return;
    pending.cleanup();
    pending.reject(new PluginError("CANCELLED", `Host request ${requestId} was cancelled`, { requestId }));
  }

  #respondError(requestId: string, error: unknown): void {
    if (this.#disposed) return;
    this.#transport.post({
      type: "response",
      protocolMajor: RPC_PROTOCOL_MAJOR,
      requestId,
      ok: false,
      error: pluginErrorBody(error, requestId),
    });
  }
}
