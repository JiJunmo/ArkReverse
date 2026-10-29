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
