import assert from "node:assert/strict";
import test from "node:test";
import {
  HOST_API,
  PluginError,
  negotiateHostApi,
  parsePluginManifest,
  pluginRelativePathProblem,
} from "../src/index.js";

const baseManifest = {
  id: "arkreverse.security-agent",
  version: "0.1.0",
  hostApi: { major: 1, minMinor: 0 },
  backend: "dist/src/entry/plugin-main.js",
  frontend: "web/entry.js",
  contributes: {
    workspaces: [{ id: "security-analysis", title: "安全分析" }],
    commands: ["security.start"],
  },
  capabilities: ["project.read", "source.generate"],
} as const;

test("manifest parses and applies defaults", () => {
  const manifest = parsePluginManifest({
    id: "demo.plugin",
    version: "1.2.3",
    hostApi: { major: 1, minMinor: 0 },
    backend: "dist/main.js",
  });
  assert.equal(manifest.id, "demo.plugin");
  assert.deepEqual(manifest.contributes.workspaces, []);
  assert.deepEqual(manifest.contributes.commands, []);
  assert.deepEqual(manifest.capabilities, []);
  assert.equal(manifest.frontend, undefined);
});

test("manifest rejects unsafe backend and frontend paths", () => {
  for (const field of ["backend", "frontend"] as const) {
    for (const value of ["/absolute.js", "../escape.js", "a/../../b.js", "a\\b.js", "./a.js"]) {
      assert.throws(
        () => parsePluginManifest({ ...baseManifest, [field]: value }),
        (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
        `${field}=${value}`,
      );
      assert.notEqual(pluginRelativePathProblem(value), null);
    }
  }
  assert.equal(pluginRelativePathProblem("dist/src/entry/plugin-main.js"), null);
});

test("manifest rejects unknown capabilities instead of broadening access", () => {
  assert.throws(
    () => parsePluginManifest({ ...baseManifest, capabilities: ["project.read", "shell.execute"] }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});

test("host API negotiation rejects major and minor mismatches", () => {
  assert.deepEqual(negotiateHostApi(parsePluginManifest(baseManifest)), {
    ok: true,
    hostMajor: HOST_API.major,
    hostMinor: HOST_API.minor,
  });
  assert.throws(
    () => negotiateHostApi(parsePluginManifest(baseManifest), { major: 2, minor: 0 }),
    (error: unknown) => error instanceof PluginError && error.code === "HOST_API_MISMATCH",
  );
  assert.throws(
    () => negotiateHostApi(parsePluginManifest({ ...baseManifest, hostApi: { major: 1, minMinor: 99 } }), {
      major: 1,
      minor: 1,
    }),
    (error: unknown) => error instanceof PluginError && error.code === "HOST_API_MISMATCH",
  );
});
