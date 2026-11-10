import assert from "node:assert/strict";
import test from "node:test";
import { buildMcpSetup } from "../src/main/mcp-setup.js";

test("MCP configuration uses the packaged launcher without a default stdio root", () => {
  const setup = buildMcpSetup({ packaged: true, executable: "/Applications/ArkReverse.app/Contents/MacOS/ArkReverse",
    resourcesPath: "/Applications/ArkReverse.app/Contents/Resources", desktopRoot: "/unused", defaultRoot: "/Users/example/My Projects" });
  assert.equal(setup.config.mcpServers.arkreverse.command, "/Applications/ArkReverse.app/Contents/MacOS/arkreverse-mcp");
  assert.deepEqual(setup.config.mcpServers.arkreverse.args, ["--stdio"]);
  assert.equal(setup.root, "");
  assert.deepEqual(setup.selfCheckArgs, ["--self-check"]);
  assert.ok(setup.sharedCommand.includes("--http"));
  assert.ok(setup.sharedCommand.includes("/Users/example/My Projects/ArkReverse MCP"));
  assert.equal(setup.permission, "read-only");
});
test("development configuration runs Electron in Node mode and validates the service access mode", () => {
  const options = { packaged: false, executable: "/Electron", resourcesPath: "/resources", desktopRoot: "/repo/packages/desktop", defaultRoot: "/projects" };
  const setup = buildMcpSetup({ ...options, root: "/My Projects", permission: "manage" });
  assert.equal(setup.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(setup.prefix[0], "/repo/packages/desktop/dist/src/headless/main.js");
  assert.deepEqual(setup.config.mcpServers.arkreverse.args.slice(1),
    ["--stdio", "--project-root", "/My Projects", "--access", "manage"]);
  assert.throws(() => buildMcpSetup({ ...options, permission: "root" }), /访问级别/);
});
