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
      modelId: "mock-agent", credentialRef: "provider:local", contextWindow: 128_000, maxOutputTokens: 4096,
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
    assert.equal(run.usage.total.settledTokens, run.usage.agents.reduce((sum: number, agent: { usage: { settledTokens: number } }) => sum + agent.usage.settledTokens, 0));
    const exported = await service.request("runs.report", { runId: started.runId, format: "json" }, context) as { content: string };
    assert.equal(JSON.parse(exported.content).counts.findings, 1);
    assert.equal(JSON.parse(exported.content).counts.findingsByStatus["supported-static"], 1);
    const ref = run.components[0].findings[0].evidence[0];
    assert.equal((await service.request("runs.evidence", { runId: started.runId, evidenceId: ref.evidenceId }, context) as { hash: string }).hash, ref.hash);
    assert.equal(model.requests.some(request => request.max_tokens === 4096 || request.max_completion_tokens === 4096), true);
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
