#!/usr/bin/env node
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = resolve(workspace, "artifacts/toolchains/openharmony-7.0-release-p0/src");
const output = resolve(sourceRoot, "out/mac_arm64.release");
const ninja = resolve(sourceRoot, "prebuilts/build-tools/darwin-arm64/bin/ninja");
const runtime = resolve(output, "arkcompiler/ets_runtime/ark_js_vm");

if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error(`The locked Ark runtime target requires macOS arm64; received ${process.platform}-${process.arch}.`);
if (!existsSync(ninja) || !existsSync(resolve(output, "build.ninja")))
  throw new Error("Prepared OpenHarmony source/build tree is missing.");
const result = spawnSync(ninja, ["-C", output, "ark_js_vm"], { cwd: workspace, stdio: "inherit" });
if (result.error !== undefined) throw result.error;
if (result.status !== 0 || !existsSync(runtime)) process.exit(result.status ?? 1);
process.stdout.write(`${runtime}\n`);
