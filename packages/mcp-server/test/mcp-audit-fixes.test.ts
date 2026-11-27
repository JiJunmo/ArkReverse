import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createArkReverseMcpServer } from "../src/index.js";
import { zipFixture } from "./zip-fixture.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

type Row = Record<string, any>;

async function callOk(client: Client, name: string, args: Row = {}): Promise<Row> {
  const res = await client.callTool({ name: `arkreverse_${name}`, arguments: args });
  assert.notEqual(res.isError, true, `Expected ${name} to succeed, got: ${JSON.stringify(res.structuredContent)}`);
  return res.structuredContent as Row;
}

test("P0-1: arkreverse_get_graph emits a flat object JSON Schema without broken root oneOf", async () => {
  const instance = await createArkReverseMcpServer({ allowedProjectRoots: [resolve(".")], permission: "read-only" });
  const client = new Client({ name: "schema-check", version: "1.0.0" });
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  await instance.server.connect(sT);
  await client.connect(cT);
  try {
    const { tools } = await client.listTools();
    const getGraph = tools.find(t => t.name === "arkreverse_get_graph");
    assert.ok(getGraph, "arkreverse_get_graph must be registered");
    const schema = getGraph.inputSchema as Row;
    assert.equal(schema.type, "object");
    assert.equal(schema.oneOf, undefined, "Root schema must not use oneOf that leaves root properties empty");
    assert.ok(schema.properties && typeof schema.properties === "object");
    for (const key of ["graph", "projectId", "functionEntityKey", "symbol", "direction", "depth", "maxNodes", "maxBlocks", "maxEdges"]) {
      assert.ok(key in schema.properties, `Expected property ${key} on root get_graph schema`);
    }
    assert.deepEqual(schema.required, ["graph", "projectId"]);
  } finally {
    await client.close();
    await instance.close();
  }
});

