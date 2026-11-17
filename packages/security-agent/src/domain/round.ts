export const COMPONENT_TASK_STATES = [
  "queued",
  "discovering",
  "tracing",
  "committing",
  "converged",
  "max-rounds",
  "partial",
  "failed",
] as const;

export type ComponentTaskState = (typeof COMPONENT_TASK_STATES)[number];

export type StopReason = "continue" | "converged" | "max-rounds";

export interface RoundState {
  readonly roundsCompleted: number;
  readonly emptyStreak: number;
}

export interface RoundLimits {
  readonly maxRounds: number;
  readonly emptyRoundsToStop: number;
  readonly maxAttemptsPerRound: number;
}

export interface RoundCommitFacts {
  readonly state: RoundState;
  readonly limits: RoundLimits;
  readonly newRiskCount: number;
  readonly validSearch: boolean;
  readonly hasPendingWork: boolean;
  readonly hasOutstandingWork: boolean;
}

export interface RoundDecision {
  readonly roundsCompleted: number;
  readonly emptyStreak: number;
  readonly stopReason: StopReason;
}

export const DEFAULT_ROUND_LIMITS: RoundLimits = {
  maxRounds: 12,
  emptyRoundsToStop: 2,
  maxAttemptsPerRound: 3,
};

export function decideRound(facts: RoundCommitFacts): RoundDecision {
  if (!Number.isInteger(facts.newRiskCount) || facts.newRiskCount < 0) {
    throw new TypeError("newRiskCount must be a non-negative integer");
  }
  const nextRounds = facts.state.roundsCompleted + 1;
  let nextEmpty: number;
  if (facts.newRiskCount > 0) nextEmpty = 0;
  else if (facts.validSearch && !facts.hasPendingWork) nextEmpty = facts.state.emptyStreak + 1;
  else nextEmpty = 0;

  let stopReason: StopReason = "continue";
  if (nextEmpty >= facts.limits.emptyRoundsToStop && !facts.hasOutstandingWork) stopReason = "converged";
  else if (nextRounds >= facts.limits.maxRounds) stopReason = "max-rounds";

  return { roundsCompleted: nextRounds, emptyStreak: nextEmpty, stopReason };
}

export function stateForStopReason(stopReason: StopReason): ComponentTaskState {
  if (stopReason === "converged") return "converged";
  if (stopReason === "max-rounds") return "max-rounds";
  return "queued";
}

export interface FailedAttemptResult {
  readonly attempts: number;
  readonly exhausted: boolean;
}

export function recordFailedAttempt(
  attemptsBefore: number,
  limits: Pick<RoundLimits, "maxAttemptsPerRound">,
): FailedAttemptResult {
  const attempts = attemptsBefore + 1;
  return { attempts, exhausted: attempts >= limits.maxAttemptsPerRound };
}
