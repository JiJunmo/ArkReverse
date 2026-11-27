import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import type { SecurityProjectContext } from "@arkreverse/plugin-sdk";
import { SecurityAnalysisService } from "../src/index.js";
import { appInfo, disassembly, startModelFixture } from "./fixtures/model-http-fixture.js";

test("real HTTP SSE protocol runs end-to-end through LangGraph workflow, static verification, persistence, cancel/resume, and deletion", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ark-v2-service-"));
  const model = await startModelFixture({ reasoning: "Checking EntryAbility Want handling..." });
  const context: SecurityProjectContext = { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: directory };
  let changedSnapshot = false;
  const host = {
    requestHost: async (method: string, payload: unknown) => {
      if (method === "secrets.resolve") return "fixture-key-not-real";
      if (method === "project.check") return changedSnapshot ? { ...context, snapshotId: "new-snapshot" } : context;
      const input = payload as { tool: string };
      return {
        schemaVersion: 1,
        snapshotId: context.snapshotId,
        queryKey: input.tool,
        evidence: [],
        coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
        data: input.tool === "arkreverse_get_app_info" ? appInfo() : disassembly(),
      };
    },
  };
  let service = new SecurityAnalysisService({ storageRoot: directory, host });
  try {
    const profile = {
      id: "default",
      providerId: "local",
      revision: 1,
      provider: "openai-compatible",
      endpoint: model.url,
      modelId: "mock-agent",
      credentialRef: "provider:local",
      contextWindow: 128_000,
      capabilities: { tools: true, streaming: true },
      limits: { concurrency: 2 },
    };
    const connection = await service.request("models.test", { profile }) as { ok: boolean };
    assert.equal(connection.ok, true);

    const entries = await service.request("entries.list", {}, context) as { components: { componentId: string }[] };
    assert.equal(entries.components.length, 1);

    const started = await service.request("runs.start", {
      profile,
      componentIds: entries.components.map(entry => entry.componentId),
      maxRounds: 8,
    }, context) as { runId: string };

    let run: Record<string, any> = {};
    for (let i = 0; i < 200; i++) {
      run = await service.request("runs.get", { runId: started.runId }, context) as Record<string, any>;
      if (["completed", "partial", "cancelled"].includes(run.state)) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(run.state, "completed", JSON.stringify(run));
    assert.equal(run.components[0].state, "converged");
    assert.equal(run.components[0].turnsUsed, 2);
    assert.equal(run.contracts.length, 1);
    assert.equal(run.risks.length, 1);
    assert.equal(run.verification[0].status, "supported-static");
    assert.equal(run.usage.total.settledTokens > 0, true);
    assert.equal(run.usage.agents.filter((agent: { role: string }) => agent.role === "component").length, 1);
    assert.equal(run.usage.agents.filter((agent: { role: string }) => agent.role === "verifier").length, 1);

    // Live activity captured reasoning, tool calls, and model finishes
    const activity = await service.request("runs.activity", { runId: started.runId }, context) as Record<string, any>;
    assert.ok(activity.events.some((e: any) => e.kind === "reasoning"));
    assert.ok(activity.events.some((e: any) => e.kind === "tool-start"));
    assert.ok(activity.events.some((e: any) => e.kind === "tool-end"));
    assert.ok(activity.events.some((e: any) => e.kind === "model-end"));

    // Report JSON + Markdown
    const exported = await service.request("runs.report", { runId: started.runId, format: "json" }, context) as { content: string };
    const reportJson = JSON.parse(exported.content);
    const plugin = JSON.parse(await readFile(new URL("../../plugin.json", import.meta.url), "utf8")) as { version: string };
    assert.equal(reportJson.input.toolVersion, plugin.version);
    assert.equal(reportJson.counts.findings, 1);
    assert.equal(reportJson.counts.findingsByStatus["supported-static"], 1);
    assert.equal(reportJson.input.contractCount, 1);

    // Evidence + context inspection
    const ref = run.components[0].findings[0].evidence[0];
    assert.equal((await service.request("runs.evidence", { runId: started.runId, evidenceId: ref.evidenceId }, context) as { hash: string }).hash, ref.hash);
    const reqInspect = await service.request("runs.context", { runId: started.runId, taskId: run.components[0].taskId, kind: "request" }, context) as { ready: boolean; ref: string };
    assert.equal(reqInspect.ready, true);
    const respInspect = await service.request("runs.context", { runId: started.runId, taskId: run.components[0].taskId, kind: "response", ref: reqInspect.ref }, context) as { ready: boolean };
    assert.equal(respInspect.ready, true);

    // Persistence across service reopen
    await service.close();
    service = new SecurityAnalysisService({ storageRoot: directory, host });
    const persisted = await service.request("runs.get", { runId: started.runId }, context) as Record<string, any>;
    assert.equal(persisted.state, "completed");
    assert.equal(persisted.reportReady, true);

    // Cancel and resume
    model.setDelay(5000);
    const second = await service.request("runs.start", { profile, componentIds: entries.components.map(e => e.componentId) }, context) as { runId: string };
    await new Promise(resolve => setTimeout(resolve, 60));
    await service.request("runs.cancel", { runId: second.runId }, context);
    const cancelled = await service.request("runs.get", { runId: second.runId }, context) as { state: string; canResume: boolean };
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.canResume, true);

    model.setDelay(0);
    await service.request("runs.resume", { runId: second.runId }, context);
    let resumed: Record<string, any> = {};
    for (let i = 0; i < 200; i++) {
      resumed = await service.request("runs.get", { runId: second.runId }, context) as Record<string, any>;
      if (["completed", "partial"].includes(resumed.state)) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(resumed.state, "completed", JSON.stringify(resumed));

    // Delete run
    const deleted = await service.request("runs.delete", { runId: second.runId }, context) as { deleted: boolean };
    assert.equal(deleted.deleted, true);

    // Snapshot change invalidates run
    changedSnapshot = true;
    const stale = await service.request("runs.start", { profile, componentIds: entries.components.map(e => e.componentId) }, context) as { runId: string };
    let invalidated: Record<string, any> = {};
    for (let i = 0; i < 100; i++) {
      invalidated = await service.request("runs.get", { runId: stale.runId }, context) as Record<string, any>;
      if (invalidated.state === "partial") break;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(invalidated.state, "partial");
    assert.match(invalidated.error, /快照/);
  } finally {
    await service.close();
    await model.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("parallel components converge cleanly with guarded verdicts and zero findings", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ark-v2-parallel-"));
  const model = await startModelFixture({ safe: true });
  const context: SecurityProjectContext = { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: directory };
  const listing = appInfo();
  const original = listing.modules[0]!.components[0]!;
  listing.modules[0]!.components = ["AbilityA", "AbilityB"].map((name, index) => ({
    ...original,
    name,
    evidence: { ...original.evidence, jsonPointer: `/module/abilities/${index}`, value: { ...original.evidence.value, name } },
  }));
  const service = new SecurityAnalysisService({
    storageRoot: directory,
    host: {
      requestHost: async (method, payload) => {
        if (method === "secrets.resolve") return "fixture-key-not-real";
        if (method === "project.check") return context;
        const toolName = (payload as { tool: string }).tool;
        return {
          schemaVersion: 1,
          snapshotId: context.snapshotId,
          queryKey: toolName,
          evidence: [],
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          data: toolName === "arkreverse_get_app_info" ? listing : disassembly(),
        };
      },
    },
  });
  try {
    const profile = {
      id: "default",
      revision: 1,
      provider: "openai-compatible",
      endpoint: model.url,
      modelId: "mock-agent",
      credentialRef: "fixture",
      contextWindow: 128_000,
      capabilities: { tools: true, streaming: true },
      limits: { concurrency: 2 },
    };
    const entries = await service.request("entries.list", {}, context) as { components: { componentId: string }[] };
    const { runId } = await service.request("runs.start", {
      profile,
      componentIds: entries.components.map(e => e.componentId),
      concurrency: 2,
    }, context) as { runId: string };
    let run: Record<string, any> = {};
    for (let i = 0; i < 200; i++) {
      run = await service.request("runs.get", { runId }, context) as Record<string, any>;
      if (["completed", "partial"].includes(run.state)) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(run.state, "completed", JSON.stringify(run));
    assert.equal(run.components.length, 2);
    assert.ok(run.components.every((c: any) => c.state === "converged"));
    assert.equal(run.verification.length, 0);
    assert.equal(run.contracts.length, 1);
    const report = JSON.parse((await service.request("runs.report", { runId, format: "json" }, context) as { content: string }).content);
    assert.equal(report.input.traceVerdicts.guarded, 2);
    assert.equal(report.counts.findings, 0);
  } finally {
    await service.close();
    await model.close();
    await rm(directory, { recursive: true, force: true });
  }
});
