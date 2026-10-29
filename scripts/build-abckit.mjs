import { spawn } from "node:child_process";
import { access, mkdir, readlink, symlink } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";

const workspace = resolve(new URL("../", import.meta.url).pathname);
const baselineRoot = join(workspace, "artifacts", "toolchains", "openharmony-7.0-release-p0");
const sourceRoot = join(baselineRoot, "src");
const hostTools = join(baselineRoot, "host-tools");
const pythonShim = join(hostTools, "python");
const rubyShim = join(hostTools, "ruby");

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error(`The verified T03 recipe targets darwin-arm64, current host is ${process.platform}-${process.arch}`);
}
await access(join(sourceRoot, "ark.py"));
await mkdir(hostTools, { recursive: true });

const patchExitCode = await run(process.execPath, [join(workspace, "scripts", "apply-toolchain-patches.mjs")], {
  cwd: workspace,
});
if (patchExitCode !== 0) process.exit(patchExitCode);

const python3 = await findExecutable("python3");
await ensureShim(pythonShim, python3);
await access("/usr/bin/ruby");
await ensureShim(rubyShim, "/usr/bin/ruby");

const args = [
  "mac_arm64.release",
  "abckit_packages",
  "--gn-args=is_standard_system=true abckit_enable=true enable_cmc_gc=false host_cpu=\"arm64\"",
];
process.stdout.write(`Building AbcKit with ./ark.py ${args.join(" ")}\n`);
const exitCode = await run("./ark.py", args, {
  cwd: sourceRoot,
  env: { ...process.env, PATH: `${hostTools}${delimiter}${process.env.PATH ?? ""}` },
});
if (exitCode !== 0) process.exitCode = exitCode;

async function findExecutable(name) {
  let output = "";
  const code = await run("/usr/bin/which", [name], {
    cwd: workspace,
    stdio: ["ignore", "pipe", "inherit"],
    onStdout(chunk) {
      output += chunk;
    },
  });
  if (code !== 0 || output.trim() === "") throw new Error(`${name} is required`);
  return output.trim();
}

async function ensureShim(path, target) {
  if (await exists(path)) {
    if (await readlink(path) !== target) throw new Error(`Unexpected host-tool shim at ${path}`);
  } else {
    await symlink(target, path);
  }
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function run(command, args, options) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: options.stdio ?? "inherit",
    });
    child.stdout?.on("data", options.onStdout ?? (() => {}));
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal !== null) reject(new Error(`${command} terminated by ${signal}`));
      else resolvePromise(code ?? 1);
    });
  });
}
