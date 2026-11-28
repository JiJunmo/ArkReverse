import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  PluginRegistry,
  PluginSupervisor,
  type PluginRegistration,
  type PluginRequestHandler,
  type PluginRpcPeer,
  type PluginRuntimeStatus,
} from "@arkreverse/plugin-host";
import { UtilityProcessPluginFactory } from "./plugin-process.js";

export interface BuiltInSecurityPluginOptions {
  readonly registry: PluginRegistry;
  readonly supervisor: PluginSupervisor;
  readonly onPluginRequest: PluginRequestHandler;
  readonly storageRoot: string;
}

export class BuiltInSecurityPlugin {
  readonly #registry: PluginRegistry;
  readonly #supervisor: PluginSupervisor;
  #peer: PluginRpcPeer | undefined;
  #registration: PluginRegistration | undefined;
  #lastError: string | undefined;
  #starting: Promise<boolean> | undefined;

  constructor(options?: Partial<BuiltInSecurityPluginOptions>) {
    this.#registry = options?.registry ?? new PluginRegistry();
    this.#supervisor = options?.supervisor ?? new PluginSupervisor({
      processFactory: new UtilityProcessPluginFactory(),
      handshakeTimeoutMs: 30_000,
      shutdownGraceMs: 5_000,
      autoRestart: true,
      ...(options?.storageRoot === undefined ? {} : { env: { ARKREVERSE_PLUGIN_STORAGE: options.storageRoot } }),
      ...(options?.onPluginRequest === undefined ? {} : { onPluginRequest: options.onPluginRequest }),
    });
  }

  async start(rootDir: string): Promise<boolean> {
    if (this.status().state === "ready" && this.peer() !== undefined && !this.peer()!.disposed) return true;
    if (this.#starting !== undefined) return this.#starting;
    const run = (async () => {
      try {
        const manifestPath = join(rootDir, "plugin.json");
        if (!existsSync(manifestPath)) {
          this.#lastError = `插件清单缺失：${manifestPath}`;
          return false;
        }
        let registration = this.#registration;
        if (registration === undefined || registration.rootDir !== rootDir) {
          const raw: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
          if (registration !== undefined) this.#registry.unregister(registration.manifest.id);
          registration = this.#registry.register(raw, { rootDir });
          this.#registration = registration;
        }
        this.#peer = await this.#supervisor.start(registration);
        this.#lastError = undefined;
        return true;
      } catch (error) {
        this.#lastError = error instanceof Error ? error.message : String(error);
        return false;
      }
    })();
    this.#starting = run;
    void run.finally(() => {
      if (this.#starting === run) this.#starting = undefined;
    });
    return run;
  }

  async stop(): Promise<void> {
    await this.#supervisor.stopAll();
    this.#peer = undefined;
  }

  peer(): PluginRpcPeer | undefined {
    return this.#supervisor.peer("arkreverse.security-agent") ?? this.#peer;
  }

  status(): PluginRuntimeStatus {
    if (this.#registration === undefined) {
      return { pluginId: "arkreverse.security-agent", state: "stopped", restarts: 0, lastError: this.#lastError };
    }
    return this.#supervisor.status(this.#registration.manifest.id);
  }
}
