import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EntityIndexRecord, IndexService } from "@arkreverse/index";
import { ProjectQueryError, ProjectQueryService, ProjectService } from "../src/index.js";

test("project queries expose stable function, search, xref, and stale-cursor contracts", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-project-query-"));
  const project = await ProjectService.create(join(parent, "query.arkr"), { name: "Query" });
  const index = await project.openIndex();
  try {
    seedRaw(index, "snapshot-1");
    index.resetAnalysisRun({ runKey: "run-1", artifactId: "sha256:artifact", backendBuildId: "backend",
      configObject: "config", status: "indexing" });
    index.upsertFunctionResults([{ runKey: "run-1", functionKey: "function-a", resultObject: "result-a",
      execution: "completed", decode: "complete", semantics: "complete", structure: "structured", sourceKind: "js" }]);
    index.upsertPrintedSources([{ printedKey: "source-a", runKey: "run-1", sourcePath: "src/a.js",
      byteSize: 10, sha256: "sha256:source-a" }]);
    index.upsertOriginSets([{ runKey: "run-1", originSetId: "origin-a", functionKey: "function-a",
      precision: "instruction_exact", instructionEntityKeys: ["instruction-a"],
      pcRanges: [{ startPc: "0", endPcExclusive: "1" }] }]);
    index.upsertGeneratedRanges([{ printedKey: "source-a", runKey: "run-1", generatedStart: 0,
      generatedEnd: 8, functionKey: "function-a", astNodeId: "node-a", originSetId: "origin-a",
      view: "javascript" }]);
    index.addDiagnostic({ diagnosticId: "diagnostic-analysis-a", runKey: "run-1",
      artifactId: "sha256:artifact", functionKey: "function-a", stage: "structure", severity: "warning",
      code: "UNRESOLVED_PHI", detail: { message: "value merge remains", originalPc: "12",
        recoveryAction: "kept explicit temporary" } });
    index.completeAnalysisRun("run-1");
    const storedRun = await project.beginRun({ kind: "test", config: {} });
    await project.completeRun(storedRun.runId);

    const queries = new ProjectQueryService(project, index);
    const first = await queries.search({ text: "start", mode: "prefix", limit: 1 });
    assert.equal(first.items.length, 1);
    assert.equal(first.enumerationComplete, false);
    assert.ok(first.nextCursor);
    const second = await queries.search({ text: "start", mode: "prefix", limit: 1,
      cursor: first.nextCursor! });
    assert.equal(second.items.length, 1);
    assert.notEqual(second.items[0]?.entityKey, first.items[0]?.entityKey);

    const detail = await queries.function({ identifier: "function-a" });
    assert.equal(detail.resolution, "found");
    assert.equal(detail.function?.entity.displayName, "startAlpha");
    assert.equal(detail.function?.analyses[0]?.sources[0]?.sourcePath, "src/a.js");
    assert.equal(detail.function?.references.outgoing, 3);

    const ambiguous = await queries.function({ identifier: "duplicate" });
    assert.equal(ambiguous.resolution, "ambiguous");
    assert.equal(ambiguous.candidates.length, 2);

    const xrefs = await queries.xrefs({ identifier: "function-b", direction: "incoming" });
    assert.equal(xrefs.resolution, "found");
    assert.equal(xrefs.total, 1);
    assert.equal(xrefs.items[0]?.certainty, "exact");
    assert.deepEqual(xrefs.items[0]?.directions, ["incoming"]);

    const callGraph = await queries.callGraph({ identifier: "function-a", direction: "both", depth: 2,
      maxNodes: 10 });
    assert.equal(callGraph.resolution, "found");
    assert.equal(callGraph.root?.entityKey, "function-a");
    assert.deepEqual(callGraph.nodes.map((item) => item.entityKey).filter(Boolean).sort(),
      ["function-a", "function-b", "function-c", "function-d"]);
    assert.equal(callGraph.edges.length, 5);
    assert.equal(callGraph.truncated, false);
    assert.ok(callGraph.nodes.some((node) => node.status === "unresolved"));
    assert.ok(callGraph.edges.some((edge) => edge.sourceNodeId === "function-c" &&
      edge.targetNodeId === "function-a"));
    const boundedGraph = await queries.callGraph({ identifier: "function-a", direction: "outgoing", depth: 1,
      maxNodes: 2 });
    assert.equal(boundedGraph.nodes.length, 2); assert.equal(boundedGraph.truncated, true);
    assert.ok(boundedGraph.omittedCallsites >= 1);
    assert.ok(boundedGraph.edges.every((edge) => boundedGraph.nodes.some((node) => node.nodeId === edge.sourceNodeId) &&
      boundedGraph.nodes.some((node) => node.nodeId === edge.targetNodeId)));

    const diagnostics = await queries.diagnostics({ functionKey: "function-a", severity: "warning" });
    assert.equal(diagnostics.total, 1);
    assert.equal(diagnostics.items[0]?.title, "分支合并值未能消除");
    assert.equal(diagnostics.items[0]?.pc, "12");
    assert.equal(diagnostics.items[0]?.functionName, "startAlpha");
    const history = await queries.history();
    assert.equal(history.projectRuns[0]?.status, "completed");
    assert.equal(history.analysisRuns[0]?.runKey, "run-1");
    assert.equal(history.analysisRuns[0]?.diagnostics, 1);

    seedRaw(index, "snapshot-2");
    await assert.rejects(queries.search({ text: "start", mode: "prefix", limit: 1,
      cursor: first.nextCursor! }), (error) => error instanceof ProjectQueryError && error.code === "STALE_CURSOR");
  } finally {
    index.close(); await project.close(); await rm(parent, { recursive: true, force: true });
  }
});

