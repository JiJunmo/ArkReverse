import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import type { AnalysisToolScope } from "@arkreverse/plugin-sdk/node";
import { HostGatewayPort, validateEnvelope, type HostToolCaller } from "../src/index.js";

const scope: AnalysisToolScope = {
  projectHandle: "project-1",
  attachmentEpoch: "epoch-1",
  snapshotId: "snap-1",
  requestId: "req-1",
  signal: new AbortController().signal,
};

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    snapshotId: "snap-1",
    queryKey: "arkreverse_get_app_info:abc",
    data: { modules: [] },
    evidence: [],
    coverage: { complete: true, nextCursor: null, truncated: false, gaps: [] },
    ...overrides,
  };
}

class FakeCaller implements HostToolCaller {
  readonly calls: Array<{ method: string; payload: unknown; options: unknown }> = [];
  response: unknown = envelope();

  async requestHost(method: string, payload: unknown, options: unknown): Promise<unknown> {
    this.calls.push({ method, payload, options });
    return this.response;
  }
}

test("host gateway forwards tool identity and validates the envelope", async () => {
  const caller = new FakeCaller();
  const port = new HostGatewayPort(caller, { capabilities: ["project.read"] });
  const result = await port.invoke("arkreverse_get_app_info", { rootId: "root-1" }, scope);
  assert.equal(result.snapshotId, "snap-1");
  assert.deepEqual(caller.calls[0]?.payload, {
    tool: "arkreverse_get_app_info",
    args: { rootId: "root-1" },
    identity: { attachmentEpoch: "epoch-1", snapshotId: "snap-1" },
    capabilities: ["project.read"],
  });
});

test("host gateway rejects snapshot drift and malformed envelopes", async () => {
  const caller = new FakeCaller();
  const port = new HostGatewayPort(caller, { capabilities: ["project.read"] });
  caller.response = envelope({ snapshotId: "snap-2" });
  await assert.rejects(
    port.invoke("arkreverse_get_app_info", {}, scope),
    (error: unknown) => error instanceof PluginError && error.code === "SNAPSHOT_CHANGED",
  );
  caller.response = envelope({ schemaVersion: 2 });
  await assert.rejects(
    port.invoke("arkreverse_get_app_info", {}, scope),
    (error: unknown) => error instanceof PluginError && error.code === "PROTOCOL_ERROR",
  );
  caller.response = envelope({ evidence: [{ evidenceId: "e", hash: "bad" }] });
  await assert.rejects(
    port.invoke("arkreverse_get_app_info", {}, scope),
    (error: unknown) => error instanceof PluginError && error.code === "PROTOCOL_ERROR",
  );
  caller.response = envelope({ coverage: { complete: true } });
  await assert.rejects(
    port.invoke("arkreverse_get_app_info", {}, scope),
    (error: unknown) => error instanceof PluginError && error.code === "PROTOCOL_ERROR",
  );
});

test("envelope validator keeps partial coverage and gaps", () => {
  const parsed = validateEnvelope(
    envelope({ coverage: { complete: false, nextCursor: "c-2", truncated: true, gaps: ["index-gap", 1] } }),
    "snap-1",
    "arkreverse_search",
  );
  assert.deepEqual(parsed.coverage, { complete: false, nextCursor: "c-2", truncated: true, gaps: ["index-gap"] });
});
