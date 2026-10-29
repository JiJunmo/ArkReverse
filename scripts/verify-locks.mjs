import { readFile } from "node:fs/promises";

const manifest = await readFile(new URL("../toolchains/manifest.lock.xml", import.meta.url), "utf8");
const dependencies = JSON.parse(
  await readFile(new URL("../toolchains/dependencies.lock.json", import.meta.url), "utf8"),
);
const prebuilts = JSON.parse(
  await readFile(new URL("../toolchains/prebuilts.lock.json", import.meta.url), "utf8"),
);
const linuxPrebuilts = JSON.parse(
  await readFile(new URL("../toolchains/prebuilts.linux-x86_64.lock.json", import.meta.url), "utf8"),
);
const errors = [];
const projects = [];

for (const match of manifest.matchAll(/<project\s+([^>]+)>?/g)) {
  const attributes = new Map();
  const raw = match[1] ?? "";
  for (const attribute of raw.matchAll(/([A-Za-z0-9_-]+)="([^"]*)"/g)) {
    if (attribute[1] !== undefined && attribute[2] !== undefined) {
      attributes.set(attribute[1], attribute[2]);
    }
  }
  projects.push(attributes);
}

if (projects.length === 0) errors.push("manifest has no projects");
const paths = new Set();
for (const project of projects) {
  const path = project.get("path");
  const revision = project.get("revision");
  if (path === undefined) errors.push("project without path");
  else if (paths.has(path)) errors.push(`duplicate project path: ${path}`);
  else paths.add(path);
  if (revision === undefined || !/^[0-9a-f]{40}$/.test(revision)) {
    errors.push(`non-immutable revision for ${path ?? "unknown"}: ${revision ?? "missing"}`);
  }
}

for (const [name, expected] of Object.entries(dependencies.keyProjects ?? {})) {
  const project = projects.find((item) => item.get("name") === name);
  if (project === undefined) errors.push(`key project missing from manifest: ${name}`);
  else if (project.get("revision") !== expected) errors.push(`key project mismatch: ${name}`);
}

if (dependencies.status !== "macos-arm64-current-scope-verified") {
  errors.push(`unexpected dependency status: ${String(dependencies.status)}`);
}

if (prebuilts.baselineId !== dependencies.baselineId) {
  errors.push("prebuilt lock baseline does not match dependency lock");
}
if (prebuilts.host !== "darwin-arm64") errors.push("unexpected prebuilt host");
if (!Array.isArray(prebuilts.archives) || prebuilts.archives.length !== 5) {
  errors.push("darwin-arm64 prebuilt lock must contain five archives");
} else {
  const archiveNames = new Set();
  for (const archive of prebuilts.archives) {
    if (archiveNames.has(archive.name)) errors.push(`duplicate prebuilt: ${archive.name}`);
    archiveNames.add(archive.name);
    if (!/^[0-9a-f]{64}$/.test(archive.sha256 ?? "")) {
      errors.push(`invalid prebuilt SHA-256: ${archive.name}`);
    }
    if (!String(archive.path ?? "").startsWith("/")) {
      errors.push(`invalid prebuilt path: ${archive.name}`);
    }
  }
}

if (linuxPrebuilts.baselineId !== dependencies.baselineId) {
  errors.push("Linux prebuilt lock baseline does not match dependency lock");
}
if (linuxPrebuilts.host !== "linux-x86_64") errors.push("unexpected Linux prebuilt host");
if (!Array.isArray(linuxPrebuilts.archives) || linuxPrebuilts.archives.length !== 5) {
  errors.push("linux-x86_64 prebuilt lock must contain five archives");
} else {
  const archiveNames = new Set();
  for (const archive of linuxPrebuilts.archives) {
    if (archiveNames.has(archive.name)) errors.push(`duplicate Linux prebuilt: ${archive.name}`);
    archiveNames.add(archive.name);
    if (!/^[0-9a-f]{64}$/.test(archive.sha256 ?? "")) {
      errors.push(`invalid Linux prebuilt SHA-256: ${archive.name}`);
    }
  }
}

if (errors.length > 0) {
  process.stderr.write(`${errors.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    `Toolchain locks are structurally valid (${projects.length} immutable projects, ${prebuilts.archives.length + linuxPrebuilts.archives.length} prebuilts).\n`,
  );
}
