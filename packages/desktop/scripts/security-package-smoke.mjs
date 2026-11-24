import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { appInfo, disassembly, startModelFixture } from "../../security-agent/dist/test/fixtures/model-http-fixture.js";

// Run with ELECTRON_RUN_AS_NODE=1 <packaged executable> this-file <ArkReverse.app>.
const appPath = process.argv[2];
if (!appPath) throw new Error("Pass the built ArkReverse.app path");
const runtime = join(appPath, "Contents", "Resources", "analysis-runtime");
const { SecurityAnalysisService } = await import(pathToFileURL(join(runtime, "packages", "security-agent", "dist", "src", "index.js")).href);
await access(join(runtime, "packages", "security-agent", "web", "entry.js"));
await access(join(runtime, "packages", "security-agent", "web", "styles.css"));
const directory = await mkdtemp(join(tmpdir(), "ark-packaged-agent-"));
let nativeSession, target;
if (process.argv[3]) {
  const { runtimePaths, configureAnalysisRuntime } = await import(pathToFileURL(join(runtime, "desktop", "shared", "runtime-paths.js")).href);
  configureAnalysisRuntime(runtimePaths(runtime));
  const { ProjectService, LightweightProjectPreparationService, HeadlessProjectSession } = await import(pathToFileURL(join(runtime, "node_modules", "@arkreverse", "application", "dist", "src", "index.js")).href);
  const projectRoot = join(directory, "native.arkr"), project = await ProjectService.create(projectRoot);
  try { await new LightweightProjectPreparationService(project).prepare({ inputPath: process.argv[3], workerPath: join(runtime, "native", "bin", "arkr-raw-inspect") }); }
  finally { await project.close(); }
  nativeSession = await HeadlessProjectSession.open(projectRoot);
  const functions = nativeSession.sourceDirectory().flatMap(({ unit }) => [...unit.functions, ...unit.internalFunctions,
    ...unit.classes.flatMap(item => [item.constructor, ...item.methods])]);
  const fn = functions.find(item => item.hasBody && item.instructionCount > 0);
  assert.ok(fn, "Packaged native runtime did not decode the HAP");
  const page = await nativeSession.pandaPage({ functionEntityKey: fn.entityKey, instructionLimit: 1 });
  target = { artifactId: page.artifactId, functionEntityKey: fn.entityKey, pc: Number(page.instructions[0].pc) };
}
const model = await startModelFixture(target);
const context = { projectHandle: nativeSession?.summary.projectId ?? "packaged-test", attachmentEpoch: "epoch", snapshotId: "snapshot", storageRoot: directory };
const service = new SecurityAnalysisService({ storageRoot: directory, host: { requestHost: async (method, payload) => {
  if (method === "secrets.resolve") return "packaged-fixture-key";
  if (method === "project.check") return context;
  const data = nativeSession ? payload.tool === "arkreverse_get_app_info" ? await nativeSession.appInfo.get()
    : await nativeSession.pandaPage({ functionEntityKey: payload.args.functionEntityKey, instructionOffset: payload.args.offset, instructionLimit: payload.args.limit })
    : payload.tool === "arkreverse_get_app_info" ? appInfo() : disassembly();
  return { schemaVersion: 1, snapshotId: context.snapshotId, queryKey: payload.tool, evidence: [],
    coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
    data };
} } });
try {
  const profile = { id: "model", revision: 1, provider: "openai-compatible", endpoint: model.url, modelId: "mock-agent", credentialRef: "fixture",
    contextWindow: 128_000, capabilities: { tools: true, streaming: true }, limits: { concurrency: 1 } };
  const entries = await service.request("entries.list", {}, context);
  const { runId } = await service.request("runs.start", { profile, componentIds: entries.components.map(item => item.componentId), maxRounds: 6 }, context);
  let result;
  for (let i = 0; i < 400; i++) {
    result = await service.request("runs.get", { runId }, context);
    if (["completed", "partial", "cancelled"].includes(result.state)) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(result.state, "completed", JSON.stringify(result));
  assert.equal(result.risks.length, 1);
  assert.equal(result.components[0].roundsCompleted, 3);
  assert.equal(result.verification[0].status, "supported-static");
  assert.ok(model.requests.every(request => request.max_tokens === undefined && request.max_completion_tokens === undefined));
  console.log(JSON.stringify({ ok: true, electron: process.versions.electron, node: process.versions.node, abi: process.versions.modules,
    runtime, nativeHap: !!nativeSession, rounds: result.components[0].roundsCompleted, risks: result.risks.length, verified: result.verification[0].status }));
} finally { await service.close(); await model.close(); await nativeSession?.close(); await rm(directory, { recursive: true, force: true }); }
