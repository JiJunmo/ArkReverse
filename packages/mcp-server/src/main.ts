#!/usr/bin/env node
import { delimiter, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import type { McpPermissionMode } from "./authorization.js";
import { createArkReverseMcpServer } from "./server.js";

interface MainOptions {
  readonly allowedProjectRoots: readonly string[];
  readonly permission: McpPermissionMode;
  readonly workerPath?: string;
}

export function parseMainOptions(args: readonly string[], environment: NodeJS.ProcessEnv = process.env): MainOptions {
  const allowedProjectRoots: string[] = [];
  let permission: McpPermissionMode = parsePermission(environment.ARKREVERSE_MCP_PERMISSION ?? "read-only");
  let workerPath = environment.ARKREVERSE_RAW_WORKER;
  const environmentRoots = environment.ARKREVERSE_MCP_PROJECT_ROOTS;
  if (environmentRoots !== undefined && environmentRoots.length > 0) {
    allowedProjectRoots.push(...environmentRoots.split(delimiter).filter(Boolean).map(root => resolve(root)));
  }
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--stdio") {
      continue;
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
  return { allowedProjectRoots, permission,
    ...(workerPath === undefined || workerPath.length === 0 ? {} : { workerPath: resolve(workerPath) }) };
}

export function runMain(args: readonly string[] = process.argv.slice(2)): StdioServerHandle {
  const options = parseMainOptions(args);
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
    runMain();
  } catch (error) {
    process.stderr.write(`arkreverse-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
