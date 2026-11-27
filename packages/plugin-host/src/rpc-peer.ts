import { randomUUID } from "node:crypto";
import {
  PluginError,
  RPC_PROTOCOL_MAJOR,
  assertInlinePayloadSize,
  assertRpcProtocolMajor,
  parseRpcMessage,
  pluginErrorBody,
  pluginErrorFromBody,
  type RpcEvent,
  type RpcMessage,
} from "@arkreverse/plugin-sdk";

export interface PluginRpcRequestOptions {
  readonly attachmentEpoch: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface PluginRpcPeerOptions {
  readonly pluginId: string;
  readonly send: (message: RpcMessage) => void;
  readonly maxInflight?: number;
  readonly defaultTimeoutMs?: number;
  readonly onEvent?: (event: RpcEvent) => void;
}

interface PendingRequest {
  readonly resolve: (payload: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_INFLIGHT = 32;

export class PluginRpcPeer {
  readonly #pluginId: string;
  readonly #send: (message: RpcMessage) => void;
  readonly #maxInflight: number;
  readonly #defaultTimeoutMs: number;
  readonly #onEvent: (event: RpcEvent) => void;
  readonly #pending = new Map<string, PendingRequest>();
  #disposed = false;

  constructor(options: PluginRpcPeerOptions) {
    this.#pluginId = options.pluginId;
    this.#send = options.send;
    this.#maxInflight = options.maxInflight ?? DEFAULT_MAX_INFLIGHT;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#onEvent = options.onEvent ?? (() => {});
  }

  get inflight(): number {
    return this.#pending.size;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  request(method: string, payload: unknown, options: PluginRpcRequestOptions): Promise<unknown> {
    if (this.#disposed) {
      return Promise.reject(new PluginError("PLUGIN_NOT_FOUND", `RPC peer for ${this.#pluginId} is disposed`));
    }
    if (this.#pending.size >= this.#maxInflight) {
      return Promise.reject(
        new PluginError("RPC_BACKPRESSURE", `RPC peer for ${this.#pluginId} has too many in-flight requests`, {
          details: { inflight: this.#pending.size, maxInflight: this.#maxInflight },
        }),
      );
    }
    try {
      assertInlinePayloadSize(payload);
    } catch (error) {
      return Promise.reject(error);
    }

    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutMs;
      const timer = setTimeout(() => {
        this.#settle(requestId);
        reject(
          new PluginError("TIMEOUT", `RPC request ${method} to ${this.#pluginId} timed out after ${timeoutMs}ms`, {
            requestId,
          }),
        );
        this.#sendCancel(requestId);
      }, timeoutMs);
      const signal = options.signal;
      const onAbort = (): void => {
        this.#settle(requestId);
        reject(new PluginError("CANCELLED", `RPC request ${method} was cancelled`, { requestId }));
        this.#sendCancel(requestId);
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new PluginError("CANCELLED", `RPC request ${method} was cancelled`, { requestId }));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const cleanup = (): void => {
        clearTimeout(timer);
        if (signal !== undefined) signal.removeEventListener("abort", onAbort);
        this.#pending.delete(requestId);
      };
      this.#pending.set(requestId, { resolve, reject, cleanup });
      try {
        this.#send({
          type: "request",
          protocolMajor: RPC_PROTOCOL_MAJOR,
          requestId,
          pluginId: this.#pluginId,
          method,
          attachmentEpoch: options.attachmentEpoch,
          payload,
        });
      } catch (error) {
        cleanup();
        reject(new PluginError("PROTOCOL_ERROR", `Failed to send RPC request ${method}`, { requestId, cause: error }));
      }
    });
  }

  handleMessage(input: unknown): boolean {
    const message = parseRpcMessage(input);
    assertRpcProtocolMajor(message.protocolMajor);
    if (message.type === "response") {
      const pending = this.#pending.get(message.requestId);
      if (pending === undefined) return true;
      pending.cleanup();
      if (message.ok) pending.resolve(message.payload);
      else pending.reject(pluginErrorFromBody(message.error));
      return true;
    }
    if (message.type === "cancel") {
      const pending = this.#pending.get(message.requestId);
      if (pending !== undefined) {
        pending.cleanup();
        pending.reject(new PluginError("CANCELLED", `RPC request ${message.requestId} was cancelled by the peer`, {
          requestId: message.requestId,
        }));
      }
      return true;
    }
    if (message.type === "event") {
      this.#onEvent(message);
      return true;
    }
    return false;
  }

  cancel(requestId: string): void {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    pending.cleanup();
    pending.reject(new PluginError("CANCELLED", `RPC request ${requestId} was cancelled`, { requestId }));
    this.#sendCancel(requestId);
  }

  rejectAll(error: unknown): void {
    for (const [requestId, pending] of this.#pending) {
      pending.cleanup();
      pending.reject(error instanceof PluginError ? error : pluginErrorFromBody(pluginErrorBody(error, requestId)));
    }
  }

  dispose(reason = "RPC peer disposed"): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.rejectAll(new PluginError("CANCELLED", reason));
  }

  #settle(requestId: string): void {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    pending.cleanup();
  }

  #sendCancel(requestId: string): void {
    if (this.#disposed) return;
    try {
      this.#send({ type: "cancel", protocolMajor: RPC_PROTOCOL_MAJOR, pluginId: this.#pluginId, requestId });
    } catch {
      this.#disposed = true;
    }
  }
}
