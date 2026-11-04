import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AnalysisRuntimeOptions } from "./protocol.js";

/** Host-specific locations stay at the composition boundary, outside MCP/application logic. */
export function runtimePaths(rootPath: string): AnalysisRuntimeOptions {
  const root = resolve(rootPath), bundled = existsSync(join(root, "native", "bin", "arkr-raw-inspect"));
  const bin = bundled ? join(root, "native", "bin") : join(root, "build", "dev", "native");
  return { rootPath: root, stageWorkerPath: join(root, "scripts", "workers", "project-analysis-stage-worker.mjs"),
    rawInspectorPath: join(bin, "arkr-raw-inspect"), graphInspectorPath: join(bin, "arkr-abckit-inspect"),
    disassemblerPath: bundled ? join(bin, "ark_disasm") : join(root, "artifacts", "sdk", "openharmony-7.0-release-p0", "darwin-arm64", "bin", "ark_disasm") };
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
