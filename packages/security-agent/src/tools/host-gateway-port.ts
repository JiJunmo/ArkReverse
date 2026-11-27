import {
  PluginError,
  SHA256_DIGEST_PATTERN,
  type EvidenceRef,
  type PluginCapability,
  type ToolCoverage,
  type ToolEnvelope,
} from "@arkreverse/plugin-sdk";
import type { AnalysisToolPort, AnalysisToolScope } from "@arkreverse/plugin-sdk/node";

export interface HostToolRequestOptions {
  readonly attachmentEpoch: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface HostToolCaller {
  requestHost(method: string, payload: unknown, options: HostToolRequestOptions): Promise<unknown>;
}

export interface HostGatewayPortOptions {
  readonly capabilities: readonly PluginCapability[];
  readonly timeoutMs?: number;
}

export class HostGatewayPort implements AnalysisToolPort {
  readonly #caller: HostToolCaller;
  readonly #options: HostGatewayPortOptions;

  constructor(caller: HostToolCaller, options: HostGatewayPortOptions) {
    this.#caller = caller;
    this.#options = options;
  }

  async invoke(name: string, args: unknown, scope: AnalysisToolScope): Promise<ToolEnvelope<unknown>> {
    const result = await this.#caller.requestHost(
      "tools.invoke",
      {
        tool: name,
        args,
        identity: { attachmentEpoch: scope.attachmentEpoch, snapshotId: scope.snapshotId },
        capabilities: this.#options.capabilities,
      },
      {
        attachmentEpoch: scope.attachmentEpoch,
        signal: scope.signal,
        ...(this.#options.timeoutMs === undefined ? {} : { timeoutMs: this.#options.timeoutMs }),
      },
    );
    return validateEnvelope(result, scope.snapshotId, name);
  }
}

export function validateEnvelope(value: unknown, snapshotId: string, tool: string): ToolEnvelope<unknown> {
  if (typeof value !== "object" || value === null) {
    throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned a non-object envelope`);
  }
  const envelope = value as Record<string, unknown>;
  if (envelope.schemaVersion !== 1) {
    throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned an unsupported envelope version`);
  }
  if (envelope.snapshotId !== snapshotId) {
    throw new PluginError("SNAPSHOT_CHANGED", `Tool ${tool} answered for a different snapshot`, {
      details: { expected: snapshotId, actual: envelope.snapshotId },
    });
  }
  if (typeof envelope.queryKey !== "string" || envelope.queryKey.length === 0) {
    throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned no query key`);
  }
  const coverage = normalizeCoverage(envelope.coverage, tool);
  return {
    schemaVersion: 1,
    snapshotId,
    queryKey: envelope.queryKey,
    data: envelope.data,
    evidence: normalizeEvidence(envelope.evidence, tool),
    coverage,
  };
}

function normalizeEvidence(value: unknown, tool: string): EvidenceRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned invalid evidence`);
  return value.map(entry => {
    if (typeof entry !== "object" || entry === null) {
      throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned an invalid evidence ref`);
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.evidenceId !== "string" || record.evidenceId.length === 0) {
      throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned evidence without an id`);
    }
    if (typeof record.hash !== "string" || !SHA256_DIGEST_PATTERN.test(record.hash)) {
      throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned evidence with an invalid hash`);
    }
    return { evidenceId: record.evidenceId, hash: record.hash };
  });
}

function normalizeCoverage(value: unknown, tool: string): ToolCoverage {
  if (typeof value !== "object" || value === null) {
    throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned no coverage`);
  }
  const record = value as Record<string, unknown>;
  if (typeof record.complete !== "boolean" || typeof record.truncated !== "boolean") {
    throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned invalid coverage flags`);
  }
  if (record.nextCursor !== null && typeof record.nextCursor !== "string") {
    throw new PluginError("PROTOCOL_ERROR", `Tool ${tool} returned an invalid coverage cursor`);
  }
  const gaps = Array.isArray(record.gaps)
    ? record.gaps.filter((gap): gap is string => typeof gap === "string")
    : [];
  return {
    complete: record.complete,
    nextCursor: record.nextCursor,
    truncated: record.truncated,
    gaps,
  };
}
