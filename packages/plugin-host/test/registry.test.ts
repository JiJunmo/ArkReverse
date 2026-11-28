import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { PluginRegistry } from "../src/index.js";

const manifest = {
  id: "arkreverse.security-agent",
  version: "0.1.0",
  hostApi: { major: 1, minMinor: 0 },
  backend: "dist/src/entry/plugin-main.js",
  frontend: "web/entry.js",
  capabilities: ["project.read"],
};

test("registry resolves backend and frontend inside the plugin root", () => {
  const registry = new PluginRegistry();
  const rootDir = resolve("opt", "arkreverse", "plugins", "security");
  const registration = registry.register(manifest, { rootDir });
  assert.equal(registration.backendPath, resolve(rootDir, "dist", "src", "entry", "plugin-main.js"));
  assert.equal(registration.frontendPath, resolve(rootDir, "web", "entry.js"));
  assert.equal(registration.enabled, true);
  assert.equal(registry.get("arkreverse.security-agent")?.manifest.version, "0.1.0");
  assert.equal(registry.list().length, 1);
});

test("registry rejects duplicate ids and host API mismatches", () => {
  const registry = new PluginRegistry();
  registry.register(manifest, { rootDir: "/plugins/security" });
  assert.throws(
    () => registry.register(manifest, { rootDir: "/plugins/security" }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );

  const other = new PluginRegistry();
  assert.throws(
    () => other.register(manifest, { rootDir: "/plugins/security", hostApi: { major: 2, minor: 0 } }),
    (error: unknown) => error instanceof PluginError && error.code === "HOST_API_MISMATCH",
  );
});

test("registry refuses manifest paths that escape the plugin root", () => {
  const registry = new PluginRegistry();
  assert.throws(
    () => registry.register({ ...manifest, backend: "../escape.js" }, { rootDir: "/plugins/security" }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => registry.require("missing.plugin"),
    (error: unknown) => error instanceof PluginError && error.code === "PLUGIN_NOT_FOUND",
  );
});

test("registry can disable and unregister plugins", () => {
  const registry = new PluginRegistry();
  registry.register(manifest, { rootDir: "/plugins/security" });
  registry.setEnabled(manifest.id, false);
  assert.equal(registry.require(manifest.id).enabled, false);
  assert.equal(registry.unregister(manifest.id), true);
  assert.equal(registry.unregister(manifest.id), false);
});
