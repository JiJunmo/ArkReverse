import assert from "node:assert/strict";
import { access, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createArkReverseMcpServer } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.hap");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("MCP imports an authorized HAP through the lightweight baseline pipeline", async context => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const root = await mkdtemp(join(tmpdir(), "arkreverse-mcp-import-"));
  const input = join(root, "entry.hap"); const projectPath = join(root, "entry.arkr");
  await copyFile(fixture, input);
  const instance = await createArkReverseMcpServer({ allowedProjectRoots: [root],
    permission: "analysis-write", workerPath: worker });
  const client = new Client({ name: "arkreverse-import-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await instance.server.connect(serverTransport); await client.connect(clientTransport);
  try {
    const imported = await client.callTool({ name: "arkreverse_artifact_import", arguments: {
      inputPath: input, projectPath, projectName: "Imported Fixture", buildIndex: true,
    } });
    assert.equal(imported.isError, undefined);
    const started = imported.structuredContent as { projectId: string; jobId: string; reportUri: string };
    await waitForJob(client, started.projectId, started.jobId);
    const report = await client.readResource({ uri: started.reportUri });
    const content = report.contents[0]; assert.ok(content !== undefined && "text" in content);
    const result = JSON.parse(content.text) as { kind: string; artifacts: { functions: number }[];
      summary: { projectId: string; sourceUnits: number } };
    assert.equal(result.kind, "lightweight-project-preparation");
    assert.equal(result.summary.projectId, started.projectId);
    assert.ok(result.summary.sourceUnits > 0);
    assert.ok(result.artifacts[0]!.functions > 0);
    const files = await client.callTool({ name: "arkreverse_list_source_files", arguments: {
      projectId: started.projectId, limit: 10,
    } });
    assert.ok((files.structuredContent as { items: unknown[] }).items.length > 0);
  } finally {
    await client.close(); await instance.close(); await rm(root, { recursive: true, force: true });
  }
});

async function waitForJob(client: Client, projectId: string, jobId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await client.callTool({ name: "arkreverse_job_status", arguments: { projectId, jobId } });
    const body = status.structuredContent as { state: string; error?: { message?: string } };
    if (body.state === "completed") return;
    if (body.state === "failed" || body.state === "cancelled") {
      throw new Error(`Import job ended as ${body.state}: ${body.error?.message ?? "unknown"}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 10));
  }
  throw new Error("Timed out waiting for MCP import job");
}
