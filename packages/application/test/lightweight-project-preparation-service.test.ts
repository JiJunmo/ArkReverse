import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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

test("a directory-only project can be read without creating an index", async context => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-no-index-"));
  const root = join(temporary, "fixture.arkr");
  try {
    const project = await ProjectService.create(root);
    try {
      await new LightweightProjectPreparationService(project).prepare({ inputPath: fixture, workerPath: worker, buildIndex: false });
    } finally { await project.close(); }
    const session = await HeadlessProjectSession.open(root, { readOnly: true, workerPath: worker });
    try {
      assert.equal((await session.availability()).index, "not-built");
      const search = session.searchPage("func_main_0");
      assert.equal(search.scopeComplete, false);
      assert.equal(search.coverage.indexedFunctions, 0);
      assert.ok(search.coverage.totalFunctions > 0);
      const unit = session.listSourceUnits({ limit: 1 }).items[0]!;
      assert.match((await session.getFinalSource({ sourceUnitKey: unit.sourceUnitKey })).view.text, /function|class|return/);
    } finally { await session.close(); }
    const indexPath = join(root, "index.sqlite");
    await assert.rejects(access(indexPath), { code: "ENOENT" });
    await writeFile(indexPath, Buffer.alloc(512, 0x61));
    await assert.rejects(HeadlessProjectSession.open(root, { readOnly: true, workerPath: worker }), /database/i);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test("the final view serves a warm rename without reopening the native reader", async context => {
  try { await Promise.all([access(fixture), access(worker)]); }
  catch { context.skip("native fixture or raw worker is unavailable"); return; }
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-final-view-"));
  const root = join(temporary, "fixture.arkr");
  try {
    const project = await ProjectService.create(root);
    try {
      await new LightweightProjectPreparationService(project).prepare({ inputPath: fixture, workerPath: worker, buildIndex: false });
    } finally { await project.close(); }
    const session = await HeadlessProjectSession.open(root, { workerPath: worker });
    const unit = session.sourceUnits()[0]!;
    const fn = [...unit.functions, ...unit.internalFunctions, ...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods])]
      .find(value => value.hasBody)!;
    const request = { sourceUnitKey: unit.sourceUnitKey, nameOverlays: { [fn.entityKey]: "verifiedWarmName" } };
    let sourceId: string;
    try {
      const first = await session.getFinalSource(request);
      assert.equal(first.cacheStatus, "generated-overlay");
      sourceId = first.view.sourceId;
    } finally { await session.close(); }
    const readOnly = await HeadlessProjectSession.open(root, { readOnly: true, workerPath: join(temporary, "absent-worker") });
    try {
      const hit = await readOnly.getFinalSource(request);
      assert.equal(hit.cacheStatus, "disk-hit");
      assert.equal(hit.view.sourceId, sourceId);
    } finally { await readOnly.close(); }
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test("lightweight project preparation stops immediately with diagnostic message when ABC is encrypted", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-encrypted-abc-"));
  const projectRoot = join(temporary, "encrypted.arkr");
  const encryptedAbcPath = join(temporary, "modules.abc");

  // Build a synthetic first-page [60..4096) encrypted ABC buffer
  const abcBytes = Buffer.alloc(4200);
  abcBytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0], 0);
  abcBytes.set([13, 0, 1, 0], 12);
  abcBytes.writeUInt32LE(abcBytes.length, 16); // file_size
  abcBytes.writeUInt32LE(38, 28); // num_classes
  abcBytes.writeUInt32LE(60, 32); // class_idx_off
  abcBytes.writeUInt32LE(1, 52); // num_indexes
  abcBytes.writeUInt32LE(212, 56); // index_section_off < 4096
  // Write out-of-bounds encrypted class_idx values in [60..212)
  for (let i = 0; i < 38; i++) {
    abcBytes.writeUInt32LE(0x861d0bb8, 60 + i * 4);
  }
  await writeFile(encryptedAbcPath, abcBytes);

  const project = await ProjectService.create(projectRoot, { name: "encrypted" });
  try {
    await assert.rejects(
      new LightweightProjectPreparationService(project).prepare({
        inputPath: encryptedAbcPath,
        workerPath: "/not-launched",
      }),
      /ABC_ENCRYPTED: 检测到应用字节码已加密/,
    );
    const runs = await project.runs();
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.status, "failed");
    assert.equal(runs[0]!.failure?.code, "ABC_ENCRYPTED");
    assert.match(runs[0]!.failure?.message ?? "", /检测到应用字节码已加密（modules\.abc.*），已停止逆向分析。/);
  } finally {
    await project.close();
    await rm(temporary, { recursive: true, force: true });
  }
});
