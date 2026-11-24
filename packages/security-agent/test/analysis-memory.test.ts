import assert from "node:assert/strict";
import test from "node:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalysisMemory, StateDatabase, createRun, createSecurityAgent, digest, BudgetLedger,
  SUMMARY_REQUEST_MARKER, openCheckpointStore, type ModelProfile, type SummaryV1 } from "../src/index.js";

const profile: ModelProfile = { id: "profile", revision: 1, provider: "openai-compatible", modelId: "memory-test",
  credentialRef: "unused", contextWindow: 20_000, capabilities: { tools: true, streaming: true, usage: true, structuredOutput: false, tokenCounting: false },
  limits: { concurrency: 2 } };

function setup(taskId = "component-a", db = StateDatabase.open(":memory:")) {
  if (!db.getRun("run")) createRun(db, { runId: "run", projectId: "project", snapshotId: "snapshot", runConfigHash: "config",
    components: [{ taskId: "component-a", componentId: "AbilityA" }, { taskId: "component-b", componentId: "AbilityB" }] });
  const memory = new AnalysisMemory({ database: db, runId: "run", taskId, componentTaskId: taskId,
    snapshotId: "snapshot", runConfigHash: "config", profile, promptVersion: "test", entry: { name: taskId, permissions: ["caller-permission"] } });
  const evidenceId = `evidence-${taskId}`, hash = digest(`source-${taskId}`);
  db.recordEvidence({ evidenceId, hash, content: `source-${taskId}`, runId: "run", taskId, phase: "trace", tool: "arkreverse_get_function", args: {},
    coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] } });
  const seed = `${taskId}:seed`;
  db.recordIntent({ stepKey: seed, runId: "run", taskId, roundNo: 1, phase: "trace", snapshotId: "snapshot", runConfigHash: "config", startCheckpointRef: null });
  db.commitPhase({ taskId, candidates: [], traces: [{ traceId: `trace-${taskId}`, riskIds: [`risk-${taskId}`],
    steps: [{ artifactId: "artifact", functionEntityKey: `${taskId}:method`, pc: 16, description: "permission then file read" }],
    conclusion: `Conclusion specific to ${taskId}`, evidence: [{ evidenceId, hash }], counterEvidence: [`Guard specific to ${taskId}`] }],
    receipt: { stepKey: seed, outcome: "complete", outputRef: null, endCheckpointRef: null, revision: 1,
      coverage: { validSearch: true, pendingWork: [`unread-${taskId}`] } } });
  const phaseTask = { stepKey: `${taskId}:r2:trace:b1`, componentTaskId: taskId, snapshotId: "snapshot", role: "component" as const,
    phase: "trace" as const, payloadRef: "payload" };
  memory.begin(phaseTask, JSON.stringify({ phase: "trace", roundNo: 2, instruction: "test-trace-output-schema", riskIds: [`risk-${taskId}`], pendingWork: [`unread-${taskId}`] }),
    { sessionId: `session-${taskId}`, threadId: `thread-${taskId}` });
  return { db, memory };
}

class SummaryModel extends BaseChatModel {
  readonly requests: BaseMessage[][] = [];
  summaries = 0;
  constructor(readonly summary: () => SummaryV1, readonly failSummaries = false) { super({}); }
  override getName() { return "ChatOpenAI"; }
  override _llmType() { return "summary-test"; }
  get model() { return "security-memory-model"; }
  get profile() { return { maxInputTokens: profile.contextWindow }; }
  override bindTools(): this { return this; }
  override async _generate(messages: BaseMessage[]) {
    this.requests.push(messages);
    const prompt = messages[0]?.text ?? "";
    let content = "analysis done";
    if (messages.length === 1 && prompt.startsWith(SUMMARY_REQUEST_MARKER)) {
      this.summaries++;
      const tail = prompt.split("Summary validation identities (authoritative):\n")[1]!.split("\nPrevious summary failed")[0]!;
      const identities = JSON.parse(tail) as { requiredRetainedIds: string[]; requiredSourceRefs: string[] };
      content = this.failSummaries ? "invalid summary" : JSON.stringify({ ...this.summary(),
        retainedIds: identities.requiredRetainedIds, sourceRefs: identities.requiredSourceRefs });
    }
    const message = Object.assign(new AIMessage(content), { usage_metadata: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } });
    return { generations: [{ text: content, message }] };
  }
}

function history() {
  return Array.from({ length: 48 }, (_, index) => index % 2
    ? new AIMessage(`historical observation ${index} ${"x".repeat(1000)}`)
    : new HumanMessage(`historical material ${index} ${"y".repeat(1000)}`));
}

