import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveProjectDeletionTarget } from "../src/main/project-deletion.js";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PIPELINE_ID = "22222222-2222-4222-8222-222222222222";

test("resolves the current workspace and a verified analysis result", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-delete-project-"));
  try {
    await writeFile(join(root, "project.json"), JSON.stringify({ schemaVersion: 1, projectId: PROJECT_ID,
      name: "Wallet", createdAt: "2026-01-01T00:00:00.000Z", createdBy: "test", settings: {} }));
    const analysis = join(root, "analyses", PIPELINE_ID); await mkdir(analysis, { recursive: true });
    await writeFile(join(analysis, "pipeline.json"), JSON.stringify({ schemaVersion: 1,
      kind: "project-analysis-pipeline", pipelineId: PIPELINE_ID, projectId: PROJECT_ID,
      root: { sourceName: "Wallet.hap" } }));

    assert.deepEqual(await resolveProjectDeletionTarget(root, PROJECT_ID), {
      scope: "workspace", path: root, name: "Wallet", projectId: PROJECT_ID,
    });
    assert.deepEqual(await resolveProjectDeletionTarget(root, PIPELINE_ID), {
      scope: "analysis", path: analysis, name: "Wallet.hap", projectId: PROJECT_ID,
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("rejects arbitrary paths and analysis manifests from another workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-delete-project-"));
  try {
    await writeFile(join(root, "project.json"), JSON.stringify({ projectId: PROJECT_ID, name: "Wallet" }));
    await assert.rejects(resolveProjectDeletionTarget(root, "../Wallet.arkr"), /标识无效/);
    const analysis = join(root, "analyses", PIPELINE_ID); await mkdir(analysis, { recursive: true });
    await writeFile(join(analysis, "pipeline.json"), JSON.stringify({ kind: "project-analysis-pipeline",
      pipelineId: PIPELINE_ID, projectId: "33333333-3333-4333-8333-333333333333",
      root: { sourceName: "Other.hap" } }));
    await assert.rejects(resolveProjectDeletionTarget(root, PIPELINE_ID), /不匹配/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
