#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = resolve(workspace, "artifacts/fixtures/p1");
const compiler = resolve(
  workspace,
  "artifacts/toolchains/openharmony-7.0-release-p0/src/out/mac_arm64.release/arkcompiler/ets_frontend/es2abc",
);

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error(`The current P1 fixture profile requires macOS arm64; received ${process.platform}-${process.arch}`);
}

await mkdir(outputDirectory, { recursive: true });
for (const name of ["basic-control-flow", "try-catch", "literal-arrays"]) {
  const source = resolve(workspace, `fixtures/p1/${name}.js`);
  const mergeFile = resolve(outputDirectory, `${name}-merge.txt`);
  const output = resolve(outputDirectory, `${name}.abc`);
  await writeFile(mergeFile, `${source};${name};esm;${name}.js;entry;false;js\n`, "utf8");
  const result = spawnSync(compiler, [
    "--module",
    "--merge-abc",
    "--target-api-sub-version=beta3",
    `--output=${output}`,
    `@${mergeFile}`,
  ], { cwd: workspace, stdio: "inherit" });
  if (result.error !== undefined) throw new Error(`Unable to run es2abc at ${compiler}: ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
  process.stdout.write(`${output}\n`);
}
