import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ARKREVERSE_SERVER_INFO_URI,
  createArkReverseMcpServer,
} from "../src/index.js";

test("official client initializes and lists/calls the minimal MCP contract", async () => {
  const instance = await createArkReverseMcpServer({
    allowedProjectRoots: [resolve(".")],
    permission: "read-only",
  });
  const client = new Client({ name: "arkreverse-contract-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await instance.server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    assert.equal(client.getServerVersion()?.name, "arkreverse");
    const instructions = client.getInstructions() ?? "";
    assert.match(instructions, /HarmonyOS/i);
    assert.match(instructions, /DO NOT use ArkReverse for Android/i);
    const { tools } = await client.listTools();
    for (const name of expectedTools) assert.ok(tools.some(tool => tool.name === name), name);
    const importTool = tools.find(tool => tool.name === "arkreverse_artifact_import");
    assert.match(importTool?.description ?? "", /HarmonyOS.*NOT for Android/i);
    const result = await client.callTool({ name: "arkreverse_server_info", arguments: {} });
    assert.equal(result.isError, undefined);
    const info = result.structuredContent as {
      kind?: string;
      targetPlatform?: string;
      supportedFormats?: string[];
      unsupportedFormats?: string[];
    } | undefined;
    assert.equal(info?.kind, "arkreverse-server-info");
    assert.equal(info?.targetPlatform, "HarmonyOS / OpenHarmony (ArkTS / Panda ABC)");
    assert.ok(info?.supportedFormats?.includes(".hap"));
    assert.ok(info?.unsupportedFormats?.includes(".apk"));

    const { resources } = await client.listResources();
    assert.deepEqual(resources.map(resource => resource.uri), [ARKREVERSE_SERVER_INFO_URI]);
    const templates = await client.listResourceTemplates();
    assert.equal(templates.resourceTemplates.length, 7);
    assert.ok(templates.resourceTemplates.some(template => template.uriTemplate.includes("/view/{mode}/{sourceId}")));
    const resource = await client.readResource({ uri: ARKREVERSE_SERVER_INFO_URI });
    assert.equal(resource.contents.length, 1);
    const content = resource.contents[0];
    assert.ok(content !== undefined && "text" in content);
    assert.equal(JSON.parse(content.text).kind, "arkreverse-server-info");

    const denied = await client.callTool({ name: "arkreverse_project_open",
      arguments: { projectPath: resolve(".") } });
    assert.equal(denied.isError, true);
    assert.equal((denied.structuredContent as { kind?: string } | undefined)?.kind, "arkreverse-error");
  } finally {
    await client.close();
    await instance.close();
  }
});

test("stdio entrypoint completes initialize/list operations without stdout pollution", async () => {
  const main = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const client = new Client({ name: "arkreverse-stdio-test", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [main, "--stdio", "--project-root", resolve("."), "--access", "read-only"],
    stderr: "pipe",
  });
  await client.connect(transport);
  try {
    const [tools, resources] = await Promise.all([client.listTools(), client.listResources()]);
    for (const name of expectedTools) assert.ok(tools.tools.some(tool => tool.name === name), name);
    assert.deepEqual(resources.resources.map(resource => resource.uri), [ARKREVERSE_SERVER_INFO_URI]);
  } finally {
    await client.close();
  }
});

const expectedTools = [
  "arkreverse_server_info",
  "arkreverse_artifact_import",
  "arkreverse_project_open",
  "arkreverse_list_source_files",
  "arkreverse_get_source",
  "arkreverse_get_disassembly",
  "arkreverse_search",
  "arkreverse_find_references",
  "arkreverse_get_graph",
  "arkreverse_export_sources",
  "arkreverse_job_status",
  "arkreverse_job_cancel",
  "arkreverse_get_app_info",
  "arkreverse_list_resources",
  "arkreverse_get_function",
  "arkreverse_resolve_symbol",
  "arkreverse_set_annotation",
  "arkreverse_cleanup_execute",
];
