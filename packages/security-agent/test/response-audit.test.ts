import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { AnalysisMemory, SecurityAnalysisService, StateDatabase, createRun, sha256Hex, type ModelProfile } from "../src/index.js";

test("repeated inputs retain separate responses and older audit records remain readable while the latest response is absent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ark-response-audit-"));
  const root = join(directory, "projects", sha256Hex("project"));
  await mkdir(root, { recursive: true });
  const db = StateDatabase.open(join(root, "state.sqlite"));
  const profile: ModelProfile = { id: "profile", revision: 1, provider: "openai-compatible", modelId: "unused", credentialRef: "unused", contextWindow: 128000,
    capabilities: { tools: true, streaming: true, usage: true, structuredOutput: false, tokenCounting: false }, limits: { concurrency: 1 } };
  createRun(db, { runId: "run", projectId: "project", snapshotId: "snapshot", runConfigHash: "config", components: [{ taskId: "task", componentId: "Ability" }] });
  db.setDocument("run", { runId: "run", profile, snapshotId: "snapshot" });
  const memory = new AnalysisMemory({ database: db, runId: "run", taskId: "task", componentTaskId: "task", profile,
    snapshotId: "snapshot", runConfigHash: "config", promptVersion: "test" });
  memory.begin({ stepKey: "step", componentTaskId: "task", snapshotId: "snapshot", role: "component", phase: "discover", payloadRef: "payload" },
    JSON.stringify({ phase: "discover", roundNo: 1 }), { sessionId: "session", threadId: "thread" });
  const context = { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: directory };
  const service = new SecurityAnalysisService({ storageRoot: directory, host: { requestHost: async () => { throw new Error("This test must not call a provider"); } } });
  try {
    const input = [new HumanMessage("same input")];
    const a = memory.capture(input, [], "analysis"); memory.markDispatched(a); memory.recordResponse(a, new AIMessage("response a"));
    const b = memory.capture(input, [], "analysis"); memory.markDispatched(b); memory.recordResponse(b, new AIMessage("response b"));
    const c = memory.capture(input, [], "analysis"); memory.markDispatched(c);
    assert.notEqual(a, b);
    assert.notEqual(b, c);
    assert.match(db.getOutput(`response:${a}`)!, /response a/);
    assert.match(db.getOutput(`response:${b}`)!, /response b/);
    const ready = await service.request("runs.context", { runId: "run", taskId: "task", kind: "response" }, context) as Record<string, any>;
    assert.equal(ready.ref, b);
    assert.equal(ready.ready, true);
    // Simulate the installed version's old status shape: contextId without lastResponseRef or lifecycle fields.
    db.setDocument("task:context-status", { contextId: c, requests: 3 });
    db.setDocument(`context:${c}`, { taskId: "task", runId: "run" });
    const legacy = await service.request("runs.context", { runId: "run", taskId: "task", kind: "response" }, context) as Record<string, any>;
    assert.equal(legacy.ref, b);
    assert.match(legacy.content, /response b/);
    const pinned = await service.request("runs.context", { runId: "run", taskId: "task", kind: "response", ref: c }, context) as Record<string, any>;
    assert.equal(pinned.ready, false);
    assert.equal(pinned.state, "interrupted");
    const matching = await service.request("runs.context", { runId: "run", taskId: "task", kind: "request", ref: b }, context) as Record<string, any>;
    assert.equal(matching.ref, b);
    assert.match(matching.content, /same input/);
    memory.recordFailure(c, new Error("provider unavailable"));
    const failed = await service.request("runs.context", { runId: "run", taskId: "task", kind: "response", ref: c }, context) as Record<string, any>;
    assert.equal(failed.ready, false);
    assert.equal(failed.state, "failed");
    assert.match(failed.content, /失败/);
    // Old versions saved complete responses but did not have an activity journal.
    db.setDocument(`context:${b}`, { taskId: "task", runId: "run" });
    const replay = await service.request("runs.activity", { runId: "run" }, context) as Record<string, any>;
    assert.equal(replay.events.filter((event: any) => event.kind === "assistant").map((event: any) => event.text).join(""), "response b");
    assert.equal(replay.events.some((event: any) => event.kind === "reasoning"), false, "Do not invent missing legacy reasoning");
    const again = await service.request("runs.activity", { runId: "run" }, context) as Record<string, any>;
    assert.deepEqual(again.events, replay.events);

  } finally { await service.close(); db.close(); await rm(directory, { recursive: true, force: true }); }
});
