import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_ROUND_LIMITS, decideRound, recordFailedAttempt, type RoundLimits } from "../src/index.js";

const limits: RoundLimits = { ...DEFAULT_ROUND_LIMITS, maxRounds: 12, emptyRoundsToStop: 2, maxAttemptsPerRound: 3 };

function runSequence(counts: readonly number[]): { rounds: number; convergedAt: number; emptyAtEnd: number } {
  let state = { roundsCompleted: 0, emptyStreak: 0 };
  let convergedAt = -1;
  for (const [index, count] of counts.entries()) {
    const decision = decideRound({
      state,
      limits,
      newRiskCount: count,
      validSearch: true,
      hasPendingWork: false,
      hasOutstandingWork: false,
    });
    state = { roundsCompleted: decision.roundsCompleted, emptyStreak: decision.emptyStreak };
    if (decision.stopReason === "converged" && convergedAt === -1) convergedAt = index + 1;
  }
  return { rounds: state.roundsCompleted, convergedAt, emptyAtEnd: state.emptyStreak };
}

test("risk additions drive convergence independently of findings", () => {
  assert.deepEqual(runSequence([6, 0, 2, 0, 0]), { rounds: 5, convergedAt: 5, emptyAtEnd: 2 });
  assert.deepEqual(runSequence([0, 0]), { rounds: 2, convergedAt: 2, emptyAtEnd: 2 });
  assert.deepEqual(runSequence([6, 0, 2, 0]), { rounds: 4, convergedAt: -1, emptyAtEnd: 1 });
});

test("new risks reset the empty streak", () => {
  const decision = decideRound({
    state: { roundsCompleted: 4, emptyStreak: 1 },
    limits,
    newRiskCount: 1,
    validSearch: true,
    hasPendingWork: false,
    hasOutstandingWork: false,
  });
  assert.equal(decision.emptyStreak, 0);
  assert.equal(decision.roundsCompleted, 5);
  assert.equal(decision.stopReason, "continue");
});

test("invalid or pending searches do not count as empty rounds", () => {
  for (const facts of [
    { validSearch: false, hasPendingWork: false },
    { validSearch: true, hasPendingWork: true },
  ] as const) {
    const decision = decideRound({
      state: { roundsCompleted: 1, emptyStreak: 1 },
      limits,
      newRiskCount: 0,
      hasOutstandingWork: false,
      ...facts,
    });
    assert.equal(decision.emptyStreak, 0);
  }
});

test("outstanding inbox work blocks convergence but not round counting", () => {
  const decision = decideRound({
    state: { roundsCompleted: 1, emptyStreak: 1 },
    limits,
    newRiskCount: 0,
    validSearch: true,
    hasPendingWork: false,
    hasOutstandingWork: true,
  });
  assert.equal(decision.emptyStreak, 2);
  assert.equal(decision.stopReason, "continue");
});

test("max rounds stops with outstanding work", () => {
  const decision = decideRound({
    state: { roundsCompleted: 11, emptyStreak: 0 },
    limits,
    newRiskCount: 0,
    validSearch: false,
    hasPendingWork: true,
    hasOutstandingWork: true,
  });
  assert.equal(decision.roundsCompleted, 12);
  assert.equal(decision.stopReason, "max-rounds");
});

test("failed attempts do not consume rounds", () => {
  assert.deepEqual(recordFailedAttempt(0, limits), { attempts: 1, exhausted: false });
  assert.deepEqual(recordFailedAttempt(2, limits), { attempts: 3, exhausted: true });
});
