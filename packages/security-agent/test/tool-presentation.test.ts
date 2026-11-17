import assert from "node:assert/strict";
import test from "node:test";
import { PluginError, type ToolCoverage } from "@arkreverse/plugin-sdk";
import { AnalysisTools } from "../src/tools/analysis-tools.js";
import { presentToolData } from "../src/tools/tool-presentation.js";
import { StateDatabase } from "../src/storage/state-database.js";

const complete: ToolCoverage = { complete: true, truncated: false, nextCursor: null, gaps: [] };

test("large source DTOs expose real text pages and function IDs without flooding the model with origins", () => {
  const raw = { text: "source code ".repeat(20_000), identity: { artifactId: "artifact", sourceUnitKey: "file" },
    functions: Array.from({ length: 81 }, (_, i) => ({ entityKey: `fn:${i}`, displayName: `method${i}`, bodyRange: { start: i, end: i + 1 }, scope: { captures: "detail".repeat(1000) } })),
    origins: "metadata".repeat(100_000) };
  const first = presentToolData("arkreverse_get_source_file", raw) as { text: string; nextOffset: number; nextFunctionOffset: number; functions: { entityKey: string }[] };
  assert.equal(first.text, raw.text.slice(0, 6000));
  assert.equal(first.nextOffset, 6000); assert.equal(first.nextFunctionOffset, 40);
  assert.equal(first.functions[0]?.entityKey, "fn:0");
  assert.ok(JSON.stringify(first).length < 12_000);
  const next = presentToolData("arkreverse_get_source_file", raw, { offset: first.nextOffset, functionOffset: 40 }) as typeof first;
  assert.equal(next.text, raw.text.slice(6000, 12000)); assert.equal(next.functions[0]?.entityKey, "fn:40");
});

test("instruction projections retain exact PCs, operands and references, without per-instruction ISA tables", () => {
  const result = presentToolData("arkreverse_get_disassembly", { artifactId: "artifact", functionEntityKey: "fn", instructions: [
    { pc: "119", opcode: { name: "CALLARG1_IMM8_V8", value: 1 }, operands: [{ kind: "id", value: "4", reference: { kind: "function", entityKey: "callee" }, semantic: { reads: true } }],
      targets: ["150"], semantics: { properties: "large ISA documentation" }, bytesBase64: "AA==" }], page: { hasMore: false } }) as { instructions: Record<string, unknown>[] };
  assert.equal(result.instructions[0]?.pc, "119");
  assert.deepEqual(result.instructions[0]?.operands, [{ kind: "id", value: "4", reference: { kind: "function", entityKey: "callee" } }]);
  assert.equal(result.instructions[0]?.semantics, undefined);
});

test("recoverable tool argument errors reach the model, and original evidence survives compact presentation", async () => {
  const db = StateDatabase.open(":memory:");
  const content = { text: "evidence".repeat(20_000), origins: ["full immutable original"], functions: [] };
  const tools = new AnalysisTools({ database: db, context: { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: "/unused" },
    runId: "run", taskId: "task", signal: new AbortController().signal,
    port: { invoke: async (_name, args) => {
      if ((args as { fileId: string }).fileId === "class-id") throw new PluginError("PROTOCOL_ERROR", "找不到该源码文件");
      return { schemaVersion: 1, snapshotId: "snapshot", queryKey: "read", evidence: [], coverage: complete, data: content };
    } } });
  tools.begin("discover", "step");
  const source = tools.tools().find(tool => tool.name === "arkreverse_get_source_file")!;
  const error = JSON.parse(await source.invoke({ fileId: "class-id" }));
  assert.match(error.guidance, /class entityKey/); assert.equal(tools.successfulQueries, 0);
  const response = JSON.parse(await source.invoke({ fileId: "real-file" }));
  assert.equal(response.data.text.length, 6000); assert.equal(tools.successfulQueries, 1);
  assert.equal(db.evidence("run", response.evidence[0].evidenceId)?.content, JSON.stringify(content));
  assert.equal(db.getDocument<{ toolCalls: number }>("task:progress")?.toolCalls, 2);
  db.close();
});

test("scope gaps without cursors stay as limitations instead of impossible continuation work", async () => {
  const db = StateDatabase.open(":memory:"); let cursor: string | null = "next-page";
  const tools = new AnalysisTools({ database: db, context: { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: "/unused" },
    runId: "run", taskId: "task", signal: new AbortController().signal,
    port: { invoke: async () => ({ schemaVersion: 1, snapshotId: "snapshot", queryKey: "search", evidence: [],
      coverage: { ...complete, complete: false, nextCursor: cursor, gaps: ["scope-incomplete"] }, data: { items: [] } }) } });
  await tools.query("arkreverse_search", { query: "WalletServiceSrvStub" });
  assert.equal(tools.pendingWork().length, 1); cursor = null;
  await tools.query("arkreverse_search", { query: "WalletServiceSrvStub", cursor: "next-page" });
  assert.equal(tools.pendingWork().length, 0); assert.ok(tools.observedGaps.has("scope-incomplete"));
  assert.equal(db.evidenceSummary("run")[0]?.coverage && (db.evidenceSummary("run")[0]!.coverage as ToolCoverage).complete, false);
  db.close();
});
