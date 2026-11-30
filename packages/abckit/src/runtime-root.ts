import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Resolves data and native tools from either the source workspace or a packaged desktop runtime. */
export function resolveRuntimeRoot(moduleUrl: string): string {
  const configured = process.env.ARKREVERSE_RUNTIME_ROOT;
  if (configured !== undefined) {
    if (configured.length === 0 || !isAbsolute(configured))
      throw new Error("ARKREVERSE_RUNTIME_ROOT must be an absolute path");
    return resolve(configured);
  }
  return resolve(fileURLToPath(new URL("../../../../", moduleUrl)));
}

/** Appends `.exe` on Windows when resolving native executable names. */
export function nativeExecutableName(name: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32" && !name.toLowerCase().endsWith(".exe")) {
    return `${name}.exe`;
  }
  return name;
}

/** Resolves an executable path on disk, preferring `.exe` on Windows when present. */
export function resolveNativeExecutablePath(executablePath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return executablePath;
  if (!executablePath.toLowerCase().endsWith(".exe")) {
    const withExe = `${executablePath}.exe`;
    if (existsSync(withExe)) return withExe;
  }
  return executablePath;
}

/**
 * Resolves a native binary or test shebang script into a `{ file, args }` pair suitable for `execFile` / `spawn`.
 * On macOS/POSIX, returns `{ file: executablePath, args: [...args] }` directly.
 */
export function resolveNativeInvocation(
  executablePath: string,
  args: readonly string[],
): { readonly file: string; readonly args: string[] } {
  const resolved = resolveNativeExecutablePath(executablePath);
  if (process.platform !== "win32" || resolved.toLowerCase().endsWith(".exe")) {
    return { file: resolved, args: [...args] };
  }
  try {
    const content = readFileSync(resolved);
    if (content.length >= 2 && content[0] === 0x23 && content[1] === 0x21) {
      const text = content.toString("utf8");
      const newlineIndex = text.indexOf("\n");
      const firstLine = (newlineIndex === -1 ? text : text.slice(0, newlineIndex)).trim();
      const interpreter = firstLine.slice(2).trim();
      if (interpreter.toLowerCase().includes("node")) {
        return { file: process.execPath, args: [resolved, ...args] };
      }
      const printfMatch = /^#!\/bin\/sh\r?\nprintf '%s' '([\s\S]*)'\r?\n?$/.exec(text);
      if (printfMatch !== null) {
        const unescaped = printfMatch[1]!.replaceAll("'\\''", "'");
        return { file: process.execPath, args: ["-e", `process.stdout.write(${JSON.stringify(unescaped)});`] };
      }
    }
  } catch {
    // Fall through to direct execution so standard ENOENT/EACCES diagnostics are preserved.
  }
  return { file: resolved, args: [...args] };
}

/** Builds a controlled subprocess environment that remains functional on both macOS/POSIX and Windows. */
export function nativeSubprocessEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  if (process.platform === "win32") {
    const env: NodeJS.ProcessEnv = { LANG: "C" };
    for (const key of ["SystemRoot", "windir", "ComSpec", "TEMP", "TMP"]) {
      const value = process.env[key];
      if (value !== undefined) {
        env[key] = value;
      }
    }
    const pathValue = process.env.PATH ?? process.env.Path;
    if (pathValue !== undefined) {
      env.PATH = pathValue;
    }
    return { ...env, ...extra };
  }
  return {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "C",
    ...extra,
  };
}
