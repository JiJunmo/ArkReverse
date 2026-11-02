import { contract, count, member, object, text } from "./contract-validation.js";
import { assertBytecodeLocation, type BytecodeLocationV1 } from "./source-location.js";

export const FUNCTION_SOURCE_STATES = ["not-generated", "generating", "generated", "unsupported", "failed", "no-body"] as const;
export type FunctionSourceState = (typeof FUNCTION_SOURCE_STATES)[number];

/** Exactly one bucket per discovered function, including no-body and not-yet-requested functions. */
export interface SourceCoverageV1 {
  readonly totalFunctions: number;
  readonly counts: Readonly<Record<FunctionSourceState, number>>;
}

export interface AnalysisAvailabilityV1 {
  readonly directory: "pending" | "building" | "ready" | "failed";
  readonly index: "not-built" | "building" | "ready" | "partial" | "failed";
  readonly source: SourceCoverageV1;
}

export interface SourceDiagnosticV1 {
  readonly code: string;
  readonly category: "context" | "instruction" | "structure" | "execution" | "syntax" | "mapping";
  readonly stage: string;
  readonly severity: "info" | "warning" | "error";
  readonly message: string;
  readonly functionEntityKey: string | null;
  readonly location: BytecodeLocationV1 | null;
}

export function assertSourceCoverage(value: unknown): asserts value is SourceCoverageV1 {
  const coverage = object(value, "source coverage"); count(coverage.totalFunctions, "totalFunctions");
  const counts = object(coverage.counts, "coverage counts");
  contract(Object.keys(counts).length === FUNCTION_SOURCE_STATES.length, "coverage requires exactly the declared states");
  let total = 0;
  for (const state of FUNCTION_SOURCE_STATES) { count(counts[state], state); total += counts[state]; }
  contract(Number.isSafeInteger(total) && total === coverage.totalFunctions, "coverage partition must equal totalFunctions");
}

export function assertAnalysisAvailability(value: unknown): asserts value is AnalysisAvailabilityV1 {
  const availability = object(value, "availability");
  member(availability.directory, ["pending", "building", "ready", "failed"], "directory state");
  member(availability.index, ["not-built", "building", "ready", "partial", "failed"], "index state");
  assertSourceCoverage(availability.source);
}

export function assertSourceDiagnostic(value: unknown): asserts value is SourceDiagnosticV1 {
  const diagnostic = object(value, "source diagnostic");
  for (const field of ["code", "stage", "message"]) text(diagnostic[field], field);
  member(diagnostic.category, ["context", "instruction", "structure", "execution", "syntax", "mapping"], "diagnostic category");
  member(diagnostic.severity, ["info", "warning", "error"], "diagnostic severity");
  if (diagnostic.functionEntityKey !== null) text(diagnostic.functionEntityKey, "diagnostic.functionEntityKey");
  if (diagnostic.location !== null) {
    assertBytecodeLocation(diagnostic.location);
    contract(diagnostic.functionEntityKey !== null && diagnostic.location.functionEntityKey === diagnostic.functionEntityKey,
      "diagnostic location must match its function");
  }
}
