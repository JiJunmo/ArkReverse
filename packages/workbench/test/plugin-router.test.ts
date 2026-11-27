import assert from "node:assert/strict";
import test from "node:test";
import { PluginError, type PluginCapability } from "@arkreverse/plugin-sdk";
import { createWorkbenchPluginHost, type WorkbenchPluginServices } from "../src/plugin-router.js";

const capabilities: readonly PluginCapability[] = ["project.read", "source.generate"];

function services(overrides: Partial<WorkbenchPluginServices> = {}): WorkbenchPluginServices {
  return {
    appInfo: { get: async () => ({ modules: [{ name: "entry" }], scopeComplete: true }) },
    catalog: {
      projectSnapshot: () => ({ projectId: "project-1", baselines: ["baseline-1"], annotationsRevision: 2 }),
      listSourceFiles: async () => ({ files: [{ id: "file-1" }] }),
      sourceResult: async fileId => ({ sourceId: fileId, text: "export default 1" }),
      searchIndex: (query, options) => ({ query, options, items: [{ entityKey: "EntryAbility:onCreate" }] }),
      findReferences: (entityKey, direction, limit) => ({ entityKey, direction, limit, items: [] }),
      callGraph: (entityKey, options) => ({ entityKey, options, nodes: [], edges: [] }),
      instructions: input => ({ instructions: [{ pc: 0 }], input }),
      functionView: functionEntityKey => ({ functionEntityKey, content: "class EntryAbility {}" }),
    },
    resources: { list: async input => ({ items: [input] }) },
    packageFiles: {
      read: async (fileId, maximumBytes) => ({
        file: { fileId },
        bytes: new Uint8Array([1, 2, 3]),
        contentHash: "sha256:" + "a".repeat(64),
        maximumBytes,
      }),
    },
    ...overrides,
  };
}

function host(overrides: Partial<WorkbenchPluginServices> = {}) {
  return createWorkbenchPluginHost({
    projectHandle: "project-1",
    attachmentEpoch: "epoch-1",
    snapshotId: "snapshot-1",
    services: services(overrides),
  });
}

function invoke(tool: string, args: unknown = {}) {
  return host().invoke({ tool, args, capabilities, requestId: "req-1" });
}

test("plugin host exposes package info with the frozen snapshot", async () => {
  const envelope = await invoke("arkreverse_get_app_info");
  assert.equal(envelope.snapshotId, "snapshot-1");
  assert.deepEqual(envelope.data, { modules: [{ name: "entry" }], scopeComplete: true });
  assert.deepEqual(envelope.coverage, { complete: true, nextCursor: null, truncated: false, gaps: [] });
});

test("incomplete entry enumeration retains its scope gap and diagnostics", async () => {
  const envelope = await host({ appInfo: { get: async () => ({ modules: [], scopeComplete: false, diagnostics: ["json5-raw-only"] }) } })
    .invoke({ tool: "arkreverse_get_app_info", args: {}, capabilities, requestId: "req-incomplete" });
  assert.equal(envelope.coverage.complete, false);
  assert.deepEqual(envelope.coverage.gaps, ["json5-raw-only", "scope-incomplete"]);
});

test("search pages and graph truncation propagate through the tool envelope", async () => {
  const catalog = services().catalog!;
  const pagedHost = host({ catalog: { ...catalog, searchIndex: () => ({ items: [], hasMore: true, nextCursor: "next-2", scopeComplete: true, truncated: false }),
    callGraph: () => ({ nodes: [], edges: [], truncated: true }) } });
  const search = await pagedHost.invoke({ tool: "arkreverse_search", args: { query: "file" }, capabilities, requestId: "search-page" });
  assert.equal(search.coverage.complete, false);
  assert.equal(search.coverage.nextCursor, "next-2");
  const graph = await pagedHost.invoke({ tool: "arkreverse_get_graph", args: { entityKey: "entry" }, capabilities, requestId: "graph-page" });
  assert.equal(graph.coverage.complete, false);
  assert.equal(graph.coverage.truncated, true);
});

test("instruction pages expose their continuation offset", async () => {
  const envelope = await host({ catalog: { ...services().catalog!, instructions: () => ({ page: { offset: 20, returned: 10, total: 50, hasMore: true }, instructions: [] }) } })
    .invoke({ tool: "arkreverse_get_disassembly", args: { functionEntityKey: "entry" }, capabilities, requestId: "instructions-page" });
  assert.equal(envelope.coverage.complete, false);
  assert.equal(envelope.coverage.nextCursor, "30");
});

