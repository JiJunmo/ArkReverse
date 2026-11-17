import assert from "node:assert/strict";
import test from "node:test";
import { StateDatabase, UsageAccounting } from "../src/index.js";

test("each Agent accounts independently and aggregate usage never imposes a shared limit", () => {
  const db = StateDatabase.open(":memory:"), accounting = new UsageAccounting(db, "run");
  const first = accounting.forAgent("component-a", "component", "component-a");
  const second = accounting.forAgent("component-b", "component", "component-b");
  const verifier = accounting.forAgent("verify-a", "verifier", "component-a");
  first.settle(first.reserve({ estimatedInputTokens: 2_000_000, reservedOutputTokens: 8192 }), { inputTokens: 2_000_000, outputTokens: 10 });
  assert.equal(second.snapshot().settledTokens, 0);
  second.settle(second.reserve({ estimatedInputTokens: 50, reservedOutputTokens: 10 }), { inputTokens: 40, outputTokens: 5 });
  verifier.settle(verifier.reserve({ estimatedInputTokens: 20, reservedOutputTokens: 10 }), { inputTokens: 18, outputTokens: 4 });
  const snapshot = accounting.snapshot();
  assert.equal(snapshot.total.settledTokens, 2_000_077);
  assert.equal(snapshot.total.inputTokens, 2_000_058);
  assert.equal(snapshot.total.outputTokens, 19);
  assert.equal(snapshot.total.modelCalls, 3);
  assert.equal(snapshot.total.remainingTokens, null);
  assert.equal(snapshot.agents.find(agent => agent.agentId === "component-b")?.usage.settledTokens, 45);
  assert.equal(verifier.snapshot().settledTokens, 22);
  db.close();
});

test("reopening Agent accounting retains actual usage and carries interrupted requests only for their owner", () => {
  const db = StateDatabase.open(":memory:");
  let accounting = new UsageAccounting(db, "run");
  const first = accounting.forAgent("a", "component", "a");
  first.settle(first.reserve({ estimatedInputTokens: 50, reservedOutputTokens: 20 }), { inputTokens: 40, outputTokens: 10 });
  first.reserve({ estimatedInputTokens: 60, reservedOutputTokens: 20 });
  accounting.forAgent("b", "component", "b");
  accounting = new UsageAccounting(db, "run");
  const resumed = accounting.forAgent("a", "component", "a");
  assert.equal(resumed.snapshot().settledTokens, 50);
  assert.equal(resumed.snapshot().unknownTokens, 80);
  assert.equal(resumed.snapshot().modelCalls, 2);
  assert.equal(accounting.forAgent("b", "component", "b").snapshot().unknownTokens, 0);
  assert.equal(accounting.snapshot().total.unknownTokens, 80);
  db.close();
});
