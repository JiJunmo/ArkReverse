export interface ValueScheduleDecision {
  readonly valueId: string;
  readonly definingOperationId: string;
  readonly disposition: "parameter" | "phi" | "inline" | "temporary" | "alias" | "unused";
  readonly userOperationIds: readonly string[];
  readonly reason: string;
}

export interface AliasRewrite {
  readonly fromValueId: string;
  readonly toValueId: string;
  readonly ruleId: "phi-identical-inputs";
  readonly reason: string;
}

export interface BlockSchedule {
  readonly blockId: string;
  readonly operationOrder: readonly string[];
  readonly observableOperationIds: readonly string[];
  readonly barrierOperationIds: readonly string[];
  readonly inlineValueIds: readonly string[];
  readonly temporaryValueIds: readonly string[];
}

export interface FunctionSchedule {
  readonly functionId: string;
  readonly graphRevision: number;
  readonly blocks: readonly BlockSchedule[];
  readonly values: readonly ValueScheduleDecision[];
  readonly aliases: readonly AliasRewrite[];
}

export interface ScheduleCoverage {
  readonly functions: number;
  readonly blocks: number;
  readonly operations: number;
  readonly observableOperations: number;
  readonly barriers: number;
  readonly values: number;
  readonly parameters: number;
  readonly phiValues: number;
  readonly inlineValues: number;
  readonly temporaryValues: number;
  readonly aliases: number;
  readonly unusedValues: number;
}

export interface SirScheduleV1 {
  readonly schemaVersion: 1;
  readonly kind: "sir-schedule";
  readonly canonicalization: "canonical-json-v1";
  readonly scheduleId: string;
  readonly sirId: string;
  readonly analysisId: string;
  readonly sirStatus: "complete" | "partial";
  readonly sirSemantics: "complete" | "partial" | "unlowered";
  readonly functions: readonly FunctionSchedule[];
  readonly coverage: ScheduleCoverage;
}
