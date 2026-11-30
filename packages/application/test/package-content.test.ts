import assert from "node:assert/strict";
import { mkdtemp, writeFile, unlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SourceUnit } from "@arkreverse/source";
import type { SourceResultV1 } from "@arkreverse/protocol";
import { AppInfoService, PackageFileService, PackageResourceService, ProjectService } from "../src/index.js";
import { resourceFixture, zipFixture } from "./package-fixture.js";

test("project package survives input removal/reopen; directories, nesting, paging, limits and binary/text evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-package-")), path = join(root, "source.hap"), projectPath = join(root, "test.arkr");
  let project = await ProjectService.create(projectPath);
  try {
    await writeFile(path, await resourceFixture()); await project.importFile(path, { mediaKind: "application/vnd.harmony.hap" });
    await unlink(path); await project.close(); project = await ProjectService.open(projectPath);
    const files = new PackageFileService(project), input = (await files.roots())[0]!;
    const containerId = files.rootContainerId(input.rootId), first = await files.list({ containerId });
    assert.ok(first.items.some(file => file.directory && file.path === "files/"));
    let cursor: string | undefined; const seen: string[] = [];
    do { const page = await files.list({ containerId, prefix: "files", limit: 17, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map(item => item.fileId)); cursor = page.nextCursor ?? undefined; assert.equal(page.scopeComplete, true);
    } while (cursor);
    assert.equal(seen.length, 121); assert.equal(new Set(seen).size, 121);
    const filtered = await files.list({ containerId, query: ".txt", limit: 1 }); assert.ok(filtered.nextCursor);
    await assert.rejects(files.list({ containerId, query: "module", cursor: filtered.nextCursor! }), /Cursor query/);
    await assert.rejects(files.list({ containerId, prefix: "../" }), /路径无效/);
    const config = first.items.find(file => file.name === "module.json")!;
    assert.match((await files.preview(config.fileId)).text!, /org.arkreverse.resources/);
    await assert.rejects(files.read(config.fileId, 5), /读取上限/);
    const native = (await files.list({ containerId, kind: "native-library" })).items[0]!;
    assert.equal(native.architecture, "arm64-v8a"); assert.equal((await files.preview(native.fileId)).status, "binary");
    const svg = (await files.list({ containerId, query: "base/media/mark.svg" })).items[0]!;
    const preview = await files.preview(svg.fileId); assert.equal(preview.status, "text"); assert.equal(preview.image, false); assert.match(preview.text!, /<script>/);
    await assert.rejects(files.preview("../../etc/passwd"), /身份无效/);
    const unrelated = await ProjectService.create(join(root, "unrelated.arkr"));
    try { await assert.rejects(new PackageFileService(unrelated).read(config.fileId), /没有该原包/); }
    finally { await unrelated.close(); }
    const outer = await project.importBytes(zipFixture([{ name: "one.hap", content: await resourceFixture() },
      { name: "two.hap", content: await resourceFixture() }]), "outer.app", { mediaKind: "application/vnd.harmony.app" });
    const children = await files.list({ containerId: files.rootContainerId(outer.artifact.artifactId) });
    const a = await files.list({ containerId: children.items[0]!.childContainerId! }), b = await files.list({ containerId: children.items[1]!.childContainerId! });
    assert.notEqual(a.items.find(item => item.name === "module.json")!.fileId, b.items.find(item => item.name === "module.json")!.fileId);
    assert.equal((await files.read(a.items.find(item => item.name === "module.json")!.fileId)).contentHash,
      (await files.read(b.items.find(item => item.name === "module.json")!.fileId)).contentHash);
  } finally { await project.close(); await rm(root, { recursive: true, force: true }); }
});

