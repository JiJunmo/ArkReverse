import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { analyzeRawAbcFile } from "@arkreverse/abckit";
import { BASELINE_POLICY_VERSION, HeadlessProjectSession, indexBaselineV2, ProjectService,
  publishHeadlessProjectContext, type DecompilerCacheIdentity } from "@arkreverse/application";
import { BASELINE_INDEX_SCHEMA_VERSION } from "@arkreverse/index";
import { createBaselineKey } from "@arkreverse/protocol";
import { buildRecoveryContextV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import { buildSourceUnitCatalog } from "@arkreverse/source";
import { createArkReverseMcpServer } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("MCP tools use the real on-demand core and source resources match direct decompilation", async (context) => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-mcp-headless-"));
  const projectPath = join(parent, "fixture.arkr");
  const project = await ProjectService.create(projectPath, { name: "MCP Fixture" });
  try {
    const raw = await analyzeRawAbcFile(fixture, { workerPath: worker });
    const artifactId = raw.artifact!.artifactId;
    const methods = raw.classes.flatMap(sourceClass => sourceClass.methods.map(method => ({ sourceClass, method })));
    const recovery = buildRecoveryContextV1(artifactId, [], methods.map(({ sourceClass, method }) => ({
      rawEntityKey: method.entityKey!, entityId: method.entityId, functionId: method.entityKey!,
      moduleName: sourceClass.name, name: method.name,
      role: sourceClass.module && method.name.includes("#*#") ? "top-level" as const : "method" as const,
      target: "dynamic" as const, parameterCount: method.code?.numArgs ?? 0,
      definitionSites: [], lexicalAccesses: [], environmentEvents: [],
    })), []);
    const catalog = buildSourceUnitCatalog({ artifactId,
      rawSnapshotId: canonicalHash({ kind: "mcp-test-raw", artifactId }),
      recoveryContextId: recovery.contextId,
      classes: raw.classes.map(sourceClass => ({ entityId: sourceClass.entityId,
        name: sourceClass.name, module: sourceClass.module })),
      functions: methods.map(({ method }) => ({ entityId: method.entityId, entityKey: method.entityKey!,
        classEntityId: method.classEntityId, name: method.name, hasBody: method.code !== null,
        instructionCount: method.code?.decode.instructions.length ?? 0,
        totalCodeBytes: method.code?.byteLength ?? "0",
        debug: { sourceFile: method.debug.sourceFile?.displayText ?? null, lineStart: method.debug.lineStart } })),
      context: recovery });
    const identity: DecompilerCacheIdentity = { baselineKey: createBaselineKey({ artifactId,
      profileBuildId: "mcp-profile@1", parserBuildId: "mcp-parser@1", catalogSchemaVersion: 1,
      indexSchemaVersion: BASELINE_INDEX_SCHEMA_VERSION, baselinePolicyVersion: BASELINE_POLICY_VERSION }),
      packageContextHash: catalog.catalogId, coreBuildId: "mcp-core@1", semanticsBuildId: "mcp-semantics@1",
      recoveryRulesBuildId: "mcp-recovery@1", passConfigHash: canonicalHash({ passes: "default" }),
      printerBuildId: "mcp-printer@1", sourceMode: "readable-js" };
    const indexedFunctionName = catalog.units.flatMap(sourceUnit => [
      ...sourceUnit.classes.flatMap(sourceClass => [sourceClass.constructor, ...sourceClass.methods]),
      ...sourceUnit.functions, ...sourceUnit.internalFunctions,
    ]).find(fn => fn.displayName.length > 0)!.displayName;

    const abc = await project.importFile(fixture, { mediaKind: "application/vnd.ark.abc" });
    const storedCatalog = await project.importBytes(Buffer.from(JSON.stringify(catalog)),
      "arkreverse://context/source-units.json",
      { mediaKind: "application/vnd.arkreverse.source-unit-catalog+json" });
    const storedRecovery = await project.importBytes(Buffer.from(JSON.stringify(recovery)),
      "arkreverse://context/recovery.json",
      { mediaKind: "application/vnd.arkreverse.recovery-context+json" });
    assert.equal(abc.artifact.artifactId, artifactId);
    const index = await project.openIndex();
    try { const baseline = await indexBaselineV2(index, { abcPath: fixture, catalog,
      profileBuildId: "mcp-profile@1", parserBuildId: "mcp-parser@1", workerPath: worker });
      assert.equal(baseline.baselineKey, identity.baselineKey);
      assert.ok(index.baselineSearch(identity.baselineKey, indexedFunctionName, "function").length > 0); }
    finally { index.close(); }
    await publishHeadlessProjectContext(project, [{ abcArtifactId: abc.artifact.artifactId,
      baselinePolicyVersion: BASELINE_POLICY_VERSION,
      catalogArtifactId: storedCatalog.artifact.artifactId,
      recoveryContextArtifactId: storedRecovery.artifact.artifactId, cacheIdentity: identity }]);

    const unit = catalog.units[0]!;
    const directSession = await HeadlessProjectSession.open(projectPath, { readOnly: true, workerPath: worker });
    let direct;
    try { direct = (await directSession.getSource({ sourceUnitKey: unit.sourceUnitKey })).result; }
    finally { await directSession.close(); }
    const instance = await createArkReverseMcpServer({ allowedProjectRoots: [parent],
      permission: "read-only", workerPath: worker });
    const client = new Client({ name: "arkreverse-headless-tools-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await instance.server.connect(serverTransport); await client.connect(clientTransport);
    try {
      const opened = await client.callTool({ name: "arkreverse_project_open", arguments: { projectPath } });
      assert.equal(opened.isError, undefined);
      const projectId = String((opened.structuredContent as { projectId?: string }).projectId);

      const listed = await client.callTool({ name: "arkreverse_list_source_files",
        arguments: { projectId, limit: 1 } });
      const listedBody = listed.structuredContent as { items: { sourceUnitKey: string }[] };
      assert.equal(listedBody.items[0]?.sourceUnitKey, unit.sourceUnitKey);

      const source = await client.callTool({ name: "arkreverse_get_source",
        arguments: { projectId, sourceUnitKey: unit.sourceUnitKey } });
      const sourceBody = source.structuredContent as { sourceId: string; resourceUri: string };
      assert.equal(sourceBody.sourceId, direct.sourceId);
      const resource = await client.readResource({ uri: sourceBody.resourceUri });
      const sourceContent = resource.contents[0];
      assert.ok(sourceContent !== undefined && "text" in sourceContent);
      assert.equal(sourceContent.text, direct.text);

      const target = methods.find(item => (item.method.code?.decode.instructions.length ?? 0) > 0)!.method;
      const disassembly = await client.callTool({ name: "arkreverse_get_disassembly", arguments: {
        projectId, functionEntityKey: target.entityKey!, offset: 0, limit: 2 } });
      const disassemblyUri = String((disassembly.structuredContent as { resourceUri: string }).resourceUri);
      const disassemblyResource = await client.readResource({ uri: disassemblyUri });
      const disassemblyContent = disassemblyResource.contents[0];
      assert.ok(disassemblyContent !== undefined && "text" in disassemblyContent);
      assert.equal((JSON.parse(disassemblyContent.text) as { instructions: unknown[] }).instructions.length, 2);

      const search = await client.callTool({ name: "arkreverse_search", arguments: {
        projectId, query: indexedFunctionName, scope: "index", kind: "function" } });
      assert.ok((search.structuredContent as { items: unknown[] }).items.length > 0);

      const referenceSource = methods.find(item => item.method.name === "func_main_0")!.method;
      const references = await client.callTool({ name: "arkreverse_find_references", arguments: {
        projectId, entityKey: referenceSource.entityKey!, direction: "outgoing" } });
      assert.ok((references.structuredContent as { items: unknown[] }).items.length > 0);
      const callGraph = await client.callTool({ name: "arkreverse_get_graph", arguments: {
        graph: "call", projectId, functionEntityKey: referenceSource.entityKey!, depth: 1, maxNodes: 20, certainty: 'exact' } });
      assert.equal((callGraph.structuredContent as { kind: string }).kind, "headless-call-graph");
      const callBody = callGraph.structuredContent as { coverage: { referenceEngine: string }; dynamicDispatchComplete: boolean;
        snapshotRevision: string; edges: { relation: string; certainty: string }[] };
      assert.equal(callBody.coverage.referenceEngine, 'ssa-value-flow-v1');
      assert.equal(callBody.dynamicDispatchComplete, false);
      assert.ok(callBody.snapshotRevision.startsWith('sha256:'));
      assert.ok(callBody.edges.every(edge => ['call', 'construct'].includes(edge.relation) && edge.certainty === 'exact'));

      const cachedSearch = await client.callTool({ name: "arkreverse_search", arguments: {
        projectId, query: "ArkReverse", scope: "cached-source" } });
      const cachedCoverage = (cachedSearch.structuredContent as { coverage: {
        cachedSourceUnits: number; applicationCoverageComplete: boolean } }).coverage;
      assert.equal(cachedCoverage.cachedSourceUnits, 0);
      assert.equal(cachedCoverage.applicationCoverageComplete, false);

      const fullSearch = await client.callTool({ name: "arkreverse_search", arguments: {
        projectId, query: "ArkReverse", scope: "full-source", limit: 50 } });
      const searchJob = fullSearch.structuredContent as { jobId: string; reportUri: string };
      await waitForJob(client, projectId, searchJob.jobId);
      const searchReport = await client.readResource({ uri: searchJob.reportUri });
      const searchReportContent = searchReport.contents[0];
      assert.ok(searchReportContent !== undefined && "text" in searchReportContent);
      assert.equal((JSON.parse(searchReportContent.text) as { coverage: { applicationCoverageComplete: boolean } })
        .coverage.applicationCoverageComplete, true);

      const graph = await client.callTool({ name: "arkreverse_get_graph", arguments: {
        graph: "cfg", projectId, functionEntityKey: target.entityKey!, maxBlocks: 5, maxEdges: 10 } });
      assert.equal((graph.structuredContent as { kind: string }).kind, "arkreverse-cfg-result");

      const manifests = await client.listResources();
      assert.ok(manifests.resources.some(item => item.uri.includes(projectId)));
    } finally {
      await client.close(); await instance.close();
    }

    await project.close();
    const destination = join(parent, "source-export");
    await mkdir(destination);
    const manageInstance = await createArkReverseMcpServer({ allowedProjectRoots: [parent],
      permission: "manage", workerPath: worker });
    const manageClient = new Client({ name: "arkreverse-export-test", version: "0.0.0" });
    const [manageClientTransport, manageServerTransport] = InMemoryTransport.createLinkedPair();
    await manageInstance.server.connect(manageServerTransport); await manageClient.connect(manageClientTransport);
    try {
      const opened = await manageClient.callTool({ name: "arkreverse_project_open", arguments: { projectPath } });
      const projectId = String((opened.structuredContent as { projectId: string }).projectId);
      const exportCall = await manageClient.callTool({ name: "arkreverse_export_sources", arguments: {
        projectId, destination, concurrency: 2 } });
      const exportJob = exportCall.structuredContent as { jobId: string; reportUri: string };
      await waitForJob(manageClient, projectId, exportJob.jobId);
      const report = await manageClient.readResource({ uri: exportJob.reportUri });
      const content = report.contents[0];
      assert.ok(content !== undefined && "text" in content);
      const result = JSON.parse(content.text) as { status: string; totalUnits: number; completedUnits: number };
      assert.equal(result.status, "complete");
      assert.equal(result.completedUnits, result.totalUnits);
    } finally {
      await manageClient.close(); await manageInstance.close();
    }
  } finally {
    await project.close();
    await rm(parent, { recursive: true, force: true });
  }
});

async function waitForJob(client: Client, projectId: string, jobId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await client.callTool({ name: "arkreverse_job_status", arguments: { projectId, jobId } });
    const state = String((status.structuredContent as { state: string }).state);
    if (state === "completed") return;
    if (state === "failed" || state === "cancelled") throw new Error(`MCP job ended as ${state}`);
    await new Promise(resolvePromise => setTimeout(resolvePromise, 10));
  }
  throw new Error("Timed out waiting for MCP job");
}
