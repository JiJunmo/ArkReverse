import { execFile } from "node:child_process";
import { access, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const workspace = resolve(new URL("../", import.meta.url).pathname);
const baselineRoot = join(workspace, "artifacts", "toolchains", "openharmony-7.0-release-p0");
const source = join(baselineRoot, "src");
const destination = join(baselineRoot, "linux-x86_64", "src");

await access(join(source, "ark.py"));
if (!await exists(join(destination, "ark.py"))) {
  await mkdir(dirname(destination), { recursive: true });
  await execFileAsync("cp", ["-cR", source, destination], {
    timeout: 30 * 60_000,
    maxBuffer: 1024 * 1024,
  });
  await rm(join(destination, "prebuilts"), { recursive: true, force: true });
  await rm(join(destination, "out"), { recursive: true, force: true });
}
process.stdout.write(`Linux source workspace ready at ${destination}\n`);

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}
