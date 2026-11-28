import {
  PluginError,
  RPC_PROTOCOL_MAJOR,
  assertRpcProtocolMajor,
  parseRpcMessage,
  pluginErrorBody,
  type RpcEvent,
  type RpcMessage,
  type RpcRequest,
} from "@arkreverse/plugin-sdk";
import type { PluginExitInfo, PluginProcessHandle, ProcessFactory } from "./process-port.js";
import type { PluginRegistration } from "./registry.js";
import { PluginRpcPeer } from "./rpc-peer.js";

export type PluginRuntimeState = "stopped" | "starting" | "ready" | "stopping" | "crashed" | "failed";

export interface PluginRuntimeStatus {
  readonly pluginId: string;
  readonly state: PluginRuntimeState;
  readonly restarts: number;
  readonly lastError: string | undefined;
}

export type PluginRequestHandler = (pluginId: string, request: RpcRequest) => Promise<unknown> | unknown;

export interface PluginSupervisorOptions {
  readonly processFactory: ProcessFactory;
  readonly onPluginRequest?: PluginRequestHandler;
  readonly env?: Readonly<Record<string, string>>;
  readonly handshakeTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly killTimeoutMs?: number;
  readonly maxRestarts?: number;
  readonly autoRestart?: boolean;
  readonly onEvent?: (pluginId: string, event: RpcEvent) => void;
  readonly onStatusChange?: (status: PluginRuntimeStatus) => void;
}

interface PluginRuntime {
  readonly pluginId: string;
  registration: PluginRegistration;
  state: PluginRuntimeState;
  restarts: number;
  lastError: string | undefined;
  handle: PluginProcessHandle | undefined;
  peer: PluginRpcPeer | undefined;
  detach: (() => void) | undefined;
  exited: boolean;
  handshakeReject: ((error: unknown) => void) | undefined;
  restartTimer: NodeJS.Timeout | undefined;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 2_000;
const DEFAULT_KILL_TIMEOUT_MS = 1_000;
const DEFAULT_MAX_RESTARTS = 3;

export class PluginSupervisor {
  readonly #options: PluginSupervisorOptions;
  readonly #runtimes = new Map<string, PluginRuntime>();

  constructor(options: PluginSupervisorOptions) {
    this.#options = options;
  }

  status(pluginId: string): PluginRuntimeStatus {
    const runtime = this.#runtimes.get(pluginId);
    if (runtime === undefined)
      return { pluginId, state: "stopped", restarts: 0, lastError: undefined };
    return {
      pluginId,
      state: runtime.state,
      restarts: runtime.restarts,
      lastError: runtime.lastError,
    };
  }

  peer(pluginId: string): PluginRpcPeer | undefined {
    return this.#runtimes.get(pluginId)?.peer;
  }

  async start(registration: PluginRegistration): Promise<PluginRpcPeer> {
    const pluginId = registration.manifest.id;
    if (!registration.enabled) {
      throw new PluginError("NOT_READY", `Plugin ${pluginId} is disabled`, { details: { pluginId } });
    }
    const existing = this.#runtimes.get(pluginId);
    if (existing?.state === "ready" && existing.peer !== undefined) return existing.peer;
    if (existing?.state === "starting") {
      throw new PluginError("NOT_READY", `Plugin ${pluginId} is already starting`, { details: { pluginId } });
    }

    const runtime = existing ?? this.#createRuntime(pluginId, registration);
    runtime.registration = registration;
    runtime.lastError = undefined;
    runtime.exited = false;
    this.#setState(runtime, "starting");

    const env: Record<string, string> = {
      ...(this.#options.env ?? {}),
      ARKREVERSE_PLUGIN_ID: pluginId,
    };

    let handle: PluginProcessHandle;
    try {
      handle = await this.#options.processFactory.spawn({
        pluginId,
        backendPath: registration.backendPath,
        env,
      });
    } catch (error) {
      this.#fail(runtime, error);
      throw new PluginError("PLUGIN_CRASHED", `Plugin ${pluginId} failed to start`, {
        details: { pluginId },
        cause: error,
      });
    }

