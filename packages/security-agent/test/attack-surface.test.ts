import test from "node:test";
import assert from "node:assert/strict";
import { createEntryNormalizationPolicy, normalizeComponentEntry } from "../src/domain/entry-normalization.js";
import { buildComponentAttackDossier } from "../src/application/attack-surface.js";
import { parseModelOutput } from "../src/agents/json-round-agent.js";

test("normalizeComponentEntry extracts skills URIs and attack vectors", () => {
  const policy = createEntryNormalizationPolicy({
    id: "test-policy",
    version: 1,
    platform: "HarmonyOS Stage",
    apiVersion: "manifest",
    exportedDefault: null,
    permissionsDefault: { value: [], basis: "none" },
  });
  const result = normalizeComponentEntry({
    snapshotId: "snap-1",
    kind: "ability",
    raw: {
      name: "EntryAbility",
      srcEntry: "./ets/entryability/EntryAbility.ets",
      exported: true,
      skills: [
        {
          actions: ["ohos.want.action.viewData"],
          entities: ["entity.system.browsable"],
          uris: [{ scheme: "myapp", host: "open", pathStartWith: "/web" }],
        },
      ],
    },
    source: "parsed",
    jsonPointer: "/module/abilities/0",
    contentDigest: "digest-1",
    scopeComplete: true,
    policy,
  });

  assert.ok(result.entry);
  assert.equal(result.entry.skills.length, 1);
  assert.equal(result.entry.skills[0]?.uris[0]?.scheme, "myapp");
  assert.equal(result.entry.skills[0]?.uris[0]?.host, "open");
  assert.deepEqual(
    [...result.entry.attackVectors].sort(),
    ["malicious-app-want", "malicious-webpage-deeplink"],
  );
});

test("buildComponentAttackDossier intersects entry call graph with boundary anchors", async () => {
  const policy = createEntryNormalizationPolicy({
    id: "test-policy",
    version: 1,
    platform: "HarmonyOS Stage",
    apiVersion: "manifest",
    exportedDefault: null,
    permissionsDefault: { value: [], basis: "none" },
  });
  const entry = normalizeComponentEntry({
    snapshotId: "snap-1",
    kind: "ability",
    raw: {
      name: "EntryAbility",
      srcEntry: "./ets/entryability/EntryAbility.ets",
      exported: true,
    },
    source: "parsed",
    jsonPointer: "/module/abilities/0",
    contentDigest: "digest-1",
    scopeComplete: true,
    policy,
  }).entry!;

  const dossier = await buildComponentAttackDossier({
    scope: { projectHandle: "proj-1", attachmentEpoch: "epoch-1", snapshotId: "snap-1" },
    entry,
    port: {
      invoke: async (tool, args) => {
        const record = (args ?? {}) as Record<string, unknown>;
        const data = (() => {
          if (tool === "arkreverse_list_source_files") {
            return { files: [{ fileId: "file-entry", path: "ets/entryability/EntryAbility.ets" }] };
          }
          if (tool === "arkreverse_search" && record.query === "onNewWant") {
            return { items: [{ entityKey: "fn:EntryAbility.onNewWant", name: "onNewWant", fileId: "file-entry" }] };
          }
          if (tool === "arkreverse_get_graph" && record.entityKey === "fn:EntryAbility.onNewWant") {
            return { nodes: [{ entityKey: "fn:WebPage.loadUrl", name: "loadUrl" }] };
          }
          if (tool === "arkreverse_search" && record.query === "loadUrl") {
            return { items: [{ entityKey: "fn:WebPage.loadUrl", name: "loadUrl", fileId: "file-web" }] };
          }
          if (tool === "arkreverse_search" && record.query === "javaScriptProxy") {
            return { items: [{ entityKey: "fn:WebPage.javaScriptProxy", name: "javaScriptProxy", fileId: "file-web" }] };
          }
          return { items: [] };
        })();
        return {
          schemaVersion: 1,
          tool,
          queryKey: `${tool}:test`,
          snapshotId: "snap-1",
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          evidence: [],
          data,
        };
      },
    },
  });

  assert.equal(dossier.entryFiles.length, 1);
  assert.equal(dossier.entryFunctions.length, 1);
  assert.equal(dossier.entryFunctions[0]?.functionEntityKey, "fn:EntryAbility.onNewWant");
  assert.ok(dossier.reachableAnchors.some(a => a.entityKey === "fn:WebPage.loadUrl" && a.reachableFromEntry));
  assert.ok(dossier.unlinkedHighRiskAnchors.some(a => a.entityKey === "fn:WebPage.javaScriptProxy" && !a.reachableFromEntry));
  assert.ok(dossier.requiredEntryChecklist.some(item => item.includes("onNewWant")));
});

