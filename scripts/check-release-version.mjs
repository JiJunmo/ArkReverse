import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
let packages = 0;
for (const entry of await readdir(join(root, "packages"), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const path = join("packages", entry.name, "package.json");
  const value = JSON.parse(await readFile(join(root, path), "utf8"));
  assert.equal(value.version, manifest.version, `${path} version differs from the workspace`);
  packages++;
}
const securityPluginPath = "packages/security-agent/plugin.json";
const securityPlugin = JSON.parse(await readFile(join(root, securityPluginPath), "utf8"));
assert.equal(securityPlugin.version, manifest.version, `${securityPluginPath} version differs from the workspace`);

for (const [path, pattern] of [
  ["CMakeLists.txt", /project\(ArkReverse VERSION ([\d.]+)/],
  ["native/include/arkreverse/model/version.h", /"ArkReverse", "([\d.]+)"/],
  ["packages/cli/src/main.ts", /version: "([\d.]+)"/],
  ["packages/mcp-server/src/server.ts", /ARKREVERSE_MCP_VERSION = "([\d.]+)"/],
]) {
  const source = await readFile(join(root, path), "utf8");
  assert.equal(pattern.exec(source)?.[1], manifest.version, `${path} version differs from the workspace`);
}
console.log(`Release version ${manifest.version} is consistent across ${packages} packages, CLI, MCP and native code.`);