test("live domain memory survives real SDK compaction with validated summaries and original evidence", async () => {
  const { db, memory } = setup();
  const directory = await mkdtemp(join(tmpdir(), "ark-memory-checkpoint-"));
  let checkpoints = openCheckpointStore(join(directory, "sdk.sqlite"));
  try {
    const model = new SummaryModel(() => memory.snapshot().summary), usage = new BudgetLedger({});
    const agent = createSecurityAgent({ model, memory, budget: usage, checkpointer: checkpoints.saver });
    await agent.invoke({ messages: history() }, { configurable: { thread_id: "component-a" } });
    assert.ok(model.summaries >= 1, "The actual SDK summary path must execute");
    const final = JSON.stringify(model.requests.at(-1));
    assert.match(final, /arkreverse-analysis-memory/);
    assert.match(final, /risk-component-a/);
    assert.match(final, /Guard specific to component-a/);
    assert.match(final, /unread-component-a/);
    assert.match(final, /caller-permission/);
    assert.match(final, /test-trace-output-schema/);
    assert.ok(final.length < JSON.stringify(history()).length);
    const status = db.getDocument<Record<string, any>>("component-a:context-status")!;
    assert.ok(status.compactions >= 1);
    assert.equal(db.getDocument<Record<string, any>>(status.activeSummaryId)?.status, "validated");
    const manifest = db.getDocument<Record<string, any>>(`context:${status.contextId}`)!;
    assert.equal(manifest.kind, "analysis");
    assert.equal(manifest.manifest.sessionId, "session-component-a");
    assert.ok(manifest.toolNames.includes("read_file"));
    assert.ok(db.getOutput(status.contextId)?.includes("arkreverse-analysis-memory"));
    assert.ok(db.getOutput(`response:${status.contextId}`)?.includes("analysis done"));
    assert.equal(db.evidence("run", "evidence-component-a")?.content, "source-component-a");
    assert.equal(usage.snapshot().modelCalls, model.requests.length);
    const checkpoint = await agent.getState({ configurable: { thread_id: "component-a" } });
    const checkpointFiles = Object.keys((checkpoint.values as { files?: Record<string, unknown> }).files ?? {});
    assert.equal(checkpointFiles.some(path => path.startsWith("/conversation_history/")), false);
    const historyPaths = db.getDocument<string[]>("history:__index__") ?? [];
    assert.ok(historyPaths.some(path => path.startsWith("/conversation_history/")));
    assert.match(JSON.stringify(db.getDocument(`history:${historyPaths[0]}`)), /historical material 0/);
    checkpoints.close();
    checkpoints = openCheckpointStore(join(directory, "sdk.sqlite"));
    const restarted = createSecurityAgent({ model, memory, budget: usage, checkpointer: checkpoints.saver });
    const restored = await restarted.getState({ configurable: { thread_id: "component-a" } });
    assert.deepEqual(Object.keys((restored.values as { files?: Record<string, unknown> }).files ?? {}), checkpointFiles);
    assert.deepEqual(db.getDocument<string[]>("history:__index__"), historyPaths);
    await restarted.invoke({ messages: [new HumanMessage("Continue the current chain using original evidence")] }, { configurable: { thread_id: "component-a" } });
    assert.match(JSON.stringify(model.requests.at(-1)), /Guard specific to component-a/);
  } finally { checkpoints.close(); db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("oversized summary input rebuilds from durable facts without sending an oversized model request", async () => {
  const { db, memory } = setup();
  try {
    const model = new SummaryModel(() => memory.snapshot().summary);
    const agent = createSecurityAgent({ model, memory, checkpointer: new MemorySaver() });
    const oversized = Array.from({ length: 40 }, (_, index) => index % 2
      ? new AIMessage("untrusted historical material " + "x".repeat(8_000)) : new HumanMessage("older evidence " + "y".repeat(8_000)));
    await agent.invoke({ messages: oversized }, { configurable: { thread_id: "oversized-history" } });
    assert.equal(model.summaries, 0);
    assert.equal(memory.recoveryWork().length, 1);
    assert.match(JSON.stringify(model.requests.at(-1)), /test-trace-output-schema/);
    const status = db.getDocument<Record<string, any>>("component-a:context-status")!;
    assert.equal(db.getDocument<Record<string, any>>(status.activeSummaryId)?.status, "fallback");
    assert.equal(db.getDocument<Record<string, any>>(`context:${status.contextId}`)?.fits, true);
  } finally { db.close(); }
});

test("invalid summaries have one repair then deterministic recovery requiring fresh evidence", async () => {
  const { db, memory } = setup();
  try {
    const model = new SummaryModel(() => memory.snapshot().summary, true);
    const agent = createSecurityAgent({ model, memory, checkpointer: new MemorySaver() });
    await agent.invoke({ messages: history() }, { configurable: { thread_id: "component-a" } });
    assert.equal(model.summaries, 2);
    assert.equal(memory.recoveryWork().length, 1);
    const status = db.getDocument<Record<string, any>>("component-a:context-status")!;
    assert.equal(db.getDocument<Record<string, any>>(status.activeSummaryId)?.status, "fallback");
    assert.match(JSON.stringify(model.requests.at(-1)), /Guard specific to component-a/);
    memory.noteEvidenceRead("arkreverse_search");
    assert.equal(memory.recoveryWork().length, 1, "An index lookup is not a fresh source read");
    memory.noteEvidenceRead("arkreverse_get_function");
    assert.deepEqual(memory.recoveryWork(), []);
  } finally { db.close(); }
});

test("component memory lookup is scoped and reconstructed from durable receipts", () => {
  const { db, memory: a } = setup();
  try {
    const { memory: b } = setup("component-b", db);
    assert.doesNotMatch(JSON.stringify(a.snapshot()), /Guard specific to component-b/);
    assert.doesNotMatch(JSON.stringify(a.read("coverage")), /evidence-component-b/);
    assert.match(JSON.stringify(b.snapshot()), /Guard specific to component-b/);
    const a2 = new AnalysisMemory(a.options);
    a2.begin(a.active.task, JSON.stringify(a.active.payload), a.active);
    assert.deepEqual(a2.snapshot(), a.snapshot());
    assert.equal((a2.read("traces", 0, 1) as { total: number }).total, 1);
  } finally { db.close(); }
});
