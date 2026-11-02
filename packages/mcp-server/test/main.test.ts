import assert from "node:assert/strict";
import { delimiter, resolve } from "node:path";
import test from "node:test";
import { parseMainOptions } from "../src/main.js";

test("stdio options combine environment roots with explicit roots", () => {
  const fromEnvironment = resolve("fixtures/environment-root");
  const fromArgument = resolve("fixtures/argument-root");
  const options = parseMainOptions(
    ["--stdio", "--project-root", fromArgument, "--access", "manage"],
    {
      ARKREVERSE_MCP_PROJECT_ROOTS: [fromEnvironment].join(delimiter),
      ARKREVERSE_MCP_PERMISSION: "analysis-write",
    },
  );
  assert.deepEqual(options.allowedProjectRoots, [fromEnvironment, fromArgument]);
  assert.equal(options.permission, "manage");
  assert.equal(options.workerPath, undefined);
});

test("stdio options reject unknown flags and permission values", () => {
  assert.throws(() => parseMainOptions(["--unknown"], {}), /Unknown ArkReverse MCP option/);
  assert.throws(() => parseMainOptions(["--permission", "root"], {}), /Invalid ArkReverse MCP permission/);
});
