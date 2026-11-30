import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveHttp } from "../src/http-server.js";
import { zipFixture } from "./zip-fixture.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");
type Row = Record<string, any>;

async function tool(client: Client, name: string, args: Row = {}): Promise<Row> {
  const result = await client.callTool({ name: `arkreverse_${name}`, arguments: args });
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent)); return result.structuredContent as Row;
}
async function resource(client: Client, uri: string): Promise<Row> {
  const result = await client.readResource({ uri }); const item = result.contents[0]!;
  assert.ok("text" in item); return JSON.parse(item.text as string);
}
async function wait(client: Client, job: Row): Promise<Row> {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const status = await tool(client, "job_status", { projectId: job.projectId, jobId: job.jobId });
    if (status.state === "completed") return resource(client, status.reportUri);
    assert.notEqual(status.state, "failed", JSON.stringify(status)); assert.notEqual(status.state, "cancelled");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("Small fixture analysis exceeded its task deadline");
}

test("remote upload → shared analysis → configuration/resources/source/Panda/xref/overlay → download → restart", { timeout: 120000 }, async context => {
  try { await access(worker); } catch { context.skip("native worker unavailable"); return; }
  const root = await mkdtemp(join(tmpdir(), "arkreverse-m4-http-investigation-"));
  const compiled = JSON.parse(await readFile(join(workspace, "fixtures/v02-19/compiled.json"), "utf8"));
  const resourceGolden = JSON.parse(await readFile(join(workspace, "fixtures/resources/compiled.json"), "utf8"));
  const carrier = zipFixture([
    { name: "module.json", content: JSON.stringify({ app: { bundleName: "org.arkreverse.mcpfixture", versionName: "1.0" },
      module: { name: "entry", mainElement: "EntryAbility", abilities: [{ name: "EntryAbility", exported: true,
        srcEntry: "./ets/entryability/EntryAbility.ets" }], requestPermissions: [{ name: "ohos.permission.INTERNET" }] } }) },
    { name: "ets/modules.abc", content: Buffer.from(compiled.fixtures[0].base64, "base64") },
    { name: "resources.index", content: Buffer.from(resourceGolden.formats.v2.base64, "base64") },
    { name: "resources/rawfile/help.txt", content: "MCP fixture help" },
    { name: "libs/arm64-v8a/libfixture.so", content: Buffer.from([0x7f, 69, 76, 70]) },
  ]);
  const options = { dataDirectory: join(root, "service"), workerPath: worker, permission: "manage" as const, port: 0 };
  let service = await serveHttp(options);
  const a = new Client({ name: "fixture-importer", version: "1" }), b = new Client({ name: "fixture-investigator", version: "1" });
  let projectId = "", expectedSource = "", sourceUnitKey = "";
  try {
    await a.connect(new StreamableHTTPClientTransport(new URL(service.url)));
    await b.connect(new StreamableHTTPClientTransport(new URL(service.url)));
    const upload = await fetch(new URL("/upload?name=M4Fixture.hap", service.url), { method: "POST", body: new Uint8Array(carrier) });
    assert.equal(upload.status, 201); const artifact = await upload.json() as Row;
    const job = await tool(a, "artifact_import", { artifactId: artifact.artifactId }); projectId = job.projectId;
    await a.close(); await wait(b, job);
    const listed = await tool(b, "list_projects"); assert.equal(listed.items.find((item: Row) => item.projectId === projectId).name, "M4Fixture");
    const units = await tool(b, "list_source_files", { projectId }); assert.equal(units.total, 1); sourceUnitKey = units.items[0].sourceUnitKey;
    const file = await resource(b, (await tool(b, "get_source_file", { projectId, sourceUnitKey })).resourceUri);
    const fn = [...file.functions, ...file.internalFunctions, ...file.classes.flatMap((cls: Row) => [cls.constructor, ...cls.methods])]
      .find((fn: Row) => fn.displayName === "bits"); assert.ok(fn);
    const functionEntityKey = fn.entityKey;
    const generated = await resource(b, (await tool(b, "get_function", { projectId, functionEntityKey })).resourceUri);
    assert.equal(generated.quality.state, "generated"); assert.match(generated.text, /[&|^]|<<|>>/);
    const source = await tool(b, "get_source", { projectId, sourceUnitKey });
    const sourceText = (await b.readResource({ uri: source.resourceUri })).contents[0]!;
    assert.ok("text" in sourceText); expectedSource = sourceText.text as string;
    assert.equal(source.coverage.counts.generated, 7);
    const panda = await resource(b, (await tool(b, "get_disassembly", { projectId, functionEntityKey, limit: 3 })).resourceUri);
    assert.ok(panda.page);
    const references = await tool(b, "find_references", { projectId, entityKey: functionEntityKey, limit: 1 }); assert.equal(references.truncated, false);
    const diagnostics = await tool(b, "get_diagnostics", { projectId }); assert.ok(Array.isArray(diagnostics.items));
    const located = await tool(b, "resolve_symbol", { projectId, entityKey: functionEntityKey }); assert.ok(located.locations.length);
    const app = await resource(b, (await tool(b, "get_app_info", { projectId })).resourceUri);
    assert.equal(app.modules[0].app.bundleName, "org.arkreverse.mcpfixture");
    assert.equal(app.modules[0].components[0].name, "EntryAbility");
    const roots = await tool(b, "list_package_files", { projectId });
    let cursor: string | undefined, configurationId = ""; let files = 0;
    do {
      const page = await tool(b, "list_package_files", { projectId, containerId: roots.roots[0].containerId,
        recursive: true, limit: 2, ...(cursor === undefined ? {} : { cursor }) });
      files += page.items.length; configurationId ||= page.items.find((item: Row) => item.name === "module.json")?.fileId ?? "";
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.ok(files >= 5); assert.ok(configurationId);
    const config = await resource(b, (await tool(b, "read_package_file", { projectId, fileId: configurationId })).resourceUri);
    assert.equal(JSON.parse(Buffer.from(config.bytes, "base64").toString()).app.bundleName, "org.arkreverse.mcpfixture");
    const values = await tool(b, "list_resources", { projectId, query: "app_name" }); assert.ok(values.items.length);
    const value = await resource(b, (await tool(b, "get_resource", { projectId, resourceKey: values.items[0].resourceKey })).resourceUri);
    assert.ok(value.values.length);
    const annotations = await tool(b, "get_annotations", { projectId });
    const renamed = await tool(b, "set_annotation", { projectId, entityKey: functionEntityKey, kind: "rename", value: "bitsRenamed", expectedRevision: annotations.revision });
    const renamedSource = await tool(b, "get_source", { projectId, sourceUnitKey }); assert.notEqual(renamedSource.sourceId, source.sourceId);
    const renamedText = (await b.readResource({ uri: renamedSource.resourceUri })).contents[0]!;
    assert.ok("text" in renamedText); assert.match(String(renamedText.text), /bitsRenamed/);
    const stale = await b.callTool({ name: "arkreverse_set_annotation", arguments: { projectId, entityKey: functionEntityKey,
      kind: "comment", value: "stale", expectedRevision: annotations.revision } }); assert.equal(stale.isError, true);
    await tool(b, "undo_annotation", { projectId, entityKey: functionEntityKey, kind: "rename", expectedRevision: renamed.revision });
    const orphan = await service.runtime.projects.require(projectId).project.artifacts.putBytes(Buffer.from("orphan-only"));
    const preview = await tool(b, "cleanup_preview", { projectId }); assert.ok(preview.files.some((file: Row) => file.artifactId === orphan.artifactId));
    await tool(b, "cleanup_execute", { projectId, planId: preview.planId, digest: preview.digest });
    const exported = await wait(b, await tool(b, "export_sources", { projectId })); assert.equal(exported.status, "complete");
    const download = await fetch(new URL(exported.downloadPath, service.url)); assert.equal(download.status, 200);
    assert.equal(Buffer.from(await download.arrayBuffer()).readUInt16BE(0), 0x1f8b);
    await tool(b, "project_close", { projectId });
    await tool(b, "project_open", { projectId });
    await b.close(); await service.close(); service = await serveHttp(options);
    const c = new Client({ name: "after-restart", version: "1" });
    try {
      await c.connect(new StreamableHTTPClientTransport(new URL(service.url))); await tool(c, "project_open", { projectId });
      const after = await tool(c, "get_source", { projectId, sourceUnitKey });
      const restored = (await c.readResource({ uri: after.resourceUri })).contents[0]!;
      assert.ok("text" in restored); assert.equal(restored.text, expectedSource);
      assert.ok((await tool(c, "project_history", { projectId })).items.length);
    } finally { await c.close(); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ??
      ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code);
    if (code === "EPERM" || code === "EACCES") { context.skip("当前沙箱禁止本地回环连接"); return; }
    throw error;
  } finally { await Promise.allSettled([a.close(), b.close()]); await service.close(); await rm(root, { recursive: true, force: true }); }
});

test("failed first imports have readable history and retry from the project-owned input after upload removal", { timeout: 60000 }, async context => {
  try { await access(worker); } catch { context.skip("native worker unavailable"); return; }
  const root = await mkdtemp(join(tmpdir(), "arkreverse-mcp-failed-retry-"));
  const service = await serveHttp({ dataDirectory: root, permission: "manage", workerPath: worker, port: 0 });
  const client = new Client({ name: "failed-retry", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(service.url)));
    const bytes = zipFixture([{ name: "module.json", content: '{"module":{"name":"empty"}}' }]);
    const upload = await fetch(new URL("/upload?name=NoCode.hap", service.url), { method: "POST", body: new Uint8Array(bytes) });
    const artifact = await upload.json() as Row;
    const job = await tool(client, "artifact_import", { artifactId: artifact.artifactId });
    await service.runtime.jobs.settled(); assert.equal(service.runtime.jobs.status(job.projectId, job.jobId).state, "failed");
    const first = await tool(client, "project_history", { projectId: job.projectId }); assert.equal(first.items.length, 1);
    await rm(await service.runtime.artifacts!.path(artifact.artifactId));
    const retry = await tool(client, "retry_analysis", { projectId: job.projectId, runId: first.items[0].runId });
    await service.runtime.jobs.settled(); const result = service.runtime.jobs.status(job.projectId, retry.jobId);
    assert.equal(result.state, "failed"); assert.match(result.error!.message, /no ABC/); assert.doesNotMatch(result.error!.message, /ENOENT/);
    const history = await tool(client, "project_history", { projectId: job.projectId }); assert.equal(history.items.length, 2);
    assert.equal(history.items[0].config.retryOf, first.items[0].runId);
    assert.equal(history.items[0].config.inputIdentity, history.items[1].config.inputIdentity);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ??
      ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code);
    if (code === "EPERM" || code === "EACCES") { context.skip("当前沙箱禁止本地回环连接"); return; }
    throw error;
  } finally { await client.close(); await service.close(); await rm(root, { recursive: true, force: true }); }
});
