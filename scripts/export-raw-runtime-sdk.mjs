import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const workspace = resolve(new URL("../", import.meta.url).pathname);
const options = parseArguments(process.argv.slice(2));
const sourceRoot = resolve(options.source ?? "");
const buildRoot = resolve(options.build ?? "");
const sdkRoot = resolve(options.sdk ?? join(
  workspace,
  "artifacts",
  "sdk",
  "openharmony-7.0-release-p0",
  "darwin-arm64",
));
if (!options.source || !options.build) {
  throw new Error("Usage: node scripts/export-raw-runtime-sdk.mjs --source <runtime-root> --build <lite-build-root>");
}

const rawRoot = join(sdkRoot, "raw");
const includeRoot = join(rawRoot, "include");
await rm(rawRoot, { recursive: true, force: true });
await mkdir(join(sdkRoot, "lib"), { recursive: true });

await copyHeaderTree(join(sourceRoot, "libpandafile"), join(includeRoot, "runtime_core", "libpandafile"));
await copyHeaderTree(join(sourceRoot, "libpandabase", "include"),
  join(includeRoot, "runtime_core", "libpandabase", "include"));
await copyHeaderTree(join(sourceRoot, "platforms"), join(includeRoot, "runtime_core", "platforms"));
await copyHeaderTree(join(sourceRoot, "generated"), join(includeRoot, "generated"));
await copyHeaderTree(join(sourceRoot, "bounds", "include"), join(includeRoot, "bounds", "include"));
await copyHeaderTree(join(sourceRoot, "json", "single_include"), join(includeRoot, "json", "single_include"));

const libraries = [
  [join(buildRoot, "libarkr_raw_runtime.a"), join(sdkRoot, "lib", "libarkr_raw_runtime.a")],
  [join(buildRoot, "libarkr_securec.a"), join(sdkRoot, "lib", "libarkr_securec.a")],
];
for (const [source, destination] of libraries) await cp(source, destination);

const manifestPath = join(sdkRoot, "manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
manifest.files = manifest.files.filter(({ path }) =>
  !path.startsWith("raw/") && path !== "lib/libarkr_raw_runtime.a" && path !== "lib/libarkr_securec.a");
for (const path of [
  join(sdkRoot, "lib", "libarkr_raw_runtime.a"),
  join(sdkRoot, "lib", "libarkr_securec.a"),
  ...await listFiles(rawRoot),
]) {
  const metadata = await stat(path);
  manifest.files.push({
    path: relative(sdkRoot, path),
    bytes: metadata.size,
    sha256: await hashFile(path),
  });
}
manifest.files.sort((left, right) => left.path.localeCompare(right.path));
manifest.rawRuntime = {
  format: "static-lite-v1",
  sourceCommit: await gitRevision(sourceRoot),
  boundsCommit: await gitRevision(join(sourceRoot, "bounds")),
  jsonCommit: await gitRevision(join(sourceRoot, "json")),
  zlibCommit: await gitRevision(join(sourceRoot, "zlib")),
  libraries: ["lib/libarkr_raw_runtime.a", "lib/libarkr_securec.a", "lib/libshared_libz.dylib"],
  purpose: "Compile the Raw backend without retaining the full OpenHarmony build tree.",
};
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const rawFiles = await listFiles(rawRoot);
const rawBytes = (await Promise.all(rawFiles.map(async path => (await stat(path)).size)))
  .reduce((sum, size) => sum + size, 0);
process.stdout.write(`Exported Raw runtime SDK: ${rawFiles.length} headers, ${rawBytes} header bytes, 2 static libraries\n`);

async function copyHeaderTree(source, destination) {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "test" || entry.name === "tests") continue;
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.isDirectory()) {
      await copyHeaderTree(sourcePath, destinationPath);
      continue;
    }
    if (!entry.isFile() || !isHeader(entry.name)) continue;
    await mkdir(destination, { recursive: true });
    await cp(sourcePath, destinationPath);
  }
}

function isHeader(name) {
  return /\.(?:h|hh|hpp|inc|inl)$/.test(name) || name.endsWith("-inl.h");
}

async function gitRevision(directory) {
  const { stdout } = await promisify(execFile)("git", ["-C", directory, "rev-parse", "HEAD"]);
  return stdout.trim();
}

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

function parseArguments(args) {
  const result = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith("--") || value === undefined) throw new Error(`Invalid argument: ${key ?? "<missing>"}`);
    result[key.slice(2)] = value;
  }
  return result;
}
