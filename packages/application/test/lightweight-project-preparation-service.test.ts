import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

test("lightweight project preparation publishes the directory before a compact baseline index", async context => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-lightweight-project-"));
  const projectRoot = join(temporary, "fixture.arkr");
  const project = await ProjectService.create(projectRoot, { name: "fixture" });
  try {
    const stages: string[] = [];
    const result = await new LightweightProjectPreparationService(project).prepare({
      inputPath: fixture, workerPath: worker,
    }, value => stages.push(value.stage));
    assert.equal(result.artifacts.length, 1);
    assert.equal(result.artifacts[0]!.baseline?.totalFunctions, result.artifacts[0]!.functions);
    assert.ok(stages.indexOf("ready") < stages.indexOf("index"));
    assert.deepEqual(await readdir(join(projectRoot, "analyses")).catch(() => []), []);

    const session = await HeadlessProjectSession.open(projectRoot, { readOnly: true, workerPath: worker });
    try {
      const page = session.listSourceUnits({ limit: 10 });
      assert.ok(page.items.length > 0);
      const source = await session.getSource({ sourceUnitKey: page.items[0]!.sourceUnitKey });
      assert.match(source.result.text, /function|class|return/);
      assert.equal(source.cacheStatus, "generated-uncached");
      assert.ok(session.searchIndex("func_main_0", { limit: 10 }).items.length > 0);
    } finally { await session.close(); }
  } finally {
    await project.close(); await rm(temporary, { recursive: true, force: true });
  }
});