test("app evidence and resource variants resolve within their container; ordinary integers never become references", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-resource-service-"));
  const project = await ProjectService.create(join(temporary, "test.arkr"));
  try {
    const imported = await project.importBytes(await resourceFixture(), "fixture.hap", { mediaKind: "application/vnd.harmony.hap" });
    const abc = await project.importBytes(Buffer.from("dummy ABC for ownership test"), "ets/modules.abc", {
      mediaKind: "application/vnd.ark.abc", parentOccurrenceId: imported.occurrence.occurrenceId });
    const files = new PackageFileService(project);
    const unit = { sourceUnitKey: "controlled-unit", logicalPath: "entry/src/main/ets/entryability/EntryAbility.ts" } as unknown as SourceUnit;
    const stage = { sourceUnitKey: "stage-unit", logicalPath: "entry/src/main/ets/EntryStage.ts" } as unknown as SourceUnit;
    const info = new AppInfoService(files, () => [{ artifactId: abc.artifact.artifactId, unit }, { artifactId: abc.artifact.artifactId, unit: stage }]);
    const summary = await info.get(); assert.equal(summary.modules[0]!.components[0]!.source.status, "exact");
    assert.equal(summary.modules[0]!.source.candidates[0]!.sourceUnitKey, stage.sourceUnitKey);
    assert.equal(summary.modules[0]!.components[0]!.source.candidates[0]!.sourceUnitKey, unit.sourceUnitKey);
    assert.equal((await info.modulePreview((await files.entry(summary.modules[0]!.fileId)).file, "{")).module, null);
    assert.equal(summary.modules[0]!.components[0]!.evidence.jsonPointer, "/module/abilities/0");
    assert.equal(summary.modules[0]!.components[1]!.source.status, "unresolved"); assert.equal(summary.modules[0]!.components[2]!.source.status, "unresolved");
    assert.equal(summary.routes[0]!.path, "pages/Index"); assert.equal(summary.routes[0]!.evidence.jsonPointer, "/src/0");
    const ambiguous = new AppInfoService(files, () => [{ artifactId: abc.artifact.artifactId, unit },
      { artifactId: abc.artifact.artifactId, unit: { ...unit, sourceUnitKey: "other-unit" as SourceUnit["sourceUnitKey"] } }]);
    assert.equal((await ambiguous.get()).modules[0]!.components[0]!.source.status, "candidate");
    assert.equal(summary.abcProfiles[0]!.version, null);
    const resources = new PackageResourceService(files, info); const dark = await resources.list({ qualifier: "dark", type: "media" });
    assert.equal(dark.total, 1); assert.equal(dark.items[0]!.mediaFiles[0]!.path, "resources/dark/media/mark.svg");
    const detail = await resources.get(dark.items[0]!.resourceKey); assert.equal(detail.values.length, 3);
    assert.equal((await resources.list({ query: "greeting" })).total, 3);
    const page = await resources.list({ limit: 2 }); assert.ok(page.hasMore); assert.equal(page.scopeComplete, true);
    await assert.rejects(resources.list({ cursor: page.nextCursor!, type: "string" }), /Cursor query/);
    const configRefs = await resources.configurationReferences();
    assert.ok(configRefs.items.some(ref => ref.jsonPointer === "/app/label" && ref.resolution.status === "exact"));
    assert.ok(configRefs.items.some(ref => ref.declaration === "$string:16777216" && ref.resolution.status === "exact"));
    const text = 'const n=16777216; const s="app.string.app_name"; $r("app.string.app_name"); $r("sys.string.app_name"); $rawfile("help.txt");';
    const view = { sourceId: "sha256:test", identity: { artifactId: abc.artifact.artifactId }, text, functions: [] } as unknown as SourceResultV1;
    const refs = await resources.sourceReferences(view); assert.equal(refs.returned, 3); assert.equal(refs.bytecodeReferencesComplete, false);
    assert.equal(refs.items[0]!.resolution.status, "exact"); assert.equal(refs.items[1]!.resolution.status, "external");
    assert.equal(refs.items[2]!.resolution.status, "exact");
    assert.equal(text.slice(refs.items[0]!.start, refs.items[0]!.end), '$r("app.string.app_name")');
    const rawOnly = await project.importBytes(zipFixture([{ name: "resources/rawfile/help.txt", content: "no index" }]), "raw-only.hap", { mediaKind: "application/vnd.harmony.hap" });
    const rawAbc = await project.importBytes(Buffer.from("other ABC"), "ets/modules.abc", {
      mediaKind: "application/vnd.ark.abc", parentOccurrenceId: rawOnly.occurrence.occurrenceId });
    const rawView = { ...view, identity: { ...view.identity, artifactId: rawAbc.artifact.artifactId }, text: '$rawfile("help.txt")' };
    assert.equal((await resources.sourceReferences(rawView)).items[0]!.resolution.status, "exact");
    await assert.rejects(resources.list({ rootId: "sha256:missing" }), /没有该原包/);
  } finally { await project.close(); await rm(temporary, { recursive: true, force: true }); }
});
