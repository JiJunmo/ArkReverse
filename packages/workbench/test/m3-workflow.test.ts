import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  HeadlessProjectSession,
  LightweightProjectPreparationService,
  ProjectService,
} from "@arkreverse/application";
import { startWorkbenchServer } from "../src/server.js";

test("M3 HTTP navigation, durable rename, shared source identity, origins and explicit source-search task form one workflow", async (context) => {
  const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
  const fixture = join(
      workspace,
      "artifacts/fixtures/p1/basic-control-flow.abc",
    ),
    worker = join(workspace, "build/dev/native/arkr-raw-inspect");
  try {
    await access(fixture);
    await access(worker);
  } catch {
    context.skip("Pinned native fixture missing");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "arkreverse-m3-http-")),
    projectRoot = join(root, "test.arkr");
  const project = await ProjectService.create(projectRoot);
  const projectId = project.manifest.projectId;
  try {
    await new LightweightProjectPreparationService(project).prepare({
      inputPath: fixture,
      workerPath: worker,
    });
  } finally {
    await project.close();
  }
  let running: Awaited<ReturnType<typeof startWorkbenchServer>> | undefined;
  try {
    running = await startWorkbenchServer({
      projectRoot,
      analysesRoot: join(projectRoot, "analyses"),
      port: 0,
      host: "127.0.0.1",
    });
    const get = async (path: string) => {
      const response = await fetch(new URL(path, running!.url));
      const value = await response.json();
      assert.equal(response.status, 200, JSON.stringify(value));
      return value as any;
    };
    const capability = await get("api/capabilities");
    const post = async (path: string, body: unknown) => {
      const response = await fetch(new URL(path, running!.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-arkreverse-token": capability.mutationToken,
        },
        body: JSON.stringify(body),
      });
      const value = await response.json();
      assert.ok(response.ok, JSON.stringify(value));
      return value as any;
    };
    const tree = await get(`api/projects/${projectId}/units/on-demand/tree`),
      file = tree.files[0].id;
    const path = `api/projects/${projectId}/units/on-demand/files/${encodeURIComponent(file)}/view/`;
    const view = await get(path + "source");
    const definition = view.navigation.symbols.find(
      (symbol: any) =>
        symbol.role === "definition" && symbol.target.resolution === "exact",
    );
    assert.ok(definition);
    const entity = definition.target.entityKey;
    const resolve = (sourceId: string, offset: number) =>
      `api/navigation/resolve?${new URLSearchParams({ file, sourceId, offset: String(offset) })}`;
    assert.equal(
      (await get(resolve(view.sourceId, definition.range.start))).target
        .entityKey,
      entity,
    );
    assert.equal(
      (await get(resolve(view.sourceId, 3))).target.resolution,
      "unresolved",
    );
    const targets = await get(
      `api/navigation/locate?entity=${encodeURIComponent(entity)}`,
    );
    assert.equal(targets.targets[0].sourceId, view.sourceId);
    const runtime = await get(path + "runtime");
    const origin = runtime.navigation.origins.find(
      (origin: any) => origin.precision === "instruction",
    );
    assert.ok(origin);
    const original = await get(
      `api/projects/${projectId}/units/on-demand/files/${encodeURIComponent(file)}/origins?offset=${origin.range.start}&sourceId=${encodeURIComponent(runtime.sourceId)}`,
    );
    assert.ok(original.origins.length > 0);
    const match = await get(
      `api/navigation/locate?${new URLSearchParams({ entity: origin.locations[0].functionEntityKey, mode: "low-level-js", pc: origin.locations[0].startPc })}`,
    );
    assert.equal(match.targets[0].precision, "instruction");
    await post("api/annotations", {
      entityKey: entity,
      kind: "rename",
      value: "调查中文𐐀",
    });
    const renamed = await get(path + "source");
    assert.notEqual(renamed.sourceId, view.sourceId);
    assert.match(renamed.content, /调查中文𐐀/);
    const indexed = await get(
      `api/query/search?q=${encodeURIComponent("调查中文𐐀")}`,
    );
    assert.ok(indexed.items.some((item: any) => item.entityKey === entity));
    assert.equal(
      (
        await fetch(
          new URL(resolve(view.sourceId, definition.range.start), running.url),
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await fetch(
          new URL(
            `api/projects/${projectId}/units/on-demand/files/${encodeURIComponent(file)}/origins?offset=${origin.range.start}&sourceId=${encodeURIComponent(runtime.sourceId)}`,
            running.url,
          ),
        )
      ).status,
      409,
    );
    const direct = await HeadlessProjectSession.open(projectRoot, {
      readOnly: true,
      workerPath: worker,
    });
    try {
      assert.equal(
        (await direct.getSource({ sourceUnitKey: file })).view.sourceId,
        renamed.sourceId,
      );
      const destination = join(root, "exported");
      await direct.exportSources({ destination, concurrency: 1 });
      assert.equal(
        await readFile(
          join(
            destination,
            "sources",
            tree.files[0].path.replace(/\.(ets|ts)$/, ".js"),
          ),
          "utf8",
        ),
        renamed.content,
      );
    } finally {
      await direct.close();
    }
    const task = await post("api/source-search/start", {
      query: "调查中文𐐀",
      scope: "cached",
    });
    let finished = task;
    for (
      let i = 0;
      i < 100 && ["running", "cancelling"].includes(finished.state);
      i++
    ) {
      await new Promise((accept) => setTimeout(accept, 10));
      finished = await get(`api/source-search/${task.id}`);
    }
    assert.equal(finished.state, "completed");
    assert.ok(finished.result.totalMatches > 0);
    assert.equal(finished.result.matches[0].sourceId, renamed.sourceId);
    await post("api/annotations/undo", { entityKey: entity, kind: "rename" });
    const undone = await get(path + "source");
    assert.ok(!undone.content.includes("调查中文𐐀"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ??
      ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code);
    if (code === "EPERM" || code === "EACCES") { context.skip("当前沙箱禁止本地回环连接"); return; }
    throw error;
  } finally {
    await running?.close();
    await rm(root, { recursive: true, force: true });
  }
});
