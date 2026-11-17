import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { HeadlessProjectSession } from "@arkreverse/application";
import { asPluginError } from "@arkreverse/plugin-sdk";
import { HeadlessWorkbenchCatalog } from "../../workbench/dist/src/headless-catalog.js";
import { createWorkbenchPluginHost } from "../../workbench/dist/src/plugin-router.js";
import { ModelSettingsStore } from "../dist/src/main/model-settings.js";
import { SecurityAnalysisService } from "../../security-agent/dist/src/index.js";

// Explicit opt-in integration check. Pass a COPY of a real project and an existing model configuration.
// Uses the configured paid/external provider, never logs its credential, and isolates all Agent state.
const [projectRoot, settingsPath, componentName] = process.argv.slice(2);
if (!projectRoot || !settingsPath || !componentName) throw new Error("Usage: node security-real-project-smoke.mjs <project-copy.arkr> <models.json> <component-name>");
const root = await mkdtemp(join(tmpdir(), "ark-real-agent-check-"));
const session = await HeadlessProjectSession.open(projectRoot);
const catalog = new HeadlessWorkbenchCatalog(async () => session);
let service;
try {
  await catalog.refresh();
  const snapshotId = createHash("sha256").update(JSON.stringify(catalog.projectSnapshot())).digest("hex");
  const attachmentEpoch = randomUUID();
  const gateway = createWorkbenchPluginHost({ projectHandle: session.summary.projectId, attachmentEpoch, snapshotId,
    services: { catalog, appInfo: session.appInfo, resources: session.packageResources, packageFiles: session.files } });
  const context = { ...gateway.attachment, storageRoot: root };
  const settings = new ModelSettingsStore(settingsPath), listed = await settings.list();
  const profile = await settings.profile(listed.defaultModelId ?? listed.models[0]?.id ?? "");
  service = new SecurityAnalysisService({ storageRoot: root, host: { requestHost: async (method, payload) => {
    if (method === "secrets.resolve") return settings.secret(payload.credentialRef);
    if (method === "project.check") return gateway.attachment;
    if (method !== "tools.invoke") throw new Error("Unsupported integration request");
    try { return await gateway.invoke({ ...payload, requestId: randomUUID() }); }
    catch (error) { throw asPluginError(error); }
  } } });
  const entries = await service.request("entries.list", {}, context);
  const entry = entries.components.find(component => component.name === componentName);
  assert.ok(entry, "Requested exposed component is not present");
  const { runId } = await service.request("runs.start", { profile, componentIds: [entry.componentId], concurrency: 1,
    maxRounds: 3 }, context);
  console.log(JSON.stringify({ started: true, artifacts: root, runId, componentName, maxRounds: 3, deadlineSeconds: 360 }));
  let result, previous = "";
  for (let attempt = 0; attempt < 1800; attempt++) {
    result = await service.request("runs.get", { runId }, context);
    const progress = { state: result.state, component: result.components[0].state, rounds: result.components[0].roundsCompleted,
      risks: result.risks.length, tokens: result.usage?.total.settledTokens, progress: result.components[0].progress,
      error: result.error ?? result.components[0].error };
    const serialized = JSON.stringify(progress);
    if (serialized !== previous) { console.log(serialized); previous = serialized; }
    if (["completed", "partial", "cancelled"].includes(result.state)) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!["completed", "partial", "cancelled"].includes(result.state)) await service.request("runs.cancel", { runId }, context);
  const report = await service.request("runs.report", { runId, format: "json" }, context);
  await writeFile(join(root, "report.json"), report.content);
  console.log(JSON.stringify({ finished: true, artifacts: root, state: result.state, rounds: result.components[0].roundsCompleted,
    risks: result.risks.length, candidates: result.components[0].findings.length, tokens: result.usage?.total.settledTokens }));
  assert.ok(result.components[0].roundsCompleted > 0, "Real model analysis did not finish any round");
} finally { await service?.close(); await catalog.close(); }