    runtime.handle = handle;
    runtime.exited = false;
    const peer = new PluginRpcPeer({
      pluginId,
      send: (message: RpcMessage) => handle.postMessage(message),
      ...(this.#options.onEvent === undefined
        ? {}
        : { onEvent: (event: RpcEvent) => this.#options.onEvent?.(pluginId, event) }),
    });
    runtime.peer = peer;

    let handshakeSettled = false;
    const handshake = new Promise<void>((resolve, reject) => {
      const settle = (): void => {
        if (handshakeSettled) return;
        handshakeSettled = true;
        resolve();
      };
      const fail = (error: unknown): void => {
        if (handshakeSettled) return;
        handshakeSettled = true;
        reject(error);
      };
      runtime.handshakeReject = fail;
      const unsubscribe = handle.onMessage(message => {
        try {
          const parsed = parseRpcMessage(message);
          assertRpcProtocolMajor(parsed.protocolMajor);
          if (parsed.type === "ready") {
            if (parsed.pluginId !== pluginId) {
              throw new PluginError("PROTOCOL_ERROR", "Plugin sent ready for a different plugin id", {
                details: { expected: pluginId, actual: parsed.pluginId },
              });
            }
            settle();
            return;
          }
          if (parsed.type === "hello") {
            settle();
            return;
          }
          if (parsed.type === "request") {
            this.#handlePluginRequest(runtime, handle, parsed);
            return;
          }
          if (peer.handleMessage(parsed)) return;
          throw new PluginError("PROTOCOL_ERROR", `Unexpected RPC message type ${parsed.type}`, {
            details: { type: parsed.type },
          });
        } catch (error) {
          if (runtime.state === "starting") fail(error);
          else this.#fail(runtime, error);
        }
      });
      const unsubscribeExit = handle.onExit(info => {
        runtime.exited = true;
        this.#handleExit(runtime, info);
        const stderr = (info.stderr ?? handle.getRecentStderr?.() ?? "").trim();
        const suffix = stderr.length > 0 ? `: ${stderr}` : "";
        fail(new PluginError("PLUGIN_CRASHED", `Plugin ${pluginId} exited before ready (code ${info.code ?? "null"})${suffix}`, {
          details: { pluginId, code: info.code, signal: info.signal, ...(stderr ? { stderr } : {}) },
        }));
      });
      runtime.detach = () => {
        unsubscribe();
        unsubscribeExit();
      };
    });

    try {
      handle.postMessage({
        type: "hello",
        protocolMajor: RPC_PROTOCOL_MAJOR,
        pluginId,
        protocolMinor: 0,
      });
      await this.#withTimeout(
        handshake,
        this.#options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
        `Plugin ${pluginId} handshake timed out`,
      );
    } catch (error) {
      const stderr = (handle.getRecentStderr?.() ?? "").trim();
      runtime.detach?.();
      runtime.detach = undefined;
      peer.dispose("Plugin handshake failed");
      handle.kill("SIGTERM");
      const enriched = error instanceof PluginError && stderr.length > 0 && !error.message.includes(stderr)
        ? new PluginError(error.code, `${error.message}: ${stderr}`, {
            details: { ...(error.details ?? {}), stderr },
            cause: error,
          })
        : error;
      this.#fail(runtime, enriched);
      throw enriched instanceof PluginError
        ? enriched
        : new PluginError("PLUGIN_CRASHED", `Plugin ${pluginId} handshake failed${stderr ? `: ${stderr}` : ""}`, {
            details: { pluginId, ...(stderr ? { stderr } : {}) },
            cause: error,
          });
    }

    runtime.handshakeReject = undefined;
    this.#setState(runtime, "ready");
    return peer;
  }

  async stop(pluginId: string): Promise<void> {
    const runtime = this.#runtimes.get(pluginId);
    if (runtime === undefined || runtime.state === "stopped") return;
    this.#clearRestartTimer(runtime);
    this.#setState(runtime, "stopping");
    const handle = runtime.handle;
    if (handle !== undefined) {
      const exited = this.#waitForExit(runtime, this.#options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
      try {
        handle.postMessage({
          type: "shutdown",
          protocolMajor: RPC_PROTOCOL_MAJOR,
          pluginId,
          reason: "host shutdown",
        });
      } catch {
        handle.kill("SIGTERM");
      }
      if (!(await exited)) {
        handle.kill("SIGTERM");
        const killed = this.#waitForExit(runtime, this.#options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS);
        if (!(await killed)) handle.kill("SIGKILL");
      }
    }
    runtime.detach?.();
    runtime.detach = undefined;
    runtime.peer?.dispose("Plugin stopped");
    runtime.peer = undefined;
    runtime.handle = undefined;
    runtime.exited = true;
    this.#setState(runtime, "stopped");
  }

  async restart(registration: PluginRegistration): Promise<PluginRpcPeer> {
    const pluginId = registration.manifest.id;
    await this.stop(pluginId);
    const runtime = this.#runtimes.get(pluginId);
    if (runtime !== undefined) runtime.restarts += 1;
    return this.start(registration);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#runtimes.keys()].map(async pluginId => this.stop(pluginId)));
  }

