import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { BudgetLedger, BudgetedModel, type LanguageModelLike } from "../src/index.js";

class FakeModel implements LanguageModelLike {
  readonly calls: unknown[] = [];
  response: unknown = { usage_metadata: { input_tokens: 10, output_tokens: 20 } };
  error: unknown;

  getName(): string {
    return "ChatOpenAI";
  }

  get model_name(): string {
    return "fake-model";
  }

  async invoke(input: unknown): Promise<unknown> {
    this.calls.push(input);
    if (this.error !== undefined) throw this.error;
    return this.response;
  }

  bindTools(): LanguageModelLike {
    return this;
  }

  async *stream(): AsyncIterable<unknown> {
    yield { content: "a" };
    yield { content: "b", usage_metadata: { input_tokens: 3, output_tokens: 4 } };
  }
}

test("budgeted model reserves before invoking and settles reported usage", async () => {
  const ledger = new BudgetLedger({ maxTokens: 10_000 });
  const inner = new FakeModel();
  const model = new BudgetedModel(inner, ledger, { maxOutputTokens: 100 });
  const result = await model.invoke({ messages: ["hello"] });
  assert.deepEqual(result, inner.response);
  assert.equal(ledger.snapshot().settledTokens, 30);
  assert.equal(inner.calls.length, 1);
  assert.equal(model.getName(), "ChatOpenAI");
  assert.equal(model.model_name, "fake-model");
});

test("budgeted model refuses to invoke when the reservation cannot fit", async () => {
  const ledger = new BudgetLedger({ maxTokens: 1 });
  const inner = new FakeModel();
  const model = new BudgetedModel(inner, ledger, { maxOutputTokens: 100 });
  await assert.rejects(
    model.invoke({ messages: ["hello"] }),
    (error: unknown) => error instanceof PluginError && error.code === "BUDGET_EXHAUSTED",
  );
  assert.equal(inner.calls.length, 0);
});

test("failed calls keep a conservative unknown reservation", async () => {
  const ledger = new BudgetLedger({ maxTokens: 10_000 });
  const inner = new FakeModel();
  inner.error = new Error("network reset");
  const model = new BudgetedModel(inner, ledger, { maxOutputTokens: 100 });
  await assert.rejects(model.invoke({ messages: ["hello"] }), /network reset/);
  assert.equal(ledger.snapshot().unknownTokens > 0, true);
});

test("streaming settles at the end of the stream", async () => {
  const ledger = new BudgetLedger({ maxTokens: 10_000 });
  const inner = new FakeModel();
  const model = new BudgetedModel(inner, ledger, { maxOutputTokens: 100 });
  const chunks: unknown[] = [];
  for await (const chunk of model.stream({ messages: ["hello"] })) chunks.push(chunk);
  assert.equal(chunks.length, 2);
  assert.equal(ledger.snapshot().settledTokens, 7);
});

test("bindTools keeps budget accounting on the bound model", async () => {
  const ledger = new BudgetLedger({ maxTokens: 10_000 });
  const inner = new FakeModel();
  const model = new BudgetedModel(inner, ledger, { maxOutputTokens: 100 });
  const bound = model.bindTools([{ name: "search" }]);
  assert.notEqual(bound, model);
  await bound.invoke({});
  assert.equal(ledger.snapshot().settledTokens, 30);
});