function seedRaw(index: IndexService, snapshotId: string): void {
  index.upsertArtifact({ artifactId: "sha256:artifact", objectHash: "sha256:artifact", byteSize: 10,
    mediaKind: "application/vnd.ark.abc" });
  index.resetRawSnapshot({ snapshotId, artifactId: "sha256:artifact", parserBuildId: "parser",
    profileId: "profile", schemaVersion: 1, manifestObject: "manifest", status: "indexing" });
  const entities: EntityIndexRecord[] = [
    entity(snapshotId, "function-a", "A", "startAlpha"),
    entity(snapshotId, "function-b", "B", "startBeta"),
    entity(snapshotId, "function-c", "C", "duplicate"),
    entity(snapshotId, "function-d", "D", "duplicate"),
  ];
  index.upsertEntities(entities);
  index.upsertReferences([
    { referenceId: `ref-call-${snapshotId}`, revisionKey: snapshotId, sourceKey: "function-a", siteId: "pc:1",
      targetKey: "function-b", targetText: null, relation: "call", certainty: "exact", pc: "1",
      evidence: { opcode: "call" } },
    { referenceId: `ref-api-${snapshotId}`, revisionKey: snapshotId, sourceKey: "function-a", siteId: "pc:2",
      targetKey: null, targetText: "system.api", relation: "system-api", certainty: "candidate", pc: "2",
      evidence: { opcode: "callthis" } },
    { referenceId: `ref-dynamic-call-${snapshotId}`, revisionKey: snapshotId, sourceKey: "function-a",
      siteId: "pc:dynamic", targetKey: null, targetText: "dynamic target", relation: "call",
      certainty: "unresolved", pc: "6", evidence: { opcode: "callarg" } },
    { referenceId: `ref-b-c-${snapshotId}`, revisionKey: snapshotId, sourceKey: "function-b", siteId: "pc:3",
      targetKey: "function-c", targetText: null, relation: "call", certainty: "candidate", pc: "3",
      evidence: { opcode: "call" } },
    { referenceId: `ref-c-a-${snapshotId}`, revisionKey: snapshotId, sourceKey: "function-c", siteId: "pc:4",
      targetKey: "function-a", targetText: null, relation: "call", certainty: "exact", pc: "4",
      evidence: { opcode: "call" } },
    { referenceId: `ref-d-a-${snapshotId}`, revisionKey: snapshotId, sourceKey: "function-d", siteId: "pc:5",
      targetKey: "function-a", targetText: null, relation: "call", certainty: "exact", pc: "5",
      evidence: { opcode: "call" } },
  ]);
  index.completeRawSnapshot(snapshotId);
}

function entity(snapshotId: string, entityKey: string, originalEntityId: string,
                displayName: string): EntityIndexRecord {
  return { snapshotId, entityKey, artifactId: "sha256:artifact", kind: "function", originalEntityId,
    parentKey: null, displayName, sourcePath: `src/${originalEntityId}.ets`, codeSize: 1,
    hasBody: true, status: "decoded" };
}
