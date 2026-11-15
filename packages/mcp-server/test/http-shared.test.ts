import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveHttp } from "../src/http-server.js";

test("HTTP clients share service jobs; disconnect is not task cancellation; uploads are bounded", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-http-shared-"));
  const service = await serveHttp({ dataDirectory: root, permission: "manage", port: 0, maximumUploadBytes: 32 });
  const clients = [new Client({ name: "a", version: "1" }), new Client({ name: "b", version: "1" })];
  const transports = clients.map(() => new StreamableHTTPClientTransport(new URL(service.url)));
  let finish!: () => void;
  let skipped = false;
  try {
    await clients[0]!.connect(transports[0]!); await clients[1]!.connect(transports[1]!);
    const info = await clients[0]!.callTool({ name: "arkreverse_server_info", arguments: {} });
    assert.equal((info.structuredContent as { transport: string }).transport, "streamable-http");
    // Also exercise the established initialize-era wire contract, independent of this SDK client's defaults.
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const legacy = await fetch(service.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1,
      method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "legacy-wire", version: "1" } } }) });
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.json() as { result: { protocolVersion: string } }).result.protocolVersion, "2025-11-25");
    headers["mcp-session-id"] = legacy.headers.get("mcp-session-id")!; headers["mcp-protocol-version"] = "2025-11-25";
    const initialized = await fetch(service.url, { method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    assert.ok([200, 202].includes(initialized.status)); await initialized.text();
    const legacyTools = await fetch(service.url, { method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) });
    assert.equal(legacyTools.status, 200);
    assert.ok((await legacyTools.json() as { result: { tools: unknown[] } }).result.tools.length >= 12);
    await (await fetch(service.url, { method: "DELETE", headers })).text();
    const job = service.runtime.jobs.start("shared-project", "full-source-search", async () => {
      await new Promise<void>(resolve => { finish = resolve; }); return { shared: true };
    });
    await clients[0]!.close();
    const status = await clients[1]!.callTool({ name: "arkreverse_job_status", arguments: { projectId: "shared-project", jobId: job.jobId } });
    assert.equal((status.structuredContent as { state: string }).state, "running");
    finish(); await service.runtime.jobs.settled();
    assert.deepEqual(service.runtime.jobs.result("shared-project", job.jobId), { shared: true });
    const uploadUrl = new URL("/upload?name=sample.abc", service.url);
    const upload = await fetch(uploadUrl, { method: "POST", body: Buffer.from("panda-test") });
    assert.equal(upload.status, 201); const artifact = await upload.json() as { artifactId: string };
    const again = await fetch(uploadUrl, { method: "POST", body: Buffer.from("panda-test") });
    assert.equal((await again.json() as { artifactId: string }).artifactId, artifact.artifactId);
    assert.equal((await fetch(uploadUrl, { method: "POST", body: Buffer.alloc(33) })).status, 413);
    assert.deepEqual(await readdir(join(root, "artifacts", "temporary")), []);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ??
      ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code);
    if (code === "EPERM" || code === "EACCES") {
      context.skip("当前沙箱禁止本地回环连接");
      skipped = true;
    } else throw error;
  } finally { finish?.(); await Promise.allSettled(clients.map(client => client.close())); await service.close(); }
  if (skipped) {
    await rm(root, { recursive: true, force: true });
    return;
  }
  const restarted = await serveHttp({ dataDirectory: root, permission: "manage", port: 0 });
  try {
    assert.equal(restarted.runtime.jobs.list().length, 1);
    assert.equal(restarted.runtime.jobs.list()[0]!.state, "completed");
  } finally { await restarted.close(); await rm(root, { recursive: true, force: true }); }
});
