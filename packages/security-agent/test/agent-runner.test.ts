import assert from "node:assert/strict";
import test from "node:test";
import { PluginError, type PhaseTask } from "@arkreverse/plugin-sdk";
import type { AgentExecutionOptions } from "@arkreverse/plugin-sdk/node";
import {
  AgentRunner,
  BudgetLedger,
  MemoryOutputStore,
  StateDatabase,
  createDeepAgentInvoker,
  type AgentInvocationRequest,
  type AgentInvoker,
  type DeepAgentLike,
} from "../src/index.js";

const task: PhaseTask = {
  stepKey: "run-1:task-1:r1:discover:b1",
  componentTaskId: "task-1",
  snapshotId: "snap-1",
  role: "component",
  phase: "discover",
  payloadRef: "payload-1",
};

const options: AgentExecutionOptions = {
  sessionId: "session-1",
  threadId: "thread-1",
  signal: new AbortController().signal,
};

class RecordingInvoker implements AgentInvoker {
  readonly requests: AgentInvocationRequest[] = [];
  response: unknown = { messages: [{ content: "analysis complete" }] };
  error: unknown;

  async invoke(request: AgentInvocationRequest): Promise<unknown> {
    this.requests.push(request);
    if (this.error !== undefined) throw this.error;
    return this.response;
  }
}

function runner(invoker: AgentInvoker, outputs = new MemoryOutputStore()) {
  return {
    outputs,
    runner: new AgentRunner({
      database: StateDatabase.open(":memory:"),
      invoker,
      outputs,
      payloadLoader: async ref => `payload:${ref}`,
      recursionLimit: 12,
    }),
  };
}

test("agent runner wraps the payload with role instructions and stores output", async () => {
  const invoker = new RecordingInvoker();
  const { runner: agentRunner, outputs } = runner(invoker);
  const result = await agentRunner.execute(task, options);
  assert.equal(result.status, "complete");
  assert.match(result.outputRef ?? "", /^output:sha256:[a-f0-9]{64}$/);
  const request = invoker.requests[0];
  assert.equal(request?.threadId, "thread-1");
  assert.equal(request?.recursionLimit, 12);
  assert.equal(request?.messages[0]?.content.includes("payload:payload-1"), true);
  assert.match(request?.messages[0]?.content ?? "", /HarmonyOS component/);
  const stored = await outputs.get(result.outputRef ?? "");
  assert.equal(JSON.parse(stored ?? "{}").text, "analysis complete");
});

test("agent runner returns interrupted before invoking when already aborted", async () => {
  const invoker = new RecordingInvoker();
  const controller = new AbortController();
  controller.abort();
  const { runner: agentRunner } = runner(invoker);
  const result = await agentRunner.execute(task, { ...options, signal: controller.signal });
  assert.deepEqual(result, { status: "interrupted" });
  assert.equal(invoker.requests.length, 0);
});

test("agent runner maps abort failures to interrupted and rethrows others", async () => {
  const aborting = new RecordingInvoker();
  const abortError = new Error("aborted");
  abortError.name = "AbortError";
  aborting.error = abortError;
  const { runner: abortingRunner } = runner(aborting);
  assert.deepEqual(await abortingRunner.execute(task, options), { status: "interrupted" });

  const failing = new RecordingInvoker();
  failing.error = new Error("provider failed");
  const { runner: failingRunner } = runner(failing);
  await assert.rejects(failingRunner.execute(task, options), /provider failed/);
});

test("deep agent invoker converts messages and forwards the thread config", async () => {
  const calls: Array<{ input: { messages: unknown[] } | null; config: unknown }> = [];
  const agent: DeepAgentLike = {
    invoke: async (input, config) => {
      calls.push({ input, config });
      return { messages: [{ content: [{ type: "text", text: "ok" }] }] };
    },
  };
  const invoker = createDeepAgentInvoker(agent);
  const result = await invoker.invoke({
    messages: [{ role: "user", content: "hello" }],
    threadId: "thread-9",
    signal: new AbortController().signal,
    recursionLimit: 5,
  });
  assert.deepEqual(result, { messages: [{ content: [{ type: "text", text: "ok" }] }] });
  assert.equal(calls[0]?.config && typeof calls[0].config === "object" ? "configurable" in calls[0].config : false, true);
});

test("agent runner reserves budget before dispatch and settles reported usage", async () => {
  const invoker = new RecordingInvoker();
  invoker.response = { messages: [{ content: "ok", usage_metadata: { input_tokens: 5, output_tokens: 7 } }] };
  const outputs = new MemoryOutputStore();
  const budget = new BudgetLedger({ maxTokens: 10_000 });
  const agentRunner = new AgentRunner({ database: StateDatabase.open(":memory:"), invoker, outputs, payloadLoader: async () => "task", budget, maxOutputTokens: 100 });
  await agentRunner.execute(task, options);
  const snapshot = budget.snapshot();
  assert.equal(snapshot.settledTokens, 12);
  assert.equal(snapshot.reservedTokens, 0);
});

test("agent runner refuses to dispatch when the budget cannot cover the request", async () => {
  const invoker = new RecordingInvoker();
  const budget = new BudgetLedger({ maxTokens: 1 });
  const agentRunner = new AgentRunner({
    database: StateDatabase.open(":memory:"),
    invoker,
    outputs: new MemoryOutputStore(),
    payloadLoader: async () => "task",
    budget,
    maxOutputTokens: 100,
  });
  await assert.rejects(
    agentRunner.execute(task, options),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "BUDGET_EXHAUSTED",
  );
  assert.equal(invoker.requests.length, 0);
});

