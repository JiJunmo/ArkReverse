import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { SecurityAnalysisService } from "../src/index.js";
import type { SecurityProjectContext } from "@arkreverse/plugin-sdk";
import { appInfo, disassembly, startModelFixture } from "./fixtures/model-http-fixture.js";

test("real model HTTP protocol runs from entries through verification, merge and persistent reports", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ark-security-service-"));
  const model = await startModelFixture();
  const context: SecurityProjectContext = { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: directory };
  let changedSnapshot = false;
  const host = { requestHost: async (method: string, payload: unknown) => {
    if (method === "secrets.resolve") return "fixture-key-not-real";
    if (method === "project.check") return changedSnapshot ? { ...context, snapshotId: "new-snapshot" } : context;
    const input = payload as { tool: string };
    return { schemaVersion: 1, snapshotId: context.snapshotId, queryKey: input.tool, evidence: [],
      coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
      data: input.tool === "arkreverse_get_app_info" ? appInfo() : disassembly() };
  } };
  let service = new SecurityAnalysisService({ storageRoot: directory, host });
  try {
    const profile = { id: "default", providerId: "local", revision: 1, provider: "openai-compatible", endpoint: model.url,
      modelId: "mock-agent", credentialRef: "provider:local", contextWindow: 128_000,
      capabilities: { tools: true, streaming: true }, limits: { concurrency: 2 } };
    const connection = await service.request("models.test", { profile }) as { ok: boolean };
    assert.equal(connection.ok, true);
    const entries = await service.request("entries.list", {}, context) as { components: { componentId: string }[] };
    assert.equal(entries.components.length, 1);
    const started = await service.request("runs.start", { profile, componentIds: entries.components.map(entry => entry.componentId), maxRounds: 6,
      maxTokens: 1 /* obsolete client field must not become a hidden task limit */ }, context) as { runId: string };
    let run: Record<string, any> = {};
    for (let i = 0; i < 200; i++) {
      run = await service.request("runs.get", { runId: started.runId }, context) as Record<string, any>;
      if (["completed", "partial", "cancelled"].includes(run.state)) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(run.state, "completed", JSON.stringify(run));
    assert.equal(run.components[0].roundsCompleted, 3);
    assert.deepEqual(run.components[0].rounds.map((round: { newRiskCount: number }) => round.newRiskCount), [1, 0, 0]);
    assert.equal(run.risks.length, 1);
    assert.equal(run.verification[0].status, "supported-static");
    assert.equal(run.usage.total.settledTokens > 0, true);
    assert.equal(run.usage.agents.filter((agent: { role: string }) => agent.role === "component").length, 1);
    assert.equal(run.usage.agents.filter((agent: { role: string }) => agent.role === "verifier").length, 1);
    assert.equal(run.usage.total.remainingTokens, null);
    assert.equal(run.metadata.maxTokens, undefined);
    const activity = await service.request("runs.activity", { runId: started.runId }, context) as Record<string, any>;
    assert.ok(activity.events.some((event: any) => event.kind === "tool-start"));
    assert.ok(activity.events.some((event: any) => event.kind === "tool-end"));
    assert.ok(activity.events.some((event: any) => event.kind === "assistant"));
    assert.equal(activity.events.filter((event: any) => event.kind === "model-end").length, model.requests.length - 1);
    assert.equal(run.usage.total.modelCalls, model.requests.length - 1);
    assert.equal(run.usage.total.outputTokens, (model.requests.length - 1) * 30);
    for (const end of activity.events.filter((event: any) => event.kind === "model-end")) {
      if (!end.taskId.includes(":verify:")) continue;
      const audit = await service.request("runs.context", { runId: started.runId, taskId: end.taskId, ref: end.messageId }, context) as Record<string, any>;
      assert.match(audit.content, /Independently|finding/);
    }
    const texts = new Map<string, string>();
    for (const event of activity.events.filter((event: any) => event.kind === "assistant")) texts.set(event.messageId, (texts.get(event.messageId) ?? "") + event.text);
    for (const text of texts.values()) assert.ok(JSON.parse(text), "SSE text must aggregate without duplicate chunks");


    assert.equal(run.usage.total.settledTokens, run.usage.agents.reduce((sum: number, agent: { usage: { settledTokens: number } }) => sum + agent.usage.settledTokens, 0));
    const exported = await service.request("runs.report", { runId: started.runId, format: "json" }, context) as { content: string };
    assert.equal(JSON.parse(exported.content).counts.findings, 1);
    assert.equal(JSON.parse(exported.content).counts.findingsByStatus["supported-static"], 1);
    const ref = run.components[0].findings[0].evidence[0];
    assert.equal((await service.request("runs.evidence", { runId: started.runId, evidenceId: ref.evidenceId }, context) as { hash: string }).hash, ref.hash);
    assert.ok(run.components[0].context.estimatedInputTokens > 0);
    const contextPage = await service.request("runs.context", { runId: started.runId, taskId: run.components[0].taskId }, context) as { content: string; ref: string };
    assert.match(contextPage.content, /arkreverse-analysis-memory/);
    assert.match(contextPage.content, /security_read_analysis_memory/);
    const modelResponse = await service.request("runs.context", { runId: started.runId, taskId: run.components[0].taskId,
      kind: "response", ref: contextPage.ref }, context) as { content: string };
    assert.match(modelResponse.content, /validSearch/);
    await assert.rejects(service.request("runs.context", { runId: started.runId, taskId: "not-this-run" }, context), /不属于/);
    assert.equal(model.requests.every(request => request.max_tokens === undefined && request.max_completion_tokens === undefined), true,
      "Analysis, verification and connection probes must not inject an output cap by default");
    const toolNames = model.requests.flatMap(request => (request.tools as { function?: { name: string } }[] ?? []).map(item => item.function?.name));
    assert.equal(toolNames.includes("task"), false);
    assert.equal(toolNames.includes("execute"), false);
    await service.close();
    service = new SecurityAnalysisService({ storageRoot: directory, host });
    const persisted = await service.request("runs.get", { runId: started.runId }, context) as Record<string, any>;
    assert.equal(persisted.risks.length, 1);
    assert.equal(persisted.reportReady, true);
    assert.equal((await service.request("runs.report", { runId: started.runId, format: "json" }, context) as { content: string }).content, exported.content);
    model.setDelay(10_000);
    const second = await service.request("runs.start", { profile, componentIds: entries.components.map(entry => entry.componentId), maxRounds: 6 }, context) as { runId: string };
    await new Promise(resolve => setTimeout(resolve, 75));
    await service.request("runs.cancel", { runId: second.runId }, context);
    const cancelled = await service.request("runs.get", { runId: second.runId }, context) as { state: string };
    assert.equal(cancelled.state, "cancelled");
    model.setDelay(0);
    await service.request("runs.resume", { runId: second.runId }, context);
    assert.equal((await service.request("runs.get", { runId: second.runId }, context) as { state: string }).state, "preparing");
    let resumed: Record<string, any> = {};
    for (let i = 0; i < 200; i++) {
      resumed = await service.request("runs.get", { runId: second.runId }, context) as Record<string, any>;
      if (["completed", "partial"].includes(resumed.state)) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(resumed.state, "completed", JSON.stringify(resumed));
    assert.equal(resumed.risks.length, 1);
    assert.equal(resumed.components[0].roundsCompleted, 3);
    assert.ok(resumed.usage.total.unknownTokens > 0, "Interrupted requests must retain their unknown usage after resuming");
    changedSnapshot = true;
    const stale = await service.request("runs.start", { profile, componentIds: entries.components.map(entry => entry.componentId) }, context) as { runId: string };
    let invalidated: Record<string, any> = {};
    for (let i = 0; i < 100; i++) {
      invalidated = await service.request("runs.get", { runId: stale.runId }, context) as Record<string, any>;
      if (invalidated.state === "partial") break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(invalidated.state, "partial");
    assert.match(invalidated.error, /快照/);
    assert.equal(invalidated.risks.length, 0);
  } finally { await service.close(); await model.close(); await rm(directory, { recursive: true, force: true }); }
});

test("parallel components trace all batches and converge independently even when there are no vulnerabilities", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ark-security-multi-batch-"));
  const model = await startModelFixture({ riskCount: 13, safe: true });
  const context: SecurityProjectContext = { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: directory };
  const listing = appInfo(), original = listing.modules[0]!.components[0]!;
  listing.modules[0]!.components = ["AbilityA", "AbilityB"].map((name, index) => ({ ...original, name,
    evidence: { ...original.evidence, jsonPointer: `/module/abilities/${index}`, value: { ...original.evidence.value, name } } }));
  const service = new SecurityAnalysisService({ storageRoot: directory, host: { requestHost: async (method, payload) => {
    if (method === "secrets.resolve") return "fixture-key-not-real";
    if (method === "project.check") return context;
    const toolName = (payload as { tool: string }).tool;
    const instructions = disassembly();
    instructions.instructions = Array.from({ length: 13 }, (_, index) => ({ ...instructions.instructions[0]!, pc: String(16 + index) }));
    return { schemaVersion: 1, snapshotId: context.snapshotId, queryKey: toolName, evidence: [],
      coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] }, data: toolName === "arkreverse_get_app_info" ? listing : instructions };
  } } });
  try {
    const profile = { id: "default", revision: 1, provider: "openai-compatible", endpoint: model.url, modelId: "mock-agent", credentialRef: "fixture",
      contextWindow: 128_000, capabilities: { tools: true, streaming: true }, limits: { concurrency: 2 } };
    const entries = await service.request("entries.list", {}, context) as { components: { componentId: string }[] };
    const { runId } = await service.request("runs.start", { profile, componentIds: entries.components.map(entry => entry.componentId), concurrency: 2 }, context) as { runId: string };
    let run: Record<string, any> = {};
    for (let i = 0; i < 300; i++) {
      run = await service.request("runs.get", { runId }, context) as Record<string, any>;
      if (["completed", "partial"].includes(run.state)) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(run.state, "completed", JSON.stringify(run));
    assert.equal(run.risks.length, 13);
    assert.equal(run.verification.length, 0);
    const evidenceByComponent: string[][] = [];
    for (const component of run.components) {
      assert.equal(component.roundsCompleted, 3);
      assert.deepEqual(component.rounds.map((round: { newRiskCount: number }) => round.newRiskCount), [13, 0, 0]);
      assert.equal(component.traces.length, 3);
      assert.equal(new Set(component.traces.flatMap((trace: { riskIds: string[] }) => trace.riskIds)).size, 13);
      assert.equal(component.findings.length, 0);
      const audit = await service.request("runs.context", { runId, taskId: component.taskId }, context) as { content: string };
      assert.match(audit.content, new RegExp(component.name));
      assert.doesNotMatch(audit.content, new RegExp(component.name === "AbilityA" ? "AbilityB" : "AbilityA"));
      evidenceByComponent.push(component.traces.flatMap((trace: { evidence: { evidenceId: string }[] }) => trace.evidence.map(ref => ref.evidenceId)));
    }
    assert.equal(evidenceByComponent[0]!.some(id => evidenceByComponent[1]!.includes(id)), false);
    const users = model.requests.flatMap(request => (request.messages as { role: string; content: string }[]).filter(message => message.role === "user"));
    const assigned = users.map(message => JSON.parse(message.content.slice(message.content.indexOf("{"))) as { phase?: string; riskIds?: string[]; batchNo?: number });
    assert.ok(assigned.filter(task => task.phase === "trace").every(task => task.riskIds!.length <= 6));
    assert.ok(assigned.some(task => task.batchNo === 3));
  } finally { await service.close(); await model.close(); await rm(directory, { recursive: true, force: true }); }
});

