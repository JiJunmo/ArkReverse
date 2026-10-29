export interface BlockAnalysisFacts {
  readonly blockId: string;
  readonly reachable: boolean;
  readonly canReachExit: boolean;
  readonly dominatorBlockIds: readonly string[];
  readonly immediateDominatorBlockId: string | null;
  readonly postDominatorBlockIds: readonly string[];
  readonly immediatePostDominatorBlockId: string | null;
  readonly sccId: string;
  readonly liveInValueIds: readonly string[];
  readonly liveOutValueIds: readonly string[];
}

export interface EdgeAnalysisFacts {
  readonly edgeId: string;
  readonly kind: "true" | "false" | "fallthrough" | "switch-case" | "exception" | "resume" | "unconditional" | "unclassified";
  readonly evidence: "graph-branch-evidence" | "explicit-sir-evidence" | "single-successor-cfg" | "insufficient-evidence";
  readonly phiUseValueIds: readonly string[];
}

export interface SccAnalysisFacts {
  readonly sccId: string;
  readonly blockIds: readonly string[];
  readonly cyclic: boolean;
  readonly entryEdgeIds: readonly string[];
  readonly classification: "acyclic" | "reducible-loop-region" | "irreducible-loop-region";
}

export interface NaturalLoopFacts {
  readonly loopId: string;
  readonly headerBlockId: string;
  readonly backEdgeIds: readonly string[];
  readonly blockIds: readonly string[];
}

export interface FunctionAnalysisFacts {
  readonly functionId: string;
  readonly graphRevision: number;
  readonly entryBlockId: string | null;
  readonly exitBlockIds: readonly string[];
  readonly reachableBlockIds: readonly string[];
  readonly nonTerminatingBlockIds: readonly string[];
  readonly blocks: readonly BlockAnalysisFacts[];
  readonly edges: readonly EdgeAnalysisFacts[];
  readonly sccs: readonly SccAnalysisFacts[];
  readonly naturalLoops: readonly NaturalLoopFacts[];
}

export interface SirAnalysisCoverage {
  readonly functions: number;
  readonly blocks: number;
  readonly reachableBlocks: number;
  readonly nonTerminatingBlocks: number;
  readonly sccs: number;
  readonly cyclicSccs: number;
  readonly irreducibleSccs: number;
  readonly naturalLoops: number;
  readonly classifiedEdges: number;
  readonly unclassifiedEdges: number;
  readonly phiEdgeUses: number;
}

export interface SirAnalysisV1 {
  readonly schemaVersion: 1;
  readonly kind: "sir-analysis";
  readonly canonicalization: "canonical-json-v1";
  readonly analysisId: string;
  readonly sirId: string;
  readonly sirStatus: "complete" | "partial";
  readonly sirSemantics: "unlowered" | "complete" | "partial";
  readonly functions: readonly FunctionAnalysisFacts[];
  readonly coverage: SirAnalysisCoverage;
}
