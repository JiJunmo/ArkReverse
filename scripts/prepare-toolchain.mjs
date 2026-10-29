import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const workspace = resolve(new URL("../", import.meta.url).pathname);
const baselineRoot = join(workspace, "artifacts", "toolchains", "openharmony-7.0-release-p0");
const sourceRoot = join(baselineRoot, "src");
const downloadRoot = join(baselineRoot, "downloads", "darwin-arm64");
const lock = JSON.parse(
  await readFile(join(workspace, "toolchains", "prebuilts.lock.json"), "utf8"),
);

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error(`This lock targets darwin-arm64, current host is ${process.platform}-${process.arch}`);
}
await access(join(sourceRoot, "ark.py"));
await mkdir(downloadRoot, { recursive: true });

for (const archive of lock.archives) {
  validateArchive(archive);
  const filename = basename(archive.path);
  const destination = join(downloadRoot, filename);
  const marker = join(sourceRoot, archive.extractTo, `.${archive.name}.${archive.sha256}.mark`);
  if (await exists(marker)) {
    process.stdout.write(`ready ${archive.name} ${archive.sha256}\n`);
    continue;
  }

  if (!await matchesHash(destination, archive.sha256)) {
    const partial = `${destination}.partial`;
    await rm(partial, { force: true });
    process.stdout.write(`downloading ${archive.name} from ${lock.repository}${archive.path}\n`);
    await run("curl", [
      "--fail",
      "--location",
      "--retry", "3",
      "--output", partial,
      `${lock.repository}${archive.path}`,
    ], 60 * 60_000);
    if (!await matchesHash(partial, archive.sha256)) {
      throw new Error(`SHA-256 mismatch for ${filename}`);
    }
    await rename(partial, destination);
  }

  const extractDirectory = join(sourceRoot, archive.extractTo);
  await mkdir(extractDirectory, { recursive: true });
  process.stdout.write(`extracting ${archive.name}\n`);
  await run("tar", ["-xzf", destination, "-C", extractDirectory], 20 * 60_000);

  if (archive.extractedDirectory !== undefined) {
    const extracted = join(extractDirectory, archive.extractedDirectory);
    const final = join(extractDirectory, archive.finalDirectory);
    if (!await exists(final)) await rename(extracted, final);
  }
  await writeFile(marker, "verified\n", { flag: "wx" });
  process.stdout.write(`prepared ${archive.name} ${archive.sha256}\n`);
}

const clangRoot = join(sourceRoot, "prebuilts", "clang", "ohos", "darwin-arm64", "llvm");
const currentClang = join(clangRoot, "lib", "clang", "current");
if (!await exists(currentClang)) {
  await symlink("15.0.4", currentClang);
}
process.stdout.write(`Prepared ${lock.archives.length} locked prebuilts in ${sourceRoot}\n`);

function validateArchive(archive) {
  if (!/^[0-9a-f]{64}$/.test(archive.sha256)) {
    throw new Error(`Invalid SHA-256 for ${archive.name}`);
  }
  if (!archive.path.startsWith("/") || archive.path.includes("..")) {
    throw new Error(`Unsafe archive path for ${archive.name}`);
  }
  if (archive.extractTo.startsWith("/") || archive.extractTo.split("/").includes("..")) {
    throw new Error(`Unsafe extraction path for ${archive.name}`);
  }
}

async function matchesHash(path, expected) {
  try {
    await access(path);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex") === expected;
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

async function run(command, args, timeout) {
  return execFileAsync(command, args, {
    cwd: sourceRoot,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
}
