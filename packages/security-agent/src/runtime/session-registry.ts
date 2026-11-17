import { PluginError } from "@arkreverse/plugin-sdk";

export type SessionRole = "component" | "verifier" | "correlator" | "reporter";

export interface SessionIdentity {
  readonly snapshotId: string;
  readonly modelProfileRevision: string;
  readonly promptVersion: string;
}

export interface SessionRecord extends SessionIdentity {
  readonly sessionId: string;
  readonly sessionKey: string;
  readonly taskId: string;
  readonly role: SessionRole;
  readonly threadId: string;
  readonly epoch: number;
  readonly parentSessionId: string | null;
  readonly branchReason: string | null;
  readonly createdAt: string;
  checkpointRef: string | null;
  activeSummaryId: string | null;
  lastCommittedMessageSeq: number;
}

export interface EnsureSessionInput extends SessionIdentity {
  readonly sessionKey: string;
  readonly taskId: string;
  readonly role: SessionRole;
  readonly branchReason?: string;
}

export class SessionRegistry {
  readonly #byId = new Map<string, SessionRecord>();
  readonly #byKey = new Map<string, string>();

  ensure(input: EnsureSessionInput): SessionRecord {
    const existingId = this.#byKey.get(input.sessionKey);
    if (existingId !== undefined) {
      const existing = this.#byId.get(existingId);
      if (existing === undefined) throw new PluginError("STORAGE_UNAVAILABLE", "Session index is inconsistent");
      if (
        existing.snapshotId !== input.snapshotId
        || existing.modelProfileRevision !== input.modelProfileRevision
        || existing.promptVersion !== input.promptVersion
      ) {
        return this.#bumpEpoch(existing, input);
      }
      return existing;
    }
    const session = this.#create(input, null, input.branchReason ?? null);
    this.#byKey.set(input.sessionKey, session.sessionId);
    return session;
  }

  fork(parentSessionId: string, input: EnsureSessionInput): SessionRecord {
    const parent = this.require(parentSessionId);
    const session = this.#create(input, parent.sessionId, input.branchReason ?? "fork");
    this.#byKey.set(input.sessionKey, session.sessionId);
    return session;
  }

  require(sessionId: string): SessionRecord {
    const session = this.#byId.get(sessionId);
    if (session === undefined) {
      throw new PluginError("INVALID_ARGUMENT", `Unknown session ${sessionId}`, { details: { sessionId } });
    }
    return session;
  }

  get(sessionKey: string): SessionRecord | undefined {
    const sessionId = this.#byKey.get(sessionKey);
    return sessionId === undefined ? undefined : this.#byId.get(sessionId);
  }

  setCheckpoint(sessionId: string, checkpointRef: string | null): void {
    this.require(sessionId).checkpointRef = checkpointRef;
  }

  setSummary(sessionId: string, summaryId: string | null): void {
    this.require(sessionId).activeSummaryId = summaryId;
  }

  markCommitted(sessionId: string, seq: number): void {
    const session = this.require(sessionId);
    session.lastCommittedMessageSeq = Math.max(session.lastCommittedMessageSeq, seq);
  }

  list(): SessionRecord[] {
    return [...this.#byId.values()];
  }

  #bumpEpoch(existing: SessionRecord, input: EnsureSessionInput): SessionRecord {
    const next = this.#create(
      {
        sessionKey: existing.sessionKey,
        taskId: existing.taskId,
        role: existing.role,
        snapshotId: input.snapshotId,
        modelProfileRevision: input.modelProfileRevision,
        promptVersion: input.promptVersion,
      },
      existing.parentSessionId,
      input.branchReason ?? "identity-changed",
      existing.epoch + 1,
    );
    this.#byKey.set(next.sessionKey, next.sessionId);
    return next;
  }

  #create(
    input: EnsureSessionInput,
    parentSessionId: string | null,
    branchReason: string | null,
    epoch = 0,
  ): SessionRecord {
    const sessionId = `session:${input.sessionKey}:${epoch}`;
    const session: SessionRecord = {
      sessionId,
      sessionKey: input.sessionKey,
      taskId: input.taskId,
      role: input.role,
      snapshotId: input.snapshotId,
      modelProfileRevision: input.modelProfileRevision,
      promptVersion: input.promptVersion,
      threadId: `thread:${input.sessionKey}:${epoch}`,
      epoch,
      parentSessionId,
      branchReason,
      createdAt: new Date().toISOString(),
      checkpointRef: null,
      activeSummaryId: null,
      lastCommittedMessageSeq: 0,
    };
    this.#byId.set(sessionId, session);
    return session;
  }
}
