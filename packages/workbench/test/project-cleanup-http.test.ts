import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProjectService } from "@arkreverse/application";
import { startWorkbenchServer } from "../src/server.js";

test("workbench cleanup requires its mutation token and a fresh preview, then releases the project lock", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-cleanup-http-")), path = join(root, "app.arkr");
  const project = await ProjectService.create(path);
  const input = await project.importBytes(Buffer.from("preserve input"), "input.abc", { mediaKind: "application/vnd.ark.abc" });
  const orphan = await project.artifacts.putBytes(Buffer.from("unreferenced temporary object"));
  const orphanPath = project.artifacts.objectPath(orphan.artifactId); await project.close();
  const workbench = await startWorkbenchServer({ projectRoot: path, analysesRoot: join(root, "analyses"), port: 0 });
  let skipped = false;
  try {
    const capabilities = await (await fetch(new URL("/api/capabilities", workbench.url))).json() as { mutationToken: string };
    const request = (action: string, body: unknown, token = capabilities.mutationToken) => fetch(new URL(`/api/cleanup/${action}`, workbench.url), {
      method: "POST", headers: { "Content-Type": "application/json", "x-arkreverse-token": token }, body: JSON.stringify(body) });
    assert.equal((await request("preview", {}, "wrong")).status, 403);
    const preview = await request("preview", {}); assert.equal(preview.status, 200);
    const plan = await preview.json() as { planId: string; digest: string; files: { artifactId: string }[] };
    assert.ok(plan.files.some(file => file.artifactId === orphan.artifactId));
    assert.equal((await request("execute", { planId: plan.planId, digest: "0".repeat(64) })).status, 409);
    await access(orphanPath);
    assert.equal((await request("execute", { planId: plan.planId, digest: plan.digest })).status, 200);
    await assert.rejects(access(orphanPath));
    const reader = await ProjectService.open(path, { readOnly: true });
    try { await reader.artifacts.verify(input.artifact); } finally { await reader.close(); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ??
      ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code);
    if (code === "EPERM" || code === "EACCES") { context.skip("当前沙箱禁止本地回环连接"); skipped = true; }
    else throw error;
  } finally { await workbench.close(); }
  if (!skipped) await assert.rejects(access(join(path, "project.lock")));
  await rm(root, { recursive: true, force: true });
});
