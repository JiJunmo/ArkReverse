import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  AgentActionSchema,
  HOST_API,
  PluginError,
  hasCapabilities,
  isAnalysisToolName,
  missingCapabilities,
  parseAgentAction,
  parseSourceTarget,
  toolEnvelopeSchema,
  utf8ByteLength,
} from "../src/index.js";

test("source target validates ranges and optional fields", () => {
  const target = parseSourceTarget({
    projectId: "p",
    snapshotId: "s",
    artifactId: "a",
    entityKey: "EntryAbility:onCreate",
    pc: 12,
  });
  assert.equal(target.pc, 12);
  assert.throws(
    () => parseSourceTarget({ projectId: "p", snapshotId: "s", artifactId: "a", entityKey: "e", pc: -1 }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () =>
      parseSourceTarget({
        projectId: "p",
        snapshotId: "s",
        artifactId: "a",
        entityKey: "e",
        range: { start: 10, end: 1 },
      }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});

test("agent actions are a closed discriminated union", () => {
  const action = parseAgentAction({ kind: "finish-step", coverageClaims: { complete: true } });
  assert.deepEqual(action, { kind: "finish-step", coverageClaims: { complete: true }, unresolved: [] });
  assert.equal(
    AgentActionSchema.safeParse({ kind: "shell", command: "rm -rf /" }).success,
    false,
  );
  assert.throws(
    () => parseAgentAction({ kind: "query", tool: "arbitrary_tool", args: {} }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.equal(isAnalysisToolName("arkreverse_get_graph"), true);
  assert.equal(isAnalysisToolName("exec_shell"), false);
});

test("tool envelope requires bounded coverage metadata", () => {
  const schema = toolEnvelopeSchema(z.object({}));
  const parsed = schema.parse({
    schemaVersion: 1,
    snapshotId: "snap",
    queryKey: "q-1",
    data: {},
    coverage: { complete: false, nextCursor: "c-2", truncated: true },
  });
  assert.deepEqual(parsed.coverage.gaps, []);
  assert.equal(schema.safeParse({ schemaVersion: 1, snapshotId: "snap", queryKey: "q", data: {}, coverage: {} }).success, false);
});

test("capability helpers report only the missing grants", () => {
  assert.equal(hasCapabilities(["project.read", "source.generate"], ["project.read"]), true);
  assert.equal(hasCapabilities(["project.read"], ["project.read", "models.invoke"]), false);
  assert.deepEqual(missingCapabilities(["project.read"], ["project.read", "models.invoke"]), ["models.invoke"]);
});

test("utf8 byte length handles multi-byte and surrogate pairs", () => {
  assert.equal(utf8ByteLength("abc"), 3);
  assert.equal(utf8ByteLength("安全"), 6);
  assert.equal(utf8ByteLength("😀"), 4);
  assert.equal(HOST_API.minor >= 0, true);
});
