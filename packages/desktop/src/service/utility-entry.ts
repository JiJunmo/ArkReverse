import { basename, join } from "node:path";
import { PluginError, pluginErrorBody } from "@arkreverse/plugin-sdk";
import type { RunningWorkbench } from "@arkreverse/workbench";
import type {
  PluginToolRequestCommand,
  UtilityCommand,
  UtilityMessage,
  WorkbenchServiceOptions,
} from "../shared/protocol.js";
import { configureAnalysisRuntime } from "../shared/runtime-paths.js";

const parentPort = process.parentPort;
if (parentPort === null) throw new Error("ArkReverse utility service requires an Electron parent port");

let running: RunningWorkbench | null = null;
let closing: Promise<void> | null = null;

parentPort.on("message", (event) => {
  const command = event.data as Partial<UtilityCommand>;
  if (command.type === "shutdown") void closeService();
  else if (command.type === "plugin-tool-request") void handlePluginTool(command as PluginToolRequestCommand);
});

void start().catch((error: unknown) => {
  const detail = error instanceof Error ? error : new Error(String(error));
  post({ type: "error", message: detail.message, ...(detail.stack === undefined ? {} : { stack: detail.stack }) });
  setImmediate(() => { process.exitCode = 1; });
});

async function start(): Promise<void> {
  const options = parseOptions(process.argv[2]);
  configureAnalysisRuntime(options.analysisRuntime);
  // Runtime-backed modules resolve profiles and native tools while they are loaded. In a packaged app
  // the runtime root must therefore be configured before importing the application dependency graph.
  const [{ ProjectService, inputContentIdentity }, { startWorkbenchServer }, { loadBackendProfiles }] = await Promise.all([
    import("@arkreverse/application"),
    import("@arkreverse/workbench"),
    import("@arkreverse/abckit"),
  ]);
  if (options.analysisRuntime !== undefined) await loadBackendProfiles();
  if (options.createProjectName !== undefined) {
    if (options.projectRoot === undefined) throw new Error("创建项目时缺少项目目录");
    const project = await ProjectService.create(options.projectRoot, {
      name: options.createProjectName || basename(options.projectRoot, ".arkr"),
      createdBy: "arkreverse-desktop",
      ...(options.createProjectInputPath === undefined ? {} : {
        settings: { initialInputPath: options.createProjectInputPath,
          initialInputIdentity: await inputContentIdentity(options.createProjectInputPath) },
      }),
    });
    await project.close();
  }
  running = await startWorkbenchServer({
    analysesRoot: options.analysesRoot,
    ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
    host: "127.0.0.1",
    port: 0,
    webRoot: options.webRoot,
    ...(options.apiAssetsStateRoot === undefined ? {} : { apiAssetsStateRoot: options.apiAssetsStateRoot }),
    ...(options.analysisRuntime === undefined ? {} : {
      apiAssetsWebRoot: join(options.analysisRuntime.rootPath, "packages", "api-assets", "web"),
      apiAssetsWorker: join(options.analysisRuntime.rootPath, "node_modules", "@arkreverse", "api-assets", "dist", "src", "worker.js"),
    }),
    ...(options.analysisRuntime === undefined ? {} : { pluginWebRoot: join(options.analysisRuntime.rootPath, "packages", "security-agent", "web") }),
  });
  const pluginHost = running.pluginHost;
  post({
    type: "ready",
    url: running.url,
    ...(pluginHost === null ? {} : { pluginAttachment: pluginHost.attachment }),
  });
}

async function handlePluginTool(command: PluginToolRequestCommand): Promise<void> {
  const pluginHost = running?.pluginHost ?? null;
  if (pluginHost === null) {
    post({
      type: "plugin-tool-response",
      requestId: command.requestId,
      ok: false,
      error: pluginErrorBody(new PluginError("PROJECT_DETACHED", "No project is open for plugin tools")),
    });
    return;
  }
  try {
    if (command.tool === "__host_attachment") {
      const attachment = pluginHost.attachment;
      post({ type: "plugin-tool-response", requestId: command.requestId, ok: true,
        envelope: { schemaVersion: 1, snapshotId: attachment.snapshotId, queryKey: "host-attachment", data: attachment,
          evidence: [], coverage: { complete: true, nextCursor: null, truncated: false, gaps: [] } } });
      return;
    }
    const envelope = await pluginHost.invoke({
      tool: command.tool,
      args: command.args,
      capabilities: command.capabilities,
      requestId: command.requestId,
      identity: command.identity,
    });
    post({ type: "plugin-tool-response", requestId: command.requestId, ok: true, envelope });
  } catch (error) {
    post({
      type: "plugin-tool-response",
      requestId: command.requestId,
      ok: false,
      error: pluginErrorBody(error, command.requestId),
    });
  }
}

async function closeService(): Promise<void> {
  if (closing !== null) return closing;
  closing = (async () => {
    if (running !== null) {
      const current = running; running = null; await current.close();
    }
    post({ type: "stopped" });
    setImmediate(() => process.exit(0));
  })();
  return closing;
}

function parseOptions(raw: string | undefined): WorkbenchServiceOptions {
  if (raw === undefined) throw new Error("本地分析服务缺少启动参数");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) throw new Error("本地分析服务启动参数无效");
  const value = parsed as Partial<WorkbenchServiceOptions>;
  if (typeof value.analysesRoot !== "string" || typeof value.webRoot !== "string")
    throw new Error("本地分析服务目录参数无效");
  if (value.projectRoot !== undefined && typeof value.projectRoot !== "string") throw new Error("项目目录参数无效");
  if (value.createProjectName !== undefined && typeof value.createProjectName !== "string")
    throw new Error("项目名称参数无效");
  if (value.createProjectInputPath !== undefined && typeof value.createProjectInputPath !== "string")
    throw new Error("项目初始输入路径无效");
  const analysisRuntime = parseAnalysisRuntime(value.analysisRuntime);
  return {
    analysesRoot: value.analysesRoot,
    webRoot: value.webRoot,
    ...(value.projectRoot === undefined ? {} : { projectRoot: value.projectRoot }),
    ...(value.createProjectName === undefined ? {} : { createProjectName: value.createProjectName }),
    ...(value.createProjectInputPath === undefined ? {} : { createProjectInputPath: value.createProjectInputPath }),
    ...(analysisRuntime === undefined ? {} : { analysisRuntime }),
  };
}

function parseAnalysisRuntime(value: WorkbenchServiceOptions["analysisRuntime"]): WorkbenchServiceOptions["analysisRuntime"] {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) throw new Error("分析运行时参数无效");
  for (const key of ["rootPath", "stageWorkerPath", "rawInspectorPath", "graphInspectorPath", "disassemblerPath"] as const) {
    if (typeof value[key] !== "string" || value[key].length === 0) throw new Error(`分析运行时缺少 ${key}`);
  }
  return value;
}

function post(message: UtilityMessage): void { parentPort.postMessage(message); }
