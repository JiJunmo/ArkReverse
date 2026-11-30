import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const run = promisify(execFile);
const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--distribution"),
  "usage: package-release-windows.mjs [--distribution]");
const distribution = args.length === 1;
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
await run(process.execPath, [join(root, "scripts/check-release-version.mjs")]);
const outputRoot = resolve(process.env.ARKREVERSE_WIN_OUT || join(root, "packages/desktop/out"));
const packaged = join(outputRoot, "ArkReverse-win32-x64");
const label = process.env.ARKREVERSE_RELEASE_LABEL;
assert.ok(label === undefined || /^[a-z0-9][a-z0-9-]{0,63}$/.test(label), "Invalid release label");
const name = `ArkReverse-${version}${label ? `-${label}` : ""}-windows-x64`;
const destination = join(outputRoot, "releases");
await mkdir(destination, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), "ArkReverse-win-release-"));
const partial = join(destination, `${name}.${process.pid}.partial.zip`);
try {
  const folder = join(temporary, name);
  await cp(packaged, folder, { recursive: true });
  const releaseNotes = process.env.ARKREVERSE_RELEASE_NOTES
    ? resolve(process.env.ARKREVERSE_RELEASE_NOTES)
    : join(root, "README.md");
  for (const file of ["README.md", "DEVELOPMENT.md", "SUPPORT-MATRIX.zh-CN.md",
    "PROJECT-MANAGEMENT.zh-CN.md", "CHANGELOG.md"]) {
    await cp(join(root, file), join(folder, file));
  }
  await cp(join(root, "docs"), join(folder, "docs"), { recursive: true });
  if (distribution) {
    await cp(releaseNotes, join(folder, "使用说明.md"));
  }

  await run("tar.exe", ["-a", "-c", "-f", partial, "-C", temporary, name], { maxBuffer: 16 * 1024 * 1024 });
  const extracted = join(temporary, "unpacked");
  await mkdir(extracted, { recursive: true });
  await run("tar.exe", ["-x", "-f", partial, "-C", extracted], { maxBuffer: 16 * 1024 * 1024 });
  const restored = join(extracted, name);
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (key.startsWith("ARKREVERSE_") || key === "ELECTRON_RUN_AS_NODE") delete environment[key];
  }
  const { stdout } = await run("cmd.exe", ["/c", join(restored, "arkreverse-mcp.cmd"), "--self-check"],
    { cwd: temporary, env: environment, timeout: 30000 });
  const checked = JSON.parse(stdout.trim());
  assert.equal(checked.ok, true);
  assert.equal(checked.version, version);
  assert.equal(checked.platform, "win32");
  assert.equal(checked.arch, "x64");

  // Verify the packaged security-agent loads cleanly under the bundled Electron runtime.
  const securityRoot = join(restored, "resources", "analysis-runtime", "packages", "security-agent");
  const { stdout: pluginNodeCheck } = await run(
    join(restored, "ArkReverse.exe"),
    [
      "-e",
      `import(${JSON.stringify("file:///" + join(securityRoot, "dist", "src", "index.js").replaceAll("\\", "/"))}).then(m => console.log(JSON.stringify({ ok: typeof m.SecurityAnalysisService === "function" })))`,
    ],
    { cwd: temporary, env: { ...environment, ELECTRON_RUN_AS_NODE: "1" }, timeout: 30000 },
  );
  assert.equal(JSON.parse(pluginNodeCheck.trim()).ok, true);

  // Verify Electron utilityProcess.fork handshake and entries.list against the extracted packaged plugin.
  const desktopRequire = createRequire(join(root, "packages", "desktop", "package.json"));
  const electronExe = desktopRequire("electron");
  const { stdout: pluginElectronCheck } = await run(
    electronExe,
    [join(root, "packages", "desktop", "scripts", "smoke-security-plugin-electron.mjs")],
    {
      cwd: temporary,
      env: { ...environment, ARKREVERSE_SECURITY_PLUGIN_ROOT: securityRoot },
      timeout: 45000,
    },
  );
  const pluginSmoke = JSON.parse(pluginElectronCheck.trim().split(/\r?\n/).at(-1));
  assert.equal(pluginSmoke.ok, true);
  assert.equal(pluginSmoke.components, 1);

  const archive = join(destination, `${name}.zip`);
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(partial)) hash.update(bytes);
  const sha256 = hash.digest("hex");
  const bytes = (await stat(partial)).size;
  await rename(partial, archive);

  let commit = "";
  let dirty = false;
  try {
    const { stdout: rev } = await run("git", ["rev-parse", "HEAD"], { cwd: root });
    const { stdout: status } = await run("git", ["status", "--porcelain"], { cwd: root });
    commit = rev.trim();
    dirty = status.trim().length > 0;
  } catch {
    // Allow running when git is not on PATH.
  }

  const manifest = {
    schemaVersion: 1,
    version,
    ...(label ? { buildLabel: label } : {}),
    platform: "win32",
    arch: "x64",
    createdAt: new Date().toISOString(),
    ...(commit ? { sourceCommit: commit, sourceDirty: dirty } : {}),
    archive: basename(archive),
    bytes,
    sha256,
    zipIntegrity: "verified",
    extractedMcpSelfCheck: checked,
  };
  delete manifest.extractedMcpSelfCheck.runtimeRoot;
  delete manifest.extractedMcpSelfCheck.nativeWorker;
  await writeFile(join(destination, `${name}.sha256`), `${sha256}  ${basename(archive)}\n`);
  await writeFile(join(destination, `${name}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify({ archivePath: archive, ...manifest }, null, 2));
} finally {
  await rm(partial, { force: true });
  await rm(temporary, { recursive: true, force: true });
}
