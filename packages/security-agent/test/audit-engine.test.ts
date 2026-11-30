import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AIMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AuditDatabase,
  buildAuditWorkflow,
  buildComponentAttackDossier,
  createAuditToolkit,
  createEntryNormalizationPolicy,
  normalizeComponentEntry,
  parseModelProfile,
  runReactLoop,
} from "../src/index.js";

const ARTIFACT_A = `sha256:${"1".repeat(64)}`;

function testProfile() {
  return parseModelProfile({
    id: "p1",
    revision: 1,
    provider: "openai-compatible",
    endpoint: "http://127.0.0.1:1/v1",
    modelId: "mock",
    credentialRef: "cred",
    contextWindow: 32_000,
    capabilities: { tools: true, streaming: true },
    limits: { concurrency: 2 },
  });
}

class ScriptedModel extends BaseChatModel {
  readonly turns: Array<AIMessage | Error>;
  index = 0;
  constructor(turns: Array<AIMessage | Error>) {
    super({});
    this.turns = turns;
  }
  override getName() { return "ChatOpenAI"; }
  override _llmType() { return "scripted"; }
  override bindTools(): this { return this; }
  override async _generate() {
    const next = this.turns[this.index++] ?? new AIMessage("done");
    if (next instanceof Error) throw next;
    return { generations: [{ text: String(next.content ?? ""), message: next }] };
  }
}

