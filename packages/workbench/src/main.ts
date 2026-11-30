#!/usr/bin/env node
import { spawn } from "node:child_process";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startWorkbenchServer } from "./server.js";

export interface WorkbenchCliOptions {
  readonly analysesRoot: string;
  readonly projectRoot?: string;
  readonly host: string;
  readonly port: number;
  readonly open: boolean;
}

export function parseWorkbenchArgs(args: readonly string[], cwd = process.cwd()): WorkbenchCliOptions {
  const pathOps = cwd.startsWith("/") ? posix : { join, resolve };
  let analysesRoot = pathOps.resolve(cwd, "artifacts/analyses");
  let projectRoot: string | undefined; let analysesRootExplicit = false;
  let host = "127.0.0.1";
  let port = 4310;
  let open = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--analyses-root") { analysesRoot = pathOps.resolve(cwd, requireValue(args, ++index, arg)); analysesRootExplicit = true; }
    else if (arg === "--project") projectRoot = pathOps.resolve(cwd, requireValue(args, ++index, arg));
    else if (arg === "--host") host = requireValue(args, ++index, arg);
    else if (arg === "--port") {
      const value = requireValue(args, ++index, arg);
      if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error(`Invalid port: ${value}`);
      port = Number(value);
    } else if (arg === "--no-open") open = false;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: pnpm ui [--project APP.arkr] [--analyses-root DIR] [--port PORT] [--no-open]\n");
      process.exit(0);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (projectRoot !== undefined && !analysesRootExplicit) analysesRoot = pathOps.join(projectRoot, "analyses");
  return { analysesRoot, host, port, open, ...(projectRoot === undefined ? {} : { projectRoot }) };
}

async function main(): Promise<void> {
  const options = parseWorkbenchArgs(process.argv.slice(2));
  const workbench = await startWorkbenchServer(options);
  process.stdout.write(`ArkReverse 工作台已启动：${workbench.url}\n分析目录：${options.analysesRoot}\n` +
    `${options.projectRoot === undefined ? "" : `项目：${options.projectRoot}\n`}`);
  if (options.open) {
    const child = process.platform === "win32"
      ? spawn("cmd.exe", ["/c", "start", "", workbench.url], { detached: true, stdio: "ignore", windowsHide: true })
      : spawn("open", [workbench.url], { detached: true, stdio: "ignore" });
    child.unref();
  }
  const close = async () => { await workbench.close(); process.exit(0); };
  process.once("SIGINT", () => { void close(); });
  process.once("SIGTERM", () => { void close(); });
}

function requireValue(args: readonly string[], index: number, option: string): string {
  const value = args[index];
  if (value === undefined) throw new Error(`${option} requires a value`);
  return value;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}

export { startWorkbenchServer } from "./server.js";
export type { RunningWorkbench, WorkbenchServerOptions } from "./server.js";
