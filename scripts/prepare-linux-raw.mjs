import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const workspace = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(process.argv[2] ?? join(workspace, "artifacts", "toolchains", "linux-raw"));
const lock = await readFile(join(workspace, "toolchains", "manifest.lock.xml"), "utf8");
await mkdir(root, { recursive: true });

await Promise.all([
  ["arkcompiler_runtime_core", "runtime_core"],
  ["third_party_bounds_checking_function", "bounds"],
  ["third_party_json", "json"],
  ["third_party_zlib", "zlib"],
].map(async ([project, directory]) => {
  const match = [...lock.matchAll(/<project\s+([^>]+)>/g)].find((item) => item[1].includes(`name="${project}"`));
  const revision = match?.[1].match(/\brevision="([0-9a-f]{40})"/)?.[1];
  if (!revision) throw new Error(`Missing locked revision for ${project}`);
  const destination = join(root, directory);
  if (await exists(destination)) {
    if ((await readFile(join(destination, ".revision"), "utf8")).trim() !== revision)
      throw new Error(`Source revision differs from lock: ${destination}`);
    return;
  }

  const temporary = await mkdtemp(join(root, `.fetch-${directory}-`));
  try {
    const archive = join(temporary, "source.tar.gz");
    await run("curl", ["--fail", "--silent", "--show-error", "--location", "--retry", "2", "--output", archive,
      `https://codeload.github.com/openharmony/${project}/tar.gz/${revision}`], { timeout: 180_000 });
    const contents = join(temporary, "contents");
    await mkdir(contents);
    await run("tar", ["-xf", archive, "--strip-components=1", "-C", contents]);
    await writeFile(join(contents, ".revision"), `${revision}\n`);
    try { await rename(contents, destination); }
    catch (error) {
      if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
      if ((await readFile(join(destination, ".revision"), "utf8")).trim() !== revision) throw error;
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
}));

process.stdout.write(`Linux Raw sources ready at ${root}\n`);

async function exists(path) {
  try { await access(path); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
