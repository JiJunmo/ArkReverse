import assert from "node:assert/strict";
import test from "node:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCoverage } from "@arkreverse/plugin-sdk";
import {
  AnalysisMemory,
  StateDatabase,
  SUMMARY_REQUEST_MARKER,
  createRun,
  createSecurityAgent,
  digest,
  parseModelProfile,
  type SummaryV1,
} from "../src/index.js";
import { AnalysisTools } from "../src/tools/analysis-tools.js";

function testProfile(contextWindow: number) {
  return parseModelProfile({
    id: `p-${contextWindow}`,
    revision: 1,
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:1/v1",
    modelId: `model-${contextWindow}`,
    credentialRef: "cred-1",
    contextWindow,
    capabilities: { tools: true, streaming: true },
  });
}

function setupMemory(contextWindow: number, taskId = "component-a") {
  const db = StateDatabase.open(":memory:");
  const profile = testProfile(contextWindow);
  createRun(db, {
    runId: "run-1",
    projectId: "proj-1",
    snapshotId: "snap-1",
    runConfigHash: "cfg-1",
    components: [{ taskId, componentId: "comp-1" }],
  });
  const memory = new AnalysisMemory({
    database: db,
    runId: "run-1",
    taskId,
    componentTaskId: taskId,
    snapshotId: "snap-1",
    runConfigHash: "cfg-1",
    profile,
    promptVersion: "v-test",
    entry: { name: "EntryAbility", permissions: [] },
  });
  const evHash = digest("initial-source");
  db.recordEvidence({
    evidenceId: "ev-seed",
    runId: "run-1",
    taskId,
    phase: "discover",
    tool: "arkreverse_get_function",
    args: {},
    hash: evHash,
    content: "initial-source",
    coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
  });
  memory.begin(
    { stepKey: `${taskId}:r1:discover:b1`, componentTaskId: taskId, snapshotId: "snap-1", role: "component", phase: "discover", payloadRef: "payload-1" },
    JSON.stringify({ phase: "discover", roundNo: 1, instruction: "discover", riskIds: [], pendingWork: ["pending-seed"] }),
    { sessionId: `sess-${taskId}`, threadId: `thread-${taskId}` },
  );
  return { db, memory, profile };
}

class CapturingSummaryModel extends BaseChatModel {
  readonly requests: BaseMessage[][] = [];
  readonly summaryPrompts: string[] = [];
  summaries = 0;
  failFirstSummary = false;
  toolTurnCount = 0;
  readonly onToolTurn?: (() => void) | undefined;
  readonly summaryFactory: () => SummaryV1;

  constructor(options: {
    readonly summaryFactory: () => SummaryV1;
    readonly failFirstSummary?: boolean;
    readonly onToolTurn?: () => void;
    readonly modelId?: string;
    readonly contextWindow?: number;
  }) {
    super({});
    this.summaryFactory = options.summaryFactory;
    this.failFirstSummary = options.failFirstSummary ?? false;
    this.onToolTurn = options.onToolTurn;
    this.model_name = options.modelId ?? "capturing-model";
    this.#maxInputTokens = options.contextWindow ?? 128_000;
  }

  readonly model_name: string;
  readonly #maxInputTokens: number;

