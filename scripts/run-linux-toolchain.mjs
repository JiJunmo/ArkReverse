import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const workspace = resolve(new URL("../", import.meta.url).pathname);
const image = "arkreverse-toolchain-linux-x86_64:ubuntu20.04";
const linuxSource = "/workspace/artifacts/toolchains/openharmony-7.0-release-p0/linux-x86_64/src";
const operation = process.argv[2];

const operations = {
  image: [
    "build",
    "--platform", "linux/amd64",
    "--file", join(workspace, "toolchains", "linux-x86_64", "Dockerfile"),
    "--tag", image,
    workspace,
  ],
  prepare: containerArgs([
    "--workdir", "/workspace",
    image,
    "python3", "scripts/prepare-linux-prebuilts.py",
  ]),
  build: containerArgs([
    "--workdir", linuxSource,
    image,
    "./ark.py",
    "x64.release",
    "abckit_packages",
    "--gn-args=is_standard_system=true abckit_enable=true enable_cmc_gc=false",
  ]),
};

if (!(operation in operations)) {
  throw new Error("Expected one of: image, prepare, build");
}
const exitCode = await run("docker", operations[operation]);
if (exitCode !== 0) process.exitCode = exitCode;

function containerArgs(command) {
  return [
    "run",
    "--rm",
    "--platform", "linux/amd64",
    "--volume", `${workspace}:/workspace`,
    ...command,
  ];
}

function run(command, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: workspace, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal !== null) reject(new Error(`${command} terminated by ${signal}`));
      else resolvePromise(code ?? 1);
    });
  });
}
