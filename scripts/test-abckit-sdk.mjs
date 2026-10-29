import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const workspace = resolve(new URL("../", import.meta.url).pathname);
const sdkRoot = join(
  workspace,
  "artifacts",
  "sdk",
  "openharmony-7.0-release-p0",
  "darwin-arm64",
);
const manifest = JSON.parse(await readFile(join(sdkRoot, "manifest.json"), "utf8"));
if (manifest.apiVersion !== "ABCKIT_VERSION_RELEASE_1_0_0") {
  throw new Error(`Unexpected SDK API version: ${manifest.apiVersion}`);
}

const binaryRoot = join(sdkRoot, "bin");
const probe = join(binaryRoot, "abckit-api-probe");
await mkdir(binaryRoot, { recursive: true });
let exitCode = await run("/usr/bin/clang", [
  "-std=c17",
  "-Wall",
  "-Wextra",
  "-Werror",
  join(workspace, "native", "abckit-probe", "main.c"),
  "-I", join(sdkRoot, "include"),
  "-L", join(sdkRoot, "lib"),
  "-labckit",
  "-Wl,-rpath,@executable_path/../lib",
  "-o", probe,
]);
if (exitCode !== 0) throw new Error(`AbcKit SDK probe compilation failed with exit code ${exitCode}`);

const isolatedRoot = await mkdtemp(join(tmpdir(), "arkreverse-abckit-sdk-"));
try {
  const isolatedSdk = join(isolatedRoot, "sdk");
  await cp(sdkRoot, isolatedSdk, { recursive: true });
  exitCode = await run(join(isolatedSdk, "bin", "abckit-api-probe"), [], {
    cwd: isolatedRoot,
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      LANG: "C",
    },
  });
  if (exitCode !== 0) throw new Error(`Isolated AbcKit SDK probe failed with exit code ${exitCode}`);
} finally {
  await rm(isolatedRoot, { recursive: true, force: true });
}
process.stdout.write("Isolated AbcKit SDK loader probe passed.\n");

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { ...options, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal !== null) reject(new Error(`${command} terminated by ${signal}`));
      else resolvePromise(code ?? 1);
    });
  });
}
