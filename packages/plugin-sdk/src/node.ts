export * from "./index.js";

import type { BlobRef, EvidenceRef, PhaseTask, ToolEnvelope } from "./tool-contracts.js";

export interface AnalysisToolScope {
  readonly projectHandle: string;
  readonly attachmentEpoch: string;
  readonly snapshotId: string;
  readonly requestId: string;
  readonly signal: AbortSignal;
}

export interface AnalysisToolPort {
  invoke(name: string, args: unknown, scope: AnalysisToolScope): Promise<ToolEnvelope<unknown>>;
}

export interface AgentExecutionOptions {
  readonly sessionId: string;
  readonly threadId: string;
  readonly signal: AbortSignal;
}

export interface AgentExecutionResult {
  readonly status: "complete" | "yield" | "interrupted";
  readonly outputRef?: string;
  readonly checkpointRef?: string;
  readonly startCheckpointRef?: string;
}

export interface AgentPort {
  execute(task: PhaseTask, options: AgentExecutionOptions): Promise<AgentExecutionResult>;
}

export interface EvidenceContent {
  readonly evidenceId: string;
  readonly blob: BlobRef;
  readonly offset: number;
  readonly bytes: number;
  readonly text: string;
  readonly truncated: boolean;
}

export interface EvidenceStore {
  read(evidenceId: string, range: { readonly offset: number; readonly limit: number }): Promise<EvidenceContent>;
  stat(evidenceId: string): Promise<{ readonly blob: BlobRef; readonly refs: readonly EvidenceRef[] }>;
}

export interface SecretPort {
  resolve(credentialRef: string): Promise<string | null>;
}

export interface VerificationRequest {
  readonly findingId: string;
  readonly claim: string;
  readonly evidence: readonly EvidenceRef[];
}

export interface VerificationResult {
  readonly findingId: string;
  readonly status: "supported" | "rejected" | "needs-evidence";
  readonly reason: string;
}

export interface VerificationPort {
  verify(request: VerificationRequest, options: { readonly signal: AbortSignal }): Promise<VerificationResult>;
}

export interface EventSink {
  publish(event: unknown): Promise<void>;
}
