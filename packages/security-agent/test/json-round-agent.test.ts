import assert from "node:assert/strict";
import test from "node:test";
import type { PhaseTask } from "@arkreverse/plugin-sdk";
import type { AgentExecutionOptions, AgentExecutionResult, AgentPort } from "@arkreverse/plugin-sdk/node";
import {
  JsonRoundAgent,
  MemoryOutputStore,
  SessionRegistry,
  parseModelOutput,
} from "../src/index.js";

const identity = { snapshotId: "snap-1", modelProfileRevision: "profile-1", promptVersion: "prompt-1" };
const candidate = {
  artifactId: "artifact-1",
  functionEntityKey: "EntryAbility:onCreate",
  pc: 16,
  operationKind: "file-read",
  dataRole: "read",
};

function output(text: string): string {
  return JSON.stringify({ stepKey: "x", phase: "discover", role: "component", text });
}

const validText = JSON.stringify({ candidates: [candidate], validSearch: true, pendingWork: [] });

class ScriptedRunner implements AgentPort {
  readonly tasks: PhaseTask[] = [];
  readonly prompts: string[] = [];
  readonly threads: string[] = [];
  readonly #outputs: MemoryOutputStore;
  response: string = output(validText);
  responses: string[] = [];

  constructor(outputs: MemoryOutputStore) {
    this.#outputs = outputs;
  }

  async execute(task: PhaseTask, options: AgentExecutionOptions): Promise<AgentExecutionResult> {
    this.tasks.push(task);
    this.threads.push(options.threadId);
    this.prompts.push((await this.#outputs.get(task.payloadRef)) ?? "");
    const stored = await this.#outputs.put(this.responses.shift() ?? this.response, { phase: task.phase });
    return { status: "complete", outputRef: stored.ref };
  }
}

function agent(runner: ScriptedRunner, outputs: MemoryOutputStore) {
  return new JsonRoundAgent({ runner, registry: new SessionRegistry(), outputs, identity });
}

test("json round agent parses discover candidates and keeps the snapshot", async () => {
  const outputs = new MemoryOutputStore();
  const runner = new ScriptedRunner(outputs);
  const result = await agent(runner, outputs).discover({
    runId: "run-1",
    taskId: "task-1",
    roundNo: 1,
    snapshotId: "snap-1",
    knownRiskIds: [],
    pendingWork: [],
  });
  assert.equal(result.validSearch, true);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]?.snapshotId, "snap-1");
  assert.match(runner.prompts[0] ?? "", /Return one JSON object/);
});

test("discover and trace share one component session thread", async () => {
  const outputs = new MemoryOutputStore();
  const runner = new ScriptedRunner(outputs);
  const roundAgent = agent(runner, outputs);
  await roundAgent.discover({
    runId: "run-1", taskId: "task-1", roundNo: 1, snapshotId: "snap-1", knownRiskIds: [], pendingWork: [],
  });
  runner.response = output(JSON.stringify({ candidates: [], validSearch: true, pendingWork: [], completedRiskIds: [], traces: [], findings: [] }));
  await roundAgent.trace({
    runId: "run-1", taskId: "task-1", roundNo: 1, snapshotId: "snap-1", riskIds: ["risk-1"],
  });
  assert.equal(runner.threads[0], runner.threads[1]);
  assert.match(runner.prompts[1] ?? "", /risk-1/);
});

test("trace output retains chains, findings and evidence without accepting model verification", () => {
  const evidence = [{ evidenceId: "source-1", hash: `sha256:${"a".repeat(64)}` }];
  const trace = { traceId: "trace-1", riskIds: ["risk-1"], steps: [{ ...candidate, description: "external input reaches a file read" }],
    conclusion: "untrusted file path", evidence, counterEvidence: ["sandbox limits the readable directories"] };
  const finding = { findingId: "finding-1", title: "Path traversal", status: "confirmed-dynamic",
    rootCauseLocation: "EntryAbility:onCreate@16", missingControl: "path containment", impactBoundary: "application files",
    rootCause: "untrusted path", impact: "file disclosure", preconditions: ["exported ability"], traceIds: ["trace-1"], evidence, counterEvidence: [] };
  const parsed = parseModelOutput(output(JSON.stringify({ candidates: [], validSearch: true, pendingWork: [],
    completedRiskIds: ["risk-1"], traces: [trace], findings: [finding] })), "snap-1", "trace");
  assert.deepEqual(parsed.traces?.[0]?.evidence, evidence);
  assert.equal(parsed.findings?.[0]?.status, "candidate");
  assert.deepEqual(parsed.findings?.[0]?.traceIds, ["trace-1"]);
  assert.throws(() => parseModelOutput(output(validText), "snap-1", "trace"), /traces|completedRiskIds/);
  assert.throws(() => parseModelOutput(output(JSON.stringify({ candidates: [], validSearch: true, pendingWork: [],
    traces: [], findings: [], completedRiskIds: ["risk-1"] })), "snap-1", "trace"), /missing chains/);
});

