import assert from "node:assert/strict";
import test from "node:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { BudgetedChatModel } from "../src/models/budgeted-chat-model.js";
import { PluginError } from "@arkreverse/plugin-sdk";
import { AgentRunner, BudgetLedger, MemoryOutputStore, StateDatabase, createDeepAgentInvoker,
  createSecurityAgent, harnessProfileKey, type CreateSecurityAgentOptions } from "../src/index.js";

class RecordingModel extends BaseChatModel {
  boundTools: string[] = [];
  calls = 0;
  readonly seenMessages: BaseMessage[][] = [];
  readonly #identifier: string;
  readonly #name: string;

  constructor(identifier = "gpt-security-test", name = "ChatOpenAI") {
    super({});
    this.#identifier = identifier;
    this.#name = name;
  }

  override getName(): string {
    return this.#name;
  }

  override _llmType(): string {
    return "recording";
  }

  get model_name(): string {
    return this.#identifier;
  }

  override bindTools(tools: Parameters<NonNullable<BaseChatModel["bindTools"]>>[0]): this {
    this.boundTools = tools
      .map(tool => (tool as { readonly name?: string }).name)
      .filter((name): name is string => typeof name === "string");
    return this;
  }

  override async _generate(messages: BaseMessage[]): Promise<{
    generations: Array<{ text: string; message: AIMessage }>;
    llmOutput: Record<string, never>;
  }> {
    this.calls += 1;
    this.seenMessages.push(messages);
    const message = Object.assign(new AIMessage("done"), {
      usage_metadata: { input_tokens: 5, output_tokens: 7, total_tokens: 12 },
    });
    return { generations: [{ text: "done", message }], llmOutput: {} };
  }
}

async function boundToolsFor(
  model: RecordingModel,
  options: Omit<CreateSecurityAgentOptions, "model">,
): Promise<string[]> {
  const agent = createSecurityAgent({ model, ...options });
  await agent.invoke({ messages: [new HumanMessage("hello")] });
  return [...model.boundTools].sort();
}

test("security agent exposes only the read/scratch filesystem surface", async () => {
  const model = new RecordingModel();
  const tools = await boundToolsFor(model, {});
  assert.deepEqual(tools, ["edit_file", "glob", "grep", "ls", "read_file", "write_file"]);
  assert.equal(tools.includes("task"), false);
  assert.equal(tools.includes("delete"), false);
  assert.equal(tools.includes("execute"), false);
});

test("budget middleware works with the real Deep Agents model/tool binding", async () => {
  const model = new RecordingModel("gpt-security-budget-integration");
  const budget = new BudgetLedger({ maxTokens: 100_000 });
  const agent = createSecurityAgent({ model, budget, maxOutputTokens: 100 });
  await agent.invoke({ messages: [new HumanMessage("hello")] });
  assert.equal(model.calls, 1);
  assert.equal(model.boundTools.includes("read_file"), true);
  assert.equal(budget.snapshot().settledTokens, 12);
  assert.equal(budget.snapshot().reservedTokens, 0);
});

test("chat budget estimates content tokens rather than treating serialized bytes as tokens", async () => {
  const model = new RecordingModel("budget-actual-content"), ledger = new BudgetLedger({ maxTokens: 20_000 });
  await new BudgetedChatModel(model, ledger, { maxOutputTokens: 1000 }).invoke([new HumanMessage("A".repeat(24_000))]);
  assert.equal(model.calls, 1); assert.equal(ledger.snapshot().settledTokens, 12);
});

