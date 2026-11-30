import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { collectWorkspaceDependencyClosure, copyExternalProductionDependencies,
  validateWorkspaceDependencyClosure } from "../packages/desktop/scripts/production-dependencies.mjs";

const run = promisify(execFile);
const workspace = fileURLToPath(new URL("../", import.meta.url));
const { platform, arch } = process;
if (platform !== "linux" || !["x64", "arm64"].includes(arch)) throw new Error("Package on Linux x64 or ARM64");
const worker = resolve(process.env.ARKREVERSE_RAW_INSPECTOR ?? join(workspace, "build/release/native/arkr-raw-inspect"));
const source = resolve(process.env.ARKR_LINUX_RAW_SOURCE ?? join(workspace, "artifacts/toolchains/linux-raw"));
const header = Buffer.alloc(20);
const file = await open(worker, "r");
try { await file.read(header, 0, header.length, 0); }
finally { await file.close(); }
if (header.toString("hex", 0, 6) !== "7f454c460201" || header.readUInt16LE(18) !== (arch === "x64" ? 62 : 183)) {
  throw new Error(`Raw backend is not a Linux ${arch} ELF executable: ${worker}`);
}
const { stdout } = await run(worker, ["--api-check"], { timeout: 10_000, maxBuffer: 1024 * 1024 });
const handshake = JSON.parse(stdout);
if (handshake.kind !== "backend-capabilities" || handshake.backend !== "raw" || handshake.status !== "ready") {
  throw new Error("Raw backend capability check failed");
}

const { version } = JSON.parse(await readFile(join(workspace, "package.json"), "utf8"));
const output = resolve(process.argv[2] ?? join(workspace, "artifacts/releases"));
const name = `ArkReverse-${version}-linux-${arch}`;
await mkdir(output, { recursive: true });
const stage = await mkdtemp(join(output, ".linux-package-"));
try {
  const root = join(stage, name);
  const modules = join(root, "node_modules");
  const packages = await collectWorkspaceDependencyClosure(workspace, ["@arkreverse/cli", "@arkreverse/mcp-server"]);
  for (const entry of packages) {
    const destination = join(modules, "@arkreverse", entry.shortName);
    await mkdir(destination, { recursive: true });
    await cp(join(entry.source, "package.json"), join(destination, "package.json"));
    await cp(join(entry.source, "dist"), join(destination, "dist"), { recursive: true,
      filter: path => path !== join(entry.source, "dist", "test") });
  }
  await copyExternalProductionDependencies(packages, modules);
  await validateWorkspaceDependencyClosure(modules, packages);

  const profileRoot = join(workspace, "profiles");
  await cp(profileRoot, join(root, "profiles"), { recursive: true });
  const registry = JSON.parse(await readFile(join(profileRoot, "registry.json"), "utf8"));
  const ruleFiles = new Set();
  for (const file of registry.profiles) {
    const profile = JSON.parse(await readFile(join(profileRoot, file), "utf8"));
    for (const path of profile.components.recoveryRules.paths) ruleFiles.add(path);
  }
  for (const path of ruleFiles) {
    const destination = join(root, path);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(workspace, path), destination);
  }
  await mkdir(join(root, "native", "bin"), { recursive: true });
  await cp(worker, join(root, "native", "bin", "arkr-raw-inspect"));
  await mkdir(join(root, "runtime"));
  await cp(process.execPath, join(root, "runtime", "node"));
  await mkdir(join(root, "licenses"));
  const nodeLicense = process.env.ARKR_LINUX_NODE_LICENSE ?? resolve(dirname(process.execPath), "../LICENSE");
  await cp(nodeLicense, join(root, "licenses", "node.txt"));
  for (const [project, license] of [["runtime_core", "LICENSE"], ["bounds", "LICENSE"],
    ["json", "LICENSE.MIT"], ["zlib", "LICENSE"]]) {
    await cp(join(source, project, license), join(root, "licenses", `${project}.txt`));
  }
  await cp(join(workspace, "docs", "LINUX-HEADLESS.zh-CN.md"), join(root, "README.zh-CN.md"));
  await writeLauncher(root, "arkreverse", "cli");
  await writeLauncher(root, "arkreverse-mcp", "mcp-server");

  const archive = `${name}.tar.gz`;
  await run("tar", ["-czf", join(stage, archive), "-C", stage, name]);
  const path = join(output, archive);
  await rename(join(stage, archive), path);
  process.stdout.write(`${path}\n`);
} finally { await rm(stage, { recursive: true, force: true }); }

async function writeLauncher(root, launcher, entry) {
  await writeFile(join(root, launcher), `#!/bin/sh
set -eu
ARKREVERSE_RUNTIME_ROOT=$(dirname "$(readlink -f "$0")")
export ARKREVERSE_RUNTIME_ROOT
export ARKREVERSE_RAW_INSPECTOR="$ARKREVERSE_RUNTIME_ROOT/native/bin/arkr-raw-inspect"
export ARKREVERSE_RAW_WORKER="$ARKREVERSE_RAW_INSPECTOR"
exec "$ARKREVERSE_RUNTIME_ROOT/runtime/node" "$ARKREVERSE_RUNTIME_ROOT/node_modules/@arkreverse/${entry}/dist/src/main.js" "$@"
`, { mode: 0o755 });
}
