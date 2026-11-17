import assert from "node:assert/strict";
import test from "node:test";
import { RPC_PROTOCOL_MAJOR, type RpcMessage } from "@arkreverse/plugin-sdk";
import { SecurityPluginBackend, type PluginTransport } from "../src/index.js";

class FakeTransport implements PluginTransport {
  readonly posted: RpcMessage[] = [];
  exitCode: number | undefined;
  #listeners = new Set<(message: unknown) => void>();

  post(message: RpcMessage): void {
    this.posted.push(message);
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  exit(code: number): void {
    this.exitCode = code;
  }

  emit(message: unknown): void {
    for (const listener of [...this.#listeners]) listener(message);
  }
}

const info = { id: "arkreverse.security-agent", version: "0.3.2" };

function backend(transport: FakeTransport) {
  return new SecurityPluginBackend(transport, { info });
}

test("plugin backend answers hello with ready", async () => {
  const transport = new FakeTransport();
  const plugin = backend(transport);
  plugin.start();
  transport.emit({ type: "hello", protocolMajor: RPC_PROTOCOL_MAJOR, pluginId: info.id, protocolMinor: 0 });
  assert.deepEqual(transport.posted, [
    { type: "ready", protocolMajor: RPC_PROTOCOL_MAJOR, pluginId: info.id, protocolMinor: 0 },
  ]);
});

test("plugin backend serves ping and status", async () => {
  const transport = new FakeTransport();
  const plugin = backend(transport);
  await plugin.handle({
    type: "request",
    protocolMajor: RPC_PROTOCOL_MAJOR,
    requestId: "req-1",
    pluginId: info.id,
    method: "ping",
    attachmentEpoch: "epoch-1",
    payload: {},
  });
  const response = transport.posted[0];
  assert.equal(response?.type, "response");
  if (response?.type === "response" && response.ok) {
    assert.equal((response.payload as { pong: boolean }).pong, true);
  } else {
    assert.fail("ping did not return a success response");
  }

  await plugin.handle({
    type: "request",
    protocolMajor: RPC_PROTOCOL_MAJOR,
    requestId: "req-2",
    pluginId: info.id,
    method: "status",
    attachmentEpoch: "epoch-1",
    payload: {},
  });
  const status = transport.posted[1];
  if (status?.type === "response" && status.ok) {
    const payload = status.payload as { pluginId: string; methods: string[] };
    assert.equal(payload.pluginId, info.id);
    assert.deepEqual(payload.methods, ["ping", "status"]);
  } else {
    assert.fail("status did not return a success response");
  }
});

test("plugin backend maps handler failures to error bodies", async () => {
  const transport = new FakeTransport();
  const plugin = new SecurityPluginBackend(transport, {
    info,
    methods: {
      fail: async () => {
        throw new Error("boom");
      },
    },
  });
  await plugin.handle({
    type: "request",
    protocolMajor: RPC_PROTOCOL_MAJOR,
    requestId: "req-1",
    pluginId: info.id,
    method: "missing",
    attachmentEpoch: "epoch-1",
    payload: {},
  });
  await plugin.handle({
    type: "request",
    protocolMajor: RPC_PROTOCOL_MAJOR,
    requestId: "req-2",
    pluginId: info.id,
    method: "fail",
    attachmentEpoch: "epoch-1",
    payload: {},
  });
  for (const [index, requestId] of ["req-1", "req-2"].entries()) {
    const response = transport.posted[index];
    assert.equal(response?.type, "response");
    if (response?.type === "response" && !response.ok) {
      assert.equal(response.requestId, requestId);
      assert.equal(response.error.schemaVersion, 1);
      assert.equal(response.error.message.length > 0, true);
    } else {
      assert.fail(`request ${requestId} did not return an error`);
    }
  }
});

test("plugin backend ignores wrong ids and malformed messages, and shuts down once", async () => {
  const transport = new FakeTransport();
  const plugin = backend(transport);
  plugin.start();
  transport.emit({ type: "hello", protocolMajor: RPC_PROTOCOL_MAJOR, pluginId: "other.plugin", protocolMinor: 0 });
  transport.emit({ type: "nonsense" });
  assert.equal(transport.posted.length, 0);
  transport.emit({ type: "shutdown", protocolMajor: RPC_PROTOCOL_MAJOR, pluginId: info.id });
  assert.equal(plugin.disposed, true);
  assert.equal(transport.exitCode, 0);
  await plugin.handle({
    type: "request",
    protocolMajor: RPC_PROTOCOL_MAJOR,
    requestId: "req-1",
    pluginId: info.id,
    method: "ping",
    attachmentEpoch: "epoch-1",
    payload: {},
  });
  assert.equal(transport.posted.length, 0);
});

test("plugin backend calls the host and settles responses", async () => {
  const transport = new FakeTransport();
  const plugin = backend(transport);
  plugin.start();
  const pending = plugin.requestHost("tools.invoke", { tool: "arkreverse_get_app_info" }, { attachmentEpoch: "epoch-1" });
  const request = transport.posted[0];
  assert.equal(request?.type, "request");
  const requestId = request?.type === "request" ? request.requestId : "";
  transport.emit({ type: "response", protocolMajor: RPC_PROTOCOL_MAJOR, requestId, ok: true, payload: { data: { ok: true } } });
  assert.deepEqual(await pending, { data: { ok: true } });
});

test("plugin backend maps host error bodies and times out", async () => {
  const transport = new FakeTransport();
  const plugin = backend(transport);
  plugin.start();
  const failing = plugin.requestHost("tools.invoke", {}, { attachmentEpoch: "epoch-1" });
  const request = transport.posted[0];
  const requestId = request?.type === "request" ? request.requestId : "";
  transport.emit({
    type: "response",
    protocolMajor: RPC_PROTOCOL_MAJOR,
    requestId,
    ok: false,
    error: { schemaVersion: 1, kind: "arkreverse-plugin-error", code: "CAPABILITY_DENIED", message: "no", retryable: false },
  });
  await assert.rejects(failing, (error: unknown) => error instanceof Error && "code" in error && error.code === "CAPABILITY_DENIED");

  await assert.rejects(
    plugin.requestHost("tools.invoke", {}, { attachmentEpoch: "epoch-1", timeoutMs: 5 }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "TIMEOUT",
  );
});

test("plugin backend cancels host requests on abort and dispose", async () => {
  const transport = new FakeTransport();
  const plugin = backend(transport);
  plugin.start();
  const controller = new AbortController();
  const pending = plugin.requestHost("tools.invoke", {}, { attachmentEpoch: "epoch-1", signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error: unknown) => error instanceof Error && "code" in error && error.code === "CANCELLED");

  const disposedRequest = plugin.requestHost("tools.invoke", {}, { attachmentEpoch: "epoch-1" });
  plugin.dispose();
  await assert.rejects(disposedRequest, (error: unknown) => error instanceof Error && "code" in error && error.code === "CANCELLED");
});
