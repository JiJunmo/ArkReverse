import {
  ANALYSIS_TOOL_NAMES,
  PluginError,
  assertInlinePayloadSize,
  missingCapabilities,
  type AnalysisToolName,
  type PluginCapability,
} from "@arkreverse/plugin-sdk";

export const TOOL_CAPABILITIES: Readonly<Record<AnalysisToolName, readonly PluginCapability[]>> = {
  arkreverse_artifact_import: ["project.read"],
  arkreverse_get_app_info: ["project.read"],
  arkreverse_list_source_files: ["project.read", "source.generate"],
  arkreverse_get_source_file: ["project.read", "source.generate"],
  arkreverse_get_function: ["project.read", "source.generate"],
  arkreverse_search: ["project.read"],
  arkreverse_find_references: ["project.read"],
  arkreverse_get_graph: ["project.read"],
  arkreverse_get_disassembly: ["project.read"],
  arkreverse_list_resources: ["project.read"],
  arkreverse_read_resource: ["project.read"],
};

export const HOST_ONLY_TOOLS: readonly AnalysisToolName[] = ["arkreverse_artifact_import"];

export interface AttachmentIdentity {
  readonly attachmentEpoch: string;
  readonly snapshotId: string;
}

export interface ToolInvocationContext {
  readonly tool: string;
  readonly args: unknown;
  readonly capabilities: readonly PluginCapability[];
  readonly identity: AttachmentIdentity;
  readonly active: AttachmentIdentity | undefined;
}

export interface ToolPolicyOptions {
  readonly allowedTools?: readonly AnalysisToolName[];
  readonly maxPayloadBytes?: number;
}

export class ToolPolicy {
  readonly #allowed: ReadonlySet<AnalysisToolName>;
  readonly #maxPayloadBytes: number | undefined;

  constructor(options: ToolPolicyOptions = {}) {
    this.#allowed = new Set(options.allowedTools ?? ANALYSIS_TOOL_NAMES);
    this.#maxPayloadBytes = options.maxPayloadBytes;
  }

  assertInvocation(context: ToolInvocationContext): AnalysisToolName {
    if (context.active === undefined) {
      throw new PluginError("PROJECT_DETACHED", "No active project attachment", {
        details: { attachmentEpoch: context.identity.attachmentEpoch },
      });
    }
    if (context.active.attachmentEpoch !== context.identity.attachmentEpoch) {
      throw new PluginError("PROJECT_DETACHED", "Attachment epoch is stale", {
        details: {
          expected: context.active.attachmentEpoch,
          actual: context.identity.attachmentEpoch,
        },
      });
    }
    if (context.active.snapshotId !== context.identity.snapshotId) {
      throw new PluginError("SNAPSHOT_CHANGED", "Snapshot identity changed", {
        details: { expected: context.active.snapshotId, actual: context.identity.snapshotId },
      });
    }
    if (!isAnalysisTool(context.tool)) {
      throw new PluginError("INVALID_ARGUMENT", `Unknown analysis tool ${context.tool}`, {
        details: { tool: context.tool },
      });
    }
    const tool = context.tool;
    if (!this.#allowed.has(tool)) {
      throw new PluginError("CAPABILITY_DENIED", `Tool ${tool} is not enabled for this run`, {
        details: { tool },
      });
    }
    if (HOST_ONLY_TOOLS.includes(tool)) {
      throw new PluginError("CAPABILITY_DENIED", `Tool ${tool} is host-only and not available to plugins`, {
        details: { tool },
      });
    }
    const required = TOOL_CAPABILITIES[tool];
    const missing = missingCapabilities(context.capabilities, required);
    if (missing.length > 0) {
      throw new PluginError("CAPABILITY_DENIED", `Tool ${tool} requires ${missing.join(", ")}`, {
        details: { tool, missing },
      });
    }
    assertInlinePayloadSize(context.args, this.#maxPayloadBytes);
    return tool;
  }
}

function isAnalysisTool(value: string): value is AnalysisToolName {
  return (ANALYSIS_TOOL_NAMES as readonly string[]).includes(value);
}
