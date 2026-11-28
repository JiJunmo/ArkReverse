import assert from "node:assert/strict";
import test from "node:test";
import { PluginError, parsePluginManifest, type PluginManifest } from "@arkreverse/plugin-sdk";
import { PluginSupervisor, type PluginRegistration, type PluginRuntimeStatus } from "../src/index.js";
import { FakeProcessFactory } from "./fake-process.js";

const manifest: PluginManifest = parsePluginManifest({
  id: "demo.plugin",
  version: "0.1.0",
  hostApi: { major: 1, minMinor: 0 },
  backend: "dist/main.js",
  capabilities: ["project.read"],
});

function registration(enabled = true): PluginRegistration {
  return {
    manifest,
    rootDir: "/plugins/demo",
    backendPath: "/plugins/demo/dist/main.js",
    frontendPath: undefined,
    enabled,
  };
}

test("supervisor starts, handshakes and stops a plugin", async () => {
  const factory = new FakeProcessFactory();
  const states: PluginRuntimeStatus["state"][] = [];
  const supervisor = new PluginSupervisor({
    processFactory: factory,
    handshakeTimeoutMs: 100,
    shutdownGraceMs: 100,
    onStatusChange: status => states.push(status.state),
  });
  const peer = await supervisor.start(registration());
  assert.equal(supervisor.status(manifest.id).state, "ready");
  assert.deepEqual(states, ["starting", "ready"]);
  assert.deepEqual(await peer.request("runs.get", { mode: "echo" }, { attachmentEpoch: "epoch" }), {
    echo: { mode: "echo" },
  });

  await supervisor.stop(manifest.id);
  assert.equal(supervisor.status(manifest.id).state, "stopped");
  assert.equal(factory.handles[0]?.sent.some(message => (message as { type?: string }).type === "shutdown"), true);
});

test("supervisor rejects disabled plugins and handshake timeouts", async () => {
  const supervisor = new PluginSupervisor({
    processFactory: new FakeProcessFactory(),
    handshakeTimeoutMs: 20,
  });
  await assert.rejects(
    supervisor.start(registration(false)),
    (error: unknown) => error instanceof PluginError && error.code === "NOT_READY",
  );

  const silent = new PluginSupervisor({
    processFactory: new FakeProcessFactory({ behavior: "silent" }),
    handshakeTimeoutMs: 20,
  });
  await assert.rejects(
    silent.start(registration()),
    (error: unknown) => error instanceof PluginError && error.code === "TIMEOUT",
  );
  assert.equal(silent.status(manifest.id).state, "failed");
});

test("supervisor reports crashes and rejects in-flight requests", async () => {
  const factory = new FakeProcessFactory();
  const supervisor = new PluginSupervisor({ processFactory: factory, handshakeTimeoutMs: 100 });
  const peer = await supervisor.start(registration());
  const pending = peer.request("runs.get", { mode: "hang" }, { attachmentEpoch: "epoch" });
  factory.handles[0]?.exit(1);
  await assert.rejects(pending, (error: unknown) => error instanceof PluginError && error.code === "PLUGIN_CRASHED");
  assert.equal(supervisor.status(manifest.id).state, "failed");
});

test("supervisor fails on protocol major mismatch", async () => {
  const factory = new FakeProcessFactory({ behavior: "silent" });
  const supervisor = new PluginSupervisor({ processFactory: factory, handshakeTimeoutMs: 100 });
  const starting = supervisor.start(registration());
  await new Promise(resolve => setImmediate(resolve));
  const handle = factory.handles[0];
  assert.ok(handle !== undefined);
  handle.emit({ type: "ready", protocolMajor: 2, pluginId: manifest.id, protocolMinor: 0 });
  await assert.rejects(
    starting,
    (error: unknown) => error instanceof PluginError && error.code === "PROTOCOL_ERROR",
  );
});

