import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { LightweightProjectPreparationService, ProjectService } from "@arkreverse/application";
import { startWorkbenchServer } from "../src/server.js";

test("API Assets scans a HAP in the background and preserves separate request sites and configuration evidence", async () => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-api-assets-test-"));
  const projectRoot = join(temporary, "test.arkr");
  const hap = join(temporary, "http.hap");
  const { zipFixture } = await import(new URL("../../../../packages/application/dist/test/package-fixture.js", import.meta.url).href);
  const fixture = JSON.parse(await readFile(join(root, "fixtures/api-assets/compiled.json"), "utf8"));
  const abc = Buffer.from(fixture.base64, "base64");
  assert.equal(createHash("sha256").update(abc).digest("hex"), fixture.sha256);
  assert.equal(createHash("sha256").update(await readFile(join(root, "fixtures/api-assets/network.js"))).digest("hex"), fixture.sourceSha256);
  let server: Awaited<ReturnType<typeof startWorkbenchServer>> | undefined;
  try {
    await writeFile(hap, zipFixture([
      { name: "ets/modules.abc", content: abc },
      { name: "resources/rawfile/network.json", content: JSON.stringify({ host: "https://configured.example.test" }) },
    ]));
    const project = await ProjectService.create(projectRoot);
    const projectId = project.manifest.projectId;
    try {
      await new LightweightProjectPreparationService(project).prepare({ inputPath: hap, workerPath: join(root, "build/dev/native/arkr-raw-inspect") });
    } finally { await project.close(); }
    const openServer = () => startWorkbenchServer({ analysesRoot: join(projectRoot, "analyses"), projectRoot });
    server = await openServer();
    const get = async (path: string) => {
      const response = await fetch(new URL(path, server!.url));
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text);
    };
    const control = async (method: string) => {
      const token = (await get("api/capabilities")).mutationToken;
      const response = await fetch(new URL(`api/api-assets/${method}`, server!.url), {
        method: "POST", headers: { "content-type": "application/json", "x-arkreverse-token": token }, body: "{}",
      });
      assert.equal(response.status, 200, await response.text());
    };
    assert.equal((await get("api/api-assets/status")).ready, true);
    await control("start");
    await control("pause");
    const settled = async () => {
      for (let attempt = 0; attempt < 150; attempt++) {
        const value = await get("api/api-assets/status");
        if (!value.busy) return value;
        await setTimeout(30);
      }
      assert.fail("scan did not settle");
    };
    if ((await settled()).run.state === "paused") await control("resume");
    const { run } = await settled();
    assert.equal(run.state, "complete", run.error);
    assert.equal(run.checked, run.total);
    await server.close();
    server = await openServer();
    const { items } = await get("api/api-assets/list");
    assert.equal(items.length, 3);
    const same = items.filter((item: { address: { value: string } }) => item.address.value === "https://api.example.test/items");
    assert.deepEqual(same.map((item: { method: { value: string } }) => item.method.value).sort(), ["GET", "POST"]);
    assert.notEqual(same[0].pc, same[1].pc);
    assert.ok(items.some((item: { address: { state: string; value: string } }) =>
      item.address.state === "partial" && item.address.value === "…/dynamic"));
    assert.equal((await get("api/api-assets/list?q=noise")).items.length, 0);
    const { items: config } = await get("api/api-assets/list?kind=configuration");
    assert.equal(config[0].pointer, "/host");
    assert.equal(config[0].address, "https://configured.example.test");
    const report = await get("api/api-assets/report");
    assert.equal(report.assets.length, 4);
    const site = same[0];
    const location = await get(`api/navigation/functions/${site.entityKey}?project=${projectId}`);
    const bytecode = await get(`api/projects/${projectId}/units/${location.unitId}/functions/${site.entityKey}/view/bytecode?pc=${site.pc}`);
    assert.ok(bytecode.mapping.instructions.some((instruction: { pc: string }) => Number(instruction.pc) === site.pc));
  } finally { await server?.close(); await rm(temporary, { recursive: true, force: true }); }
});
