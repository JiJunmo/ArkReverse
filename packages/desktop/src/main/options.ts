import { posix, resolve } from "node:path";

export interface DesktopCliOptions {
  readonly projectRoot?: string;
  readonly analysesRoot?: string;
  readonly userDataRoot?: string;
  readonly remoteDebuggingPort?: number;
}

export function parseDesktopArgs(args: readonly string[], cwd = process.cwd()): DesktopCliOptions {
  const resolvePath = cwd.startsWith("/") ? posix.resolve : resolve;
  let projectRoot: string | undefined;
  let analysesRoot: string | undefined;
  let userDataRoot: string | undefined;
  let remoteDebuggingPort: number | undefined;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--project") projectRoot = resolvePath(cwd, requireValue(args, ++index, argument));
    else if (argument === "--analyses-root") analysesRoot = resolvePath(cwd, requireValue(args, ++index, argument));
    else if (argument === "--user-data-dir" || argument.startsWith("--user-data-dir=")) {
      const value = argument === "--user-data-dir" ? requireValue(args, ++index, argument) : argument.slice("--user-data-dir=".length);
      if (!value) throw new Error("--user-data-dir requires a value");
      userDataRoot = resolvePath(cwd, value);
    }
    else if (argument === "--remote-debugging-port" || argument.startsWith("--remote-debugging-port=")) {
      const value = argument === "--remote-debugging-port" ? requireValue(args, ++index, argument) : argument.slice("--remote-debugging-port=".length);
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("--remote-debugging-port must be 1–65535");
      remoteDebuggingPort = Number(value);
    }
    else if (!argument.startsWith("-") && argument.toLocaleLowerCase().endsWith(".arkr") && projectRoot === undefined)
      projectRoot = resolvePath(cwd, argument);
    else throw new Error(`Unknown desktop option: ${argument}`);
  }
  return {
    ...(projectRoot === undefined ? {} : { projectRoot }),
    ...(analysesRoot === undefined ? {} : { analysesRoot }),
    ...(userDataRoot === undefined ? {} : { userDataRoot }),
    ...(remoteDebuggingPort === undefined ? {} : { remoteDebuggingPort }),
  };
}

function requireValue(args: readonly string[], index: number, option: string): string {
  const value = args[index];
  if (value === undefined) throw new Error(`${option} requires a value`);
  return value;
}
