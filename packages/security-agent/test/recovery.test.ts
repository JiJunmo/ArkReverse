import assert from "node:assert/strict";
import test from "node:test";
import { decideRecovery, type RecoveryFacts } from "../src/index.js";

const cases = [
  {
    name: "receipt plus ended SDK reuses the accepted result",
    facts: { hasReceipt: true, sdkStatus: "ended", outputAvailable: true },
    expected: "reuse-receipt",
  },
  {
    name: "receipt plus pending SDK rebuilds a new thread from domain facts",
    facts: { hasReceipt: true, sdkStatus: "pending", outputAvailable: false },
    expected: "rebuild-thread-from-receipt",
  },
  {
    name: "receipt plus unknown SDK status also rebuilds",
    facts: { hasReceipt: true, sdkStatus: "unknown", outputAvailable: false },
    expected: "rebuild-thread-from-receipt",
  },
  {
    name: "no receipt plus pending SDK resumes the SDK execution",
    facts: { hasReceipt: false, sdkStatus: "pending", outputAvailable: false },
    expected: "resume-sdk",
  },
  {
    name: "no receipt but completed output can be committed after validation",
    facts: { hasReceipt: false, sdkStatus: "ended", outputAvailable: true },
    expected: "commit-from-output",
  },
  {
    name: "contradictory or missing state requires manual recovery",
    facts: { hasReceipt: false, sdkStatus: "missing", outputAvailable: false },
    expected: "recovery-required",
  },
  {
    name: "receipt with missing SDK state is not trusted blindly",
    facts: { hasReceipt: true, sdkStatus: "missing", outputAvailable: true },
    expected: "recovery-required",
  },
  {
    name: "completed SDK without output cannot be committed",
    facts: { hasReceipt: false, sdkStatus: "ended", outputAvailable: false },
    expected: "recovery-required",
  },
] as const;

for (const entry of cases) {
  test(entry.name, () => {
    assert.equal(decideRecovery(entry.facts as RecoveryFacts), entry.expected);
  });
}