test("P0/P1/P2 end-to-end: fast buildIndex=false import, reindex, auto-reopen, list_package_files prefix, symbol resolution, inline reads, and static_initializer diagnostics", { timeout: 90_000 }, async context => {
  try { await access(worker); } catch { context.skip("native worker unavailable"); return; }

  const root = await mkdtemp(join(tmpdir(), "arkreverse-mcp-audit-fixes-"));
  const stateFile = join(root, "mcp-recent-projects.json");
  const prevStateEnv = process.env.ARKREVERSE_MCP_STATE_FILE;
  process.env.ARKREVERSE_MCP_STATE_FILE = stateFile;

  try {
    const compiled = JSON.parse(await readFile(join(workspace, "fixtures/v02-19/compiled.json"), "utf8"));
    const hapBytes = zipFixture([
      {
        name: "module.json",
        content: JSON.stringify({
          app: { bundleName: "org.arkreverse.auditfix", versionName: "1.0" },
          module: {
            name: "entry",
            mainElement: "EntryAbility",
            abilities: [{ name: "EntryAbility", exported: true, srcEntry: "./ets/entryability/EntryAbility.ets" }],
          },
        }),
      },
      { name: "ets/modules.abc", content: Buffer.from(compiled.fixtures[0].base64, "base64") },
      { name: "ets/pages/index.json", content: '{"page":"home"}' },
    ]);
    const hapPath = join(root, "sample.hap");
    const projectPath = join(root, "sample.arkr");
    await writeFile(hapPath, hapBytes);

    // 1. Start in local stdio-style mode (allowedProjectRoots: []) to verify P2 project_scan, buildIndex=false instant open, and P0-2 state persistence.
    const inst1 = await createArkReverseMcpServer({
      transport: "stdio",
      allowedProjectRoots: [],
      permission: "analysis-write",
      workerPath: worker,
    });
    const client1 = new Client({ name: "audit-client-1", version: "1.0.0" });
    const [c1, s1] = InMemoryTransport.createLinkedPair();
    await inst1.server.connect(s1);
    await client1.connect(c1);

    let projectId = "";
    let sourceUnitKey = "";
    let targetFnName = "";
    let targetFnKey = "";
    try {
      // P2: artifact_import with buildIndex=false completes within waitMs and returns already-open project summary!
      const imported = await callOk(client1, "artifact_import", {
        inputPath: hapPath,
        projectPath,
        buildIndex: false,
        waitMs: 15_000,
      });
      assert.equal(imported.state, "completed");
      assert.equal(imported.completed, true);
      assert.equal(imported.open, true);
      projectId = String(imported.projectId);
      assert.equal(imported.summary.projectId, projectId);

      // P2: project_scan works in local mode without preconfigured allowedProjectRoots.
      const scanned = await callOk(client1, "project_scan", { roots: [root] });
      assert.ok(scanned.items.some((item: Row) => item.projectId === projectId));

      // P0-3: list_package_files with prefix WITHOUT containerId automatically uses the sole root instead of silently dropping prefix!
      const etsEntries = await callOk(client1, "list_package_files", { projectId, prefix: "ets/" });
      assert.equal(etsEntries.roots, undefined, "Must not return roots when prefix filter is supplied");
      assert.ok(Array.isArray(etsEntries.items));
      assert.ok(etsEntries.items.some((item: Row) => item.path === "ets/modules.abc"));

      // Calling list_package_files with NO filters still returns roots.
      const onlyRoots = await callOk(client1, "list_package_files", { projectId });
      assert.equal(onlyRoots.roots.length, 1);

      // P2: Inline reads without readResource!
      const appInfo = await callOk(client1, "get_app_info", { projectId });
      assert.equal(appInfo.modules[0].app.bundleName, "org.arkreverse.auditfix");
      assert.ok(typeof appInfo.resourceUri === "string");

      const units = await callOk(client1, "list_source_files", { projectId });
      sourceUnitKey = units.items[0].sourceUnitKey;
      const catalog = await callOk(client1, "get_source_file", { projectId, sourceUnitKey });
      assert.ok(Array.isArray(catalog.functions));

      const allFunctions = [
        ...catalog.functions,
        ...catalog.internalFunctions,
        ...catalog.classes.flatMap((cls: Row) => [cls.constructor, ...cls.methods]),
      ];
      const bitsFn = allFunctions.find((fn: Row) => fn.displayName === "bits") ?? allFunctions[0]!;
      targetFnName = bitsFn.displayName;
      targetFnKey = bitsFn.entityKey;

      // P1-1: resolve_symbol by symbol name works even BEFORE baseline index is built!
      const byName = await callOk(client1, "resolve_symbol", { projectId, symbol: targetFnName });
      assert.ok(byName.items.some((item: Row) => item.entityKey === targetFnKey));

      // P2: get_source & get_function & get_disassembly return inline content directly in 1 hop!
      const src = await callOk(client1, "get_source", { projectId, sourceUnitKey });
      assert.ok(typeof src.text === "string" && src.text.length > 0);
      assert.equal(src.totalCharacters, src.text.length);

      const fnBody = await callOk(client1, "get_function", { projectId, symbol: targetFnName });
      assert.equal(fnBody.quality.state, "generated");
      assert.ok(typeof fnBody.text === "string" && fnBody.text.length > 0);

      const disasm = await callOk(client1, "get_disassembly", { projectId, symbol: targetFnName, limit: 3 });
      assert.ok(Array.isArray(disasm.instructions) && disasm.instructions.length > 0);

      // P1-2: Check diagnostics — inlined static_initializer / func_main_0 must NOT emit bogus SOURCE_STRUCTURE_UNSUPPORTED warnings!
      const diags = await callOk(client1, "get_diagnostics", { projectId, severity: "warning" });
      const bogus = diags.items.filter((d: Row) =>
        d.code === "SOURCE_STRUCTURE_UNSUPPORTED" && String(d.message).includes("No verified function body is available"));
      assert.equal(bogus.length, 0, `Unexpected bogus unsupported-body warnings: ${JSON.stringify(bogus)}`);

      // P2: Now run arkreverse_reindex to build baseline index!
      const reindexed = await callOk(client1, "reindex", { projectId, waitMs: 30_000 });
      assert.equal(reindexed.state, "completed");
      assert.equal(reindexed.completed, true);
    } finally {
      await client1.close();
      await inst1.close();
    }

    // 2. Simulate stdio server restart (fresh McpServiceRuntime with empty in-memory Map, reading remembered stateFile).
    const inst2 = await createArkReverseMcpServer({
      transport: "stdio",
      allowedProjectRoots: [],
      permission: "analysis-write",
      workerPath: worker,
    });
    const client2 = new Client({ name: "audit-client-2", version: "1.0.0" });
    const [c2, s2] = InMemoryTransport.createLinkedPair();
    await inst2.server.connect(s2);
    await client2.connect(c2);

    try {
      // P0-2: Calling search WITHOUT project_open automatically reopens from remembered state!
      const searchRes = await callOk(client2, "search", { projectId, query: targetFnName, kind: "function" });
      assert.equal(typeof searchRes.total, "number");
      assert.ok(searchRes.total >= 1);
      assert.ok(searchRes.items.some((item: Row) => item.entityKey === targetFnKey));

      // P1-1: Searching with a mismatched kind filter provides matchedWithoutFilter and suggestedKinds!
      const zeroKind = await callOk(client2, "search", { projectId, query: targetFnName, kind: "class" });
      if (zeroKind.items.length === 0) {
        assert.ok(typeof zeroKind.matchedWithoutFilter === "number" && zeroKind.matchedWithoutFilter >= 1);
        assert.ok(Array.isArray(zeroKind.suggestedKinds) && zeroKind.suggestedKinds.includes("function"));
      }

      // P0-1 & P1-1: get_graph and find_references work by symbol name and return numeric total!
      const graphCall = await callOk(client2, "get_graph", {
        graph: "call",
        projectId,
        symbol: targetFnName,
        depth: 1,
        maxNodes: 20,
      });
      assert.equal(graphCall.kind, "headless-call-graph");

      const graphCfg = await callOk(client2, "get_graph", {
        graph: "cfg",
        projectId,
        symbol: targetFnName,
        maxBlocks: 10,
      });
      assert.equal(graphCfg.kind, "arkreverse-cfg-result");
      assert.ok(graphCfg.cfg && Array.isArray(graphCfg.cfg.blocks));

      const refs = await callOk(client2, "find_references", {
        projectId,
        symbol: targetFnName,
        direction: "both",
      });
      assert.equal(typeof refs.total, "number");

      // P0-2: Explicit project_close marks PROJECT_CLOSED with retryable: true, and passing projectPath reopens inline!
      await callOk(client2, "project_close", { projectId });
      const closedCall = await client2.callTool({
        name: "arkreverse_search",
        arguments: { projectId, query: targetFnName },
      });
      assert.equal(closedCall.isError, true);
      const errBody = closedCall.structuredContent as Row;
      assert.equal(errBody.code, "PROJECT_CLOSED");
      assert.equal(errBody.retryable, true);
      assert.ok(String(errBody.details?.hint ?? "").includes("projectPath"));

      const reopenedInline = await callOk(client2, "search", {
        projectId,
        projectPath,
        query: targetFnName,
      });
      assert.ok(reopenedInline.items.length >= 1);
    } finally {
      await client2.close();
      await inst2.close();
    }
  } finally {
    if (prevStateEnv === undefined) delete process.env.ARKREVERSE_MCP_STATE_FILE;
    else process.env.ARKREVERSE_MCP_STATE_FILE = prevStateEnv;
    await rm(root, { recursive: true, force: true });
  }
});