test("supervisor restart counts restarts and returns a fresh peer", async () => {
  const factory = new FakeProcessFactory();
  const supervisor = new PluginSupervisor({ processFactory: factory, handshakeTimeoutMs: 100 });
  const first = await supervisor.start(registration());
  const second = await supervisor.restart(registration());
  assert.notEqual(first, second);
  assert.equal(supervisor.status(manifest.id).state, "ready");
  assert.equal(supervisor.status(manifest.id).restarts, 1);
  assert.equal(factory.handles.length, 2);
  await supervisor.stopAll();
});

test("supervisor routes plugin-initiated requests to the host handler", async () => {
  const factory = new FakeProcessFactory();
  const supervisor = new PluginSupervisor({
    processFactory: factory,
    handshakeTimeoutMs: 100,
    onPluginRequest: async (_pluginId, request) => ({ echoed: request.method, payload: request.payload }),
  });
  await supervisor.start(registration());
  const handle = factory.handles[0];
  assert.ok(handle !== undefined);
  handle.emit({
    type: "request",
    protocolMajor: 1,
    requestId: "plugin-req-1",
    pluginId: manifest.id,
    method: "tools.invoke",
    attachmentEpoch: "epoch-1",
    payload: { tool: "arkreverse_get_app_info" },
  });
  await new Promise(resolve => setImmediate(resolve));
  const response = handle.sent.at(-1) as { type?: string; ok?: boolean; requestId?: string; payload?: unknown };
  assert.equal(response.type, "response");
  assert.equal(response.ok, true);
  assert.equal(response.requestId, "plugin-req-1");
  assert.deepEqual(response.payload, { echoed: "tools.invoke", payload: { tool: "arkreverse_get_app_info" } });
  await supervisor.stop(manifest.id);
});

test("supervisor denies plugin requests when no handler is configured", async () => {
  const factory = new FakeProcessFactory();
  const supervisor = new PluginSupervisor({ processFactory: factory, handshakeTimeoutMs: 100 });
  await supervisor.start(registration());
  const handle = factory.handles[0];
  assert.ok(handle !== undefined);
  handle.emit({
    type: "request",
    protocolMajor: 1,
    requestId: "plugin-req-2",
    pluginId: manifest.id,
    method: "tools.invoke",
    attachmentEpoch: "epoch-1",
    payload: {},
  });
  await new Promise(resolve => setImmediate(resolve));
  const response = handle.sent.at(-1) as { type?: string; ok?: boolean; error?: { code?: string } };
  assert.equal(response.type, "response");
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, "CAPABILITY_DENIED");
  await supervisor.stop(manifest.id);
});

test("supervisor surfaces stderr on early exit and recovers on subsequent start retry", async () => {
  let attempt = 0;
  const fallback = new FakeProcessFactory();
  const supervisor = new PluginSupervisor({
    handshakeTimeoutMs: 100,
    processFactory: {
      async spawn(context) {
        attempt += 1;
        if (attempt === 1) {
          let exitListener: ((info: { code: number | null; signal: NodeJS.Signals | null; stderr?: string }) => void) | undefined;
          return {
            postMessage() {
              setImmediate(() => exitListener?.({ code: 1, signal: null, stderr: "ERR_MODULE_NOT_FOUND: demo" }));
            },
            onMessage() { return () => {}; },
            onExit(listener) { exitListener = listener; return () => { exitListener = undefined; }; },
            getRecentStderr: () => "ERR_MODULE_NOT_FOUND: demo",
            kill() {},
          };
        }
        return fallback.spawn(context);
      },
    },
  });
  await assert.rejects(
    supervisor.start(registration()),
    (error: unknown) => error instanceof PluginError && error.code === "PLUGIN_CRASHED" && error.message.includes("ERR_MODULE_NOT_FOUND: demo"),
  );
  assert.equal(supervisor.status(manifest.id).state, "failed");
  const peer = await supervisor.start(registration());
  assert.equal(supervisor.status(manifest.id).state, "ready");
  assert.deepEqual(await peer.request("runs.get", { ok: true }, { attachmentEpoch: "epoch" }), { echo: { ok: true } });
  await supervisor.stop(manifest.id);
});