test("AuditDatabase & toolkit enforce Tier 1 dedup, 4-state verdict rules, strict PC verification, and clean deleteRun", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ark-v2-toolkit-"));
  const db = AuditDatabase.open(join(dir, "security-agent.sqlite"));
  try {
    db.createRun({
      runId: "run-1",
      projectId: "proj-1",
      snapshotId: "snap-1",
      metadata: { configHash: "cfg-1" },
      components: [{ taskId: "run-1:0", componentId: "comp-1", name: "MainAbility" }],
    });

    let hostCalls = 0;
    const toolkit = createAuditToolkit({
      role: "component",
      database: db,
      runId: "run-1",
      taskId: "run-1:0",
      componentName: "MainAbility",
      context: { projectHandle: "proj-1", snapshotId: "snap-1", attachmentEpoch: "ep-1", storageRoot: dir },
      signal: new AbortController().signal,
      port: {
        invoke: async tool => {
          hostCalls += 1;
          return {
            schemaVersion: 1,
            tool,
            queryKey: `${tool}:k`,
            snapshotId: "snap-1",
            coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
            evidence: [],
            data: { artifactId: ARTIFACT_A, functionEntityKey: "fn:Main.onCreate", instructions: [{ pc: 42, opcode: "call", text: "web.loadUrl(uri)" }] },
          };
        },
      },
    });

    const disasmTool = toolkit.tools.find(t => t.name === "arkreverse_get_disassembly")!;
    const firstRead = JSON.parse(String(await disasmTool.invoke({ functionEntityKey: "fn:Main.onCreate", offset: 0, limit: 50 })));
    const secondRead = JSON.parse(String(await disasmTool.invoke({ functionEntityKey: "fn:Main.onCreate", offset: 0, limit: 50 })));
    assert.equal(hostCalls, 1, "Identical read must be deduplicated without hitting host again");
    assert.equal(secondRead.cached, true);
    const evRef = firstRead.evidence[0];

    // Guarded verdict with pc: null succeeds
    const verdictTool = toolkit.tools.find(t => t.name === "security_record_verdict")!;
    const guardedOut = JSON.parse(String(await verdictTool.invoke({
      targetKey: "fn:SafeHandler",
      verdict: "guarded",
      conclusion: "Host allowlist blocks untrusted origin",
      steps: [{ functionEntityKey: "fn:SafeHandler", pc: null, description: "Allowlist check" }],
      evidence: [evRef],
      counterEvidence: ["isTrustedHost() returns false"],
    })));
    assert.equal(guardedOut.recorded, true);

    // Exploitable verdict without numeric pc is rejected
    const badExploit = JSON.parse(String(await verdictTool.invoke({
      targetKey: "fn:Main.onCreate",
      verdict: "exploitable",
      conclusion: "Missing PC",
      steps: [{ functionEntityKey: "fn:Main.onCreate", pc: null, description: "No PC" }],
      evidence: [evRef],
    })));
    assert.equal(badExploit.recorded, false);

    // Finding with wrong PC is rejected; finding with verified PC 42 succeeds
    const findingTool = toolkit.tools.find(t => t.name === "security_record_finding")!;
    const wrongPc = JSON.parse(String(await findingTool.invoke({
      title: "Arbitrary URL load",
      attackerVector: "malicious-webpage",
      taintedSource: "want.uri",
      sinkOperation: "web.loadUrl",
      securityEffect: "arbitrary-js-execution",
      exploitScenario: "DeepLink opens attacker URL",
      rootCauseLocation: "fn:Main.onCreate@999",
      missingControl: "host allowlist",
      impactBoundary: "WebView",
      rootCause: "Untrusted want.uri passed to loadUrl",
      impact: "JS execution in privileged WebView",
      steps: [{ artifactId: ARTIFACT_A, functionEntityKey: "fn:Main.onCreate", pc: 999, description: "Wrong PC" }],
      evidence: [evRef],
    })));
    assert.equal(wrongPc.recorded, false);

    const goodFinding = JSON.parse(String(await findingTool.invoke({
      title: "Arbitrary URL load",
      attackerVector: "malicious-webpage",
      taintedSource: "want.uri",
      sinkOperation: "web.loadUrl",
      securityEffect: "arbitrary-js-execution",
      exploitScenario: "DeepLink opens attacker URL",
      rootCauseLocation: "fn:Main.onCreate@42",
      missingControl: "host allowlist",
      impactBoundary: "WebView",
      rootCause: "Untrusted want.uri passed to loadUrl",
      impact: "JS execution in privileged WebView",
      steps: [{ artifactId: ARTIFACT_A, functionEntityKey: "fn:Main.onCreate", pc: 42, description: "want.uri reaches loadUrl" }],
      evidence: [evRef],
    })));
    assert.equal(goodFinding.recorded, true);
    assert.equal(db.listFindings("run-1").length, 1);

    // deleteRun cascades cleanly across all tables
    assert.equal(db.deleteRun("run-1"), true);
    assert.equal(db.getRun("run-1"), undefined);
    assert.equal(db.listFindings("run-1").length, 0);
    assert.equal(db.listVerdicts("run-1").length, 0);
    assert.equal(db.listEvidenceSummary("run-1").length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LangGraph audit workflow runs prepare -> audit -> merge -> verify_static -> verify_dynamic -> publish_report and recovers from context overflow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ark-v2-graph-"));
  const db = AuditDatabase.open(join(dir, "security-agent.sqlite"));
  try {
    const policy = createEntryNormalizationPolicy({
      id: "p",
      version: 1,
      platform: "HarmonyOS Stage",
      apiVersion: "manifest",
      exportedDefault: null,
      permissionsDefault: { value: [], basis: "none" },
    });
    const entry = {
      ...normalizeComponentEntry({
        snapshotId: "snap-1",
        kind: "ability",
        raw: { name: "MainAbility", srcEntry: "./ets/MainAbility.ets", exported: true },
        source: "parsed",
        jsonPointer: "/module/abilities/0",
        contentDigest: "d1",
        scopeComplete: true,
        policy,
      }).entry!,
      moduleName: "entry",
      source: null,
    };

    db.createRun({
      runId: "run-graph",
      projectId: "proj-1",
      snapshotId: "snap-1",
      metadata: { configHash: "cfg-1" },
      components: [{ taskId: "run-graph:0", componentId: entry.componentId, name: entry.name }],
    });

    // Capture evidenceId produced in turn 1 to pass into turn 2 & verifier
    let capturedEv: { evidenceId: string; hash: string } | undefined;
    const dynamicModel = new (class extends BaseChatModel {
      step = 0;
      override getName() { return "ChatOpenAI"; }
      override _llmType() { return "graph-test"; }
      override bindTools(): this { return this; }
      override async _generate(messages: Parameters<BaseChatModel["_generate"]>[0]) {
        const sys = String(messages[0]?.content ?? "");
        if (sys.includes("independent security verifier")) {
          const hasTool = messages.some(m => m._getType() === "tool");
          if (!hasTool) {
            const msg = new AIMessage({
              content: "",
              tool_calls: [{ id: "v1", name: "security_read_evidence", args: { evidenceId: capturedEv!.evidenceId } }],
            });
            return { generations: [{ text: "", message: msg }] };
          }
          const msg = new AIMessage({
            content: "",
            tool_calls: [{
              id: "v2",
              name: "security_record_verification",
              args: { status: "supported-static", reason: "Confirmed unchecked loadUrl", evidence: [capturedEv!] },
            }],
          });
          return { generations: [{ text: "", message: msg }] };
        }
        // Component audit: simulate a context overflow on turn 2 before recovering via Tier 3 compaction
        this.step += 1;
        if (this.step === 1) {
          const msg = new AIMessage({
            content: "",
            tool_calls: [{ id: "c1", name: "arkreverse_get_disassembly", args: { functionEntityKey: "fn:Main.onCreate", offset: 0, limit: 50 } }],
          });
          return { generations: [{ text: "", message: msg }] };
        }
        if (this.step === 2) {
          // Extract real evidence from the tool result message
          const toolMsg = messages.find(m => m._getType() === "tool");
          capturedEv = (JSON.parse(String(toolMsg?.content ?? "{}")) as { evidence: { evidenceId: string; hash: string }[] }).evidence[0];
          throw new Error("BadRequestError: context_length_exceeded");
        }
        const msg = new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "c2",
              name: "security_record_finding",
              args: {
                title: "Arbitrary WebView URL load",
                attackerVector: "malicious-webpage",
                taintedSource: "want.uri",
                sinkOperation: "web.loadUrl",
                securityEffect: "arbitrary-js-execution",
                exploitScenario: "Open attacker webpage",
                rootCauseLocation: "fn:Main.onCreate@42",
                missingControl: "host allowlist",
                impactBoundary: "WebView",
                rootCause: "Unchecked want.uri",
                impact: "Arbitrary JS execution",
                steps: [{ artifactId: ARTIFACT_A, functionEntityKey: "fn:Main.onCreate", pc: 42, description: "loadUrl sink" }],
                evidence: [capturedEv!],
              },
            },
            {
              id: "c3",
              name: "security_finish_component",
              args: { summary: "Found 1 exploitable WebView loadUrl path." },
            },
          ],
        });
        return { generations: [{ text: "", message: msg }] };
      }
    })({});

    let dynamicCalled = false;
    const workflow = buildAuditWorkflow({
      database: db,
      port: {
        invoke: async tool => ({
          schemaVersion: 1,
          tool,
          queryKey: `${tool}:k`,
          snapshotId: "snap-1",
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          evidence: [],
          data: tool === "arkreverse_get_disassembly"
            ? { artifactId: ARTIFACT_A, functionEntityKey: "fn:Main.onCreate", instructions: [{ pc: 42, opcode: "call", text: "web.loadUrl(uri)" }] }
            : { items: [] },
        }),
      },
      context: { projectHandle: "proj-1", snapshotId: "snap-1", attachmentEpoch: "ep-1", storageRoot: dir },
      model: dynamicModel,
      profile: testProfile(),
      components: [entry],
      entryGaps: [],
      concurrency: 1,
      maxTurnsPerComponent: 10,
      controller: new AbortController(),
      assertAttached: async () => undefined,
      formatError: e => String(e),
      dynamicVerify: async ({ finding, staticVerification }) => {
        dynamicCalled = true;
        return {
          ...staticVerification,
          status: "confirmed-dynamic",
          stage: "dynamic",
          reason: `Dynamically confirmed ${finding.title} on emulator`,
        };
      },
    });

    await workflow.invoke({ runId: "run-graph" });

    const run = db.getRun("run-graph")!;
    assert.equal(run.state, "completed");
    assert.ok(run.report);
    assert.equal(dynamicCalled, true, "Pluggable dynamicVerify stage must run for supported-static findings");
    const findings = db.listFindings("run-graph");
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.verification?.status, "confirmed-dynamic");
    assert.equal(db.compactionCount("run-graph"), 1, "Overflow recovery must record a Tier 3 compaction");
    const reportJson = JSON.parse(run.report!.json);
    assert.equal(reportJson.counts.findingsByStatus["confirmed-dynamic"], 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attack-surface dossier pre-fetches top entry sourcePreview, directCallees, and priorityHubs", async () => {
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
    raw: { name: "MainAbility", srcEntry: "./ets/MainAbility.ets", exported: true },
    source: "parsed",
    jsonPointer: "/module/abilities/0",
    contentDigest: "digest-1",
    scopeComplete: true,
    policy,
  }).entry!;

  const dossier = await buildComponentAttackDossier({
    scope: { projectHandle: "proj-1", attachmentEpoch: "ep-1", snapshotId: "snap-1" },
    entry,
    port: {
      invoke: async (tool, args) => {
        const record = (args ?? {}) as Record<string, unknown>;
        const data = (() => {
          if (tool === "arkreverse_list_source_files") return { files: [{ fileId: "file-main", path: "ets/MainAbility.ets" }] };
          if (tool === "arkreverse_search" && record.query === "onCreate") return { items: [{ entityKey: "fn:MainAbility.onCreate", name: "onCreate", fileId: "file-main" }] };
          if (tool === "arkreverse_search" && record.query === "onNewWant") return { items: [{ entityKey: "fn:MainAbility.onNewWant", name: "onNewWant", fileId: "file-main" }] };
          if (tool === "arkreverse_get_graph") {
            return {
              nodes: [
                { entityKey: String(record.entityKey), name: "entry" },
                { entityKey: "fn:Router.dispatchWant", name: "dispatchWant" },
              ],
              edges: [{ from: String(record.entityKey), to: "fn:Router.dispatchWant" }],
            };
          }
          if (tool === "arkreverse_get_function") return { source: "function entry(want) { Router.dispatchWant(want.uri); }" };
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

  assert.equal(dossier.entryFunctions.length, 2);
  assert.ok(dossier.entryFunctions[0]?.sourcePreview?.includes("Router.dispatchWant"));
  assert.ok((dossier.priorityHubs ?? []).some(h => h.entityKey === "fn:Router.dispatchWant"));
});

test("runReactLoop stops cleanly when model returns no tool calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ark-v2-loop-"));
  const db = AuditDatabase.open(join(dir, "security-agent.sqlite"));
  try {
    db.createRun({
      runId: "r1",
      projectId: "p1",
      snapshotId: "s1",
      metadata: {},
      components: [{ taskId: "r1:0", componentId: "c1", name: "Comp" }],
    });
    const res = await runReactLoop({
      model: new ScriptedModel([new AIMessage("Audit complete with no findings.")]),
      tools: [],
      systemPrompt: "SYS",
      initialPrompt: "BRIEF",
      contextWindow: 32_000,
      maxTurns: 5,
      database: db,
      runId: "r1",
      taskId: "r1:0",
      componentTaskId: "r1:0",
      role: "component",
      phase: "audit",
      signal: new AbortController().signal,
      getDurableFacts: () => ({ contracts: [], verdicts: [], findings: [], visitedTargets: [] }),
      isFinished: () => false,
    });
    assert.equal(res.turnsUsed, 1);
    assert.equal(res.finalText, "Audit complete with no findings.");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runReactLoop triggers stall detector after consecutive no-progress turns and runs wrap-up turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ark-v2-stall-"));
  const db = AuditDatabase.open(join(dir, "security-agent.sqlite"));
  try {
    db.createRun({
      runId: "r-stall",
      projectId: "p1",
      snapshotId: "s1",
      metadata: {},
      components: [{ taskId: "r-stall:0", componentId: "c1", name: "Comp" }],
    });
    const toolkit = createAuditToolkit({
      role: "component",
      database: db,
      context: { projectHandle: "p1", snapshotId: "s1", attachmentEpoch: "ep", storageRoot: dir },
      runId: "r-stall",
      taskId: "r-stall:0",
      signal: new AbortController().signal,
      port: {
        invoke: async tool => ({
          schemaVersion: 1,
          tool,
          queryKey: `${tool}:k`,
          snapshotId: "s1",
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          evidence: [],
          data: { items: [] },
        }),
      },
    });
    let calls = 0;
    const stallModel = new (class extends BaseChatModel {
      override getName() { return "ChatOpenAI"; }
      override _llmType() { return "stall-test"; }
      override bindTools(): this { return this; }
      override async _generate(messages: Parameters<BaseChatModel["_generate"]>[0]) {
        calls += 1;
        const last = String(messages.at(-1)?.content ?? "");
        if (last.includes("Read tools are now disabled")) {
          const msg = new AIMessage({
            content: "",
            tool_calls: [{ id: `fin_${calls}`, name: "security_finish_component", args: { summary: "连续无新进展后已完成收尾总结。" } }],
          });
          return { generations: [{ text: "", message: msg }] };
        }
        // Keep issuing the exact same cached search every turn -> zero progress after turn 1
        const msg = new AIMessage({
          content: "",
          tool_calls: [{ id: `s_${calls}`, name: "arkreverse_search", args: { query: "sameQuery" } }],
        });
        return { generations: [{ text: "", message: msg }] };
      }
    })({});

    const res = await runReactLoop({
      model: stallModel,
      tools: toolkit.tools,
      systemPrompt: "SYS",
      initialPrompt: "BRIEF",
      contextWindow: 32_000,
      maxTurns: 100,
      maxStalledTurns: 3,
      database: db,
      runId: "r-stall",
      taskId: "r-stall:0",
      componentTaskId: "r-stall:0",
      role: "component",
      phase: "audit",
      signal: new AbortController().signal,
      getDurableFacts: () => ({ contracts: [], verdicts: [], findings: [], visitedTargets: [...toolkit.visitedTargets] }),
      getProgressSignature: () => `${toolkit.visitedTargets.size}`,
      isFinished: toolkit.isFinished,
    });
    assert.equal(res.stoppedByStall, true);
    assert.equal(res.finishedByTool, true);
    assert.equal(res.turnsUsed, 4); // turn 1 discovers target, turns 2-4 stall -> wrap-up
    assert.equal(toolkit.getFinishSummary(), "连续无新进展后已完成收尾总结。");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runReactLoop wrap-up rejects non-finish tools on turn 2 and recovers cleanly on turn 3", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ark-v2-wrap-"));
  const db = AuditDatabase.open(join(dir, "security-agent.sqlite"));
  try {
    db.createRun({
      runId: "r-wrap",
      projectId: "p1",
      snapshotId: "s1",
      metadata: {},
      components: [{ taskId: "r-wrap:0", componentId: "c1", name: "Comp" }],
    });
    const toolkit = createAuditToolkit({
      role: "component",
      database: db,
      context: { projectHandle: "p1", snapshotId: "s1", attachmentEpoch: "ep", storageRoot: dir },
      runId: "r-wrap",
      taskId: "r-wrap:0",
      signal: new AbortController().signal,
      port: {
        invoke: async tool => ({
          schemaVersion: 1,
          tool,
          queryKey: `${tool}:k`,
          snapshotId: "s1",
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          evidence: [],
          data: { items: [] },
        }),
      },
    });
    let calls = 0;
    const wrapModel = new (class extends BaseChatModel {
      override getName() { return "ChatOpenAI"; }
      override _llmType() { return "wrap-test"; }
      override bindTools(): this { return this; }
      override async _generate(messages: Parameters<BaseChatModel["_generate"]>[0]) {
        calls += 1;
        const last = String(messages.at(-1)?.content ?? "");
        if (calls === 1) {
          return {
            generations: [{
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [{ id: "s1", name: "arkreverse_search", args: { query: "foo bar" } }],
              }),
            }],
          };
        }
        if (last.includes("Read tools are now disabled")) {
          // Wrap Turn 0: model calls security_propose_followup + security_record_contract (not finish yet)
          const toolMsg = messages.find(m => m._getType() === "tool");
          const parsed = JSON.parse(String(toolMsg?.content ?? "{}")) as { evidence?: { evidenceId: string; hash: string }[] };
          const evId = parsed.evidence![0]!;
          return {
            generations: [{
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: "fu1",
                    name: "security_propose_followup",
                    args: {
                      kind: "chain_correlation",
                      targetName: "BridgeMod",
                      sharedKey: "bridge:wrap-test",
                      entryReachability: "External URL reaches WebView",
                      continuationTargets: ["DomCoreBridge.call"],
                      evidence: [{ evidenceId: evId.evidenceId, hash: evId.hash }],
                    },
                  },
                  { id: "c1", name: "security_record_contract", args: { functionEntityKey: "fn:1", symbolName: "f", contractKind: "guard", taintSummary: "ok", trustVerdict: "safe-guarded", evidence: [] } },
                ],
              }),
            }],
          };
        }
        if (calls === 3) {
          // Wrap Turn 1: model stubbornly tries calling security_record_contract again -> MUST be rejected!
          return {
            generations: [{
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [{ id: "c2", name: "security_record_contract", args: { functionEntityKey: "fn:2", symbolName: "f2", contractKind: "guard", taintSummary: "ok", trustVerdict: "safe-guarded", evidence: [] } }],
              }),
            }],
          };
        }
        // Wrap Turn 2: after rejection, model calls security_finish_component
        return {
          generations: [{
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: [{ id: "fin", name: "security_finish_component", args: { summary: "强制收尾总结成功。" } }],
            }),
          }],
        };
      }
    })({});

    const res = await runReactLoop({
      model: wrapModel,
      tools: toolkit.tools,
      systemPrompt: "SYS",
      initialPrompt: "BRIEF",
      contextWindow: 32_000,
      maxTurns: 1,
      database: db,
      runId: "r-wrap",
      taskId: "r-wrap:0",
      componentTaskId: "r-wrap:0",
      role: "component",
      phase: "audit",
      signal: new AbortController().signal,
      getDurableFacts: () => ({ contracts: [], verdicts: [], findings: [], visitedTargets: [] }),
      isFinished: toolkit.isFinished,
    });
    assert.equal(res.finishedByTool, true);
    assert.equal(toolkit.getFinishSummary(), "强制收尾总结成功。");
    assert.equal(toolkit.getFollowupsProposed(), 1);
    // Ensure Turn 1 rejected security_record_contract and triggered Turn 2
    assert.equal(calls, 4);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools provide multi-word search hints and tolerate verdict/followup schema variations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ark-v2-tools-"));
  const db = AuditDatabase.open(join(dir, "security-agent.sqlite"));
  try {
    db.createRun({
      runId: "r-tools",
      projectId: "p1",
      snapshotId: "s1",
      metadata: {},
      components: [{ taskId: "r-tools:0", componentId: "c1", name: "MainAbility" }],
    });
    const toolkit = createAuditToolkit({
      role: "component",
      database: db,
      context: { projectHandle: "p1", snapshotId: "s1", attachmentEpoch: "ep", storageRoot: dir },
      runId: "r-tools",
      taskId: "r-tools:0",
      componentName: "MainAbility",
      signal: new AbortController().signal,
      port: {
        invoke: async tool => ({
          schemaVersion: 1,
          tool,
          queryKey: `${tool}:k`,
          snapshotId: "s1",
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          evidence: [],
          data: { items: [] },
        }),
      },
    });
    const searchTool = toolkit.tools.find(t => t.name === "arkreverse_search")!;
    const verdictTool = toolkit.tools.find(t => t.name === "security_record_verdict")!;
    const followupTool = toolkit.tools.find(t => t.name === "security_propose_followup")!;

    const searchRaw = JSON.parse(String(await searchTool.invoke({ query: "transcode appId" })));
    assert.ok(typeof searchRaw.hint === "string" && searchRaw.hint.includes("SINGLE identifier"));
    const evRef = searchRaw.evidence[0];

    // Verdict with alias fields + evidenceId-only ref (hash auto-hydrated from SQLite!)
    const verdictRes = JSON.parse(String(await verdictTool.invoke({
      verdict: "guarded",
      functionEntityKey: "fn:guard1",
      symbolName: "Guard.check",
      taintSummary: "校验通过",
      reason: "无外部可控面",
      evidence: [{ evidenceId: evRef.evidenceId }],
    })));
    assert.equal(verdictRes.recorded, true);
    const savedVerdict = db.listVerdicts("r-tools", "r-tools:0")[0]!;
    assert.equal(savedVerdict.evidence[0]?.hash, evRef.hash);

    // Wrong explicit hash or unknown evidenceId must still be rejected
    const badHashRes = JSON.parse(String(await verdictTool.invoke({
      targetKey: "fn:bad",
      verdict: "guarded",
      conclusion: "bad hash",
      evidence: [{ evidenceId: evRef.evidenceId, hash: "sha256:deadbeef" }],
    })));
    assert.equal(badHashRes.recorded, false);

    // Follow-up with string continuationTargets instead of object items
    const followupRes = JSON.parse(String(await followupTool.invoke({
      kind: "chain_correlation",
      targetName: "BridgeModuleA",
      sharedKey: "bridge:module-a",
      entryReachability: "External URL reaches main WebView",
      continuationTargets: ["DomCoreBridge.call", "BridgePageUrlGuard.check"],
      evidence: [evRef],
    })));
    assert.equal(followupRes.enqueued, true);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools add pagination hint on nextCursor, strip heavy navigation from evidence, and preserve resume cache + max-rounds state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ark-v2-pagination-"));
  const db = AuditDatabase.open(join(dir, "security-agent.sqlite"));
  try {
    db.createRun({
      runId: "r-page",
      projectId: "p1",
      snapshotId: "s1",
      metadata: { configHash: "c1" },
      components: [{ taskId: "r-page:0", componentId: "comp:0", name: "SvcExt" }],
    });
    let hostInvocations = 0;
    const makePort = () => ({
      invoke: async (tool: string) => {
        hostInvocations += 1;
        if (tool === "arkreverse_search") {
          return {
            schemaVersion: 1 as const,
            tool,
            queryKey: `${tool}:k`,
            snapshotId: "s1",
            coverage: { complete: false, truncated: true, nextCursor: "cur_page_2", gaps: [] },
            evidence: [],
            data: { items: [{ entityKey: "fn:1", name: "handleRequest" }], nextCursor: "cur_page_2" },
          };
        }
        return {
          schemaVersion: 1 as const,
          tool,
          queryKey: `${tool}:k`,
          snapshotId: "s1",
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          evidence: [],
          data: {
            sourceId: "unit:1",
            filename: "Handler.ts",
            content: "function handleRequest() {}",
            navigation: { giantBlob: "x".repeat(50_000) },
          },
        };
      },
    });

    const tk1 = createAuditToolkit({
      role: "component",
      database: db,
      runId: "r-page",
      taskId: "r-page:0",
      context: { projectHandle: "p1", snapshotId: "s1", attachmentEpoch: "e1", storageRoot: dir },
      componentName: "SvcExt",
      signal: new AbortController().signal,
      port: makePort(),
    });

    const searchTool = tk1.tools.find(t => t.name === "arkreverse_search")!;
    const fnTool = tk1.tools.find(t => t.name === "arkreverse_get_function")!;

    const searchRes = JSON.parse(String(await searchTool.invoke({ query: "handleRequest" })));
    assert.ok(typeof searchRes.hint === "string" && searchRes.hint.includes("cur_page_2"), "must surface explicit pagination hint");

    const fnRes = JSON.parse(String(await fnTool.invoke({ functionEntityKey: "fn:1" })));
    const storedEv = db.getEvidence("r-page", fnRes.evidence[0].evidenceId)!;
    assert.ok(!storedEv.content.includes("giantBlob"), "heavy navigation blob must be stripped before SQLite persistence");
    assert.ok(storedEv.content.includes("handleRequest"), "function content must remain intact");
    assert.equal(hostInvocations, 2);

    // Resumed toolkit hydrated from SQLite evidence cache must serve identical reads without re-hitting host
    const cachedRows = db.listEvidenceCacheForTask("r-page", "r-page:0").map(ev => ({
      tool: ev.tool,
      args: ev.args,
      evidence: { evidenceId: ev.evidenceId, hash: ev.hash },
      chars: ev.chars,
    }));
    const tk2 = createAuditToolkit({
      role: "component",
      database: db,
      runId: "r-page",
      taskId: "r-page:0",
      context: { projectHandle: "p1", snapshotId: "s1", attachmentEpoch: "e1", storageRoot: dir },
      componentName: "SvcExt",
      initialEvidenceCache: cachedRows,
      signal: new AbortController().signal,
      port: makePort(),
    });
    const resumedFnTool = tk2.tools.find(t => t.name === "arkreverse_get_function")!;
    const cachedRead = JSON.parse(String(await resumedFnTool.invoke({ functionEntityKey: "fn:1" })));
    assert.equal(cachedRead.cached, true);
    assert.equal(hostInvocations, 2, "resumed read must hit hydrated readCache instead of host");

    // Verify finishedInWrapUp is set when maxTurns ceiling triggers wrap-up finish
    const wrapModel = new ScriptedModel([
      new AIMessage({ content: "", tool_calls: [{ id: "t1", name: "arkreverse_search", args: { query: "q1" } }] }),
      new AIMessage({ content: "", tool_calls: [{ id: "t2", name: "arkreverse_search", args: { query: "q2" } }] }),
      // Wrap-up turn calls security_finish_component
      new AIMessage({ content: "", tool_calls: [{ id: "tw", name: "security_finish_component", args: { summary: "达到轮次上限收尾" } }] }),
    ]);
    let savedCheckpointTurns = 0;
    const loopRes = await runReactLoop({
      model: wrapModel,
      tools: tk2.tools,
      systemPrompt: "sys",
      initialPrompt: "init",
      contextWindow: 32_000,
      maxTurns: 2,
      database: db,
      runId: "r-page",
      taskId: "r-page:0",
      componentTaskId: "r-page:0",
      role: "component",
      phase: "audit",
      signal: new AbortController().signal,
      getDurableFacts: () => ({ contracts: [], verdicts: [], findings: [], visitedTargets: [] }),
      isFinished: tk2.isFinished,
      onCheckpoint: cp => { savedCheckpointTurns = cp.turnsUsed; },
    });
    assert.equal(loopRes.finishedByTool, true);
    assert.equal(loopRes.finishedInWrapUp, true, "finish inside wrap-up must be flagged so task is marked max-rounds rather than converged");
    assert.equal(loopRes.turnsUsed, 2);
    assert.equal(savedCheckpointTurns, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
