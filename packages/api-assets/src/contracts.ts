export interface FieldEvidence {
  readonly state: "resolved" | "partial" | "unknown";
  readonly value: string | null;
  readonly pcs: readonly number[];
  readonly reason?: string;
}

export interface RequestSite {
  readonly id: string;
  readonly kind: "request";
  readonly artifactId: string;
  readonly entityKey: string;
  readonly pc: number;
  readonly module: string;
  readonly logicalPath: string;
  readonly functionName: string;
  readonly address: FieldEvidence;
  readonly method: FieldEvidence;
  readonly fields: FieldEvidence;
}

export interface ConfigurationAddress {
  readonly id: string;
  readonly kind: "configuration";
  readonly address: string;
  readonly fileId: string;
  readonly path: string;
  readonly pointer: string;
  readonly contentHash: string;
}

export type Asset = RequestSite | ConfigurationAddress;

export interface ScanScope {
  readonly projectId: string;
  readonly revision: string;
  readonly baselines: readonly string[];
}

export interface ScanStatus {
  readonly analysisKey: string;
  readonly state: "running" | "paused" | "complete" | "partial" | "failed";
  readonly checked: number;
  readonly total: number;
  readonly failed: number;
  readonly configDone: boolean;
  readonly configFailed: number;
  readonly error: string | null;
}

export function scopeRevision(baselines: readonly string[], find: (key: string) =>
  { state: string; catalogId: string; checkpointOrdinal: number; indexedFunctions: number; expectedFunctions: number } | null) {
  const rows = baselines.map(find);
  return rows.length && rows.every(row => row?.state === "complete" && row.indexedFunctions === row.expectedFunctions)
    ? JSON.stringify(rows.map(row => [row!.catalogId, row!.checkpointOrdinal, row!.indexedFunctions])) : null;
}
