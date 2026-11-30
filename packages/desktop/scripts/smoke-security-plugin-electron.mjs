import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { app } from "electron";
import { BuiltInSecurityPlugin } from "../dist/src/main/plugin-runtime.js";

const pluginRoot = process.env.ARKREVERSE_SECURITY_PLUGIN_ROOT;
if (!pluginRoot) {
  console.error("ARKREVERSE_SECURITY_PLUGIN_ROOT is required");
  process.exit(1);
}

void app.whenReady().then(async () => {
const storageRoot = await mkdtemp(join(tmpdir(), "arkreverse-plugin-smoke-"));
const plugin = new BuiltInSecurityPlugin({
  storageRoot,
  onPluginRequest: async (_pluginId, request) => {
    if (request.method === "tools.invoke") {
      const payload = request.payload ?? {};
      if (payload.tool === "arkreverse_get_app_info") {
        return {
          schemaVersion: 1,
          snapshotId: payload.identity?.snapshotId ?? "smoke-snap",
          queryKey: "arkreverse_get_app_info",
          evidence: [],
          coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
          data: {
            scopeComplete: true,
            modules: [{
              name: "entry",
              components: [{
                name: "EntryAbility",
                evidence: {
                  fileId: "file:module.json",
                  jsonPointer: "/module/abilities/0",
                  value: { name: "EntryAbility", exported: true, permissions: [], srcEntry: "./ets/EntryAbility.ets" },
                },
                source: null,
              }],
            }],
          },
        };
      }
    }
    throw new Error(`Unexpected host method: ${request.method}`);
  },
});

let exitCode = 0;
try {
  const started = await plugin.start(resolve(pluginRoot));
  const status = plugin.status();
  assert.equal(started, true, `Security plugin failed to start: ${JSON.stringify(status)}`);
  assert.equal(status.state, "ready", `Unexpected plugin status: ${JSON.stringify(status)}`);
  const peer = plugin.peer();
  assert.ok(peer, "Security plugin peer is missing");

  const pong = await peer.request("ping", {}, { attachmentEpoch: "smoke-epoch", timeoutMs: 10_000 });
  assert.equal(pong?.pong, true, `Unexpected ping reply: ${JSON.stringify(pong)}`);

  const context = {
    projectHandle: "smoke-project",
    attachmentEpoch: "smoke-epoch",
    snapshotId: "smoke-snap",
    storageRoot,
  };
  const entries = await peer.request("entries.list", { input: {}, context }, {
    attachmentEpoch: "smoke-epoch",
    timeoutMs: 30_000,
  });
  assert.equal(entries?.components?.length, 1, `Unexpected entries.list result: ${JSON.stringify(entries)}`);
  assert.equal(entries.components[0]?.name, "EntryAbility");

  console.log(JSON.stringify({ ok: true, pluginRoot: resolve(pluginRoot), components: entries.components.length }));
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await plugin.stop().catch(() => {});
  await rm(storageRoot, { recursive: true, force: true }).catch(() => {});
  app.exit(exitCode);
}
});
