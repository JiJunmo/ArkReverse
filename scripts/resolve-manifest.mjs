import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const rawArgs = process.argv.slice(2);
const manifestPaths = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
if (manifestPaths.length === 0) {
  process.stderr.write("Usage: pnpm manifest:resolve -- <manifest.xml> [...]\n");
  process.exit(2);
}

const remotes = new Map();
const projects = [];
for (const manifestPath of manifestPaths) {
  const xml = await readFile(manifestPath, "utf8");
  for (const attributes of tags(xml, "remote")) {
    const name = required(attributes, "name", manifestPath);
    remotes.set(name, required(attributes, "fetch", manifestPath));
  }
  for (const attributes of tags(xml, "project")) {
    projects.push({
      name: required(attributes, "name", manifestPath),
      path: required(attributes, "path", manifestPath),
      remote: required(attributes, "remote", manifestPath),
      revision: required(attributes, "revision", manifestPath),
    });
  }
}

const duplicatePaths = projects
  .map((project) => project.path)
  .filter((path, index, all) => all.indexOf(path) !== index);
if (duplicatePaths.length > 0) {
  throw new Error(`Duplicate project paths: ${duplicatePaths.join(", ")}`);
}

const resolved = await mapConcurrent(projects, 4, async (project) => {
  const base = remotes.get(project.remote);
  if (base === undefined) {
    throw new Error(`Unknown remote ${project.remote} for ${project.name}`);
  }
  const url = `${base.replace(/\/$/, "")}/${project.name}.git`;
  const commit = /^[0-9a-f]{40}$/i.test(project.revision)
    ? project.revision.toLowerCase()
    : await resolveRevision(url, project.revision);
  process.stderr.write(`resolved ${project.path} ${project.revision} -> ${commit}\n`);
  return { ...project, url, commit };
});

process.stdout.write(`${JSON.stringify({ schemaVersion: 1, projects: resolved }, null, 2)}\n`);

async function resolveRevision(url, revision) {
  const candidates = [`refs/heads/${revision}`, `refs/tags/${revision}`];
  for (const candidate of candidates) {
    try {
      const { stdout } = await execFileAsync("git", ["ls-remote", url, candidate], {
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      });
      const line = stdout.trim().split("\n").find(Boolean);
      const commit = line?.split(/\s+/)[0];
      if (commit !== undefined && /^[0-9a-f]{40}$/i.test(commit)) {
        return commit.toLowerCase();
      }
    } catch (error) {
      process.stderr.write(`lookup failed ${url} ${candidate}: ${String(error)}\n`);
    }
  }
  throw new Error(`Cannot resolve ${url} at ${revision}`);
}

function tags(xml, tagName) {
  const values = [];
  const expression = new RegExp(`<${tagName}\\s+([^>]+?)(?:\\s*/)?>(?:\\s*)`, "g");
  for (const match of xml.matchAll(expression)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const attributes = new Map();
    for (const item of raw.matchAll(/([A-Za-z0-9_-]+)="([^"]*)"/g)) {
      if (item[1] !== undefined && item[2] !== undefined) {
        attributes.set(item[1], item[2]);
      }
    }
    values.push(attributes);
  }
  return values;
}

function required(attributes, name, source) {
  const value = attributes.get(name);
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing ${name} in ${source}`);
  }
  return value;
}

async function mapConcurrent(values, concurrency, operation) {
  const output = new Array(values.length);
  let next = 0;
  async function worker() {
    while (next < values.length) {
      const index = next++;
      output[index] = await operation(values[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker));
  return output;
}
