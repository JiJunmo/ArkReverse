import { basename } from "node:path";
import type { RunningWorkbench } from "@arkreverse/workbench";
import type { UtilityCommand, UtilityMessage, WorkbenchServiceOptions } from "../shared/protocol.js";

const parentPort = process.parentPort;
if (parentPort === null) throw new Error("ArkReverse utility service requires an Electron parent port");

let running: RunningWorkbench | null = null;
let closing: Promise<void> | null = null;

parentPort.on("message", (event) => {
  const command = event.data as Partial<UtilityCommand>;
  if (command.type === "shutdown") void closeService();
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
  const [{ ProjectService }, { startWorkbenchServer }, { loadBackendProfiles }] = await Promise.all([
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
        settings: { initialInputPath: options.createProjectInputPath },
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
  });
  post({ type: "ready", url: running.url });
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

function configureAnalysisRuntime(value: WorkbenchServiceOptions["analysisRuntime"]): void {
  if (value === undefined) return;
  process.env.ARKREVERSE_RUNTIME_ROOT = value.rootPath;
  process.env.ARKREVERSE_ANALYSIS_STAGE_WORKER = value.stageWorkerPath;
  process.env.ARKREVERSE_RAW_INSPECTOR = value.rawInspectorPath;
  process.env.ARKREVERSE_ABCKIT_INSPECTOR = value.graphInspectorPath;
  process.env.ARKREVERSE_ARK_DISASSEMBLER = value.disassemblerPath;
}

function post(message: UtilityMessage): void { parentPort.postMessage(message); }
