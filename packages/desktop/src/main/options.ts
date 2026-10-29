import { resolve } from "node:path";

export interface DesktopCliOptions {
  readonly projectRoot?: string;
  readonly analysesRoot?: string;
}

export function parseDesktopArgs(args: readonly string[], cwd = process.cwd()): DesktopCliOptions {
  let projectRoot: string | undefined;
  let analysesRoot: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--project") projectRoot = resolve(cwd, requireValue(args, ++index, argument));
    else if (argument === "--analyses-root") analysesRoot = resolve(cwd, requireValue(args, ++index, argument));
    else if (!argument.startsWith("-") && argument.toLocaleLowerCase().endsWith(".arkr") && projectRoot === undefined)
      projectRoot = resolve(cwd, argument);
    else throw new Error(`Unknown desktop option: ${argument}`);
  }
  return {
    ...(projectRoot === undefined ? {} : { projectRoot }),
    ...(analysesRoot === undefined ? {} : { analysesRoot }),
  };
}

function requireValue(args: readonly string[], index: number, option: string): string {
  const value = args[index];
  if (value === undefined) throw new Error(`${option} requires a value`);
  return value;
}
