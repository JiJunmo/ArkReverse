import assert from "node:assert/strict";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProjectService } from "@arkreverse/application";
import { startWorkbenchServer } from "../src/server.js";

test("package HTTP browsing works before source generation and after removing the original HAP", async (context) => {
  // Application builds before workbench; reuse its test-only archive fixture without a production export.
  const { resourceFixture } = await import(new URL("../../../../packages/application/dist/test/package-fixture.js", import.meta.url).href);
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-package-http-")), projectRoot = join(temporary, "test.arkr");
  const source = join(temporary, "source.hap"); const project = await ProjectService.create(projectRoot);
  await writeFile(source, await resourceFixture()); await project.importFile(source, { mediaKind: "application/vnd.harmony.hap" });
  await project.close(); await unlink(source);
  let server: Awaited<ReturnType<typeof startWorkbenchServer>> | undefined;
  try {
    server = await startWorkbenchServer({ projectRoot, analysesRoot: join(projectRoot, "analyses"), host: "127.0.0.1", port: 0 });
    async function get(path: string) { const response = await fetch(new URL(path, server!.url)); const text = await response.text();
      assert.equal(response.status, 200, text); return JSON.parse(text); }
    assert.equal((await get("api/capabilities")).packageContent, true);
    const roots = (await get("api/package/roots")).roots; assert.equal(roots.length, 1);
    const page = await get(`api/package/files?root=${encodeURIComponent(roots[0].rootId)}`);
    const config = page.items.find((file: { name: string }) => file.name === "module.json");
    const preview = await get(`api/package/files/${config.fileId}/preview`); assert.equal(preview.status, "text");
    const manifest = preview.manifest.module;
    assert.equal(manifest.mainElement, "EntryAbility");
    assert.equal(manifest.srcEntry, "./ets/EntryStage.ets");
    assert.deepEqual(manifest.components.map((item: { exported: unknown }) => item.exported), [true, null, false]);
    const location = await get(`api/package/files/${config.fileId}/json-location?pointer=/module/abilities/2/exported`);
    assert.equal(preview.text.slice(location.range.start, location.range.end), '"exported": false');
    assert.equal(location.range.line, preview.text.slice(0, location.range.start).split("\n").length);
    assert.equal((await get(`api/package/files/${config.fileId}/json-location?pointer=/module/abilities/1/exported`)).range, null);
    const reference = await get(`api/package/files/${config.fileId}/resource-reference?pointer=/module/pages`);
    assert.equal(reference.status, "exact");
    const profile = await get(`api/resources/${reference.targets[0].resourceKey}`);
    assert.equal(profile.values[0].mediaFiles[0].path, "resources/base/profile/main_pages.json");
    const content = await fetch(new URL(`api/package/files/${config.fileId}/content`, server!.url));
    assert.match(content.headers.get("content-disposition")!, /attachment/); assert.equal(await content.text(), preview.text);
    const app = await get("api/app-info"); assert.equal(app.modules[0].app.bundleName, "org.arkreverse.resources");
    assert.equal(app.modules[0].components[0].source.status, "unresolved"); assert.equal(app.routes[0].path, "pages/Index");
    const resources = await get("api/resources?type=media&qualifier=dark"); assert.equal(resources.total, 1);
    const detail = await get(`api/resources/${resources.items[0].resourceKey}`); assert.equal(detail.values.length, 3);
    const image = await fetch(new URL(`api/package/files/${resources.items[0].mediaFiles[0].fileId}/image`, server!.url));
    assert.equal(image.status, 415); // SVG stays text and cannot execute as an inline image/document.
    const references = await get("api/resources/references"); assert.ok(references.items.some((ref: { resolution: { status: string } }) => ref.resolution.status === "exact"));
    assert.equal((await fetch(new URL("api/package/files/host-path/preview", server!.url))).status, 400);
    assert.equal((await fetch(new URL("api/package/files?container=forged", server!.url))).status, 400);
    for (const file of ["package-browser.js", "module-manifest.js", "package-elements.js"]) {
      const staticFile: Response = await fetch(new URL(file, server!.url)); assert.equal(staticFile.status, 200);
    }
    const pluginModule = await fetch(new URL("plugins/security-agent/entry.js", server!.url));
    assert.equal(pluginModule.status, 200); assert.match(await pluginModule.text(), /export function mount/);
    const pluginStyle = await fetch(new URL("plugins/security-agent/styles.css", server!.url));
    assert.equal(pluginStyle.status, 200); assert.match(pluginStyle.headers.get("content-type")!, /text\/css/);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ??
      ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code);
    if (code === "EPERM" || code === "EACCES") { context.skip("当前沙箱禁止本地回环连接"); return; }
    throw error;
  } finally { await server?.close(); await rm(temporary, { recursive: true, force: true }); }
});
