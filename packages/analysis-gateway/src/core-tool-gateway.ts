import { createHash } from "node:crypto";
import {
  PluginError,
  SHA256_DIGEST_PATTERN,
  type AnalysisToolName,
  type EvidenceRef,
  type PluginCapability,
  type ToolCoverage,
  type ToolEnvelope,
} from "@arkreverse/plugin-sdk";
import type { QueryKind, QueryScheduler } from "./query-scheduler.js";
import type { AttachmentRegistry } from "./project-attachment.js";
import type { AttachmentIdentity, ToolPolicy } from "./tool-policy.js";

export interface CoreQueryOutput {
  readonly data: unknown;
  readonly evidence?: readonly EvidenceRef[];
  readonly coverage?: Partial<ToolCoverage>;
}

export interface CoreQueryContext {
  readonly signal: AbortSignal;
  readonly queryKey: string;
}

export type CoreToolHandler = (args: unknown, context: CoreQueryContext) => Promise<CoreQueryOutput>;

export interface CoreToolGatewayOptions {
  readonly policy: ToolPolicy;
  readonly scheduler: QueryScheduler;
  readonly attachments: AttachmentRegistry;
  readonly handlers: Partial<Record<AnalysisToolName, CoreToolHandler>>;
  readonly heavyTools?: readonly AnalysisToolName[];
}

export interface CoreToolInvocation {
  readonly tool: string;
  readonly args: unknown;
  readonly capabilities: readonly PluginCapability[];
  readonly identity: AttachmentIdentity;
  readonly requestId: string;
  readonly signal?: AbortSignal;
}

export const DEFAULT_HEAVY_TOOLS: readonly AnalysisToolName[] = [
  "arkreverse_list_source_files",
  "arkreverse_get_source_file",
  "arkreverse_get_function",
  "arkreverse_get_graph",
  "arkreverse_get_disassembly",
  "arkreverse_read_resource",
];

export class CoreToolGateway {
  readonly #options: CoreToolGatewayOptions;
  readonly #heavy: ReadonlySet<AnalysisToolName>;

  constructor(options: CoreToolGatewayOptions) {
    this.#options = options;
    this.#heavy = new Set(options.heavyTools ?? DEFAULT_HEAVY_TOOLS);
  }

  async invoke(invocation: CoreToolInvocation): Promise<ToolEnvelope<unknown>> {
    const active = this.#options.attachments.current();
    const tool = this.#options.policy.assertInvocation({
      tool: invocation.tool,
      args: invocation.args,
      capabilities: invocation.capabilities,
      identity: invocation.identity,
      active: active === undefined ? undefined : {
        attachmentEpoch: active.attachmentEpoch,
        snapshotId: active.snapshotId,
      },
    });
    const handler = this.#options.handlers[tool];
    if (handler === undefined) {
      throw new PluginError("INVALID_ARGUMENT", `Tool ${tool} is not implemented by this gateway`, {
        details: { tool },
      });
    }
    const queryKey = queryKeyFor(tool, invocation.args);
    const kind: QueryKind = this.#heavy.has(tool) ? "heavy" : "light";
    const output = await this.#options.scheduler.schedule(
      {
        projectHandle: active?.projectHandle ?? "",
        key: queryKey,
        kind,
        ...(invocation.signal === undefined ? {} : { signal: invocation.signal }),
      },
      signal => handler(invocation.args, { signal, queryKey }),
    );
    return {
      schemaVersion: 1,
      snapshotId: invocation.identity.snapshotId,
      queryKey,
      data: output.data,
      evidence: normalizeEvidence(output.evidence),
      coverage: normalizeCoverage(output.coverage),
    };
  }
}

function queryKeyFor(tool: string, args: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(args ?? null) ?? "null";
  } catch (error) {
    throw new PluginError("INVALID_ARGUMENT", "Tool arguments are not JSON-serializable", { cause: error });
  }
  return `${tool}:${createHash("sha256").update(serialized).digest("hex")}`;
}

function normalizeEvidence(evidence: readonly EvidenceRef[] | undefined): EvidenceRef[] {
  if (evidence === undefined) return [];
  return evidence.map(entry => {
    if (typeof entry.evidenceId !== "string" || entry.evidenceId.length === 0) {
      throw new PluginError("INVALID_ARGUMENT", "Evidence ref is missing an id");
    }
    if (!SHA256_DIGEST_PATTERN.test(entry.hash)) {
      throw new PluginError("INVALID_ARGUMENT", `Evidence ${entry.evidenceId} has an invalid hash`);
    }
    return { evidenceId: entry.evidenceId, hash: entry.hash };
  });
}

function normalizeCoverage(coverage: Partial<ToolCoverage> | undefined): ToolCoverage {
  const gaps = [...(coverage?.gaps ?? [])];
  if (coverage?.complete === undefined) gaps.push("coverage-unknown");
  return {
    complete: coverage?.complete === true && coverage.nextCursor == null && coverage.truncated !== true && gaps.length === 0,
    nextCursor: coverage?.nextCursor ?? null,
    truncated: coverage?.truncated ?? false,
    gaps,
  };
}
