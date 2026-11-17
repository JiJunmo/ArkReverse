import { randomUUID } from "node:crypto";
import { utilityProcess, type UtilityProcess } from "electron";
import { PluginError, pluginErrorFromBody, type ToolEnvelope } from "@arkreverse/plugin-sdk";
import type {
  PluginAttachment,
  PluginToolIdentity,
  UtilityCommand,
  WorkbenchServiceOptions,
} from "../shared/protocol.js";
import { isUtilityMessage } from "../shared/protocol.js";

interface PendingPluginTool {
  readonly resolve: (value: ToolEnvelope<unknown>) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

export class WorkbenchServiceHost {
  #child: UtilityProcess | null = null;
  #url: string | null = null;
  #pluginAttachment: PluginAttachment | null = null;
  #pluginPending = new Map<string, PendingPluginTool>();
  #pluginMessageListener: ((message: unknown) => void) | null = null;

  constructor(private readonly entryPath: string,
    private readonly onUnexpectedExit?: (error: Error) => void) {}

  get url(): string | null { return this.#url; }

  get pluginAttachment(): PluginAttachment | null {
    return this.#pluginAttachment;
  }

  async refreshPluginAttachment(): Promise<PluginAttachment | null> {
    const previous = this.#pluginAttachment;
    if (previous === null) return null;
    const result = await this.invokePluginTool({ tool: "__host_attachment", args: {}, capabilities: [], identity: previous });
    const attachment = result.data as PluginAttachment;
    if (this.#pluginAttachment?.attachmentEpoch === previous.attachmentEpoch) this.#pluginAttachment = attachment;
    return this.#pluginAttachment;
  }

  async start(options: WorkbenchServiceOptions): Promise<string> {
    await this.stop();
    const child = utilityProcess.fork(this.entryPath, [JSON.stringify(options)], {
      stdio: "pipe",
      serviceName: "ArkReverse Analysis Service",
    });
    this.#child = child;
    child.stdout?.on("data", (data: Uint8Array) => process.stdout.write(data));
    let recentStderr = "";
    child.stderr?.on("data", (data: Uint8Array) => {
      const text = Buffer.from(data).toString("utf8");
      process.stderr.write(text);
      recentStderr = `${recentStderr}${text}`.slice(-8_192);
    });
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => finish(new Error("启动本地分析服务超时")), 30_000);
      const finish = (error: Error | null, url?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        child.off("message", onMessage);
        child.off("exit", onExitBeforeReady);
        if (error !== null) {
          if (this.#child === child) this.#child = null;
          child.kill();
          reject(error);
        } else {
          this.#url = url!;
          this.#pluginAttachment = pluginAttachment ?? null;
          const onPluginMessage = (message: unknown) => {
            if (!isUtilityMessage(message) || message.type !== "plugin-tool-response") return;
            const pending = this.#pluginPending.get(message.requestId);
            if (pending === undefined) return;
            pending.cleanup();
            if (message.ok) pending.resolve(message.envelope);
            else pending.reject(pluginErrorFromBody(message.error));
          };
          this.#pluginMessageListener = onPluginMessage;
          child.on("message", onPluginMessage);
          child.once("exit", code => {
            if (this.#child !== child) return;
            this.#child = null; this.#url = null; this.#pluginAttachment = null;
            this.#rejectPluginPending(new PluginError("PLUGIN_CRASHED", "Analysis service exited"));
            const detail = recentStderr.trim();
            this.onUnexpectedExit?.(new Error(`分析进程异常退出（退出码 ${code}）。任务已经中断，请重新打开项目后重试。${
              detail.length === 0 ? "" : `\n\n${detail}`}`));
          });
          resolve(url!);
        }
      };
      let pluginAttachment: PluginAttachment | undefined;
      const onMessage = (message: unknown) => {
        if (!isUtilityMessage(message)) return;
        if (message.type === "ready") {
          pluginAttachment = message.pluginAttachment;
          finish(null, message.url);
        } else if (message.type === "error") finish(new Error(message.message));
      };
      const onExitBeforeReady = (code: number) => {
        const detail = recentStderr.trim();
        finish(new Error(`本地分析服务启动失败（退出码 ${code}）${detail.length === 0 ? "" : `：\n${detail}`}`));
      };
      child.on("message", onMessage);
      child.once("exit", onExitBeforeReady);
    });
  }

  async invokePluginTool(input: {
    readonly tool: string;
    readonly args: unknown;
    readonly identity: PluginToolIdentity;
    readonly capabilities: readonly import("@arkreverse/plugin-sdk").PluginCapability[];
    readonly signal?: AbortSignal;
  }): Promise<ToolEnvelope<unknown>> {
    const child = this.#child;
    const attachment = this.#pluginAttachment;
    if (child === null || this.#url === null) {
      throw new PluginError("NOT_READY", "Analysis service is not running");
    }
    if (attachment === null) {
      throw new PluginError("PROJECT_DETACHED", "No project is attached to the analysis service");
    }
    if (attachment.attachmentEpoch !== input.identity.attachmentEpoch) {
      throw new PluginError("PROJECT_DETACHED", "Plugin attachment epoch is stale");
    }
    if (attachment.snapshotId !== input.identity.snapshotId) {
      throw new PluginError("SNAPSHOT_CHANGED", "Plugin snapshot no longer matches the open project");
    }
    const requestId = randomUUID();
    return new Promise<ToolEnvelope<unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pluginPending.delete(requestId);
        reject(new PluginError("TIMEOUT", `Plugin tool ${input.tool} timed out`));
      }, 60_000);
      const signal = input.signal;
      const onAbort = (): void => {
        this.#pluginPending.delete(requestId);
        clearTimeout(timer);
        reject(new PluginError("CANCELLED", `Plugin tool ${input.tool} was cancelled`));
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new PluginError("CANCELLED", `Plugin tool ${input.tool} was cancelled`));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.#pluginPending.set(requestId, {
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          if (signal !== undefined) signal.removeEventListener("abort", onAbort);
          this.#pluginPending.delete(requestId);
        },
      });
      try {
        child.postMessage({
          type: "plugin-tool-request",
          requestId,
          tool: input.tool,
          args: input.args,
          identity: input.identity,
          capabilities: input.capabilities,
        } satisfies UtilityCommand);
      } catch (error) {
        this.#pluginPending.get(requestId)?.cleanup();
        reject(new PluginError("PROTOCOL_ERROR", `Failed to send plugin tool ${input.tool}`, { cause: error }));
      }
    });
  }

  async stop(): Promise<void> {
    const child = this.#child;
    this.#child = null;
    this.#url = null;
    this.#pluginAttachment = null;
    this.#rejectPluginPending(new PluginError("CANCELLED", "Analysis service stopped"));
    if (this.#pluginMessageListener !== null && child !== null) {
      child.off("message", this.#pluginMessageListener);
    }
    this.#pluginMessageListener = null;
    if (child === null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        child.off("exit", done);
        child.off("message", onMessage);
        resolve();
      };
      const onMessage = (message: unknown) => {
        if (isUtilityMessage(message) && message.type === "stopped") done();
      };
      const timeout = setTimeout(() => { child.kill(); done(); }, 5_000);
      child.once("exit", done);
      child.on("message", onMessage);
      child.postMessage({ type: "shutdown" } satisfies UtilityCommand);
    });
  }

  #rejectPluginPending(error: unknown): void {
    for (const pending of this.#pluginPending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.#pluginPending.clear();
  }
}
