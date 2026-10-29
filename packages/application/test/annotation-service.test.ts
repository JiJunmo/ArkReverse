import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EntityIndexRecord } from "@arkreverse/index";
import { AnnotationError, AnnotationService, ProjectQueryService, ProjectService } from "../src/index.js";

test("annotation overlay validates names, preserves history, resolves queries, and undoes without changing raw facts", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-annotations-"));
  const project = await ProjectService.create(join(root, "annotations.arkr"), { name: "Annotations" });
  const index = await project.openIndex();
  try {
    index.upsertArtifact({ artifactId: "sha256:artifact", objectHash: "sha256:artifact", byteSize: 1,
      mediaKind: "application/vnd.ark.abc" });
    index.resetRawSnapshot({ snapshotId: "snapshot", artifactId: "sha256:artifact", parserBuildId: "parser",
      profileId: "profile", schemaVersion: 1, manifestObject: "manifest", status: "indexing" });
    const entities: EntityIndexRecord[] = [
      entity("function-a", "A", "onCreate"), entity("function-b", "B", "onDestroy"),
    ];
    index.upsertEntities(entities); index.completeRawSnapshot("snapshot");
    const service = new AnnotationService(index);

    await assert.rejects(async () => service.set({ entityKey: "function-a", kind: "rename", value: "not valid" }),
      (error) => error instanceof AnnotationError && error.code === "INVALID_ANNOTATION");
    await assert.rejects(async () => service.set({ entityKey: "function-a", kind: "rename", value: "onDestroy" }),
      (error) => error instanceof AnnotationError && error.code === "NAME_CONFLICT");

    let detail = service.set({ entityKey: "function-a", kind: "rename", value: "startWallet" });
    assert.equal(detail.current.find((item) => item.kind === "rename")?.value, "startWallet");
    assert.equal(detail.entity?.originalDisplayName, "onCreate");
    assert.equal(detail.entity?.displayName, "startWallet");
    detail = service.set({ entityKey: "function-a", kind: "comment", value: "  用户确认的入口函数  " });
    assert.equal(detail.current.find((item) => item.kind === "comment")?.value, "用户确认的入口函数");
    assert.ok(detail.current.every((item) => item.attached));

    const query = await new ProjectQueryService(project, index).function({ identifier: "startWallet" });
    assert.equal(query.resolution, "found"); assert.equal(query.function?.entity.entityKey, "function-a");
    service.set({ entityKey: "function-a", kind: "rename", value: "openWallet" });
    detail = service.undo("function-a", "rename");
    assert.equal(detail.current.find((item) => item.kind === "rename")?.value, "startWallet");
    assert.equal(detail.history[0]?.operation, "undo");
    assert.equal(detail.history[0]?.undoOfAnnotationId === null, false);

    detail = service.clear("function-a", "comment");
    assert.equal(detail.current.some((item) => item.kind === "comment"), false);
    detail = service.undo("function-a", "comment");
    assert.equal(detail.current.find((item) => item.kind === "comment")?.value, "用户确认的入口函数");
    assert.equal(service.snapshot().revision, 6);
  } finally {
    index.close(); await project.close(); await rm(root, { recursive: true, force: true });
  }
});

function entity(entityKey: string, originalEntityId: string, displayName: string): EntityIndexRecord {
  return { snapshotId: "snapshot", entityKey, artifactId: "sha256:artifact", kind: "function",
    originalEntityId, parentKey: null, displayName, sourcePath: "Main.ets", codeSize: 1,
    hasBody: true, status: "decoded" };
}
