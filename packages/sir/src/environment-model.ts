import type { SirFunction, SirOperation } from "./model.js";

/** Allocation sites describe families of runtime frames, never one global instance. */
export interface EnvironmentSite {
  readonly siteId: string;
  readonly functionId: string;
  readonly operationId: string;
  readonly blockId: string;
  readonly slotCount: number;
}

/** Frames are ordered from the captured outermost frame to the current frame. */
export type EnvironmentStack = readonly string[] | null;

export interface EnvironmentAccess {
  readonly operationId: string;
  readonly siteId: string | null;
  readonly slot: number;
  readonly kind: "load" | "store";
}

export interface EnvironmentFacts {
  readonly functionId: string;
  readonly graphRevision: number;
  readonly sites: readonly EnvironmentSite[];
  readonly atOperation: ReadonlyMap<string, readonly EnvironmentStack[]>;
  readonly accesses: readonly EnvironmentAccess[];
  readonly diagnostics: readonly { readonly operationId: string | null; readonly code: string }[];
}

export function assertEnvironmentRevision(facts: EnvironmentFacts, fn: SirFunction): void {
  if (facts.functionId !== fn.functionId || facts.graphRevision !== fn.graphRevision)
    throw new Error("Environment facts belong to another function revision");
}

/** Exception-table coverage is not execution. Consumers propagate facts only
 * from known throwing operations; unreviewed operations remain explicit unknowns. */
export function exceptionTransferKind(operation: SirOperation): "none" | "known" | "unknown" {
  return operation.semanticStatus !== "lowered" ? "unknown" : operation.effects.mayThrow ? "known" : "none";
}