test("reasoning-only truncated trace stops with the actual cause without JSON repairs or cached retry loops", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ark-security-truncated-"));
  const model = await startModelFixture();
  model.setTruncateTrace(true);
  const context: SecurityProjectContext = { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: directory };
  const service = new SecurityAnalysisService({ storageRoot: directory, host: { requestHost: async (method, payload) => {
    if (method === "secrets.resolve") return "fixture-key-not-real";
    if (method === "project.check") return context;
    const input = payload as { tool: string };
    return { schemaVersion: 1, snapshotId: context.snapshotId, queryKey: input.tool, evidence: [],
      coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
      data: input.tool === "arkreverse_get_app_info" ? appInfo() : disassembly() };
  } } });
  try {
    const profile = { id: "default", revision: 1, provider: "openai-compatible", endpoint: model.url,
      modelId: "mock-agent", credentialRef: "fixture", contextWindow: 128_000,
      capabilities: { tools: true, streaming: true }, limits: { concurrency: 1 } };
    const entries = await service.request("entries.list", {}, context) as { components: { componentId: string }[] };
    const { runId } = await service.request("runs.start", { profile, componentIds: entries.components.map(entry => entry.componentId) }, context) as { runId: string };
    const waitForPartial = async () => {
      for (let i = 0; i < 300; i++) {
        const run = await service.request("runs.get", { runId }, context) as Record<string, any>;
        if (run.state === "partial") return run;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("Truncated run did not reach partial state");
    };
    const run = await waitForPartial();
    assert.match(run.components[0].error, /截断.*8192.*推理 8192/);
    assert.doesNotMatch(run.components[0].error, /JSON/);
    assert.equal(run.components[0].roundsCompleted, 0);
    assert.equal(model.requests.some(request => JSON.stringify(request).includes("previous response failed validation")), false);
    const calls = model.requests.length;
    await service.request("runs.resume", { runId }, context);
    const resumed = await waitForPartial();
    assert.match(resumed.components[0].error, /截断/);
    assert.equal(model.requests.length, calls, "Cached incomplete output must not trigger more repair calls");
  } finally { await service.close(); await model.close(); await rm(directory, { recursive: true, force: true }); }
});

