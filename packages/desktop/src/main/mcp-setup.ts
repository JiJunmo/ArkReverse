import { execFile } from "node:child_process";
import { dirname, join, posix, resolve } from "node:path";
import { promisify } from "node:util";

export function buildMcpSetup(input: { packaged: boolean; executable: string; resourcesPath: string;
  desktopRoot: string; defaultRoot: string; root?: string; permission?: string }) {
  const permission = input.permission ?? "read-only";
  if (!["read-only", "analysis-write", "manage"].includes(permission)) throw new Error("MCP 访问级别无效");
  const isPosixLayout = input.resourcesPath.startsWith("/") || input.executable.startsWith("/");
  const pathOps = isPosixLayout ? posix : { dirname, join, resolve };
  const root = input.root?.trim() ? pathOps.resolve(input.root) : "";
  if (root.length > 4096 || root.includes("\0")) throw new Error("MCP 项目根目录无效");
  const command = input.packaged
    ? (isPosixLayout
      ? pathOps.join(pathOps.dirname(input.resourcesPath), "MacOS", "arkreverse-mcp")
      : pathOps.join(pathOps.dirname(input.resourcesPath), process.platform === "win32" ? "arkreverse-mcp.cmd" : "arkreverse-mcp"))
    : input.executable;
  const prefix = input.packaged ? [] : [pathOps.join(input.desktopRoot, "dist", "src", "headless", "main.js")];
  const env = input.packaged ? {} : { ELECTRON_RUN_AS_NODE: "1" };
  const args = [...prefix, "--stdio", ...(root ? ["--project-root", root] : []),
    ...(permission === "read-only" ? [] : ["--access", permission])];
  const sharedRoot = root || pathOps.resolve(input.defaultRoot);
  const dataDirectory = pathOps.join(sharedRoot, "ArkReverse MCP");
  return { root, permission, command, prefix, env,
    config: { mcpServers: { arkreverse: { command, args, ...(input.packaged ? {} : { env }) } } },
    sharedCommand: [command, ...prefix, "--http", "--listen", "127.0.0.1:7789", "--project-root", sharedRoot,
      "--data-dir", dataDirectory, "--access", permission],
    selfCheckArgs: [...prefix, "--self-check"], sharedScope: "共用项目与后台任务，不区分用户归属",
    note: "本地可按项目绝对路径打开。管理级访问需要填写目录限制。桌面持有项目写锁时，独立 MCP 可只读浏览。共享服务由用户手动启动。" };
}
export async function checkMcpSetup(setup: ReturnType<typeof buildMcpSetup>) {
  const useCmdShell = process.platform === "win32" && setup.command.toLowerCase().endsWith(".cmd");
  const { stdout, stderr } = await promisify(execFile)(setup.command, setup.selfCheckArgs,
    { env: { ...process.env, ...setup.env }, timeout: 30000, maxBuffer: 1024 * 1024, shell: useCmdShell });
  return { result: JSON.parse(stdout.trim()), stderr: stderr.trim() };
}
