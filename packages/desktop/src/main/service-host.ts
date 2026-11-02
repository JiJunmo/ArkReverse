import { utilityProcess, type UtilityProcess } from "electron";
import type { UtilityCommand, WorkbenchServiceOptions } from "../shared/protocol.js";
import { isUtilityMessage } from "../shared/protocol.js";

export class WorkbenchServiceHost {
  #child: UtilityProcess | null = null;
  #url: string | null = null;

  constructor(private readonly entryPath: string,
    private readonly onUnexpectedExit?: (error: Error) => void) {}

  get url(): string | null { return this.#url; }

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
          child.once("exit", code => {
            if (this.#child !== child) return;
            this.#child = null; this.#url = null;
            const detail = recentStderr.trim();
            this.onUnexpectedExit?.(new Error(`分析进程异常退出（退出码 ${code}）。任务已经中断，请重新打开项目后重试。${
              detail.length === 0 ? "" : `\n\n${detail}`}`));
          });
          resolve(url!);
        }
      };
      const onMessage = (message: unknown) => {
        if (!isUtilityMessage(message)) return;
        if (message.type === "ready") finish(null, message.url);
        else if (message.type === "error") finish(new Error(message.message));
      };
      const onExitBeforeReady = (code: number) => {
        const detail = recentStderr.trim();
        finish(new Error(`本地分析服务启动失败（退出码 ${code}）${detail.length === 0 ? "" : `：\n${detail}`}`));
      };
      child.on("message", onMessage);
      child.once("exit", onExitBeforeReady);
    });
  }

  async stop(): Promise<void> {
    const child = this.#child;
    this.#child = null;
    this.#url = null;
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
}
