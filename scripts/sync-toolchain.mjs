import { execFile } from "node:child_process";
import { mkdir, lstat, readFile, readlink, symlink } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const workspace = resolve(new URL("../", import.meta.url).pathname);
const sourceRoot = join(
  workspace,
  "artifacts",
  "toolchains",
  "openharmony-7.0-release-p0",
  "src",
);
const manifestPath = join(workspace, "toolchains", "manifest.lock.xml");
const manifest = await readFile(manifestPath, "utf8");
const remotes = new Map();
const projects = [];

for (const attributes of tags(manifest, "remote")) {
  remotes.set(required(attributes, "name"), required(attributes, "fetch"));
}
for (const attributes of tags(manifest, "project")) {
  const project = {
    name: required(attributes, "name"),
    path: required(attributes, "path"),
    remote: required(attributes, "remote"),
    commit: required(attributes, "revision"),
  };
  if (
    project.path.startsWith("/") ||
    project.path.split("/").some((segment) => segment === ".." || segment === "")
  ) {
    throw new Error(`Unsafe project path in lock: ${project.path}`);
  }
  if (!/^[0-9a-f]{40}$/.test(project.commit)) {
    throw new Error(`Non-immutable revision for ${project.path}`);
  }
  projects.push(project);
}

await mkdir(sourceRoot, { recursive: true });
await mapConcurrent(projects, 3, syncProject);
await createBuildLinks();
process.stdout.write(`Synced ${projects.length} immutable projects into ${sourceRoot}\n`);

async function syncProject(project) {
  const remoteBase = remotes.get(project.remote);
  if (remoteBase === undefined) throw new Error(`Unknown remote: ${project.remote}`);
  const remoteUrl = `${remoteBase.replace(/\/$/, "")}/${project.name}.git`;
  const destination = join(sourceRoot, project.path);
  const relativeDestination = relative(workspace, destination);
  await mkdir(dirname(destination), { recursive: true });

  if (!await exists(join(destination, ".git"))) {
    await mkdir(destination, { recursive: true });
    await runGit(["init"], destination);
    await runGit(["remote", "add", "origin", remoteUrl], destination);
  } else {
    const { stdout: actualRemote } = await runGit(["remote", "get-url", "origin"], destination);
    if (actualRemote.trim() !== remoteUrl) {
      throw new Error(`Remote mismatch for ${relativeDestination}: ${actualRemote.trim()}`);
    }
  }

  let head = "";
  try {
    ({ stdout: head } = await runGit(["rev-parse", "HEAD"], destination));
  } catch {
    // An initialized repository has no HEAD until the first checkout.
  }
  if (head.trim() !== project.commit) {
    await runGit(["fetch", "--depth=1", "--no-tags", "origin", project.commit], destination, 30 * 60_000);
    await runGit(["checkout", "--detach", project.commit], destination);
  }

  const { stdout: verifiedHead } = await runGit(["rev-parse", "HEAD"], destination);
  const { stdout: status } = await runGit(["status", "--porcelain"], destination);
  const allowedCaseCollisions = status.trim() !== "" &&
    process.platform === "darwin" &&
    project.path === "kernel/linux/patches" &&
    await isCaseCollisionOnly(status, destination);
  if (verifiedHead.trim() !== project.commit || (status.trim() !== "" && !allowedCaseCollisions)) {
    throw new Error(`Checkout verification failed for ${relativeDestination}`);
  }
  const state = allowedCaseCollisions ? "ready-with-case-collisions" : "ready";
  process.stdout.write(`${state} ${project.path} ${project.commit}\n`);
}

async function runGit(args, cwd, timeout = 120_000) {
  return execFileAsync("git", args, {
    cwd,
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" },
  });
}

async function createBuildLinks() {
  const links = [
    ["build/compile_script/ark.py", "ark.py"],
    ["build/compile_script/.gn", ".gn"],
    ["build/prebuilts_download/prebuilts_download.sh", "prebuilts_download.sh"],
  ];
  for (const [target, name] of links) {
    const linkPath = join(sourceRoot, name);
    if (await exists(linkPath)) {
      const stat = await lstat(linkPath);
      if (!stat.isSymbolicLink() || await readlink(linkPath) !== target) {
        throw new Error(`Unexpected existing build link: ${linkPath}`);
      }
      continue;
    }
    await symlink(target, linkPath);
  }
}

async function isCaseCollisionOnly(status, cwd) {
  const { stdout } = await runGit(["ls-tree", "-r", "--name-only", "HEAD"], cwd);
  const pathsByFoldedName = new Map();
  for (const path of stdout.split("\n").filter(Boolean)) {
    const key = path.toLocaleLowerCase("en-US");
    const paths = pathsByFoldedName.get(key) ?? [];
    paths.push(path);
    pathsByFoldedName.set(key, paths);
  }
  const collidingPaths = new Set(
    [...pathsByFoldedName.values()].filter((paths) => paths.length > 1).flat(),
  );
  const changedPaths = status.split("\n").filter(Boolean).map((line) => line.slice(3));
  return changedPaths.length > 0 && changedPaths.every((path) => collidingPaths.has(path));
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function tags(xml, tagName) {
  const values = [];
  const expression = new RegExp(`<${tagName}\\s+([^>]+?)(?:\\s*/)?>(?:\\s*)`, "g");
  for (const match of xml.matchAll(expression)) {
    const raw = match[1] ?? "";
    const attributes = new Map();
    for (const item of raw.matchAll(/([A-Za-z0-9_-]+)="([^"]*)"/g)) {
      if (item[1] !== undefined && item[2] !== undefined) attributes.set(item[1], item[2]);
    }
    values.push(attributes);
  }
  return values;
}

function required(attributes, name) {
  const value = attributes.get(name);
  if (value === undefined || value.length === 0) throw new Error(`Missing ${name}`);
  return value;
}

async function mapConcurrent(values, concurrency, operation) {
  let next = 0;
  async function worker() {
    while (next < values.length) {
      const index = next++;
      await operation(values[index]);
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, values.length) }, worker),
  );
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      `${failures.length} toolchain sync worker(s) failed`,
    );
  }
}
