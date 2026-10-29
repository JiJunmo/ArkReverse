import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ProjectService } from "../src/index.js";

test("ProjectService keeps distinct source occurrences for deduplicated content", async () => {
  const parent = await mkdtemp(join(tmpdir(), "arkreverse-service-"));
  const projectPath = join(parent, "wallet.arkr");
  try {
    const firstPath = join(parent, "phone.hap");
    const secondPath = join(parent, "embedded-phone.hap");
    await writeFile(firstPath, "identical package");
    await writeFile(secondPath, "identical package");
    const service = await ProjectService.create(projectPath, { name: "Wallet" });

    const first = await service.importFile(firstPath, { mediaKind: "application/vnd.harmony.hap" });
    const second = await service.importFile(secondPath, { mediaKind: "application/vnd.harmony.hap" });
    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, true);
    assert.equal(first.artifact.artifactId, second.artifact.artifactId);

    const state = await service.state();
    assert.equal(Object.keys(state.artifacts).length, 1);
    assert.equal(state.occurrences.length, 2);
    assert.deepEqual(new Set(state.occurrences.map((item) => item.sourcePath)), new Set([firstPath, secondPath]));

    const run = await service.beginRun({ kind: "raw", artifactIds: [first.artifact.artifactId] });
    const completed = await service.completeRun(run.runId, [first.artifact.artifactId]);
    assert.equal(completed.status, "completed");
    assert.equal((await service.runs()).length, 1);
    await service.close();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