test("live snapshot changes invalidate old plugin identities before a query runs", async () => {
  let revision = 1;
  const catalog = { ...services().catalog!, projectSnapshot: () => ({ projectId: "project-1", baselines: ["baseline-1"], annotationsRevision: revision }) };
  const current = host({ catalog });
  const initial = current.attachment;
  revision++;
  assert.notEqual(current.attachment.snapshotId, initial.snapshotId);
  await assert.rejects(current.invoke({ tool: "arkreverse_get_app_info", args: {}, capabilities, requestId: "old-snapshot", identity: initial }),
    (error: unknown) => error instanceof PluginError && error.code === "SNAPSHOT_CHANGED");
  const result = await current.invoke({ tool: "arkreverse_get_app_info", args: {}, capabilities, requestId: "current-snapshot" });
  assert.equal(result.snapshotId, current.attachment.snapshotId);
});

test("plugin host lists source files and reads one source unit", async () => {
  assert.deepEqual((await invoke("arkreverse_list_source_files")).data, { files: [{ id: "file-1" }] });
  const file = await invoke("arkreverse_get_source_file", { fileId: "file-1" });
  assert.deepEqual(file.data, { sourceId: "file-1", text: "export default 1" });
  await assert.rejects(
    invoke("arkreverse_get_source_file", {}),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});

test("a changed package manifest invalidates the snapshot even when ABC baselines stay identical", async () => {
  let inputArtifact = "hap-before";
  const current = host({ catalog: { ...services().catalog!, projectSnapshot: () => ({ projectId: "project-1",
    baselines: ["same-abc"], inputArtifacts: [inputArtifact], annotationsRevision: 1 }) } });
  const initial = current.attachment;
  inputArtifact = "hap-with-new-exported-ability";
  await assert.rejects(current.invoke({ tool: "arkreverse_get_app_info", args: {}, capabilities,
    requestId: "changed-hap", identity: initial }), (error: unknown) => error instanceof PluginError && error.code === "SNAPSHOT_CHANGED");
});

test("plugin host rejects unavailable services and unimplemented tools", async () => {
  const noAppInfo = host({ appInfo: null });
  await assert.rejects(
    noAppInfo.invoke({ tool: "arkreverse_get_app_info", args: {}, capabilities, requestId: "req-2" }),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_DETACHED",
  );
  const noCatalog = host({ catalog: null });
  await assert.rejects(
    noCatalog.invoke({ tool: "arkreverse_list_source_files", args: {}, capabilities, requestId: "req-3" }),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_DETACHED",
  );
  await assert.rejects(
    invoke("arkreverse_unknown_tool", {}),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});

test("plugin host denies tools outside the granted capabilities", async () => {
  await assert.rejects(
    host().invoke({
      tool: "arkreverse_get_source_file",
      args: { fileId: "file-1" },
      capabilities: ["project.read"],
      requestId: "req-4",
    }),
    (error: unknown) => error instanceof PluginError && error.code === "CAPABILITY_DENIED",
  );
});

test("plugin host forwards search, reference, graph and disassembly queries", async () => {
  const search = await invoke("arkreverse_search", { query: "onCreate", kind: "function", limit: 10 });
  assert.deepEqual((search.data as { query: string }).query, "onCreate");
  const references = await invoke("arkreverse_find_references", { entityKey: "EntryAbility:onCreate" });
  assert.deepEqual(references.data, {
    entityKey: "EntryAbility:onCreate",
    direction: "both",
    limit: 200,
    items: [],
  });
  const graph = await invoke("arkreverse_get_graph", {
    entityKey: "EntryAbility:onCreate",
    direction: "outgoing",
    depth: 2,
  });
  assert.deepEqual((graph.data as { options: unknown }).options, { direction: "outgoing", depth: 2 });
  const functionView = await invoke("arkreverse_get_function", { functionEntityKey: "EntryAbility:onCreate" });
  assert.deepEqual(functionView.data, { functionEntityKey: "EntryAbility:onCreate", content: "class EntryAbility {}" });
  const disassembly = await invoke("arkreverse_get_disassembly", {
    functionEntityKey: "EntryAbility:onCreate",
    offset: 4,
    limit: 20,
  });
  assert.deepEqual((disassembly.data as { input: unknown }).input, {
    functionEntityKey: "EntryAbility:onCreate",
    instructionOffset: 4,
    instructionLimit: 20,
  });
});

test("plugin host lists resources and reads bounded package files", async () => {
  const listed = await invoke("arkreverse_list_resources", { query: "icon", type: "media", limit: 5 });
  assert.deepEqual((listed.data as { items: unknown[] }).items, [{ query: "icon", type: "media", limit: 5 }]);
  const read = await invoke("arkreverse_read_resource", { fileId: "file-1", maxBytes: 2 * 1024 * 1024 });
  const data = read.data as { content: string; size: number; truncated: boolean; encoding: string };
  assert.equal(data.content, "AQID");
  assert.equal(data.size, 3);
  assert.equal(data.encoding, "base64");
});

test("plugin host rejects unimplemented resource services", async () => {
  const hostWithoutResources = host({ resources: null });
  await assert.rejects(
    hostWithoutResources.invoke({
      tool: "arkreverse_list_resources",
      args: {},
      capabilities,
      requestId: "req-5",
    }),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_DETACHED",
  );
});
