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