test("output-store failures reuse the durable result without another invocation", async () => {
  const database = StateDatabase.open(":memory:");
  const invoker = new RecordingInvoker();
  const stored = new MemoryOutputStore();
  let fail = true;
  const outputs = {
    get: (ref: string) => stored.get(ref),
    put: async (content: string, metadata: Readonly<Record<string, unknown>>) => {
      if (fail) { fail = false; throw new Error("disk unavailable"); }
      return stored.put(content, metadata);
    },
  };
  const makeRunner = () => new AgentRunner({ database, invoker, outputs, payloadLoader: async () => "same input" });
  await assert.rejects(makeRunner().execute(task, options), /disk unavailable/);
  const result = await makeRunner().execute(task, options);
  assert.equal(result.status, "complete");
  assert.equal(invoker.requests.length, 1);
  assert.equal(database.getExecution(task.stepKey)?.resultJson !== null, true);
  database.close();
});

test("unknown execution state stops retries and retains unknown provider costs", async () => {
  const database = StateDatabase.open(":memory:");
  const invoker = new RecordingInvoker();
  invoker.error = new Error("response lost");
  const budget = new BudgetLedger({ maxTokens: 10_000 });
  const agentRunner = new AgentRunner({ database, invoker, budget, maxOutputTokens: 100,
    outputs: new MemoryOutputStore(), payloadLoader: async () => "same input" });
  await assert.rejects(agentRunner.execute(task, options), /response lost/);
  assert.ok(budget.snapshot().unknownTokens > 0);
  await assert.rejects(agentRunner.execute(task, options), /needs recovery/);
  assert.equal(invoker.requests.length, 1);
  database.close();
});

test("reusing a step key with a changed payload is rejected before dispatch", async () => {
  const database = StateDatabase.open(":memory:");
  const invoker = new RecordingInvoker();
  const outputs = new MemoryOutputStore();
  await new AgentRunner({ database, invoker, outputs, payloadLoader: async () => "first" }).execute(task, options);
  await assert.rejects(new AgentRunner({ database, invoker, outputs, payloadLoader: async () => "changed" }).execute(task, options), /changed its request/);
  assert.equal(invoker.requests.length, 1);
  database.close();
});

test("a session that lost its SDK checkpoints cannot silently start the next phase", async () => {
  const database = StateDatabase.open(":memory:");
  const recording = new RecordingInvoker();
  let lost = false;
  const invoker: AgentInvoker = {
    invoke: request => recording.invoke(request),
    inspect: async () => lost || recording.requests.length === 0 ? { status: "missing" }
      : { status: "ended", checkpointRef: "checkpoint-1", output: recording.response },
  };
  const agentRunner = new AgentRunner({ database, invoker, outputs: new MemoryOutputStore(), payloadLoader: async () => "same input" });
  await agentRunner.execute(task, options);
  lost = true;
  await assert.rejects(agentRunner.execute({ ...task, stepKey: "run-1:task-1:r1:trace:b1", phase: "trace" }, options), /checkpoints are missing/);
  assert.equal(recording.requests.length, 1);
  database.close();
});

for (const finishReason of ["length", "max_tokens"]) {
  test(`truncated output (${finishReason}) is persisted as incomplete and cannot be replayed as success`, async () => {
    const database = StateDatabase.open(":memory:");
    try {
      const invoker = new RecordingInvoker();
      invoker.response = { messages: [{ content: "", response_metadata: finishReason === "length"
        ? { finish_reason: finishReason } : { stop_reason: finishReason },
        usage_metadata: { input_tokens: 79_275, output_tokens: 8192, output_token_details: { reasoning: 8192 } } }] };
      const outputs = new MemoryOutputStore();
      const agentRunner = new AgentRunner({ database, invoker, outputs, payloadLoader: async () => "same input" });
      const check = (error: unknown) => {
        assert.ok(error instanceof PluginError);
        assert.equal(error.code, "PROVIDER_OUTPUT_TRUNCATED");
        assert.equal(error.retryable, false);
        assert.equal(error.details?.reasoningTokens, 8192);
        assert.match(error.message, /截断.*8192/);
        return true;
      };
      await assert.rejects(agentRunner.execute(task, options), check);
      await assert.rejects(agentRunner.execute(task, options), check);
      assert.equal(invoker.requests.length, 1);
      const stored = JSON.parse(database.getExecution(task.stepKey)!.resultJson!);
      assert.equal(stored.finishReason, finishReason);
      assert.equal(stored.text, "");
    } finally { database.close(); }
  });
}

test("complete output preserves finish and reasoning metadata", async () => {
  const invoker = new RecordingInvoker();
  invoker.response = { messages: [{ content: "{}", response_metadata: { finish_reason: "stop",
    usage: { completion_tokens_details: { reasoning_tokens: 7216 } } },
    usage_metadata: { input_tokens: 68_428, output_tokens: 8192 } }] };
  const { runner: agentRunner, outputs } = runner(invoker);
  const result = await agentRunner.execute(task, options);
  const stored = JSON.parse((await outputs.get(result.outputRef!))!);
  assert.equal(stored.finishReason, "stop");
  assert.equal(stored.reasoningTokens, 7216);
  assert.equal(stored.text, "{}");
});