  #createRuntime(pluginId: string, registration: PluginRegistration): PluginRuntime {
    const runtime: PluginRuntime = {
      pluginId,
      registration,
      state: "stopped",
      restarts: 0,
      lastError: undefined,
      handle: undefined,
      peer: undefined,
      detach: undefined,
      exited: false,
      handshakeReject: undefined,
      restartTimer: undefined,
    };
    this.#runtimes.set(pluginId, runtime);
    return runtime;
  }

  #handleExit(runtime: PluginRuntime, info: PluginExitInfo): void {
    runtime.detach?.();
    runtime.detach = undefined;
    runtime.peer?.rejectAll(
      new PluginError("PLUGIN_CRASHED", `Plugin ${runtime.pluginId} exited`, {
        details: { pluginId: runtime.pluginId, code: info.code, signal: info.signal },
      }),
    );
    runtime.handshakeReject?.(
      new PluginError("PLUGIN_CRASHED", `Plugin ${runtime.pluginId} exited during handshake`, {
        details: { pluginId: runtime.pluginId, code: info.code, signal: info.signal },
      }),
    );
    runtime.handshakeReject = undefined;

    if (runtime.state === "stopping") {
      runtime.peer?.dispose("Plugin stopped");
      runtime.peer = undefined;
      runtime.handle = undefined;
      this.#setState(runtime, "stopped");
      return;
    }
    if (runtime.state === "stopped") return;

    this.#fail(runtime, new PluginError("PLUGIN_CRASHED", `Plugin ${runtime.pluginId} crashed`, {
      details: { pluginId: runtime.pluginId, code: info.code, signal: info.signal },
    }));
    const maxRestarts = this.#options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    if (this.#options.autoRestart === true && runtime.restarts < maxRestarts) {
      runtime.restarts += 1;
      runtime.restartTimer = setTimeout(() => {
        runtime.restartTimer = undefined;
        void this.start(runtime.registration).catch(() => {});
      }, 100);
    }
  }

  #handlePluginRequest(runtime: PluginRuntime, handle: PluginProcessHandle, request: RpcRequest): void {
    const handler = this.#options.onPluginRequest;
    const respond = (payload: unknown): void => {
      if (runtime.state !== "ready") return;
      try {
        handle.postMessage({
          type: "response",
          protocolMajor: RPC_PROTOCOL_MAJOR,
          requestId: request.requestId,
          ok: true,
          payload,
        });
      } catch (error) {
        this.#fail(runtime, error);
      }
    };
    const respondError = (error: unknown): void => {
      if (runtime.state !== "ready") return;
      try {
        handle.postMessage({
          type: "response",
          protocolMajor: RPC_PROTOCOL_MAJOR,
          requestId: request.requestId,
          ok: false,
          error: pluginErrorBody(error, request.requestId),
        });
      } catch (cause) {
        this.#fail(runtime, cause);
      }
    };
    if (handler === undefined) {
      respondError(
        new PluginError("CAPABILITY_DENIED", "Plugin-initiated requests are disabled", {
          details: { method: request.method },
        }),
      );
      return;
    }
    void (async () => {
      try {
        respond(await handler(runtime.pluginId, request));
      } catch (error) {
        respondError(error);
      }
    })();
  }

  #fail(runtime: PluginRuntime, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    runtime.lastError = message;
    runtime.peer?.rejectAll(error);
    this.#setState(runtime, "failed");
  }

  #setState(runtime: PluginRuntime, state: PluginRuntimeState): void {
    if (runtime.state === state) return;
    runtime.state = state;
    this.#options.onStatusChange?.({
      pluginId: runtime.pluginId,
      state: runtime.state,
      restarts: runtime.restarts,
      lastError: runtime.lastError,
    });
  }

  #clearRestartTimer(runtime: PluginRuntime): void {
    if (runtime.restartTimer === undefined) return;
    clearTimeout(runtime.restartTimer);
    runtime.restartTimer = undefined;
  }

  async #waitForExit(runtime: PluginRuntime, timeoutMs: number): Promise<boolean> {
    if (runtime.exited) return true;
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(runtime.exited), timeoutMs);
      const handle = runtime.handle;
      if (handle === undefined) {
        clearTimeout(timer);
        resolve(true);
        return;
      }
      const unsubscribe = handle.onExit(() => {
        clearTimeout(timer);
        unsubscribe();
        resolve(true);
      });
    });
  }

  async #withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PluginError("TIMEOUT", message)), timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
