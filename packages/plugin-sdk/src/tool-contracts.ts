import { z } from "zod";
import { issueSummary } from "./manifest.js";
import { PluginError } from "./errors.js";

export const MAX_INLINE_PAYLOAD_BYTES = 256 * 1024;

export const SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

const DigestSchema = z.string().regex(SHA256_DIGEST_PATTERN);

export const BlobRefSchema = z.strictObject({
  hash: DigestSchema,
  bytes: z.number().int().nonnegative(),
  mime: z.string().min(1).max(256),
});

export const EvidenceRefSchema = z.strictObject({
  evidenceId: z.string().min(1),
  hash: DigestSchema,
});

export const ToolCoverageSchema = z.strictObject({
  complete: z.boolean(),
  nextCursor: z.string().min(1).nullable(),
  truncated: z.boolean(),
  gaps: z.array(z.string().min(1)).default([]),
});

export const ANALYSIS_TOOL_NAMES = [
  "arkreverse_artifact_import",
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
] as const;

export type AnalysisToolName = (typeof ANALYSIS_TOOL_NAMES)[number];

export function isAnalysisToolName(value: unknown): value is AnalysisToolName {
  return typeof value === "string" && (ANALYSIS_TOOL_NAMES as readonly string[]).includes(value);
}

export function toolEnvelopeSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.strictObject({
    schemaVersion: z.literal(1),
    snapshotId: z.string().min(1),
    queryKey: z.string().min(1),
    data: dataSchema,
    evidence: z.array(EvidenceRefSchema).default([]),
    coverage: ToolCoverageSchema,
  });
}

export interface ToolEnvelope<T> {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly queryKey: string;
  readonly data: T;
  readonly evidence: readonly EvidenceRef[];
  readonly coverage: ToolCoverage;
}

export type BlobRef = z.infer<typeof BlobRefSchema>;
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;
export type ToolCoverage = z.infer<typeof ToolCoverageSchema>;

export const AgentActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("query"),
    tool: z.enum(ANALYSIS_TOOL_NAMES),
    args: z.unknown(),
  }),
  z.strictObject({
    kind: z.literal("read-evidence"),
    evidenceId: z.string().min(1),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal("propose-risk"),
    locationEvidence: EvidenceRefSchema,
    proposal: z.unknown(),
  }),
  z.strictObject({
    kind: z.literal("propose-trace"),
    riskId: z.string().min(1),
    proposal: z.unknown(),
  }),
  z.strictObject({
    kind: z.literal("propose-finding"),
    traceIds: z.array(z.string().min(1)).min(1),
    proposal: z.unknown(),
  }),
  z.strictObject({
    kind: z.literal("emit-lead"),
    targetComponentId: z.string().min(1),
    evidence: z.array(EvidenceRefSchema).min(1),
    body: z.unknown(),
  }),
  z.strictObject({
    kind: z.literal("finish-step"),
    coverageClaims: z.unknown(),
    unresolved: z.array(z.string().min(1)).default([]),
  }),
]);

export type AgentAction = z.infer<typeof AgentActionSchema>;

export const PHASE_ROLES = ["component", "verifier", "correlator", "reporter"] as const;
export type PhaseRole = (typeof PHASE_ROLES)[number];

export const PHASE_KINDS = ["discover", "trace", "verify", "correlate", "report"] as const;
export type PhaseKind = (typeof PHASE_KINDS)[number];

export interface PhaseTask {
  readonly stepKey: string;
  readonly componentTaskId: string;
  readonly snapshotId: string;
  readonly role: PhaseRole;
  readonly phase: PhaseKind;
  readonly payloadRef: string;
}

export const ContextManifestSchema = z.strictObject({
  contextId: z.string().min(1),
  sessionId: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  snapshotId: z.string().min(1),
  modelProfileRevision: z.string().min(1),
  promptVersion: z.string().min(1),
  anchors: z.array(z.strictObject({ ref: z.string().min(1), hash: DigestSchema })).default([]),
  items: z
    .array(
      z.strictObject({
        kind: z.enum(["summary", "evidence", "message", "task"]),
        ref: z.string().min(1),
        hash: DigestSchema,
        estimatedTokens: z.number().int().nonnegative(),
        sourceRange: z
          .strictObject({
            start: z.number().int().nonnegative(),
            end: z.number().int().nonnegative(),
          })
          .optional(),
      }),
    )
    .default([]),
  estimatedInputTokens: z.number().int().nonnegative(),
  outputReserve: z.number().int().nonnegative(),
  contextWindow: z.number().int().positive(),
  estimateMethod: z.string().min(1),
});

export type ContextManifest = z.infer<typeof ContextManifestSchema>;

export const DomainEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  seq: z.number().int().nonnegative(),
  eventId: z.string().min(1),
  runId: z.string().min(1),
  aggregateId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  occurredAt: z.string().min(1),
  type: z.string().min(1),
  payload: z.unknown(),
});

export type DomainEvent = z.infer<typeof DomainEventSchema>;

export function parseAgentAction(input: unknown): AgentAction {
  const result = AgentActionSchema.safeParse(input);
  if (!result.success) {
    throw new PluginError("INVALID_ARGUMENT", "Agent action is invalid", {
      details: { issues: issueSummary(result.error) },
      cause: result.error,
    });
  }
  return result.data;
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

export function assertInlinePayloadSize(payload: unknown, limit = MAX_INLINE_PAYLOAD_BYTES): number {
  let serialized: string;
  try {
    serialized = JSON.stringify(payload) ?? "null";
  } catch (error) {
    throw new PluginError("PROTOCOL_ERROR", "Payload is not JSON-serializable", { cause: error });
  }
  const bytes = utf8ByteLength(serialized);
  if (bytes > limit) {
    throw new PluginError("PAYLOAD_TOO_LARGE", `Payload is ${bytes} bytes, limit is ${limit}`, {
      details: { bytes, limit },
    });
  }
  return bytes;
}
