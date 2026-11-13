import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const run = promisify(execFile);
const args = process.argv.slice(2);
assert.ok(args.length === 0 || args.length === 1 && args[0] === "--distribution",
  "usage: package-release-macos.mjs [--distribution]");
const distribution = args.length === 1;
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
await run(process.execPath, [join(root, "scripts/check-release-version.mjs")]);
const outputRoot = resolve(process.env.ARKREVERSE_MAC_OUT || join(root, "packages/desktop/out"));
const packaged = join(outputRoot, "ArkReverse-darwin-arm64");
const app = join(packaged, "ArkReverse.app");
const { stdout: bundleVersion } = await run("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleShortVersionString", join(app, "Contents/Info.plist")]);
assert.equal(bundleVersion.trim(), version, "Build the current application before creating its release archive");
await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
const label = process.env.ARKREVERSE_RELEASE_LABEL;
assert.ok(label === undefined || /^[a-z0-9][a-z0-9-]{0,63}$/.test(label), "Invalid release label");
const name = `ArkReverse-${version}${label ? '-' + label : ''}-macos-arm64`;
const destination = join(outputRoot, "releases");
await mkdir(destination, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), "ArkReverse release "));
const partial = join(destination, `${name}.${process.pid}.partial.zip`);
try {
  const folder = join(temporary, name); await mkdir(folder);
  // Shell launcher signatures live in extended attributes. Node's cp does not preserve them.
  await run("/usr/bin/ditto", [app, join(folder, "ArkReverse.app")]);
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", join(folder, "ArkReverse.app")]);
  for (const file of ["LICENSE", "LICENSES.chromium.html"]) await cp(join(packaged, file), join(folder, file));
  const releaseNotes = process.env.ARKREVERSE_RELEASE_NOTES ? resolve(process.env.ARKREVERSE_RELEASE_NOTES) :
    join(root, "README.md");
  // Ship only the maintained documentation. Historical designs, stage gates and
  // frozen app-specific baselines are archived outside the active docs tree.
  for (const file of ["README.md", "DEVELOPMENT.md", "SUPPORT-MATRIX.zh-CN.md",
    "PROJECT-MANAGEMENT.zh-CN.md", "CHANGELOG.md"])
    await cp(join(root, file), join(folder, file));
  await cp(join(root, "docs"), join(folder, "docs"), { recursive: true });
  if (distribution) {
    await cp(releaseNotes, join(folder, "使用说明.md"));
  }
  await run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", folder, partial]);
  await run("/usr/bin/unzip", ["-tq", partial], { maxBuffer: 8 * 1024 * 1024 });
  const extracted = join(temporary, "unpacked");
  await run("/usr/bin/ditto", ["-x", "-k", partial, extracted]);
  const restored = join(extracted, name, "ArkReverse.app");
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", restored]);
  const environment = { ...process.env, PATH: "/usr/bin:/bin" };
  for (const key of Object.keys(environment)) if (key.startsWith("ARKREVERSE_") || key === "ELECTRON_RUN_AS_NODE") delete environment[key];
  const { stdout } = await run(join(restored, "Contents/MacOS/arkreverse-mcp"), ["--self-check"],
    { cwd: temporary, env: environment, timeout: 30000 });
  const checked = JSON.parse(stdout); assert.equal(checked.ok, true); assert.equal(checked.version, version);
  const archive = join(destination, `${name}.zip`);
  const hash = createHash("sha256"); for await (const bytes of createReadStream(partial)) hash.update(bytes);
  const sha256 = hash.digest("hex"), bytes = (await stat(partial)).size;
  await rename(partial, archive);
  const { stdout: commit } = await run("git", ["rev-parse", "HEAD"], { cwd: root });
  const { stdout: status } = await run("git", ["status", "--porcelain"], { cwd: root });
  const manifest = { schemaVersion: 1, version, ...(label ? { buildLabel: label } : {}), platform: "darwin", arch: "arm64", createdAt: new Date().toISOString(),
    sourceCommit: commit.trim(), sourceDirty: status.trim().length > 0,
    archive: basename(archive), bytes, sha256, signature: "ad-hoc", notarized: false,
    zipIntegrity: "verified", extractedSignature: "verified", extractedMcpSelfCheck: checked };
  // The self-check paths are ephemeral; the verified version, host and profile identities are durable.
  delete manifest.extractedMcpSelfCheck.runtimeRoot; delete manifest.extractedMcpSelfCheck.nativeWorker;
  await writeFile(join(destination, `${name}.sha256`), `${sha256}  ${basename(archive)}\n`);
  await writeFile(join(destination, `${name}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify({ archivePath: archive, ...manifest }, null, 2));
} finally { await rm(partial, { force: true }); await rm(temporary, { recursive: true, force: true }); }
