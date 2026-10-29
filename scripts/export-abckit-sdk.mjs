import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const workspace = resolve(new URL("../", import.meta.url).pathname);
const baselineId = "openharmony-7.0-release-p0";
const baselineRoot = join(workspace, "artifacts", "toolchains", baselineId);
const sourceRoot = join(baselineRoot, "src");
const outputRoot = join(sourceRoot, "out", "mac_arm64.release");
const runtimeOutput = join(outputRoot, "arkcompiler", "runtime_core");
const sdkRoot = join(workspace, "artifacts", "sdk", baselineId, "darwin-arm64");
const includeRoot = join(sdkRoot, "include");
const libraryRoot = join(sdkRoot, "lib");
const dependencies = JSON.parse(
  await readFile(join(workspace, "toolchains", "dependencies.lock.json"), "utf8"),
);
const patchProgram = join(workspace, "scripts", "apply-toolchain-patches.mjs");
const patchDocumentation = join(workspace, "toolchains", "patches", baselineId, "README.md");

const libraries = [
  [join(runtimeOutput, "libabckit.so"), "libabckit.so"],
  [join(runtimeOutput, "libarkassembler.so"), "libarkassembler.so"],
  [join(runtimeOutput, "libarkts_abc2program.so"), "libarkts_abc2program.so"],
  [join(runtimeOutput, "libarktsassembler.dylib"), "libarktsassembler.dylib"],
  [join(runtimeOutput, "libarktsbase.dylib"), "libarktsbase.dylib"],
  [join(runtimeOutput, "libarktsbytecodeopt.dylib"), "libarktsbytecodeopt.dylib"],
  [join(runtimeOutput, "libarktscompiler.dylib"), "libarktscompiler.dylib"],
  [join(runtimeOutput, "libarktsfile.dylib"), "libarktsfile.dylib"],
  [join(runtimeOutput, "libarktsziparchive.dylib"), "libarktsziparchive.dylib"],
  [join(outputRoot, "thirdparty", "zlib", "libshared_libz.dylib"), "libshared_libz.dylib"],
];

await rm(sdkRoot, { recursive: true, force: true });
await mkdir(libraryRoot, { recursive: true });
await cp(
  join(sourceRoot, "arkcompiler", "runtime_core", "libabckit", "include", "libabckit"),
  join(includeRoot, "libabckit"),
  { recursive: true },
);
for (const [source, name] of libraries) await cp(source, join(libraryRoot, name));

const files = [];
for (const [, name] of libraries) {
  const path = join(libraryRoot, name);
  const metadata = await stat(path);
  files.push({ path: `lib/${name}`, bytes: metadata.size, sha256: await hashFile(path) });
}
for (const path of await listFiles(includeRoot)) {
  const metadata = await stat(path);
  files.push({
    path: relative(sdkRoot, path),
    bytes: metadata.size,
    sha256: await hashFile(path),
  });
}
files.sort((left, right) => left.path.localeCompare(right.path));

const manifest = {
  schemaVersion: 1,
  baselineId,
  host: "darwin-arm64",
  apiVersion: "ABCKIT_VERSION_RELEASE_1_0_0",
  sourceManifestCommit: dependencies.sourceManifest.commit,
  build: {
    target: "mac_arm64.release",
    targetName: "abckit_packages",
    gnArgs: "is_standard_system=true abckit_enable=true enable_cmc_gc=false host_cpu=\"arm64\"",
  },
  localPatches: {
    applyProgramSha256: await hashFile(patchProgram),
    documentationSha256: await hashFile(patchDocumentation),
  },
  runtimePolicy: "Keep the executable and all libraries together with an @executable_path/../lib rpath.",
  files,
};
await writeFile(join(sdkRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`Exported ${libraries.length} libraries and AbcKit headers to ${sdkRoot}\n`);

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function listFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}
