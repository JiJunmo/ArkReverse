import type { StructureItem, StructuredTransfer } from "./structure-model.js";

export interface AstBinding {
  readonly bindingId: string;
  readonly name: string;
  readonly valueId: string | null;
  readonly kind: "parameter" | "temporary" | "phi" | "scratch";
  readonly declarationScopeId: string;
}

export interface AstScope {
  readonly scopeId: string;
  readonly kind: "function" | "sequence" | "if" | "switch" | "loop" | "fallback";
  readonly parentScopeId: string | null;
  readonly regionId: string | null;
  readonly declarationBindingIds: readonly string[];
}

export interface AstValueReference {
  readonly valueId: string;
  readonly resolvedValueId: string;
  readonly representation: "binding" | "inline";
  readonly bindingId: string | null;
}

export interface AstOperationNode {
  readonly nodeId: string;
  readonly operationId: string;
  readonly kind: string;
  readonly semanticStatus: "unlowered" | "lowered" | "opaque";
  readonly operands: readonly { readonly role: string; readonly value: AstValueReference }[];
  readonly results: readonly { readonly valueId: string; readonly representation: "binding" | "inline" | "discard";
    readonly bindingId: string | null }[];
  readonly originSetIds: readonly string[];
}

export interface AstBlockNode {
  readonly nodeId: string;
  readonly blockId: string;
  readonly operationNodeIds: readonly string[];
  readonly outgoingTransferIds: readonly string[];
}

export interface AstRegionNode {
  readonly nodeId: string;
  readonly regionId: string;
  readonly kind: "sequence" | "if" | "switch" | "loop" | "fallback";
  readonly status: "recovered" | "degraded";
  readonly childNodeIds: readonly string[];
  readonly headerBlockNodeId: string | null;
  readonly joinBlockId: string | null;
  readonly arms: readonly { readonly kind: "true" | "false" | "case" | "default" | "loop-body" | "loop-exit";
    readonly entryBlockId: string; readonly edgeIds: readonly string[]; readonly blockNodeIds: readonly string[] }[];
  readonly reason: string;
}

export interface ParallelCopy {
  readonly targetValueId: string;
  readonly targetBindingId: string;
  readonly sourceValueId: string;
  readonly sourceBindingId: string | null;
}

export interface MoveSource {
  readonly kind: "binding" | "value";
  readonly id: string;
}

export interface SequentialMove {
  readonly targetBindingId: string;
  readonly source: MoveSource;
  readonly reason: "parallel-copy" | "cycle-save";
}

export interface EdgeCopyPlan {
  readonly edgeId: string;
  readonly placement: "none" | "source-end" | "target-start" | "synthetic-edge-block";
  readonly syntheticBlockId: string | null;
  readonly parallelCopies: readonly ParallelCopy[];
  readonly sequentialMoves: readonly SequentialMove[];
}

export interface UnresolvedPhiOperand {
  readonly operationId: string;
  readonly operandIndex: number;
  readonly valueId: string;
  readonly reason: "partial-edge-binding" | "catch-phi-throwable";
}

export interface AstFunctionPlan {
  readonly functionId: string;
  readonly graphRevision: number;
  readonly sourceOperationCount: number;
  readonly functionScopeId: string;
  readonly rootItems: readonly StructureItem[];
  readonly rootNodeIds: readonly string[];
  readonly scopes: readonly AstScope[];
  readonly bindings: readonly AstBinding[];
  readonly blockNodes: readonly AstBlockNode[];
  readonly regionNodes: readonly AstRegionNode[];
  readonly operationNodes: readonly AstOperationNode[];
  readonly transfers: readonly StructuredTransfer[];
  readonly edgeCopies: readonly EdgeCopyPlan[];
  readonly unresolvedPhiOperands: readonly UnresolvedPhiOperand[];
}

export interface AstCoverage {
  readonly functions: number;
  readonly blocks: number;
  readonly regions: number;
  readonly sourceOperations: number;
  readonly operationNodes: number;
  readonly bindings: number;
  readonly phiBindings: number;
  readonly edgeCopyPlans: number;
  readonly parallelCopies: number;
  readonly criticalEdgeBlocks: number;
  readonly scratchBindings: number;
  readonly unresolvedPhiOperands: number;
  readonly degradedRegions: number;
  readonly unclassifiedTransfers: number;
}

export interface SirAstV1 {
  readonly schemaVersion: 1;
  readonly kind: "sir-ast";
  readonly canonicalization: "canonical-json-v1";
  readonly astId: string;
  readonly sirId: string;
  readonly analysisId: string;
  readonly scheduleId: string;
  readonly structureId: string;
  readonly sirStatus: "complete" | "partial";
  readonly sirSemantics: "complete" | "partial" | "unlowered";
  readonly functions: readonly AstFunctionPlan[];
  readonly coverage: AstCoverage;
}