  override getName() { return "ChatOpenAI"; }
  override _llmType() { return "capturing-summary-test"; }
  get profile() { return { maxInputTokens: this.#maxInputTokens }; }
  override bindTools(): this { return this; }

  override async _generate(messages: BaseMessage[]) {
    this.requests.push(messages);
    const prompt = messages[0]?.text ?? "";
    if (messages.length === 1 && prompt.startsWith(SUMMARY_REQUEST_MARKER)) {
      this.summaries++;
      this.summaryPrompts.push(prompt);
      const tail = prompt.split("Summary validation identities (authoritative):\n")[1]!.split("\nPrevious summary failed")[0]!;
      const identities = JSON.parse(tail) as { requiredRetainedIds: string[]; requiredSourceRefs: string[] };
      const shouldFail = this.failFirstSummary && this.summaries === 1;
      const content = JSON.stringify({
        ...this.summaryFactory(),
        retainedIds: shouldFail ? [] : identities.requiredRetainedIds,
        sourceRefs: identities.requiredSourceRefs,
      });
      const message = Object.assign(new AIMessage(content), {
        usage_metadata: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
      });
      return { generations: [{ text: content, message }] };
    }

    if (this.onToolTurn && this.toolTurnCount === 0) {
      this.toolTurnCount++;
      this.onToolTurn();
      const message = Object.assign(new AIMessage({
        content: "",
        tool_calls: [{ id: "call_ping_1", name: "ping_probe", args: { value: "step1" }, type: "tool_call" }],
      }), { usage_metadata: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } });
      return { generations: [{ text: "", message }] };
    }

    const message = Object.assign(new AIMessage("done"), {
      usage_metadata: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    });
    return { generations: [{ text: "done", message }] };
  }
}

function systemTextOf(messages: readonly BaseMessage[]): string {
  const sys = messages.find(m => SystemMessage.isInstance(m));
  assert.ok(sys, "Expected SystemMessage in model request");
  return typeof sys.content === "string" ? sys.content : JSON.stringify(sys.content);
}

test("128k context window does not prematurely compact at ~40k tokens and compacts above ~65% of available budget", async () => {
  const { db, memory } = setupMemory(128_000, "compaction-128k");
  try {
    const model = new CapturingSummaryModel({
      summaryFactory: () => memory.snapshot().summary,
      modelId: "cap-128k",
      contextWindow: 128_000,
    });
    const agent = createSecurityAgent({ model, memory, checkpointer: new MemorySaver() });

    // ~40k tokens (~160k ASCII chars) must NOT trigger compaction on a 128k context window (previously triggered at ~27k raw!).
    const mediumHistory = Array.from({ length: 16 }, (_, i) =>
      i % 2 ? new AIMessage("obs " + "a".repeat(10_000)) : new HumanMessage("mat " + "b".repeat(10_000)));
    await agent.invoke({ messages: mediumHistory }, { configurable: { thread_id: "thread-medium-128k" } });
    assert.equal(model.summaries, 0, "Should not compact at ~40k tokens for 128k window");

    // ~85k tokens (~340k ASCII chars) exceeds ~65% of available 117.7k (~76.5k) and triggers compaction.
    const largeHistory = Array.from({ length: 34 }, (_, i) =>
      i % 2 ? new AIMessage("obs " + "c".repeat(10_000)) : new HumanMessage("mat " + "d".repeat(10_000)));
    await agent.invoke({ messages: largeHistory }, { configurable: { thread_id: "thread-large-128k" } });
    assert.ok(model.summaries >= 1, "Should compact when exceeding ~65% of available 128k budget");
  } finally { db.close(); }
});

test("SystemMessage prefix stays byte-identical across uncompacted tool turns and refreshes after compaction", async () => {
  const { db, memory } = setupMemory(20_000, "cache-stability");
  try {
    const ping = tool(async ({ value }: { value: string }) => {
      // Mutate dynamic memory state during a tool call; must NOT break prefix stability until compaction.
      memory.recordVisitedTarget({ tool: "arkreverse_get_function", target: `fn:${value}` });
      memory.stageProgress({ notes: [{ claim: "mid-turn fact", evidenceIds: ["ev-seed"], scope: "test" }] });
      return JSON.stringify({ ok: true, value });
    }, {
      name: "ping_probe",
      description: "Mutate memory state in tool call",
      schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    }) as unknown as StructuredToolInterface;

    const model = new CapturingSummaryModel({
      summaryFactory: () => memory.snapshot().summary,
      modelId: "cache-stable-20k",
      contextWindow: 20_000,
      onToolTurn: () => {},
    });
    const agent = createSecurityAgent({ model, memory, tools: [ping], checkpointer: new MemorySaver() });

    // Small uncompacted invocation with 1 tool turn -> 2 analysis requests with identical SystemMessage.
    await agent.invoke({ messages: [new HumanMessage("run step")] }, { configurable: { thread_id: "thread-cache-1" } });
    assert.equal(model.summaries, 0);
    assert.equal(model.requests.length, 2);
    assert.equal(
      systemTextOf(model.requests[0]!),
      systemTextOf(model.requests[1]!),
      "SystemMessage must stay byte-for-byte identical across uncompacted turns for KV cache hits",
    );
    // The mid-turn mutation WAS persisted in SQLite, just held out of SystemMessage prefix until compaction/new phase.
    assert.equal(memory.snapshot().visitedTargets.length, 1);

    // Next invoke forces compaction; post-compaction SystemMessage MUST refresh and include the mutated fact!
    const triggerCompaction = Array.from({ length: 48 }, (_, i) =>
      i % 2 ? new AIMessage("x".repeat(1_000)) : new HumanMessage("y".repeat(1_000)));
    await agent.invoke({ messages: triggerCompaction }, { configurable: { thread_id: "thread-cache-2" } });
    assert.ok(model.summaries >= 1);
    const postCompactionSys = systemTextOf(model.requests.at(-1)!);
    assert.match(postCompactionSys, /mid-turn fact/);
  } finally { db.close(); }
});

test("summary validation retry prompt includes exact failure details instead of generic message", async () => {
  const { db, memory } = setupMemory(20_000, "summary-repair");
  try {
    const model = new CapturingSummaryModel({
      summaryFactory: () => memory.snapshot().summary,
      failFirstSummary: true,
      modelId: "summary-repair-20k",
      contextWindow: 20_000,
    });
    const agent = createSecurityAgent({ model, memory, checkpointer: new MemorySaver() });
    const history = Array.from({ length: 48 }, (_, i) =>
      i % 2 ? new AIMessage("x".repeat(1_000)) : new HumanMessage("y".repeat(1_000)));
    await agent.invoke({ messages: history }, { configurable: { thread_id: "thread-repair" } });

    assert.equal(model.summaries, 2);
    assert.match(model.summaryPrompts[1]!, /Previous summary failed validation: Summary failed validation: retained-id-missing:/);
  } finally { db.close(); }
});

test("AnalysisTools caches identical host reads, sanitizes giant navigation/origins blobs, skips disasm continuations, clips disasm cleanly, and soft-guards trace tools in discover", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arkreverse-tools-hardening-"));
  const db = StateDatabase.open(join(dir, "state.sqlite"));
  try {
    createRun(db, {
      runId: "run-1",
      projectId: "proj-1",
      snapshotId: "snap-1",
      runConfigHash: "cfg-1",
      components: [{ taskId: "task-1", componentId: "comp-1" }],
    });
    const profile = testProfile(128_000);
    const memory = new AnalysisMemory({
      database: db,
      runId: "run-1",
      taskId: "task-1",
      componentTaskId: "task-1",
      snapshotId: "snap-1",
      runConfigHash: "cfg-1",
      profile,
      promptVersion: "v-test",
    });

    const hostCalls: string[] = [];
    const complete: ToolCoverage = { complete: true, truncated: false, nextCursor: null, gaps: [] };
    const bigDisasmInstructions = Array.from({ length: 160 }, (_, pc) => ({
      pc,
      opcode: { name: "CALLARG1_IMM8_V8" },
      text: `call very_long_instruction_description_${pc}_${"k".repeat(120)}`,
    }));
    const tools = new AnalysisTools({
      port: {
        invoke: async (name, args) => {
          hostCalls.push(`${name}:${JSON.stringify(args)}`);
          if (name === "arkreverse_get_function") {
            return {
              schemaVersion: 1,
              snapshotId: "snap-1",
              queryKey: name,
              evidence: [],
              coverage: complete,
              data: {
                sourceId: "src-1",
                filename: "Big.ts",
                content: "export function foo() { return 1; }\n".repeat(400),
                navigation: { huge: "n".repeat(100_000) },
                mapping: {},
                quality: "high",
                diagnostics: [],
              },
            };
          }
          if (name === "arkreverse_get_source_file") {
            return {
              schemaVersion: 1,
              snapshotId: "snap-1",
              queryKey: name,
              evidence: [],
              coverage: complete,
              data: {
                sourceId: "src-file-1",
                logicalPath: "ets/BigFile.ts",
                identity: {},
                text: "const x = 1;\n".repeat(1000),
                functions: [],
                origins: [{ giant: "o".repeat(80_000) }],
                coverage: complete,
                diagnostics: [],
              },
            };
          }
          return {
            schemaVersion: 1,
            snapshotId: "snap-1",
            queryKey: name,
            evidence: [],
            coverage: { complete: false, truncated: true, nextCursor: "160", gaps: [] },
            data: {
              artifactId: "art-1",
              functionEntityKey: "fn-1",
              displayName: "foo",
              logicalPath: "ets/BigFile.ts",
              instructions: bigDisasmInstructions,
              page: { offset: 0, returned: 160, hasMore: true },
            },
          };
        },
      },
      database: db,
      context: { projectHandle: "proj-1", attachmentEpoch: "ep-1", snapshotId: "snap-1", storageRoot: dir },
      runId: "run-1",
      taskId: "task-1",
      signal: new AbortController().signal,
      memory,
    });

    tools.begin("discover", "step-1", 1);
    const list = tools.tools();
    const getFn = list.find(t => t.name === "arkreverse_get_function")!;
    const getSrc = list.find(t => t.name === "arkreverse_get_source_file")!;
    const getDis = list.find(t => t.name === "arkreverse_get_disassembly")!;
    const recTrace = list.find(t => t.name === "security_record_trace")!;
    const recFinding = list.find(t => t.name === "security_record_finding")!;

    // 1. Paging the same function / source file hits host only once per unique entity, and strips navigation / oversized origins from tool_evidence.
    const fnRes1 = JSON.parse(String(await getFn.invoke({ functionEntityKey: "fn-1", offset: 0, limit: 6000 })));
    const fnRes2 = JSON.parse(String(await getFn.invoke({ functionEntityKey: "fn-1", offset: 6000, limit: 6000 })));
    assert.equal(hostCalls.filter(c => c.startsWith("arkreverse_get_function")).length, 1);
    assert.equal(fnRes1.evidence[0].evidenceId, fnRes2.evidence[0].evidenceId);
    const storedFn = JSON.parse(db.evidence("run-1", fnRes1.evidence[0].evidenceId)!.content);
    assert.equal(storedFn.navigation, undefined);

    const srcRes1 = JSON.parse(String(await getSrc.invoke({ fileId: "src-file-1", offset: 0, limit: 6000 })));
    const srcRes2 = JSON.parse(String(await getSrc.invoke({ fileId: "src-file-1", offset: 6000, limit: 6000 })));
    assert.equal(hostCalls.filter(c => c.startsWith("arkreverse_get_source_file")).length, 1);
    const storedSrc = JSON.parse(db.evidence("run-1", srcRes1.evidence[0].evidenceId)!.content);
    assert.equal(storedSrc.origins, undefined);
    assert.equal(storedSrc.originsOmitted, true);
    assert.equal(srcRes2.data.offset, 6000);

    // 2. Identical view call adds duplicate-call note without re-invoking host.
    const dupFn = JSON.parse(String(await getFn.invoke({ functionEntityKey: "fn-1", offset: 0, limit: 6000 })));
    assert.match(dupFn.note ?? "", /Duplicate tool call/);
    assert.equal(hostCalls.filter(c => c.startsWith("arkreverse_get_function")).length, 1);

    // 3. Disassembly with nextCursor != null does NOT pollute pendingWork, and oversized instructions clip cleanly to structured data.
    const disRes = JSON.parse(String(await getDis.invoke({ functionEntityKey: "fn-1", offset: 0, limit: 160 })));
    assert.equal(disRes.clipped, true);
    assert.equal(disRes.preview, undefined);
    assert.ok(Array.isArray(disRes.data?.instructions) && disRes.data.instructions.length < 160);
    assert.equal(disRes.data.totalInstructions, 160);
    assert.equal(tools.pendingWork().length, 0);

    // 4. Disassembly nudge appears on 3rd disassembly call in discover when 0 risks are recorded.
    await getDis.invoke({ functionEntityKey: "fn-1", offset: 1, limit: 20 });
    const disNudge = JSON.parse(String(await getDis.invoke({ functionEntityKey: "fn-1", offset: 2, limit: 20 })));
    assert.match(disNudge.note ?? "", /security_record_risk/);

    // 5. Soft phase mismatch returns JSON instead of crashing discover.
    const traceMismatch = JSON.parse(String(await recTrace.invoke({
      traceId: "t-1",
      riskIds: ["r-1"],
      steps: [{ artifactId: "art-1", functionEntityKey: "fn-1", pc: 1, description: "d" }],
      conclusion: "c",
      evidence: fnRes1.evidence,
    })));
    assert.equal(traceMismatch.recorded, false);
    assert.match(traceMismatch.reason, /only allowed during trace/);

    const findingMismatch = JSON.parse(String(await recFinding.invoke({
      findingId: "f-1",
      title: "t",
      rootCauseLocation: "fn-1@1",
      missingControl: "mc",
      impactBoundary: "ib",
      rootCause: "rc",
      impact: "im",
      traceIds: ["t-1"],
      evidence: fnRes1.evidence,
    })));
    assert.equal(findingMismatch.recorded, false);
    assert.match(findingMismatch.reason, /only allowed during trace/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