test("json round agent passes cancellation to the runner and does not parse interrupted output", async () => {
  const outputs = new MemoryOutputStore();
  const controller = new AbortController();
  const roundAgent = new JsonRoundAgent({ registry: new SessionRegistry(), outputs, identity, runner: {
    execute: async (_task, options) => {
      assert.equal(options.signal, controller.signal);
      controller.abort();
      return { status: "interrupted" };
    },
  } });
  await assert.rejects(roundAgent.discover({ runId: "run-1", taskId: "task-1", roundNo: 1, snapshotId: "snap-1",
    knownRiskIds: [], pendingWork: [], signal: controller.signal }), (error: unknown) => error instanceof Error && "code" in error && error.code === "CANCELLED");
});

test("json output accepts fenced responses and rejects invalid shapes", () => {
  const fenced = output("```json\n" + validText + "\n```");
  const parsed = parseModelOutput(fenced, "snap-1");
  assert.equal(parsed.candidates[0]?.pc, 16);
  assert.throws(() => parseModelOutput(output("not json"), "snap-1"), /not JSON|Agent/);
  assert.throws(
    () => parseModelOutput(output(JSON.stringify({ candidates: [{ ...candidate, operationKind: "exec" }], validSearch: true })), "snap-1"),
    /operationKind/,
  );
  assert.throws(
    () => parseModelOutput(output(JSON.stringify({ candidates: [] })), "snap-1"),
    /validSearch/,
  );
  assert.throws(
    () => parseModelOutput(output(JSON.stringify({ candidates: [{ ...candidate, pc: -1 }], validSearch: true })), "snap-1"),
    /pc/,
  );
});

test("invalid wallet-style operation names are repaired in a new durable step instead of replaying the same invalid output", async () => {
  const outputs = new MemoryOutputStore(), runner = new ScriptedRunner(outputs);
  runner.responses = [output(JSON.stringify({ candidates: [{ ...candidate, operationKind: "read-property-on-session-want-parameters" }], validSearch: true, pendingWork: [] })), output(validText)];
  const result = await agent(runner, outputs).discover({ runId: "run", taskId: "component", roundNo: 1, snapshotId: "snap-1", knownRiskIds: [], pendingWork: [] });
  assert.equal(result.candidates[0]?.operationKind, "file-read");
  assert.equal(runner.tasks.length, 2);
  assert.equal(runner.tasks[1]?.stepKey, `${runner.tasks[0]?.stepKey}:repair:1`);
  assert.match(runner.prompts[1]!, /unknown operationKind/);
  assert.match(runner.prompts[0]!, /permission-sensitive/);
  assert.equal(runner.threads[0], runner.threads[1]);
});

test("format correction is bounded and preserves cancellation", async () => {
  const outputs = new MemoryOutputStore(), runner = new ScriptedRunner(outputs);
  runner.response = output("not JSON");
  await assert.rejects(agent(runner, outputs).discover({ runId: "run", taskId: "component", roundNo: 1, snapshotId: "snap-1", knownRiskIds: [], pendingWork: [] }), /after 2 correction turns/);
  assert.equal(runner.tasks.length, 3);
});

test("trace batches use distinct durable keys and namespace model-local IDs", async () => {
  const outputs = new MemoryOutputStore(), runner = new ScriptedRunner(outputs), roundAgent = agent(runner, outputs);
  const results = [];
  for (const batchNo of [1, 2]) {
    runner.response = output(JSON.stringify({ candidates: [], validSearch: true, pendingWork: [], completedRiskIds: ["risk-1"],
      traces: [{ traceId: "trace-1", riskIds: ["risk-1"], steps: [{ ...candidate, description: "path" }], conclusion: "safe", evidence: [], counterEvidence: [] }], findings: [] }));
    results.push(await roundAgent.trace({ runId: "run", taskId: "component", roundNo: 1, snapshotId: "snap-1", riskIds: ["risk-1"], batchNo, batchCount: 2 }));
  }
  assert.match(runner.tasks[0]!.stepKey, /:b1$/);
  assert.match(runner.tasks[1]!.stepKey, /:b2$/);
  assert.notEqual(results[0]!.traces![0]!.traceId, results[1]!.traces![0]!.traceId);
  assert.equal(runner.threads[0], runner.threads[1]);
});

test("bounded pending-work projections cannot silently discard the unseen tail", async () => {
  const outputs = new MemoryOutputStore(), runner = new ScriptedRunner(outputs);
  runner.response = output(JSON.stringify({ candidates: [], validSearch: true, pendingWork: [] }));
  const pendingWork = Array.from({ length: 20 }, (_, i) => `unread-page-${i}`);
  const result = await agent(runner, outputs).discover({ runId: "run", taskId: "component", roundNo: 1, snapshotId: "snap-1", knownRiskIds: [], pendingWork });
  assert.deepEqual(result.pendingWork, pendingWork.slice(12));
  assert.equal(JSON.parse(runner.prompts[0]!).pendingWorkCount, 20);
});
