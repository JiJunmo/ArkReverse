import type { EvidenceRef } from "@arkreverse/plugin-sdk";

export const RISK_OPERATION_KINDS = [
  "ipc-send",
  "ipc-receive",
  "ability-start",
  "uri-dispatch",
  "file-read",
  "file-write",
  "database-read",
  "database-write",
  "preferences-read",
  "preferences-write",
  "network-send",
  "network-receive",
  "web-load",
  "web-bridge",
  "crypto",
  "permission-check",
  "dynamic-load",
  "native-call",
  "clipboard",
  "other",
] as const;
export type RiskOperationKind = (typeof RISK_OPERATION_KINDS)[number];

export const TRACE_VERDICTS = [
  "exploitable",
  "guarded",
  "expected-behavior",
  "external-gap",
] as const;
export type TraceVerdict = (typeof TRACE_VERDICTS)[number];

export const CONTRACT_KINDS = [
  "guard",
  "sink-hub",
  "sanitizer",
  "trust-boundary",
] as const;
export type ContractKind = (typeof CONTRACT_KINDS)[number];

export const CONTRACT_TRUST_VERDICTS = [
  "blocks-untrusted",
  "safe-normal-sink",
  "privileged-sink",
  "conditional",
] as const;
export type ContractTrustVerdict = (typeof CONTRACT_TRUST_VERDICTS)[number];

export interface FunctionContract {
  readonly contractId: string;
  readonly runId: string;
  readonly snapshotId: string;
  readonly functionEntityKey: string;
  readonly symbolName: string;
  readonly logicalPath: string;
  readonly contractKind: ContractKind;
  readonly taintSummary: string;
  readonly enforcedChecks: readonly string[];
  readonly trustVerdict: ContractTrustVerdict;
  readonly evidence: readonly EvidenceRef[];
  readonly createdByTaskId: string;
  readonly createdAt: string;
}

export interface TraceStep {
  readonly artifactId: string;
  readonly functionEntityKey: string;
  readonly pc: number | null;
  readonly description: string;
}

export interface AnalysisTrace {
  readonly traceId: string;
  readonly riskIds: readonly string[];
  readonly verdict?: TraceVerdict;
  readonly reusedContractIds?: readonly string[];
  readonly steps: readonly TraceStep[];
  readonly conclusion: string;
  readonly evidence: readonly EvidenceRef[];
  readonly counterEvidence: readonly string[];
}

export type FindingVerificationStatus =
  | "candidate"
  | "supported-static"
  | "confirmed-dynamic"
  | "rejected"
  | "needs-evidence";

export interface VerificationResult {
  readonly status: Exclude<FindingVerificationStatus, "candidate">;
  readonly reason: string;
  readonly evidence: readonly EvidenceRef[];
  readonly verifiedAt: string;
  readonly stage: "static" | "dynamic";
}

export interface AnalysisFinding {
  readonly findingId: string;
  readonly title: string;
  readonly status: "candidate";
  readonly attackerVector?: string;
  readonly taintedSource?: string;
  readonly sinkOperation?: string;
  readonly securityEffect?: string;
  readonly exploitScenario?: string;
  readonly rootCauseLocation: string;
  readonly missingControl: string;
  readonly impactBoundary: string;
  readonly rootCause: string;
  readonly impact: string;
  readonly preconditions: readonly string[];
  readonly traceIds: readonly string[];
  readonly steps?: readonly TraceStep[];
  readonly evidence: readonly EvidenceRef[];
  readonly counterEvidence: readonly string[];
}

export interface UsageTotals {
  readonly reservedTokens: number;
  readonly unknownTokens: number;
  readonly settledTokens: number;
  readonly usedTokens: number;
  readonly remainingTokens: number | null;
  readonly settledCost: number;
  readonly remainingCost: number | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly modelCalls: number;
}

export interface AgentUsageSummary {
  readonly agentId: string;
  readonly role: "component" | "verifier";
  readonly componentTaskId: string;
  readonly usage: UsageTotals;
}

export interface RunUsage {
  readonly total: UsageTotals;
  readonly agents: readonly AgentUsageSummary[];
}
