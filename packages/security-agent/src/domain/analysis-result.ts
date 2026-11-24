import type { EvidenceRef } from "@arkreverse/plugin-sdk";

export interface TraceStep {
  readonly artifactId: string;
  readonly functionEntityKey: string;
  readonly pc: number;
  readonly description: string;
}

export interface AnalysisTrace {
  readonly traceId: string;
  readonly riskIds: readonly string[];
  readonly steps: readonly TraceStep[];
  readonly conclusion: string;
  readonly evidence: readonly EvidenceRef[];
  readonly counterEvidence: readonly string[];
}

/** Model conclusions remain candidates until the separate verifier accepts them. */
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
  readonly evidence: readonly EvidenceRef[];
  readonly counterEvidence: readonly string[];
}
