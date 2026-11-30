import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AIMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { AnalysisToolPort } from "@arkreverse/plugin-sdk/node";
import {
  buildComponentAttackDossier,
  buildFollowupTaskDossier,
  buildGlobalSecurityIndex,
  discoverWebViewBridgeEntries,
} from "../src/application/attack-surface.js";
import { selectPatternCards } from "../src/runtime/prompts.js";
import { createEntryNormalizationPolicy, normalizeComponentEntry } from "../src/domain/entry-normalization.js";
import { buildAuditWorkflow } from "../src/graph/audit-graph.js";
import { parseModelProfile } from "../src/models/model-factory.js";
import { AuditDatabase } from "../src/storage/database.js";

const policy = createEntryNormalizationPolicy({
  id: "test-policy",
  version: 1,
  platform: "HarmonyOS Stage",
  apiVersion: "manifest",
  exportedDefault: null,
  permissionsDefault: { value: [], basis: "test" },
});

const scope = {
  projectHandle: "proj:test",
  snapshotId: "snap:1",
  attachmentEpoch: "epoch:1",
};

function ok(data: unknown) {
  return {
    schemaVersion: 1 as const,
    snapshotId: "snap:1",
    queryKey: "q:test",
    data,
    coverage: { complete: true, nextCursor: null, truncated: false, gaps: [] },
    evidence: [],
  };
}

test("discoverWebViewBridgeEntries groups JSBridge registrations by module and seeds attack dossier", async () => {
  const port: AnalysisToolPort = {
    async invoke(toolName, args) {
      const input = args as Record<string, unknown>;
      if (toolName === "arkreverse_search") {
        if (input.query === "registerJavaScriptProxy") {
          return ok({
            items: [{ entityKey: "sym:registerJavaScriptProxy", kind: "string", stringValue: "registerJavaScriptProxy" }],
          });
        }
        if (input.query === "loadUrl") {
          return ok({
            items: Array.from({ length: 6 }, (_, i) => ({
              entityKey: `fn:loadUrl_${i}`,
              name: `loadUrl_${i}`,
              fileId: `file:web_${i}`,
            })),
          });
        }
        if (input.query === "http.request") {
          return ok({
            items: [{ entityKey: "fn:httpRequest", name: "http.request", fileId: "file:net" }],
          });
        }
        if (input.query === "fs.open") {
          return ok({
            items: [{ entityKey: "fn:fsOpen", name: "fs.open", fileId: "file:fs" }],
          });
        }
        return ok({ items: [] });
      }
      if (toolName === "arkreverse_find_references") {
        if (input.entityKey === "sym:registerJavaScriptProxy") {
          return ok({
            references: [
              {
                callerEntityKey: "fn:attachBridge",
                callerName: "attachBridge",
                sourceUnitKey: "unit:transcode-helper",
                sourcePath: "x_thunder_transcode/src/main/ets/transcode/XLWebTranscodeHelper.ts",
              },
              {
                callerEntityKey: "fn:mainWebInit",
                callerName: "initWebProxy",
                sourceUnitKey: "unit:main-web",
                sourcePath: "entry/src/main/ets/web/MainWeb.ts",
              },
            ],
          });
        }
        return ok({ references: [] });
      }
      if (toolName === "arkreverse_get_graph") {
        return ok({ nodes: [], edges: [] });
      }
      if (toolName === "arkreverse_get_function") {
        return ok({ text: "controller.registerJavaScriptProxy(bridge, '_Bridge_', ['call']);" });
      }
      return ok({});
    },
  };

  const discovered = await discoverWebViewBridgeEntries({
    port,
    scope,
    snapshotId: "snap:1",
    policy,
  });

  assert.equal(discovered.length, 2);
  const transcode = discovered.find(entry => entry.moduleName === "x_thunder_transcode");
  assert.ok(transcode);
  assert.equal(transcode.kind, "webview-bridge");
  assert.equal(transcode.effectiveExposure, "public");
  assert.ok(transcode.attackVectors.includes("cross-origin-sop-cors-bypass"));

  const dossier = await buildComponentAttackDossier({ port, scope, entry: transcode });
  assert.equal(dossier.entryFunctions.length, 1);
  assert.equal(dossier.entryFunctions[0]?.functionEntityKey, "fn:attachBridge");
  assert.ok(dossier.entryFunctions[0]?.sourcePreview?.includes("registerJavaScriptProxy"));

  // Balanced anchor selection must not let loadUrl starve network/file anchors
  const categories = new Set(dossier.unlinkedHighRiskAnchors.map(a => a.category));
  assert.ok(categories.has("web"), "should include web anchors");
  assert.ok(categories.has("network"), "should include network anchors without starvation");
  assert.ok(categories.has("file"), "should include file anchors without starvation");

  // Global index bundles anchors and WebView bridges once per run
  const globalIndex = await buildGlobalSecurityIndex({ port, scope, snapshotId: "snap:1", policy });
  assert.equal(globalIndex.webviewBridges.length, 2);
  assert.ok(globalIndex.anchors.length >= 3);
});

