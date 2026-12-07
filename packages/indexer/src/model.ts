/** Per-ABC baseline schema version; preserved at 9 so SCHEMA_V10 workspace_links does not invalidate existing ABC baselines. */
export const BASELINE_INDEX_SCHEMA_VERSION = 9 as const;
export const INDEX_SCHEMA_VERSION = 10 as const;

export type EntityKind = "module" | "module-record" | "class" | "function" | "field" | "string" | "literal-array";
export type ReferenceCertainty = "exact" | "candidate" | "unresolved";
export type ReferenceRelation =
  | "call"
  | "construct"
  | "function"
  | "read"
  | "write"
  | "string"
  | "class"
  | "extends"
  | "field"
  | "literal-array"
  | "module"
  | "import"
  | "export"
  | "system-api"
  | "unknown";

export interface ArtifactIndexRecord {
  readonly artifactId: string;
  readonly byteSize: number;
  readonly objectHash: string;
  readonly mediaKind: string;
}

export interface RawSnapshotIndexRecord {
  readonly snapshotId: string;
  readonly artifactId: string;
  readonly parserBuildId: string;
  readonly profileId: string;
  readonly schemaVersion: number;
  readonly manifestObject: string;
  readonly status: "indexing" | "complete" | "failed";
}

export interface EntityIndexRecord {
  readonly snapshotId: string;
  readonly entityKey: string;
  readonly artifactId: string;
  readonly kind: EntityKind;
  readonly originalEntityId: string;
  readonly parentKey: string | null;
  readonly displayName: string | null;
  readonly sourcePath: string | null;
  readonly codeSize: number | null;
  readonly hasBody: boolean;
  readonly status: "decoded" | "partial" | "opaque";
}

export interface EntityIdentityRecord {
  readonly entityKey: string;
  readonly artifactId: string;
  readonly kind: EntityKind;
  readonly originalEntityId: string;
}

export interface StringIndexRecord {
  readonly snapshotId: string;
  readonly stringKey: string;
  readonly artifactId: string;
  readonly originalEntityId: string;
  readonly displayText: string;
  readonly decodeStatus: "exact" | "lossy" | "failed";
}

export interface ReferenceIndexRecord {
  readonly referenceId: string;
  readonly revisionKey: string;
  readonly sourceKey: string;
  readonly siteId: string;
  readonly targetKey: string | null;
  readonly targetText: string | null;
  readonly relation: ReferenceRelation;
  readonly certainty: ReferenceCertainty;
  readonly pc: string | null;
  readonly evidence: Readonly<Record<string, unknown>>;
}

export interface SearchResult {
  readonly documentKey: string;
  readonly kind: string;
  readonly entityKey: string | null;
  readonly text: string;
  readonly sourcePath: string | null;
  readonly artifactId: string;
  readonly snapshotId: string;
}

export interface EntityQueryResult {
  readonly snapshotId: string;
  readonly artifactId: string;
  readonly entityKey: string;
  readonly kind: EntityKind;
  readonly originalEntityId: string;
  readonly parentKey: string | null;
  readonly parentName: string | null;
  /** Name from the immutable analysis facts, before a user overlay is applied. */
  readonly originalDisplayName: string | null;
  /** User-supplied semantic name. Null means the original analysis name is displayed. */
  readonly overlayName: string | null;
  readonly displayName: string | null;
  readonly sourcePath: string | null;
  readonly codeSize: number | null;
  readonly hasBody: boolean;
  readonly status: "decoded" | "partial" | "opaque";
  readonly indexedAt: string;
}

export type AnnotationKind = "rename" | "comment";
export type AnnotationOperation = "set" | "clear" | "undo";

export interface AnnotationIdentity {
  readonly entityKey: string;
  readonly artifactId: string;
  readonly entityKind: EntityKind;
  readonly originalEntityId: string;
}

export interface AnnotationRecord extends AnnotationIdentity {
  readonly annotationId: string;
  readonly kind: AnnotationKind;
  readonly operation: AnnotationOperation;
  readonly value: string | null;
  readonly previousValue: string | null;
  readonly revision: number;
  readonly undoOfRevision: number | null;
  readonly undoOfAnnotationId: string | null;
  readonly updatedAt: string;
}

