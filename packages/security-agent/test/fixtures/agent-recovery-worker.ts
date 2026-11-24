import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { AgentRunner, DatabaseOutputStore, JsonRoundAgent, SessionRegistry, StateDatabase, createDeepAgentInvoker,
  createRun, createSecurityAgent, openCheckpointStore, runComponentLoop } from "../../src/index.js";

const [directory, boundary] = process.argv.slice(2);
if (directory === undefined) throw new Error("Missing recovery test directory");
const batchMarker = join(directory, "multi-batch");
if (boundary === "trace-batch-receipt") writeFileSync(batchMarker, "7");
const riskCount = existsSync(batchMarker) ? 7 : 1;
async function stopAt(name: string): Promise<void> {
  if (boundary !== name) return;
  process.send?.({ boundary: name });
  await new Promise<void>(() => {});
}

class RecoveryModel extends BaseChatModel {
  constructor() { super({}); }
  override getName(): string { return "ChatOpenAI"; }
  get model_name(): string { return "gpt-process-recovery-test"; }
  override _llmType(): string { return "recovery-test"; }
  override bindTools(): this { return this; }
  override async _generate(messages: Parameters<BaseChatModel["_generate"]>[0]) {
    const prompt = String(messages.filter(message => message instanceof HumanMessage).at(-1)?.content);
    const input = JSON.parse(prompt.slice(prompt.indexOf('{"phase":'))) as { phase: string; roundNo: number; riskIds?: string[]; batchNo?: number };
    appendFileSync(join(directory!, "model-calls.txt"), `${input.phase}:${input.roundNo}\n`);
    if (input.phase === "discover" && input.roundNo === 1) await stopAt("sdk-pending");
    const content = JSON.stringify({ candidates: input.phase === "discover" && input.roundNo === 1 ? Array.from({ length: riskCount }, (_, index) => ({
      artifactId: "artifact", functionEntityKey: "EntryAbility:onCreate", pc: 16 + index, operationKind: "file-read", dataRole: "read",
    })) : [], validSearch: true, pendingWork: [], ...(input.phase === "trace" ? {
      completedRiskIds: input.riskIds ?? [], findings: [],
      traces: input.riskIds?.length ? [{ traceId: "trace-1", riskIds: input.riskIds, steps: [{ artifactId: "artifact",
        functionEntityKey: "EntryAbility:onCreate", pc: 16, description: "file read" }], conclusion: "No untrusted path demonstrated",
      evidence: [], counterEvidence: ["file name is a constant"] }] : [],
    } : {}) });
    return { generations: [{ text: content, message: new AIMessage(content) }], llmOutput: {} };
  }
}

const database = StateDatabase.open(join(directory, "state.sqlite"));
const checkpoints = openCheckpointStore(join(directory, "sdk.sqlite"));
try {
  const agent = createSecurityAgent({ model: new RecoveryModel(), checkpointer: checkpoints.saver });
  const invoker = createDeepAgentInvoker(agent);
  const outputs = new DatabaseOutputStore(database);
  const runner = new AgentRunner({ database, invoker: {
    ...invoker,
    invoke: async request => {
      const result = await invoker.invoke(request);
      if (request.stepKey === "run:task:r1:discover:b1") await stopAt("sdk-ended");
      return result;
    },
  }, payloadLoader: async ref => (await outputs.get(ref))!, outputs: {
    get: ref => outputs.get(ref),
    put: async (content, metadata) => {
      const output = await outputs.put(content, metadata);
      if (metadata.stepKey === "run:task:r1:discover:b1") await stopAt("output-store");
      return output;
    },
  } });
  if (database.getRun("run") === undefined) createRun(database, { runId: "run", projectId: "project", snapshotId: "snap",
    runConfigHash: "config", components: [{ taskId: "task", componentId: "EntryAbility" }] });
  const registry = new SessionRegistry();
  const roundAgent = new JsonRoundAgent({ runner, outputs, registry,
    identity: { snapshotId: "snap", modelProfileRevision: "model-1", promptVersion: "prompt-1" } });
  const result = await runComponentLoop({ database, runId: "run", taskId: "task", snapshotId: "snap", runConfigHash: "config",
    agent: {
      discover: async input => { if (input.roundNo === 2) await stopAt("round-commit"); return roundAgent.discover(input); },
      trace: async input => {
        if (input.roundNo === 1) await stopAt("discover-receipt");
        if (input.roundNo === 1 && input.batchNo === 2) await stopAt("trace-batch-receipt");
        return roundAgent.trace(input);
      },
    },
  });
  const state = await agent.getState({ configurable: { thread_id: registry.get("task:component")!.threadId } });
  const receipt = database.getReceipt("run:task:r1:discover:b1");
  if (await outputs.get(receipt!.outputRef!) === undefined) throw new Error("Accepted output did not survive reopening");
  process.stdout.write(JSON.stringify({ state: result.state, rounds: result.roundsCompleted,
    checkpointRef: receipt?.endCheckpointRef, outputRef: receipt?.outputRef,
    risks: database.getComponentRiskIds("task").length, events: database.listEvents("run").length,
    traces: database.listAnalysis("task").traces.length,
    humanMessages: state.values.messages.filter((message: unknown) => message instanceof HumanMessage).length }));
} finally {
  checkpoints.close();
  database.close();
  process.disconnect?.();
}