class DynamicFollowupModel extends BaseChatModel {
  callIndex = 0;
  readonly observedPrompts: string[] = [];
  override getName() { return "ChatOpenAI"; }
  override _llmType() { return "dynamic-followup-mock"; }
  override bindTools(): this { return this; }
  override async _generate(messages: readonly { content: unknown }[]) {
    this.callIndex += 1;
    const text = messages.map(m => String(m.content)).join("\n");
    this.observedPrompts.push(text);
    const isChainTask = text.includes("Cross-Component Chain Correlation");

    if (!isChainTask) {
      // Component triage: read 1 function, then propose a chain_correlation follow-up, then finish
      const evMatch = /"evidenceId"\s*:\s*"(ev:[^"]+)"[\s\S]*?"hash"\s*:\s*"(sha256:[^"]+)"/.exec(text);
      if (!evMatch) {
        return {
          generations: [{
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: [{ id: `c_${this.callIndex}`, name: "arkreverse_get_function", args: { functionEntityKey: "fn:mainOnCreate" } }],
            }),
          }],
        };
      }
      if (!text.includes("\"enqueued\":true")) {
        return {
          generations: [{
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: [{
                id: `c_${this.callIndex}`,
                name: "security_propose_followup",
                args: {
                  kind: "chain_correlation",
                  targetName: "MainAbility -> x_thunder_transcode JSBridge",
                  sharedKey: "chain:MainAbility->x_thunder_transcode",
                  entryReachability: "MainAbility hosts main browser WebView loading arbitrary external webpages.",
                  continuationTargets: [{ symbol: "attachWebView", filePath: "x_thunder_transcode/src/main/ets/transcode/XLWebTranscodeHelper.ts", reason: "Registers JSBridge proxy on browser WebView" }],
                  candidateSinks: ["http.request"],
                  evidence: [{ evidenceId: evMatch[1]!, hash: evMatch[2]! }],
                },
              }],
            }),
          }],
        };
      }
      return {
        generations: [{
          text: "",
          message: new AIMessage({
            content: "",
            tool_calls: [{ id: `c_${this.callIndex}`, name: "security_finish_component", args: { summary: "主入口已分析并派生 JSBridge 跨组件链任务。" } }],
          }),
        }],
      };
    }

    // Chain correlation task: record guarded verdict & finish
    const evMatch = /"evidenceId"\s*:\s*"(ev:[^"]+)"[\s\S]*?"hash"\s*:\s*"(sha256:[^"]+)"/.exec(text);
    if (!text.includes("\"recorded\":true") && evMatch) {
      return {
        generations: [{
          text: "",
          message: new AIMessage({
            content: "",
            tool_calls: [{
              id: `c_${this.callIndex}`,
              name: "security_record_verdict",
              args: {
                targetKey: "chain:MainAbility->x_thunder_transcode",
                verdict: "guarded",
                conclusion: "Verified origin allowlist blocks untrusted pages.",
                evidence: [{ evidenceId: evMatch[1]!, hash: evMatch[2]! }],
              },
            }],
          }),
        }],
      };
    }
    return {
      generations: [{
        text: "",
        message: new AIMessage({
          content: "",
          tool_calls: [{ id: `c_${this.callIndex}`, name: "security_finish_component", args: { summary: "跨组件链已验证闭环。" } }],
        }),
      }],
    };
  }
}

