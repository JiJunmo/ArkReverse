import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeUsageSites, encodeUsageSites, IndexService } from "../src/index.js";

test("compact baseline index keeps integer identities, packed sites, search and bidirectional xrefs", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-baseline-index-"));
  const path = join(root, "index.sqlite");
  try {
    const index = await IndexService.open(path, { projectId: "baseline-test" });
    index.resetBaseline({ baselineKey: "baseline:v1:test", artifactId: "sha256:artifact", catalogId: "catalog:test",
      state: "indexing", structureComplete: false, enumerationComplete: false,
      expectedFunctions: 2, indexedFunctions: 0, checkpointOrdinal: 0 });
    index.upsertBaselineEntities([
      entity(1, "source:entry", "module", null, null, "entry.ts", "entry.ts"),
      entity(2, "function:start", "function", "10", 1, "start", "entry.ts"),
      entity(3, "function:target", "function", "20", 1, "target", "entry.ts"),
      entity(4, "string:hello", "string", "30", null, null, null),
    ]);
    index.upsertBaselineStrings([{ baselineKey: "baseline:v1:test", entityId: 4,
      displayText: "hello baseline", decodeStatus: "exact" }]);
    index.upsertBaselineUsages([
      { baselineKey: "baseline:v1:test", sourceId: 2, targetId: 3, targetText: "", relation: "call",
        certainty: "exact", sites: [{ pc: 4, operandIndex: 0 }, { pc: 12, operandIndex: 1 }] },
      { baselineKey: "baseline:v1:test", sourceId: 2, targetId: 4, targetText: "", relation: "string",
        certainty: "exact", sites: [{ pc: 8, operandIndex: 0 }] },
    ]);
    index.completeBaselineStructure("baseline:v1:test");
    index.advanceBaseline("baseline:v1:test", 2, 2); index.completeBaseline("baseline:v1:test");

    assert.equal(index.baseline("baseline:v1:test")?.state, "complete");
    assert.equal(index.baselineSearch("baseline:v1:test", "start")[0]?.entityKey, "function:start");
    assert.equal(index.baselineSearch("baseline:v1:test", "hello")[0]?.entityKey, "string:hello");
    const outgoing = index.baselineReferences("baseline:v1:test", "function:start", "outgoing");
    assert.equal(outgoing.length, 2);
    assert.deepEqual(outgoing.find((item) => item.relation === "call")?.sites,
      [{ pc: 4, operandIndex: 0 }, { pc: 12, operandIndex: 1 }]);
    assert.equal(index.baselineReferences("baseline:v1:test", "function:target", "incoming")[0]?.sourceKey,
      "function:start");
    assert.equal(index.baselineRenameConflict("function:start", "target"), "function:target");
    assert.equal(index.baselineRenameConflict("function:start", "unusedName"), null);
    const revision = index.baselineQueryRevision(["baseline:v1:test"]);
    index.setAnnotation({ entityKey: "function:target", artifactId: "sha256:artifact",
      entityKind: "function", originalEntityId: "20" }, "rename", "renamedTarget");
    assert.notEqual(index.baselineQueryRevision(["baseline:v1:test"]), revision);
    assert.equal(index.baselineRenameConflict("function:start", "renamedTarget"), "function:target");
    assert.equal(index.baselineSearch("baseline:v1:test", "renamedTarget")[0]?.entityKey, "function:target");
    index.close();

    const reopened = await IndexService.open(path, { projectId: "baseline-test" });
    assert.equal(reopened.baselineEntities("baseline:v1:test").length, 4);
    assert.equal(reopened.baselineReferences("baseline:v1:test", "function:start").length, 2);
    reopened.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("usage-site codec is deterministic and rejects truncated data", () => {
  const sites = [{ pc: 100, operandIndex: 3 }, { pc: 4, operandIndex: -1 }, { pc: 100, operandIndex: 1 }];
  const encoded = encodeUsageSites(sites);
  assert.deepEqual(decodeUsageSites(encoded),
    [{ pc: 4, operandIndex: -1 }, { pc: 100, operandIndex: 1 }, { pc: 100, operandIndex: 3 }]);
  assert.throws(() => decodeUsageSites(encoded.subarray(0, encoded.length - 1)), /Truncated/);
});

function entity(localId: number, entityKey: string,
                kind: "module" | "function" | "string", rawEntityId: string | null,
                parentId: number | null, displayName: string | null, sourcePath: string | null) {
  return { baselineKey: "baseline:v1:test", localId, entityKey, kind, rawEntityId,
    parentId, displayName, sourcePath, flags: 0 } as const;
}
