#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { access } from "node:fs/promises";
import { resolve } from "node:path";

const workspace = resolve(new URL("../", import.meta.url).pathname);
const compiler = resolve(workspace,
  "artifacts/toolchains/openharmony-7.0-release-p0/src/out/mac_arm64.release/arkcompiler/ets_frontend/es2abc");
try {
  await access(compiler);
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
  process.stdout.write("Controlled corpus rebuild skipped: the full OpenHarmony compiler is not installed; " +
    "pinned ABC and lightweight corpus tests remain covered by pnpm test.\n");
  process.exit(0);
}

run(process.execPath, [resolve(workspace, "scripts/verify-corpus-fixtures.mjs")]);
run(process.execPath, [resolve(workspace, "scripts/run-controlled-corpus.mjs")]);
run(process.execPath, [resolve(workspace, "packages/cli/dist/src/main.js"),
  "corpus", "run", "basic-control-flow", "--format", "json"]);

function run(command, args) {
  const result = spawnSync(command, args, { cwd: workspace, stdio: "inherit", env: process.env });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
