import assert from "node:assert/strict";
import test from "node:test";
import { PluginError, type ToolCoverage } from "@arkreverse/plugin-sdk";
import { createAuditToolkit } from "../src/engine/tools.js";
import { presentToolData } from "../src/tools/tool-presentation.js";
import { AuditDatabase } from "../src/storage/database.js";

const complete: ToolCoverage = { complete: true, truncated: false, nextCursor: null, gaps: [] };

test("large source DTOs expose real text pages and function IDs without flooding the model with origins", () => {
  const raw = {
    text: "source code ".repeat(20_000),
    identity: { artifactId: "artifact", sourceUnitKey: "file" },
    functions: Array.from({ length: 81 }, (_, i) => ({
      entityKey: `fn:${i}`,
      displayName: `method${i}`,
      bodyRange: { start: i, end: i + 1 },
      scope: { captures: "detail".repeat(1000) },
    })),
    origins: "metadata".repeat(100_000),
  };
  const first = presentToolData("arkreverse_get_source_file", raw) as {
    text: string;
    nextOffset: number;
    nextFunctionOffset: number;
    functions: { entityKey: string }[];
  };
  assert.equal(first.text, raw.text.slice(0, 6000));
  assert.equal(first.nextOffset, 6000);
  assert.equal(first.nextFunctionOffset, 40);
  assert.equal(first.functions[0]?.entityKey, "fn:0");
  assert.ok(JSON.stringify(first).length < 12_000);
  const next = presentToolData("arkreverse_get_source_file", raw, { offset: first.nextOffset, functionOffset: 40 }) as typeof first;
  assert.equal(next.text, raw.text.slice(6000, 12000));
  assert.equal(next.functions[0]?.entityKey, "fn:40");
});

test("instruction projections retain exact PCs, operands and references, without per-instruction ISA tables", () => {
  const result = presentToolData("arkreverse_get_disassembly", {
    artifactId: "artifact",
    functionEntityKey: "fn",
    instructions: [{
      pc: "119",
      opcode: { name: "CALLARG1_IMM8_V8", value: 1 },
      operands: [{ kind: "id", value: "4", reference: { kind: "function", entityKey: "callee" }, semantic: { reads: true } }],
      targets: ["150"],
      semantics: { properties: "large ISA documentation" },
      bytesBase64: "AA==",
    }],
    page: { hasMore: false },
  }) as { instructions: Record<string, unknown>[] };
  assert.equal(result.instructions[0]?.pc, "119");
  assert.deepEqual(result.instructions[0]?.operands, [{ kind: "id", value: "4", reference: { kind: "function", entityKey: "callee" } }]);
  assert.equal(result.instructions[0]?.semantics, undefined);
});

test("recoverable tool errors reach the model, and original evidence survives compact presentation", async () => {
  const db = AuditDatabase.open(":memory:");
  try {
    const content = { text: "evidence".repeat(20_000), origins: ["full immutable original"], functions: [] };
    const toolkit = createAuditToolkit({
      role: "component",
      database: db,
      context: { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: "/unused" },
      runId: "run",
      taskId: "task",
      signal: new AbortController().signal,
      port: {
        invoke: async (_name, args) => {
          if ((args as { fileId: string }).fileId === "class-id") throw new PluginError("PROTOCOL_ERROR", "找不到该源码文件");
          return { schemaVersion: 1, snapshotId: "snapshot", queryKey: "read", evidence: [], coverage: complete, data: content };
        },
      },
    });
    const source = toolkit.tools.find(tool => tool.name === "arkreverse_get_source_file")!;
    const errOut = JSON.parse(String(await source.invoke({ fileId: "class-id" })));
    assert.equal(errOut.ok, false);
    assert.match(errOut.error, /找不到该源码文件/);

    const response = JSON.parse(String(await source.invoke({ fileId: "real-file" })));
    assert.equal(response.data.text.length, 6000);
    assert.equal(response.clipped, undefined);
    assert.equal(db.getEvidence("run", response.evidence[0].evidenceId)?.content, JSON.stringify(content));
    assert.equal(toolkit.getToolCallCount(), 2);

    // security_read_evidence on source-file evidence slices readable source text instead of raw metadata JSON
    const readEv = toolkit.tools.find(tool => tool.name === "security_read_evidence")!;
    const evSlice = JSON.parse(String(await readEv.invoke({ evidenceId: response.evidence[0].evidenceId, offset: 0, limit: 512 })));
    assert.equal(evSlice.contentKind, "source-text");
    assert.equal(evSlice.text, content.text.slice(0, 512));
    assert.equal(evSlice.totalChars, content.text.length);
  } finally {
    db.close();
  }
});

test("real-sized source DTOs with SHA-256 function keys stay unclipped inline and omit functions on text continuation pages", async () => {
  const db = AuditDatabase.open(":memory:");
  try {
    const raw = {
      sourceId: "sha256:sourceid",
      logicalPath: "pkg/src/Bridge.ts",
      identity: {
        baselineKey: "baseline:v1:sha256:" + "a".repeat(64),
        packageContextHash: "sha256:" + "b".repeat(64),
        semanticsBuildId: "sha256:" + "c".repeat(64),
        artifactId: "sha256:" + "d".repeat(64),
        sourceUnitKey: "source-unit:v1:sha256:" + "e".repeat(64),
      },
      text: "function sample() {\n  return 1;\n}\n".repeat(400),
      functions: Array.from({ length: 45 }, (_, i) => ({
        entityKey: `sha256:${String(i).padStart(64, "0")}`,
        displayName: `method_${i}`,
        state: "generated",
        bodyRange: { start: { line: i, column: 1, offset: i * 10 }, end: { line: i + 5, column: 1, offset: i * 10 + 50 } },
      })),
      origins: "x".repeat(200_000),
    };
    const toolkit = createAuditToolkit({
      role: "component",
      database: db,
      context: { projectHandle: "project", snapshotId: "snapshot", attachmentEpoch: "epoch", storageRoot: "/unused" },
      runId: "run",
      taskId: "task",
      signal: new AbortController().signal,
      port: {
        invoke: async () => ({ schemaVersion: 1, snapshotId: "snapshot", queryKey: "read", evidence: [], coverage: complete, data: raw }),
      },
    });
    const source = toolkit.tools.find(tool => tool.name === "arkreverse_get_source_file")!;
    const page1 = JSON.parse(String(await source.invoke({ fileId: "f1", offset: 0, limit: 10_000 })));
    assert.equal(page1.clipped, undefined);
    assert.equal(page1.data.text.length, 10_000);
    assert.equal(page1.data.functions.length, 40);
    assert.equal(page1.data.identity.baselineKey, undefined);
    assert.equal(page1.data.identity.artifactId, raw.identity.artifactId);

    const page2 = JSON.parse(String(await source.invoke({ fileId: "f1", offset: 10_000, limit: 10_000 })));
    assert.equal(page2.clipped, undefined);
    assert.equal(page2.data.functions, undefined);
    assert.equal(page2.data.nextOffset, null);
  } finally {
    db.close();
  }
});