test("buildAuditWorkflow dynamically dispatches security_propose_followup chain_correlation tasks until queue drains", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arkr-followup-"));
  const db = AuditDatabase.open(join(dir, "security-agent.sqlite"));
  try {
    const normalized = normalizeComponentEntry({
      snapshotId: "snap:1",
      kind: "ability",
      raw: { name: "MainAbility", srcEntry: "./ets/MainAbility.ets", exported: true, permissions: [] },
      source: "parsed",
      jsonPointer: "/module/abilities/0",
      contentDigest: "sha256:" + "a".repeat(64),
      scopeComplete: true,
      policy,
    }).entry!;
    const entry = { ...normalized, moduleName: "entry", source: null };
    const profile = parseModelProfile({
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

    db.createRun({
      runId: "run:followup",
      projectId: "proj:test",
      snapshotId: "snap:1",
      metadata: { configHash: "cfg:1" },
      components: [{ taskId: "run:followup:0", componentId: entry.componentId, name: entry.name }],
    });

    const port: AnalysisToolPort = {
      async invoke(toolName, args) {
        const input = args as Record<string, unknown>;
        if (toolName === "arkreverse_get_function") {
          return ok({ text: "export class MainAbility { onCreate() { loadMainWebView(); } }", functionEntityKey: input.functionEntityKey });
        }
        if (toolName === "arkreverse_search" && input.query === "registerJavaScriptProxy") {
          return ok({ items: [{ entityKey: "sym:reg", kind: "string", stringValue: "registerJavaScriptProxy" }] });
        }
        if (toolName === "arkreverse_find_references" && input.entityKey === "sym:reg") {
          return ok({
            items: [{
              sourceKey: "fn:attachWebView",
              sourceName: "attachWebView",
              sourcePath: "x_thunder_transcode/src/main/ets/transcode/XLWebTranscodeHelper.ts",
            }],
          });
        }
        return ok({ items: [], nodes: [], edges: [] });
      },
    };

    const model = new DynamicFollowupModel({});
    const controller = new AbortController();
    const workflow = buildAuditWorkflow({
      database: db,
      port,
      context: { ...scope, storageRoot: dir },
      model,
      profile,
      components: [entry],
      entryGaps: [],
      concurrency: 2,
      maxTurnsPerComponent: 10,
      controller,
      assertAttached: async () => {},
      formatError: err => String(err),
    });

    await workflow.invoke({ runId: "run:followup" });

    const tasks = db.listComponents("run:followup");
    assert.equal(tasks.length, 2, "should have original component_triage + dynamically spawned chain_correlation");
    assert.equal(tasks[0]?.taskKind, "component_triage");
    assert.equal(tasks[0]?.state, "converged");
    assert.equal(tasks[1]?.taskKind, "chain_correlation");
    assert.equal(tasks[1]?.name, "MainAbility -> x_thunder_transcode JSBridge");
    assert.equal(tasks[1]?.parentTaskId, "run:followup:0");
    assert.equal(tasks[1]?.state, "converged");
    assert.equal(db.getRun("run:followup")?.state, "completed");

    // Verify duplicate enqueue returns duplicate: true without adding a 3rd row,
    // even when proposed under the alternate follow-up kind (shared_handler vs chain_correlation).
    const dup = db.enqueueFollowup({
      runId: "run:followup",
      payload: {
        ...tasks[1]!.followupPayload!,
        kind: "shared_handler",
      },
    });
    assert.equal(dup.enqueued, false);
    assert.equal(dup.duplicate, true);
    assert.equal(db.listComponents("run:followup").length, 2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildGlobalSecurityIndex, buildComponentAttackDossier, buildFollowupTaskDossier, and selectPatternCards support IPC + privacy/data anchors", async () => {
  const port: AnalysisToolPort = {
    async invoke(toolName, args) {
      const input = args as Record<string, unknown>;
      if (toolName === "arkreverse_get_app_info") {
        return ok({
          modules: [{
            name: "entry",
            permissions: [
              { name: "ohos.permission.INTERNET" },
              { name: "ohos.permission.READ_PASTEBOARD" },
              { name: "ohos.permission.NOTIFICATION_CONTROLLER" },
            ],
            components: [],
          }],
        });
      }
      if (toolName === "arkreverse_list_source_files") {
        return ok({
          files: [{ fileId: "unit:svc", path: "entry/src/main/ets/DemoServiceExt.ts" }],
        });
      }
      if (toolName === "arkreverse_get_source_file") {
        return ok({
          fileId: "unit:svc",
          logicalPath: "entry/src/main/ets/DemoServiceExt.ts",
          functions: [
            { entityKey: "fn:svcOnConnect", displayName: "DemoServiceExt.onConnect" },
            { entityKey: "fn:svcOnRemote", displayName: "DemoServiceExt.onRemoteRequest" },
          ],
        });
      }
      if (toolName === "arkreverse_search") {
        if (input.query === "pasteboard") {
          return ok({ items: [{ entityKey: "fn:readPaste", name: "pasteboard.getSystemPasteboard", fileId: "unit:paste" }] });
        }
        if (input.query === "relationalStore") {
          return ok({ items: [{ entityKey: "fn:rdbQuery", name: "relationalStore.getRdbStore", fileId: "unit:rdb" }] });
        }
        if (input.query === "onRemoteMessageRequest") {
          return ok({ items: [{ entityKey: "fn:stubDispatch", name: "onRemoteMessageRequest", fileId: "unit:stub" }] });
        }
        return ok({ items: [] });
      }
      if (toolName === "arkreverse_get_graph") {
        return ok({ nodes: [], edges: [] });
      }
      if (toolName === "arkreverse_get_function") {
        return ok({
          sourceId: "unit:handlerA",
          logicalPath: "data_mod/src/main/ets/HandlerA.ts",
          content: "function handle() { return pasteboard.getData(); }",
        });
      }
      return ok({});
    },
  };

  const globalIndex = await buildGlobalSecurityIndex({ port, scope, snapshotId: "snap:1", policy });
  assert.ok(globalIndex.appPermissions.includes("ohos.permission.READ_PASTEBOARD"));
  assert.ok(globalIndex.appPermissions.includes("ohos.permission.NOTIFICATION_CONTROLLER"));
  assert.ok(globalIndex.anchors.some(a => a.category === "privacy"));
  assert.ok(globalIndex.anchors.some(a => a.category === "data"));
  assert.ok(globalIndex.anchors.some(a => a.category === "ipc"));

  const extEntry = normalizeComponentEntry({
    snapshotId: "snap:1",
    kind: "extension",
    extensionType: "service",
    raw: { name: "DemoServiceExt", srcEntry: "./ets/DemoServiceExt.ts", exported: true, permissions: [] },
    source: "parsed",
    jsonPointer: "/module/extensionAbilities/0",
    contentDigest: "sha256:" + "b".repeat(64),
    scopeComplete: true,
    policy,
  }).entry!;

  const dossier = await buildComponentAttackDossier({
    port,
    scope,
    entry: extEntry,
    sharedAnchors: globalIndex.anchors,
    appPermissions: globalIndex.appPermissions,
  });
  assert.ok(dossier.appPermissions?.includes("ohos.permission.READ_PASTEBOARD"));
  assert.equal(dossier.entryFunctions.length, 2, "entry hooks must be harvested directly from entry source file");
  assert.ok(dossier.unlinkedHighRiskAnchors.some(a => a.category === "privacy"));
  assert.ok(dossier.unlinkedHighRiskAnchors.some(a => a.category === "data"));

  // Follow-up dossier must harvest entryFiles from arkreverse_get_function metadata even when filePath is omitted
  const followupDossier = await buildFollowupTaskDossier({
    port,
    scope,
    targetName: "IPC Data Module",
    continuationTargets: [{ symbol: "HandlerA.handle", functionEntityKey: "fn:handlerA", reason: "Dispatched IPC handler" }],
    globalIndex,
  });
  assert.equal(followupDossier.entryFiles.length, 1);
  assert.equal(followupDossier.entryFiles[0]?.path, "data_mod/src/main/ets/HandlerA.ts");

  // Pattern card selection must pick extension-ipc for non-WebView IPC follow-ups and webview-jsbridge for WebView follow-ups
  const ipcCard = selectPatternCards({
    taskKind: "chain_correlation",
    entryKind: "extension",
    hasWebViewContext: false,
    targetContext: "ipc-module:data_mod ServiceExtension handler",
  });
  assert.ok(ipcCard.includes("ExtensionAbility / IPC Boundary"));
  assert.ok(!ipcCard.includes("JSBridge"));

  const webCard = selectPatternCards({
    taskKind: "chain_correlation",
    entryKind: "ability",
    hasWebViewContext: true,
    targetContext: "bridge:feature_web registerJavaScriptProxy",
  });
  assert.ok(webCard.includes("JSBridge"));
});