test("Agents sharing a stateless provider keep separate conversation checkpoints and usage", async () => {
  const model = new RecordingModel("agent-context-isolation"), checkpointer = new MemorySaver();
  const aUsage = new BudgetLedger({}), bUsage = new BudgetLedger({});
  const a = createSecurityAgent({ model, checkpointer, budget: aUsage }), b = createSecurityAgent({ model, checkpointer, budget: bUsage });
  await a.invoke({ messages: [new HumanMessage("only-agent-a-fact")] }, { configurable: { thread_id: "agent-a" } });
  await b.invoke({ messages: [new HumanMessage("only-agent-b-fact")] }, { configurable: { thread_id: "agent-b" } });
  await a.invoke({ messages: [new HumanMessage("continue-agent-a")] }, { configurable: { thread_id: "agent-a" } });
  const last = JSON.stringify(model.seenMessages.at(-1));
  assert.match(last, /only-agent-a-fact/); assert.doesNotMatch(last, /only-agent-b-fact/);
  assert.equal(aUsage.snapshot().settledTokens, 24); assert.equal(bUsage.snapshot().settledTokens, 12);
});

test("budget middleware stops a Deep Agents call before the provider is invoked", async () => {
  const model = new RecordingModel("gpt-security-budget-exhausted");
  const agent = createSecurityAgent({ model, budget: new BudgetLedger({ maxTokens: 1 }) });
  await assert.rejects(agent.invoke({ messages: [new HumanMessage("hello")] }), /budget cannot cover/i);
  assert.equal(model.calls, 0);
});

test("runner and SDK middleware share a budget without charging one call twice", async () => {
  const model = new RecordingModel("gpt-security-shared-budget");
  const budget = new BudgetLedger({ maxTokens: 100_000 });
  const database = StateDatabase.open(":memory:");
  try {
    const runner = new AgentRunner({ database, budget, outputs: new MemoryOutputStore(), payloadLoader: async () => "task",
      invoker: createDeepAgentInvoker(createSecurityAgent({ model, budget, maxOutputTokens: 100 })) });
    await runner.execute({ stepKey: "run:task:r1:discover:b1", componentTaskId: "task", snapshotId: "snapshot",
      phase: "discover", role: "component", payloadRef: "payload" },
    { sessionId: "session", threadId: "thread", signal: new AbortController().signal });
    assert.equal(budget.snapshot().settledTokens, 12);
    assert.equal(budget.snapshot().reservedTokens, 0);
  } finally { database.close(); }
});

test("SDK internal model calls such as summarization cannot bypass the run budget", async () => {
  const model = new RecordingModel("gpt-security-internal-budget");
  Object.defineProperty(model, "profile", { value: { maxInputTokens: 2000 } });
  const budget = new BudgetLedger({ maxTokens: 1_000_000 });
  const agent = createSecurityAgent({ model, budget, maxOutputTokens: 100 });
  await agent.invoke({ messages: Array.from({ length: 40 }, (_, index) => index % 2 ? new AIMessage("notes ".repeat(100)) : new HumanMessage("earlier tool evidence ".repeat(100))) });
  assert.ok(model.calls >= 2, "SDK summary and analysis must both call the model");
  assert.equal(budget.snapshot().settledTokens, model.calls * 12);
});

test("filesystem allowlists and exclusions are enforced", async () => {
  const restricted = new RecordingModel("gpt-security-restricted");
  const tools = await boundToolsFor(restricted, {
    filesystemTools: ["read_file", "ls", "glob", "grep"],
    excludedTools: ["glob"],
  });
  assert.deepEqual(tools, ["grep", "ls", "read_file"]);
});

test("unidentifiable models are rejected before creating an agent", () => {
  const model = new RecordingModel("custom-model", "RecordingModel");
  assert.equal(harnessProfileKey(model), null);
  assert.throws(
    () => createSecurityAgent({ model }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});

test("profile keys must match the model identity and stay consistent", () => {
  const model = new RecordingModel("gpt-security-mismatch");
  assert.throws(
    () => createSecurityAgent({ model, profileKey: "openai:other-model" }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  createSecurityAgent({ model });
  assert.throws(
    () => createSecurityAgent({ model, filesystemTools: ["read_file", "ls"] }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => createSecurityAgent({ model, excludedTools: ["read_file"] }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});
