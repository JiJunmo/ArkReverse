export interface StructureItem {
  readonly kind: "block" | "region";
  readonly id: string;
}

export interface RegionArm {
  readonly kind: "true" | "false" | "case" | "default" | "loop-body" | "loop-exit";
  readonly entryBlockId: string;
  readonly edgeIds: readonly string[];
  readonly blockIds: readonly string[];
}

export interface RecoveredRegion {
  readonly regionId: string;
  readonly kind: "sequence" | "if" | "switch" | "loop" | "fallback";
  readonly status: "recovered" | "degraded";
  readonly blockIds: readonly string[];
  readonly headerBlockId: string | null;
  readonly joinBlockId: string | null;
  readonly items: readonly StructureItem[];
  readonly arms: readonly RegionArm[];
  readonly continueEdgeIds: readonly string[];
  readonly breakEdgeIds: readonly string[];
  readonly reason: string;
}

export interface StructuredTransfer {
  readonly edgeId: string;
  readonly fromBlockId: string;
  readonly toBlockId: string;
  readonly kind: "next" | "if-true" | "if-false" | "switch-case" | "loop-body" | "continue" | "break" |
    "loop-exit" | "exception" | "resume" | "unclassified";
  readonly regionId: string | null;
  readonly evidence: "analysis" | "natural-loop" | "structured-region" | "insufficient-evidence";
}

export interface FunctionStructure {
  readonly functionId: string;
  readonly graphRevision: number;
  readonly entryBlockId: string | null;
  readonly body: readonly StructureItem[];
  readonly regions: readonly RecoveredRegion[];
  readonly transfers: readonly StructuredTransfer[];
}

export interface StructureCoverage {
  readonly functions: number;
  readonly blocks: number;
  readonly edges: number;
  readonly sequences: number;
  readonly ifs: number;
  readonly switches: number;
  readonly loops: number;
  readonly degradedRegions: number;
  readonly degradedBlocks: number;
  readonly unclassifiedTransfers: number;
}

export interface SirStructureV1 {
  readonly schemaVersion: 1;
  readonly kind: "sir-structure";
  readonly canonicalization: "canonical-json-v1";
  readonly structureId: string;
  readonly sirId: string;
  readonly analysisId: string;
  readonly scheduleId: string;
  readonly sirStatus: "complete" | "partial";
  readonly sirSemantics: "complete" | "partial" | "unlowered";
  readonly functions: readonly FunctionStructure[];
  readonly coverage: StructureCoverage;
}