test("P1-1 & P1-2 class fixture: search(ClassName, kind='function'), ClassName.methodName resolution, and inlined static_initializer consistency", { timeout: 60_000 }, async context => {
  try { await access(worker); } catch { context.skip("native worker unavailable"); return; }

  const root = await mkdtemp(join(tmpdir(), "arkreverse-mcp-class-audit-"));
  try {
    const compiled = JSON.parse(await readFile(join(workspace, "fixtures/creation-d1/compiled.json"), "utf8"));
    const abcPath = join(root, "classes.abc");
    const projectPath = join(root, "classes.arkr");
    await writeFile(abcPath, Buffer.from(compiled.fixtures[0].base64, "base64"));

    const inst = await createArkReverseMcpServer({
      allowedProjectRoots: [root],
      permission: "analysis-write",
      workerPath: worker,
    });
    const client = new Client({ name: "class-audit", version: "1.0.0" });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await inst.server.connect(sT);
    await client.connect(cT);

    try {
      const imported = await callOk(client, "artifact_import", {
        inputPath: abcPath,
        projectPath,
        buildIndex: true,
        waitMs: 30_000,
      });
      assert.equal(imported.state, "completed");
      const projectId = String(imported.projectId);

      const units = await callOk(client, "list_source_files", { projectId });
      const unitWithClass = units.items.find((u: Row) => Array.isArray(u.classes) && u.classes.length > 0) ?? units.items[0];
      assert.ok(unitWithClass);
      const catalog = await callOk(client, "get_source_file", { projectId, sourceUnitKey: unitWithClass.sourceUnitKey });
      const targetClass = catalog.classes.find((cls: Row) => Array.isArray(cls.methods) && cls.methods.length > 0);
      assert.ok(targetClass, "Expected at least one class with methods in creation-d1 fixture");
      const className = String(targetClass.displayName);
      const method = targetClass.methods.find((m: Row) =>
        m.displayName !== "static_initializer"
        && targetClass.methods.filter((other: Row) => other.displayName === m.displayName).length === 1) ?? targetClass.methods[0];
      const methodName = String(method.displayName);

      // P1-1: search(ClassName, kind="function") must hit methods of ClassName instead of returning 0!
      const classMethods = await callOk(client, "search", {
        projectId,
        query: className,
        kind: "function",
      });
      assert.ok(classMethods.items.length > 0, `Expected search("${className}", kind="function") to return class methods`);
      assert.ok(classMethods.items.some((item: Row) => item.entityKey === method.entityKey));

      // P1-1: resolve_symbol("ClassName.methodName") resolves directly to the unique method's entityKey!
      const qualified = await callOk(client, "resolve_symbol", {
        projectId,
        symbol: `${className}.${methodName}`,
      });
      assert.equal(qualified.entityKey, method.entityKey);

      // Accessor pairs (get/set with identical displayName) return both in exactMatches without silently dropping one.
      const accessorPair = targetClass.methods.filter((m: Row) => m.displayName === "amount");
      if (accessorPair.length === 2) {
        const pairRes = await callOk(client, "resolve_symbol", {
          projectId,
          symbol: `${className}.amount`,
        });
        assert.equal(pairRes.exactMatches.length, 2);
      }

      // P1-2: Generate source for the class file and verify inlined func_main_0 / static_initializer does not emit false SOURCE_STRUCTURE_UNSUPPORTED warnings!
      await callOk(client, "get_source", { projectId, sourceUnitKey: unitWithClass.sourceUnitKey });
      const diags = await callOk(client, "get_diagnostics", { projectId, severity: "warning" });
      const bogus = diags.items.filter((d: Row) =>
        d.code === "SOURCE_STRUCTURE_UNSUPPORTED" && String(d.message).includes("No verified function body is available"));
      assert.equal(bogus.length, 0, `Inlined initializer must not emit false warning: ${JSON.stringify(bogus)}`);

      const inlinedInitializer = [
        ...catalog.functions,
        ...catalog.internalFunctions,
        ...catalog.classes.flatMap((cls: Row) => cls.methods),
      ].find((m: Row) => m.displayName === "static_initializer" || m.displayName === "func_main_0");
      if (inlinedInitializer) {
        const resolvedInit = await callOk(client, "resolve_symbol", {
          projectId,
          entityKey: inlinedInitializer.entityKey,
        });
        assert.equal(resolvedInit.entity.status, "decoded");
        assert.equal(resolvedInit.bodyVerifiable, true);
        assert.equal(resolvedInit.locations[0]?.state, "generated");
      }
    } finally {
      await client.close();
      await inst.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