test("parseModelOutput preserves exploitability fields on findings", () => {
  const hash = `sha256:${"a".repeat(64)}`;
  const parsed = parseModelOutput(JSON.stringify({ text: JSON.stringify({
    candidates: [],
    validSearch: true,
    pendingWork: [],
    completedRiskIds: ["risk:1"],
    traces: [{
      traceId: "trace-1",
      riskIds: ["risk:1"],
      steps: [{ artifactId: "art-1", functionEntityKey: "fn:1", pc: 10, description: "want.uri flows to loadUrl" }],
      conclusion: "External DeepLink reaches WebView.loadUrl without allowlist",
      evidence: [{ evidenceId: "ev-1", hash }],
      counterEvidence: [],
    }],
    findings: [{
      findingId: "find-1",
      title: "Arbitrary URL loading via DeepLink",
      attackerVector: "malicious-webpage",
      taintedSource: "want.uri",
      sinkOperation: "WebviewController.loadUrl",
      securityEffect: "arbitrary-js-execution",
      exploitScenario: "<a href=\"myapp://open/web?url=https://evil.test\">open</a>",
      rootCauseLocation: "fn:1@10",
      missingControl: "URI host allowlist",
      impactBoundary: "WebView origin",
      rootCause: "Unvalidated want.uri passed to loadUrl",
      impact: "Attacker loads arbitrary external webpage into privileged WebView",
      preconditions: ["Component exported=true with browsable skill"],
      traceIds: ["trace-1"],
      evidence: [{ evidenceId: "ev-1", hash }],
      counterEvidence: [],
    }],
  }) }), "snap-1", "trace");

  assert.equal(parsed.findings?.[0]?.attackerVector, "malicious-webpage");
  assert.equal(parsed.findings?.[0]?.taintedSource, "want.uri");
  assert.equal(parsed.findings?.[0]?.sinkOperation, "WebviewController.loadUrl");
  assert.equal(parsed.findings?.[0]?.securityEffect, "arbitrary-js-execution");
  assert.ok(parsed.findings?.[0]?.exploitScenario?.includes("myapp://open/web"));
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDatabase } from "../src/storage/state-database.js";
import { createRun } from "../src/application/create-run.js";
import { AnalysisMemory } from "../src/context/analysis-memory.js";
import { AnalysisTools } from "../src/tools/analysis-tools.js";
import { parseModelProfile } from "../src/models/model-factory.js";

test("security_record_risk immediately persists verified risk into risk_sites and listRisks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arkreverse-record-risk-"));
  const db = StateDatabase.open(join(dir, "state.sqlite"));
  try {
    createRun(db, {
      runId: "run-1",
      projectId: "proj-1",
      snapshotId: "snap-1",
      runConfigHash: "cfg-1",
      components: [{ taskId: "task-1", componentId: "comp-1" }],
    });
    const profile = parseModelProfile({
      id: "p1",
      revision: 1,
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "test",
      credentialRef: "cred-1",
      contextWindow: 64000,
    });
    const memory = new AnalysisMemory({
      database: db,
      runId: "run-1",
      taskId: "task-1",
      componentTaskId: "task-1",
      snapshotId: "snap-1",
      runConfigHash: "cfg-1",
      profile,
      promptVersion: "v1",
    });
    const tools = new AnalysisTools({
      port: {
        invoke: async (tool) => ({
          schemaVersion: 1,
          tool,
          queryKey: `${tool}:k`,
          snapshotId: "snap-1",
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          evidence: [],
          data: { artifactId: "art-1", functionEntityKey: "fn-1", instructions: [{ pc: 42 }] },
        }),
      },
      database: db,
      context: { projectHandle: "proj-1", attachmentEpoch: "ep-1", snapshotId: "snap-1", storageRoot: dir },
      runId: "run-1",
      taskId: "task-1",
      signal: new AbortController().signal,
      memory,
    });
    tools.begin("discover", "step-1", 1);
    const recordTool = tools.tools().find(t => t.name === "security_record_risk");
    assert.ok(recordTool);
    const out = JSON.parse(String(await recordTool.invoke({
      artifactId: "art-1",
      functionEntityKey: "fn-1",
      pc: 42,
      operationKind: "web-load",
      dataRole: "write",
    })));
    assert.equal(out.recorded, true);
    assert.equal(out.alreadyKnown, false);
    assert.equal(out.totalStagedInRound, 1);

    const risks = db.listRisks("run-1");
    assert.equal(risks.length, 1);
    assert.equal(risks[0]?.pc, 42);
    assert.deepEqual(risks[0]?.taskIds, ["task-1"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security_record_trace and security_record_finding persist immediately and survive commitPhase", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arkreverse-record-trace-"));
  const db = StateDatabase.open(join(dir, "state.sqlite"));
  try {
    createRun(db, {
      runId: "run-1",
      projectId: "proj-1",
      snapshotId: "snap-1",
      runConfigHash: "cfg-1",
      components: [{ taskId: "task-1", componentId: "comp-1" }],
    });
    const evHash = "sha256:ev-trace-1";
    db.recordEvidence({
      evidenceId: "ev-1",
      runId: "run-1",
      taskId: "task-1",
      phase: "trace",
      tool: "arkreverse_get_function",
      args: { functionEntityKey: "fn-1" },
      hash: evHash,
      content: "function onCreate(want) { web.loadUrl(want.uri); }",
      coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
    });
    const profile = parseModelProfile({
      id: "p1",
      revision: 1,
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "test",
      credentialRef: "cred-1",
      contextWindow: 64000,
    });
    const memory = new AnalysisMemory({
      database: db,
      runId: "run-1",
      taskId: "task-1",
      componentTaskId: "task-1",
      snapshotId: "snap-1",
      runConfigHash: "cfg-1",
      profile,
      promptVersion: "v1",
    });
    const tools = new AnalysisTools({
      port: {
        invoke: async (tool) => ({
          schemaVersion: 1,
          tool,
          queryKey: `${tool}:k`,
          snapshotId: "snap-1",
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          evidence: [],
          data: {},
        }),
      },
      database: db,
      context: { projectHandle: "proj-1", attachmentEpoch: "ep-1", snapshotId: "snap-1", storageRoot: dir },
      runId: "run-1",
      taskId: "task-1",
      signal: new AbortController().signal,
      memory,
    });
    const stepKey = "run-1:task-1:r1:trace:b1";
    tools.begin("trace", stepKey, 1, ["risk-1"]);
    const recordTrace = tools.tools().find(t => t.name === "security_record_trace");
    const recordFinding = tools.tools().find(t => t.name === "security_record_finding");
    assert.ok(recordTrace && recordFinding);

    const traceOut = JSON.parse(String(await recordTrace.invoke({
      traceId: "trace-1",
      riskIds: ["risk-1"],
      steps: [{ artifactId: "art-1", functionEntityKey: "fn-1", pc: 42, description: "want.uri flows directly to loadUrl" }],
      conclusion: "Exploitable arbitrary URL loading via DeepLink",
      evidence: [{ evidenceId: "ev-1", hash: evHash }],
      counterEvidence: [],
      completedRiskIds: ["risk-1", "risk-unassigned"],
    })));
    assert.equal(traceOut.recorded, true);
    assert.deepEqual(traceOut.completedRiskIds, ["risk-1"]);
    assert.deepEqual(traceOut.ignoredCompletedRiskIds, ["risk-unassigned"]);

    const findingOut = JSON.parse(String(await recordFinding.invoke({
      findingId: "finding-1",
      title: "Arbitrary WebView URL load via DeepLink",
      attackerVector: "malicious-webpage",
      taintedSource: "want.uri",
      sinkOperation: "web.loadUrl",
      securityEffect: "arbitrary-js-execution",
      exploitScenario: "Malicious webpage triggers app://open?url=https://evil.test",
      rootCauseLocation: "fn-1@42",
      missingControl: "Missing scheme/host allowlist",
      impactBoundary: "Privileged WebView origin",
      rootCause: "Untrusted want.uri passed directly to loadUrl",
      impact: "Attacker loads arbitrary origin in app WebView",
      preconditions: ["exported=true"],
      traceIds: ["trace-1"],
      evidence: [{ evidenceId: "ev-1", hash: evHash }],
      counterEvidence: [],
    })));
    assert.equal(findingOut.recorded, true);

    // Immediately visible in live SQLite reads before commitPhase
    const liveAnalysis = db.listAnalysis("task-1");
    assert.equal(liveAnalysis.traces.length, 1);
    assert.equal(liveAnalysis.traces[0]?.traceId, "trace-1");
    assert.equal(liveAnalysis.findings.length, 1);
    assert.equal(liveAnalysis.findings[0]?.findingId, "finding-1");
    assert.equal(liveAnalysis.findings[0]?.attackerVector, "malicious-webpage");
    assert.deepEqual(db.getStepAnalysis(stepKey).tracedRiskIds, ["risk-1"]);

    // Still preserved when commitPhase commits the step without duplicating
    db.recordIntent({
      stepKey,
      runId: "run-1",
      taskId: "task-1",
      roundNo: 1,
      phase: "trace",
      snapshotId: "snap-1",
      runConfigHash: "cfg-1",
      startCheckpointRef: null,
    });
    db.commitPhase({
      taskId: "task-1",
      candidates: [],
      completedRiskIds: ["risk-1"],
      traces: [],
      findings: [],
      receipt: {
        stepKey,
        outcome: "complete",
        outputRef: null,
        endCheckpointRef: null,
        coverage: { validSearch: true, pendingWork: [] },
        revision: 1,
      },
    });
    const afterCommit = db.listAnalysis("task-1");
    assert.equal(afterCommit.traces.length, 1);
    assert.equal(afterCommit.findings.length, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security_record_verification validates evidence and persists immediately in verify phase", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arkreverse-record-verify-"));
  const db = StateDatabase.open(join(dir, "state.sqlite"));
  try {
    createRun(db, {
      runId: "run-1",
      projectId: "proj-1",
      snapshotId: "snap-1",
      runConfigHash: "cfg-1",
      components: [{ taskId: "task-1", componentId: "comp-1" }],
    });
    const evHash = "sha256:ev-verify-1";
    db.recordEvidence({
      evidenceId: "ev-v1",
      runId: "run-1",
      taskId: "verify-1",
      phase: "verify",
      tool: "arkreverse_get_function",
      args: { functionEntityKey: "fn-1" },
      hash: evHash,
      content: "function onCreate(want) { web.loadUrl(want.uri); }",
      coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
    });
    const recordedVerdicts: Array<{ status: string; reason: string }> = [];
    const tools = new AnalysisTools({
      port: {
        invoke: async (tool) => ({
          schemaVersion: 1,
          tool,
          queryKey: `${tool}:k`,
          snapshotId: "snap-1",
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          evidence: [],
          data: {},
        }),
      },
      database: db,
      context: { projectHandle: "proj-1", attachmentEpoch: "ep-1", snapshotId: "snap-1", storageRoot: dir },
      runId: "run-1",
      taskId: "verify-1",
      signal: new AbortController().signal,
      onVerificationVerdict: verdict => {
        recordedVerdicts.push({ status: verdict.status, reason: verdict.reason });
        return { persisted: true, status: "supported-static" };
      },
    });
    const verifyTool = tools.tools().find(t => t.name === "security_record_verification");
    assert.ok(verifyTool);

    tools.begin("trace", "step-t1", 1);
    await assert.rejects(
      () => verifyTool.invoke({ status: "supported", reason: "confirmed", evidence: [{ evidenceId: "ev-v1", hash: evHash }] }),
      /only allowed during verify/,
    );

    tools.begin("verify", "verify-1");
    const bad = JSON.parse(String(await verifyTool.invoke({
      status: "supported",
      reason: "confirmed",
      evidence: [{ evidenceId: "missing", hash: "bad" }],
    })));
    assert.equal(bad.persisted, false);
    assert.equal(recordedVerdicts.length, 0);

    const ok = JSON.parse(String(await verifyTool.invoke({
      status: "supported",
      reason: "Re-read confirms missing allowlist",
      evidence: [{ evidenceId: "ev-v1", hash: evHash }],
    })));
    assert.equal(ok.persisted, true);
    assert.equal(ok.status, "supported-static");
    assert.equal(recordedVerdicts.length, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
