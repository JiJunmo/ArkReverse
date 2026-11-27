import assert from "node:assert/strict";
import test from "node:test";
import { PluginError, type RpcMessage } from "@arkreverse/plugin-sdk";
import { PluginRpcPeer } from "../src/index.js";

function createPeer(options: { maxInflight?: number } = {}): { peer: PluginRpcPeer; sent: RpcMessage[] } {
  const sent: RpcMessage[] = [];
  const peer = new PluginRpcPeer({
    pluginId: "demo.plugin",
    send: message => sent.push(message),
    ...(options.maxInflight === undefined ? {} : { maxInflight: options.maxInflight }),
    defaultTimeoutMs: 1_000,
  });
  return { peer, sent };
}

test("RPC peer correlates responses and resolves payloads", async () => {
  const { peer, sent } = createPeer();
  const pending = peer.request("runs.create", { input: "demo" }, { attachmentEpoch: "epoch" });
  const request = sent[0];
  assert.equal(request?.type, "request");
  const requestId = request?.type === "request" ? request.requestId : "";
  peer.handleMessage({ type: "response", protocolMajor: 1, requestId, ok: true, payload: { runId: "r-1" } });
  assert.deepEqual(await pending, { runId: "r-1" });
  assert.equal(peer.inflight, 0);
  peer.dispose();
});

test("RPC peer maps plugin error bodies to PluginError", async () => {
  const { peer, sent } = createPeer();
  const pending = peer.request("runs.get", {}, { attachmentEpoch: "epoch" });
  const request = sent[0];
  const requestId = request?.type === "request" ? request.requestId : "";
  peer.handleMessage({
    type: "response",
    protocolMajor: 1,
    requestId,
    ok: false,
    error: {
      schemaVersion: 1,
      kind: "arkreverse-plugin-error",
      code: "SNAPSHOT_CHANGED",
      message: "snapshot changed",
      retryable: false,
    },
  });
  await assert.rejects(pending, (error: unknown) => error instanceof PluginError && error.code === "SNAPSHOT_CHANGED");
  peer.dispose();
});

test("RPC peer times out and sends a cancel frame", async () => {
  const { peer, sent } = createPeer();
  const pending = peer.request("runs.get", { mode: "hang" }, { attachmentEpoch: "epoch", timeoutMs: 10 });
  await assert.rejects(pending, (error: unknown) => error instanceof PluginError && error.code === "TIMEOUT");
  assert.equal(sent.some(message => message.type === "cancel"), true);
  assert.equal(peer.inflight, 0);
  peer.dispose();
});

test("RPC peer honours AbortSignal and backpressure", async () => {
  const { peer, sent } = createPeer({ maxInflight: 1 });
  const controller = new AbortController();
  const pending = peer.request("runs.get", { mode: "hang" }, { attachmentEpoch: "epoch", signal: controller.signal });
  await assert.rejects(
    peer.request("runs.get", {}, { attachmentEpoch: "epoch" }),
    (error: unknown) => error instanceof PluginError && error.code === "RPC_BACKPRESSURE",
  );
  controller.abort();
  await assert.rejects(pending, (error: unknown) => error instanceof PluginError && error.code === "CANCELLED");
  assert.equal(sent.filter(message => message.type === "cancel").length, 1);
  peer.dispose();
});

test("RPC peer rejects all pending requests on dispose", async () => {
  const { peer } = createPeer();
  const pending = peer.request("runs.get", { mode: "hang" }, { attachmentEpoch: "epoch" });
  peer.dispose("plugin exited");
  await assert.rejects(pending, (error: unknown) => error instanceof PluginError && error.code === "CANCELLED");
  assert.equal(peer.disposed, true);
});
