import { dirname } from "node:path";
import { utilityProcess } from "electron";
import type { PluginProcessHandle, PluginProcessSpawnContext, ProcessFactory } from "@arkreverse/plugin-host";

export class UtilityProcessPluginFactory implements ProcessFactory {
  async spawn(context: PluginProcessSpawnContext): Promise<PluginProcessHandle> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, context.env);
    const child = utilityProcess.fork(context.backendPath, [], {
      cwd: dirname(context.backendPath),
      stdio: "pipe",
      serviceName: `ArkReverse Plugin: ${context.pluginId}`,
      env,
    });
    let recentStderr = "";
    child.stderr?.on("data", (data: Uint8Array) => {
      const text = Buffer.from(data).toString("utf8");
      process.stderr.write(`[plugin:${context.pluginId}] ${text}`);
      recentStderr = `${recentStderr}${text}`.slice(-8_192);
    });
    return {
      postMessage: message => child.postMessage(message),
      onMessage: listener => {
        const handler = (message: unknown): void => listener(message);
        child.on("message", handler);
        return () => child.off("message", handler);
      },
      onExit: listener => {
        const handler = (code: number): void => {
          const stderr = recentStderr.trim();
          listener({ code, signal: null, ...(stderr.length === 0 ? {} : { stderr }) });
        };
        child.on("exit", handler);
        return () => child.off("exit", handler);
      },
      getRecentStderr: () => recentStderr.trim(),
      kill: () => {
        child.kill();
      },
    };
  }
}
