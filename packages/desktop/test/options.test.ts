import assert from "node:assert/strict";
import test from "node:test";
import { parseDesktopArgs } from "../src/main/options.js";

test("parses project and legacy analyses roots relative to the launch directory", () => {
  assert.deepEqual(parseDesktopArgs(["--project", "Wallet.arkr", "--analyses-root", "legacy"], "/workspace"), {
    projectRoot: "/workspace/Wallet.arkr",
    analysesRoot: "/workspace/legacy",
  });
});

test("accepts a Finder-style arkr positional argument", () => {
  assert.deepEqual(parseDesktopArgs(["Wallet.arkr"], "/workspace"), {
    projectRoot: "/workspace/Wallet.arkr",
  });
});

test("rejects unknown arguments and missing values", () => {
  assert.throws(() => parseDesktopArgs(["--unknown"]), /Unknown desktop option/);
  assert.throws(() => parseDesktopArgs(["--project"]), /requires a value/);
});

test("supports an isolated portable configuration directory and explicit UI debugging port", () => {
  assert.deepEqual(parseDesktopArgs(["--user-data-dir", "profile", "--remote-debugging-port=9223", "--project", "sample.arkr"], "/workspace"), {
    userDataRoot: "/workspace/profile", remoteDebuggingPort: 9223, projectRoot: "/workspace/sample.arkr",
  });
  assert.equal(parseDesktopArgs(["--user-data-dir=profile", "--remote-debugging-port", "9224"], "/workspace").remoteDebuggingPort, 9224);
  assert.throws(() => parseDesktopArgs(["--user-data-dir="]), /requires a value/);
  for (const value of ["0", "65536", "NaN", "22x"]) assert.throws(() => parseDesktopArgs([`--remote-debugging-port=${value}`]), /must be/);
});
