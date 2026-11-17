import { PluginError, type AnalysisToolName } from "@arkreverse/plugin-sdk";

export const ANALYSIS_PHASES = ["discover", "trace", "verify", "correlate", "report"] as const;
export type AnalysisPhase = (typeof ANALYSIS_PHASES)[number];

export type AgentFilesystemTool = "ls" | "read_file" | "write_file" | "edit_file" | "delete" | "glob" | "grep" | "execute";

const ALL_ANALYSIS_TOOLS: readonly AnalysisToolName[] = [
  "arkreverse_get_app_info",
  "arkreverse_list_source_files",
  "arkreverse_get_source_file",
  "arkreverse_get_function",
  "arkreverse_search",
  "arkreverse_find_references",
  "arkreverse_get_graph",
  "arkreverse_get_disassembly",
  "arkreverse_list_resources",
  "arkreverse_read_resource",
];

export const PHASE_ANALYSIS_TOOLS: Readonly<Record<AnalysisPhase, readonly AnalysisToolName[]>> = {
  discover: ALL_ANALYSIS_TOOLS,
  trace: ALL_ANALYSIS_TOOLS,
  verify: [
    "arkreverse_get_app_info",
    "arkreverse_get_source_file",
    "arkreverse_get_function",
    "arkreverse_search",
    "arkreverse_find_references",
    "arkreverse_get_graph",
    "arkreverse_get_disassembly",
    "arkreverse_read_resource",
  ],
  correlate: [
    "arkreverse_get_app_info",
    "arkreverse_find_references",
    "arkreverse_get_graph",
    "arkreverse_list_resources",
    "arkreverse_read_resource",
  ],
  report: [
    "arkreverse_get_app_info",
    "arkreverse_list_source_files",
    "arkreverse_get_source_file",
    "arkreverse_get_function",
  ],
};

export const PHASE_FILESYSTEM_TOOLS: Readonly<Record<AnalysisPhase, readonly AgentFilesystemTool[]>> = {
  discover: ["ls", "read_file", "write_file", "edit_file", "glob", "grep"],
  trace: ["ls", "read_file", "write_file", "edit_file", "glob", "grep"],
  verify: ["ls", "read_file", "glob", "grep"],
  correlate: ["ls", "read_file", "glob", "grep"],
  report: ["ls", "read_file", "glob", "grep"],
};

export function allowedAnalysisTools(phase: AnalysisPhase): readonly AnalysisToolName[] {
  return PHASE_ANALYSIS_TOOLS[phase];
}

export function assertAnalysisToolAllowed(phase: AnalysisPhase, tool: string): asserts tool is AnalysisToolName {
  if (!(PHASE_ANALYSIS_TOOLS[phase] as readonly string[]).includes(tool)) {
    throw new PluginError("CAPABILITY_DENIED", `Tool ${tool} is not available during ${phase}`, {
      details: { phase, tool },
    });
  }
}

export function assertFilesystemToolAllowed(phase: AnalysisPhase, tool: string): void {
  if (!(PHASE_FILESYSTEM_TOOLS[phase] as readonly string[]).includes(tool)) {
    throw new PluginError("CAPABILITY_DENIED", `Filesystem tool ${tool} is not available during ${phase}`, {
      details: { phase, tool },
    });
  }
}
