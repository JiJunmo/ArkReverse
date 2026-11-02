export const PROJECT_SCHEMA_VERSION = 1 as const;

export type Sha256Hash = `sha256:${string}`;

export interface ArtifactRef {
  readonly artifactId: Sha256Hash;
  readonly objectHash: Sha256Hash;
  readonly byteSize: number;
}

export interface StoredArtifact extends ArtifactRef {
  readonly mediaKind: string;
  readonly createdAt: string;
}

export interface ArtifactOccurrence {
  readonly occurrenceId: string;
  readonly artifactId: Sha256Hash;
  readonly sourcePath: string;
  readonly importedAt: string;
  readonly parentOccurrenceId?: string;
  readonly entryOrdinal?: number;
}

export interface ProjectManifest {
  readonly schemaVersion: typeof PROJECT_SCHEMA_VERSION;
  readonly projectId: string;
  readonly name: string;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly settings: Readonly<Record<string, unknown>>;
}

export interface ProjectState {
  readonly schemaVersion: typeof PROJECT_SCHEMA_VERSION;
  readonly revision: number;
  readonly artifacts: Readonly<Record<string, StoredArtifact>>;
  readonly occurrences: readonly ArtifactOccurrence[];
}

export type RunStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface AnalysisRunRecord {
  readonly schemaVersion: typeof PROJECT_SCHEMA_VERSION;
  readonly runId: string;
  readonly kind: string;
  readonly status: RunStatus;
  readonly ownerSessionId: string;
  readonly artifactIds: readonly Sha256Hash[];
  readonly config: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
  readonly resultArtifactIds?: readonly Sha256Hash[];
  readonly failure?: {
    readonly code: string;
    readonly message: string;
  };
  readonly interruption?: {
    readonly reason: "stale-session" | "project-session-closed";
    readonly recoveredAt: string;
  };
}

export interface ProjectLockRecord {
  readonly schemaVersion: typeof PROJECT_SCHEMA_VERSION;
  readonly projectId: string;
  readonly hostname: string;
  readonly pid: number;
  readonly processStartId: string;
  readonly sessionId: string;
  readonly acquiredAt: string;
}

export interface ProjectLayout {
  readonly root: string;
  readonly manifest: string;
  readonly state: string;
  readonly lock: string;
  readonly objects: string;
  readonly runs: string;
  readonly overlays: string;
  readonly exports: string;
  readonly logs: string;
  readonly temporary: string;
  readonly migrationBackups: string;
  readonly codeCache: string;
}
