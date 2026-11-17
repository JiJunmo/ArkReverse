export type DatabaseKind = "state";

export interface AgentExecutionRecord {
  readonly stepKey: string;
  readonly requestHash: string;
  readonly threadId: string;
  readonly resultJson: string | null;
  readonly startCheckpointRef: string | null;
  readonly checkpointRef: string | null;
}

export interface RunRecord {
  readonly runId: string;
  readonly projectId: string;
  readonly snapshotId: string;
  readonly runConfigHash: string;
  readonly state: string;
  readonly revision: number;
  readonly createdAt: string;
}

export interface ComponentRecord {
  readonly taskId: string;
  readonly runId: string;
  readonly componentId: string;
  readonly state: string;
  readonly roundsCompleted: number;
  readonly emptyStreak: number;
}

export interface RoundRecord {
  readonly taskId: string;
  readonly roundNo: number;
  readonly newRiskCount: number;
  readonly emptyStreak: number;
  readonly roundsCompleted: number;
  readonly validSearch: boolean;
  readonly stopReason: string;
  readonly committedAt: string;
}

export interface StageRiskInput {
  readonly runId: string;
  readonly taskId: string;
  readonly roundNo: number;
  readonly riskId: string;
  readonly fingerprint: string;
  readonly artifactId: string;
  readonly functionEntityKey: string;
  readonly pc: number;
  readonly operationKind: string;
  readonly dataRole: string;
}

export interface CommitRoundInput {
  readonly runId: string;
  readonly taskId: string;
  readonly roundNo: number;
  readonly validSearch: boolean;
  readonly hasPendingWork: boolean;
  readonly hasOutstandingWork: boolean;
  readonly maxRounds: number;
  readonly emptyRoundsToStop: number;
  readonly maxAttemptsPerRound: number;
}

export interface PhaseIntentInput {
  readonly stepKey: string;
  readonly runId: string;
  readonly taskId: string;
  readonly roundNo: number;
  readonly phase: string;
  readonly snapshotId: string;
  readonly runConfigHash: string;
  readonly startCheckpointRef: string | null;
}

export interface PhaseIntentRecord extends PhaseIntentInput {
  readonly createdAt: string;
}

export interface PhaseReceiptInput {
  readonly stepKey: string;
  readonly outcome: string;
  readonly outputRef: string | null;
  readonly endCheckpointRef: string | null;
  readonly coverage: unknown;
  readonly revision: number;
  readonly acceptedActionRefs: readonly string[];
}

export interface PhaseReceiptRecord extends PhaseReceiptInput {
  readonly createdAt: string;
}

export interface DomainActionInput {
  readonly actionId: string;
  readonly stepKey: string;
  readonly commandFingerprint: string;
  readonly payloadHash: string;
  readonly result: unknown;
}

export interface DomainActionRecord extends DomainActionInput {
  readonly createdAt: string;
}

export interface CommitRoundResult {
  readonly taskId: string;
  readonly roundNo: number;
  readonly newRiskCount: number;
  readonly emptyStreak: number;
  readonly roundsCompleted: number;
  readonly stopReason: string;
  readonly componentState: string;
  readonly replayed: boolean;
}

export interface DomainEventRecord {
  readonly seq: number;
  readonly eventId: string;
  readonly runId: string;
  readonly aggregateId: string;
  readonly revision: number;
  readonly type: string;
  readonly payload: unknown;
  readonly occurredAt: string;
}
