#!/usr/bin/env node
import { delimiter, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import type { McpPermissionMode } from "./authorization.js";
import { createArkReverseMcpServer } from "./server.js";
import { serveHttp, type HttpServerHandle } from "./http-server.js";

interface MainOptions {
  readonly allowedProjectRoots: readonly string[];
  readonly permission: McpPermissionMode;
  readonly workerPath?: string;
  readonly transport: "stdio" | "streamable-http";
  readonly dataDirectory?: string;
  readonly host: string;
  readonly port: number;
  readonly concurrency: number;
  readonly maximumQueued: number;
  readonly maximumUploadBytes: number;
}

export function parseMainOptions(args: readonly string[], environment: NodeJS.ProcessEnv = process.env): MainOptions {
  const allowedProjectRoots: string[] = [];
  let permission: McpPermissionMode = parsePermission(environment.ARKREVERSE_MCP_PERMISSION ?? "read-only");
  let workerPath = environment.ARKREVERSE_RAW_WORKER ?? environment.ARKREVERSE_RAW_INSPECTOR;
  let transport: MainOptions["transport"] = "stdio";
  let dataDirectory = environment.ARKREVERSE_MCP_DATA_DIR;
  let host = "127.0.0.1", port = 7789, concurrency = 2, maximumQueued = 64, maximumUploadBytes = 2 * 1024 ** 3;
  const environmentRoots = environment.ARKREVERSE_MCP_PROJECT_ROOTS;
  if (environmentRoots !== undefined && environmentRoots.length > 0) {
    allowedProjectRoots.push(...environmentRoots.split(delimiter).filter(Boolean).map(root => resolve(root)));
  }
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--stdio") {
      transport = "stdio";
    } else if (argument === "--http") {
      transport = "streamable-http";
    } else if (argument === "--data-dir") {
      const value = args[++index]; if (!value || value.startsWith("--")) throw new Error("--data-dir requires a path");
      dataDirectory = resolve(value);
    } else if (argument === "--listen") {
      const value = args[++index]; if (value === undefined) throw new Error("--listen requires host:port");
      const parsed = new URL(`http://${value}`);
      host = parsed.hostname.replace(/^\[|\]$/g, ""); port = Number(parsed.port || "80"); transport = "streamable-http";
      if (parsed.pathname !== "/" || parsed.username || parsed.password || parsed.search || parsed.hash ||
        !Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("Invalid --listen address");
    } else if (["--concurrency", "--max-queued", "--max-upload-bytes"].includes(argument ?? "")) {
      const value = Number(args[++index]); const maximum = argument === "--concurrency" ? 16 :
        argument === "--max-queued" ? 4096 : 16 * 1024 ** 3;
      if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`Invalid ${argument}`);
      if (argument === "--concurrency") concurrency = value;
      else if (argument === "--max-queued") maximumQueued = value; else maximumUploadBytes = value;
    } else if (argument === "--project-root" || argument === "--allow-project-root") {
      const root = args[index + 1];
      if (root === undefined) throw new Error(`${argument} requires a project root path`);
      allowedProjectRoots.push(resolve(root));
      index += 1;
    } else if (argument === "--access" || argument === "--permission") {
      const value = args[index + 1];
      if (value === undefined) throw new Error(`${argument} requires read-only, analysis-write, or manage`);
      permission = parsePermission(value);
      index += 1;
    } else if (argument === "--worker") {
      const value = args[index + 1];
      if (value === undefined) throw new Error("--worker requires a native worker path");
      workerPath = resolve(value);
      index += 1;
    } else {
      throw new Error(`Unknown ArkReverse MCP option: ${argument ?? ""}`);
    }
  }
  if (args.includes("--stdio") && (args.includes("--http") || args.includes("--listen")))
    throw new Error("Choose either --stdio or --http");
  return { allowedProjectRoots, permission, transport, host, port, concurrency, maximumQueued, maximumUploadBytes,
    ...(dataDirectory === undefined ? {} : { dataDirectory: resolve(dataDirectory) }),
    ...(workerPath === undefined || workerPath.length === 0 ? {} : { workerPath: resolve(workerPath) }) };
}

export async function runMain(args: readonly string[] = process.argv.slice(2)): Promise<StdioServerHandle | HttpServerHandle> {
  const options = parseMainOptions(args);
  if (options.transport === "streamable-http") {
    const handle = await serveHttp(options);
    process.stderr.write(`ArkReverse MCP listening at ${handle.url}\n`);
    const close = () => { void handle.close().catch(error => { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }); };
    process.once("SIGINT", close); process.once("SIGTERM", close); return handle;
  }
  const handle = serveStdio(async () => (await createArkReverseMcpServer(options)).server, {
    onerror: error => process.stderr.write(`arkreverse-mcp: ${error.message}\n`),
  });
  const close = () => { void handle.close(); };
  process.once("SIGINT", close); process.once("SIGTERM", close);
  return handle;
}

function parsePermission(value: string): McpPermissionMode {
  if (value === "read-only" || value === "analysis-write" || value === "manage") return value;
  throw new Error(`Invalid ArkReverse MCP permission: ${value}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    void runMain().catch(error => { process.stderr.write(`arkreverse-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2; });
  } catch (error) {
    process.stderr.write(`arkreverse-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
