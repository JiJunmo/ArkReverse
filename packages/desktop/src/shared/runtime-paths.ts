import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AnalysisRuntimeOptions } from "./protocol.js";

function exe(name: string): string {
  return process.platform === "win32" && !name.toLowerCase().endsWith(".exe") ? `${name}.exe` : name;
}

/** Host-specific locations stay at the composition boundary, outside MCP/application logic. */
export function runtimePaths(rootPath: string): AnalysisRuntimeOptions {
  const root = resolve(rootPath);
  const bundled = existsSync(join(root, "native", "bin", exe("arkr-raw-inspect"))) ||
    existsSync(join(root, "native", "bin", "arkr-raw-inspect"));
  const bin = bundled ? join(root, "native", "bin") : join(root, "build", "dev", "native");
  const sdkHost = `${process.platform}-${process.arch}`;
  return {
    rootPath: root,
    stageWorkerPath: join(root, "scripts", "workers", "project-analysis-stage-worker.mjs"),
    rawInspectorPath: join(bin, exe("arkr-raw-inspect")),
    graphInspectorPath: join(bin, exe("arkr-abckit-inspect")),
    disassemblerPath: bundled
      ? join(bin, exe("ark_disasm"))
      : join(root, "artifacts", "sdk", "openharmony-7.0-release-p0", sdkHost, "bin", exe("ark_disasm")),
  };
}
export function configureAnalysisRuntime(value: AnalysisRuntimeOptions | undefined): void {
  if (value === undefined) return;
  process.env.ARKREVERSE_RUNTIME_ROOT = value.rootPath;
  process.env.ARKREVERSE_ANALYSIS_STAGE_WORKER = value.stageWorkerPath;
  process.env.ARKREVERSE_RAW_INSPECTOR = value.rawInspectorPath;
  process.env.ARKREVERSE_RAW_WORKER = value.rawInspectorPath;
  process.env.ARKREVERSE_ABCKIT_INSPECTOR = value.graphInspectorPath;
  process.env.ARKREVERSE_ARK_DISASSEMBLER = value.disassemblerPath;
}