export interface AnnotationState extends AnnotationIdentity {
  readonly kind: AnnotationKind;
  readonly value: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface AnnotationSnapshot {
  readonly revision: number;
  readonly annotations: readonly AnnotationState[];
}

export interface ReferenceQueryResult {
  readonly referenceId: string;
  readonly revisionKey: string;
  readonly sourceKey: string;
  readonly siteId: string;
  readonly targetKey: string | null;
  readonly targetText: string | null;
  readonly relation: ReferenceRelation;
  readonly certainty: ReferenceCertainty;
  readonly pc: string | null;
  readonly sourceName: string | null;
  readonly targetName: string | null;
  readonly artifactId: string;
  readonly evidence: Readonly<Record<string, unknown>>;
}

export interface FunctionAnalysisQueryResult extends FunctionResultIndexRecord {
  readonly artifactId: string;
  readonly backendBuildId: string;
  readonly completedAt: string;
}

export interface FunctionSourceQueryResult {
  readonly runKey: string;
  readonly functionKey: string;
  readonly printedKey: string;
  readonly sourcePath: string;
  readonly byteSize: number;
  readonly sha256: string;
}

export interface IndexCounts {
  readonly artifacts: number;
  readonly snapshots: number;
  readonly entities: number;
  readonly strings: number;
  readonly references: number;
  readonly diagnostics: number;
}

export type BaselineState = "indexing" | "complete" | "failed";

export interface BaselineIndexRecord {
  readonly baselineKey: string;
  readonly artifactId: string;
  readonly catalogId: string;
  readonly state: BaselineState;
  readonly structureComplete: boolean;
  readonly enumerationComplete: boolean;
  readonly expectedFunctions: number;
  readonly indexedFunctions: number;
  readonly checkpointOrdinal: number;
}

export interface BaselineEntityIndexRecord {
  readonly baselineKey: string;
  readonly localId: number;
  readonly entityKey: string;
  readonly kind: "module" | "record" | "class" | "function" | "field" | "string" | "literal-array" | "binding" | "unknown";
  readonly rawEntityId: string | null;
  readonly parentId: number | null;
  readonly displayName: string | null;
  readonly sourcePath: string | null;
  readonly flags: number;
}

export interface BaselineIndexCounts {
  readonly entities: number;
  readonly strings: number;
  readonly usageEdges: number;
  readonly usageSites: number;
}

export interface BaselineStringIndexRecord {
  readonly baselineKey: string;
  readonly entityId: number;
  readonly displayText: string;
  readonly decodeStatus: "exact" | "lossy" | "failed";
}

export interface BaselineUsageSite {
  readonly pc: number;
  /** -1 for a structural site with no operand slot. */
  readonly operandIndex: number;
}

export interface BaselineUsageIndexRecord {
  readonly baselineKey: string;
  readonly sourceId: number;
  /** 0 denotes an unresolved/text-only target. */
  readonly targetId: number;
  readonly targetText: string;
  readonly relation: ReferenceRelation;
  readonly certainty: ReferenceCertainty;
  readonly sites: readonly BaselineUsageSite[];
}

export interface BaselineSearchResult {
  readonly localId: number;
  readonly entityKey: string;
  readonly kind: BaselineEntityIndexRecord["kind"];
  readonly displayName: string | null;
  readonly parentName?: string | null;
  readonly sourcePath: string | null;
  readonly stringValue: string | null;
}

export interface BaselineReferenceResult {
  readonly sourceId: number;
  readonly sourceKey: string;
  readonly sourceName: string | null;
  readonly targetId: number;
  readonly targetKey: string | null;
  readonly targetName: string | null;
  readonly targetText: string;
  readonly relation: ReferenceRelation;
  readonly certainty: ReferenceCertainty;
  readonly sites: readonly BaselineUsageSite[];
}

export interface DiagnosticQueryResult {
  readonly diagnosticId: string;
  readonly revisionKey: string | null;
  readonly runKey: string | null;
  readonly artifactId: string | null;
  readonly functionKey: string | null;
  readonly functionName: string | null;
  readonly sourcePath: string | null;
  readonly stage: string;
  readonly severity: string;
  readonly code: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface AnalysisRunQueryResult {
  readonly runKey: string;
  readonly artifactId: string;
  readonly backendBuildId: string;
  readonly configObject: string;
  readonly status: "indexing" | "complete" | "failed";
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly functions: number;
  readonly sources: number;
  readonly diagnostics: number;
}

export interface AnalysisRunIndexRecord {
  readonly runKey: string;
  readonly artifactId: string;
  readonly backendBuildId: string;
  readonly configObject: string;
  readonly status: "indexing" | "complete" | "failed";
}

export interface FunctionResultIndexRecord {
  readonly runKey: string;
  readonly functionKey: string;
  readonly resultObject: string;
  readonly execution: string;
  readonly decode: string;
  readonly semantics: string;
  readonly structure: string;
  readonly sourceKind: string;
}

export interface OriginSetIndexRecord {
  readonly runKey: string;
  readonly originSetId: string;
  readonly functionKey: string | null;
  readonly precision: "instruction_exact" | "region" | "function" | "unknown";
  readonly instructionEntityKeys: readonly string[];
  readonly pcRanges: readonly { readonly startPc: string; readonly endPcExclusive: string }[];
}

export interface PrintedSourceIndexRecord {
  readonly printedKey: string;
  readonly runKey: string;
  readonly sourcePath: string;
  readonly byteSize: number;
  readonly sha256: string;
}

export interface GeneratedRangeIndexRecord {
  readonly printedKey: string;
  readonly runKey: string;
  readonly generatedStart: number;
  readonly generatedEnd: number;
  readonly functionKey: string;
  readonly astNodeId: string | null;
  readonly originSetId: string;
  readonly view: "javascript" | "arkir";
}

export interface SourceOriginQueryResult extends GeneratedRangeIndexRecord {
  readonly sourcePath: string;
  readonly precision: OriginSetIndexRecord["precision"];
  readonly instructionEntityKeys: readonly string[];
  readonly pcRanges: readonly { readonly startPc: string; readonly endPcExclusive: string }[];
}

export interface AnalysisIndexCounts {
  readonly functions: number;
  readonly sources: number;
  readonly originSets: number;
  readonly generatedRanges: number;
  readonly compactRanges: number;
  readonly mappingPacks: number;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly mappingStorage: "none" | "expanded" | "packed";
}

export interface SourceMappingPackIndexRecord {
  readonly runKey: string;
  readonly printedKey: string;
  /** Path relative to the directory containing the SQLite database. */
  readonly packPath: string;
  readonly packSha256: string;
  readonly codec: "arkr-map-v1+br";
  readonly compressedByteSize: number;
  readonly uncompressedByteSize: number;
  readonly originSetCount: number;
  readonly generatedRangeCount: number;
  readonly rangeOriginRelationCount: number;
  readonly functionKeys: readonly string[];
}

export type JobState = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted";
export type JobItemState = "queued" | "running" | "completed" | "failed" | "cancelled" | "timed_out" | "interrupted";

export interface JobRecord {
  readonly jobId: string;
  readonly kind: string;
  readonly state: JobState;
  readonly progress: number;
  readonly request: Readonly<Record<string, unknown>>;
  readonly resultKey: string | null;
  readonly priority: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface JobItemRecord {
  readonly jobId: string;
  readonly itemKey: string;
  readonly attemptId: string | null;
  readonly attemptCount: number;
  readonly state: JobItemState;
  readonly progress: number;
  readonly request: Readonly<Record<string, unknown>>;
  readonly resultKey: string | null;
  readonly error: Readonly<Record<string, unknown>> | null;
}

export interface JobAttemptRecord {
  readonly attemptId: string;
  readonly jobId: string;
  readonly itemKey: string;
  readonly workerPid: number | null;
  readonly state: JobItemState;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly peakRssBytes: number;
  readonly error: Readonly<Record<string, unknown>> | null;
}

export interface WorkspaceLinkRevisionRecord {
  readonly linkRevision: string;
  readonly packageContextHash: string;
  readonly linkPolicyVersion: number;
  readonly state: "linking" | "complete" | "failed";
  readonly sourceBaselines: readonly string[];
  readonly edgeCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkspaceLinkRecord {
  readonly sourceBaselineKey: string;
  readonly sourceEntityKey: string;
  readonly targetBaselineKey: string;
  readonly targetEntityKey: string;
  readonly targetText: string;
  readonly relation: ReferenceRelation;
  readonly certainty: ReferenceCertainty;
  readonly sites: readonly number[];
}