test("response inspection separates pending requests from the last complete response and handles cancellation", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ark-security-response-race-"));
  const model = await startModelFixture(); model.setDelay(1000);
  const context: SecurityProjectContext = { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: directory };
  const service = new SecurityAnalysisService({ storageRoot: directory, host: { requestHost: async (method, payload) => {
    if (method === "secrets.resolve") return "fixture-key-not-real";
    if (method === "project.check") return context;
    const toolName = (payload as { tool: string }).tool;
    return { schemaVersion: 1, snapshotId: context.snapshotId, queryKey: toolName, evidence: [],
      coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] }, data: toolName === "arkreverse_get_app_info" ? appInfo() : disassembly() };
  } } });
  try {
    const profile = { id: "default", revision: 1, provider: "openai-compatible", endpoint: model.url, modelId: "mock-agent", credentialRef: "fixture",
      contextWindow: 128_000, capabilities: { tools: true, streaming: true }, limits: { concurrency: 1 } };
    const entries = await service.request("entries.list", {}, context) as { components: { componentId: string }[] };
    const { runId } = await service.request("runs.start", { profile, componentIds: [entries.components[0]!.componentId] }, context) as { runId: string };
    const waitFor = async (predicate: (run: any) => boolean) => {
      for (let i = 0; i < 300; i++) {
        const run = await service.request("runs.get", { runId }, context) as Record<string, any>;
        if (predicate(run)) return run;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error("Expected request state was not observed");
    };
    const first = await waitFor(run => run.components[0].context?.requestState === "pending");
    const taskId = first.components[0].taskId, firstRef = first.components[0].context.contextId;
    const pending = await service.request("runs.context", { runId, taskId, kind: "response" }, context) as Record<string, any>;
    assert.equal(pending.ready, false);
    assert.equal(pending.state, "pending");
    assert.match(pending.content, /正在处理/);
    assert.equal(first.components[0].context.responseReady, false);
    const second = await waitFor(run => run.components[0].context?.lastResponseRef === firstRef && run.components[0].context.contextId !== firstRef);
    const secondRef = second.components[0].context.contextId;
    const completed = await service.request("runs.context", { runId, taskId, kind: "response" }, context) as Record<string, any>;
    assert.equal(completed.ready, true);
    assert.equal(completed.ref, firstRef);
    assert.equal(completed.isLatestRequest, false);
    assert.match(completed.content, /tool_calls/);
    const matchingInput = await service.request("runs.context", { runId, taskId, kind: "request", ref: completed.ref }, context) as Record<string, any>;
    assert.equal(matchingInput.ref, firstRef);
    const stillPending = await service.request("runs.context", { runId, taskId, kind: "response", ref: secondRef }, context) as Record<string, any>;
    assert.equal(stillPending.ready, false);
    await service.request("runs.cancel", { runId }, context);
    const cancelled = await service.request("runs.context", { runId, taskId, kind: "response", ref: secondRef }, context) as Record<string, any>;
    assert.equal(cancelled.ready, false);
    assert.equal(cancelled.state, "cancelled");
    assert.match(cancelled.content, /已取消/);
    assert.equal((await service.request("runs.context", { runId, taskId, kind: "response" }, context) as Record<string, any>).ref, firstRef);
  } finally { await service.close(); await model.close(); await rm(directory, { recursive: true, force: true }); }
});
