export type SdkCheckpointStatus = "ended" | "pending" | "missing" | "unknown";

export type RecoveryDecision =
  | "reuse-receipt"
  | "rebuild-thread-from-receipt"
  | "resume-sdk"
  | "commit-from-output"
  | "recovery-required";

export interface RecoveryFacts {
  readonly hasReceipt: boolean;
  readonly sdkStatus: SdkCheckpointStatus;
  readonly outputAvailable: boolean;
}

export function decideRecovery(facts: RecoveryFacts): RecoveryDecision {
  if (facts.hasReceipt) {
    if (facts.sdkStatus === "ended") return "reuse-receipt";
    if (facts.sdkStatus === "pending" || facts.sdkStatus === "unknown") return "rebuild-thread-from-receipt";
    return "recovery-required";
  }
  if (facts.sdkStatus === "pending") return "resume-sdk";
  if (facts.sdkStatus === "ended" && facts.outputAvailable) return "commit-from-output";
  return "recovery-required";
}
