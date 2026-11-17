import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { BudgetLedger } from "../src/index.js";

test("reservations settle to actual usage and release the remainder", () => {
  const ledger = new BudgetLedger({ maxTokens: 1_000 });
  const id = ledger.reserve({ estimatedInputTokens: 100, reservedOutputTokens: 200 });
  assert.equal(ledger.usedTokens, 300);
  const settlement = ledger.settle(id, { inputTokens: 90, outputTokens: 120 });
  assert.deepEqual(settlement, { overrun: false, actualTokens: 210, actualCost: 0 });
  assert.equal(ledger.usedTokens, 210);
  assert.deepEqual(ledger.snapshot(), {
    reservedTokens: 0,
    unknownTokens: 0,
    settledTokens: 210,
    usedTokens: 210,
    remainingTokens: 790,
    settledCost: 0,
    remainingCost: null,
    inputTokens: 90, outputTokens: 120, modelCalls: 1,
  });
});

test("requests that cannot fit the budget are rejected before dispatch", () => {
  const ledger = new BudgetLedger({ maxTokens: 100, maxCost: 1 });
  ledger.reserve({ estimatedInputTokens: 60, reservedOutputTokens: 30 });
  assert.throws(
    () => ledger.reserve({ estimatedInputTokens: 20, reservedOutputTokens: 20 }),
    (error: unknown) => error instanceof PluginError && error.code === "BUDGET_EXHAUSTED",
  );
  assert.throws(
    () => ledger.reserve({ estimatedInputTokens: 1, reservedOutputTokens: 1, estimatedCost: 2 }),
    (error: unknown) => error instanceof PluginError && error.code === "BUDGET_EXHAUSTED",
  );
});

test("unknown outcomes keep the conservative reservation", () => {
  const ledger = new BudgetLedger({ maxTokens: 500 });
  const id = ledger.reserve({ estimatedInputTokens: 100, reservedOutputTokens: 100 });
  assert.deepEqual(ledger.settle(id, { unknown: true }), { overrun: false, actualTokens: null, actualCost: null });
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.unknownTokens, 200);
  assert.equal(snapshot.usedTokens, 200);
  assert.equal(ledger.usedTokens, 200);
});

test("settlement beyond the limit is reported as an overrun", () => {
  const ledger = new BudgetLedger({ maxTokens: 300 });
  const id = ledger.reserve({ estimatedInputTokens: 50, reservedOutputTokens: 50 });
  const settlement = ledger.settle(id, { inputTokens: 200, outputTokens: 200 });
  assert.equal(settlement.overrun, true);
  assert.equal(ledger.usedTokens, 400);
  assert.equal(ledger.snapshot().remainingTokens, -100);
});

test("released reservations stop consuming budget and cannot be settled twice", () => {
  const ledger = new BudgetLedger({ maxTokens: 100 });
  const id = ledger.reserve({ estimatedInputTokens: 40, reservedOutputTokens: 40 });
  ledger.release(id);
  assert.equal(ledger.usedTokens, 0);
  assert.throws(
    () => ledger.settle(id, { inputTokens: 1, outputTokens: 1 }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => ledger.release("missing"),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});
