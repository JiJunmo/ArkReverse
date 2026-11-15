import { execFile } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { packager } from "@electron/packager";
import { buildMacOSIcon } from "./build-macos-icon.mjs";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));
const outputRoot = resolve(process.env.ARKREVERSE_MAC_OUT || join(desktopRoot, "out"));
await mkdir(outputRoot, { recursive: true });
const temporaryRoot = await mkdtemp(join(outputRoot, ".package-"));
const applicationStage = join(temporaryRoot, "application");
const runtimeStage = join(temporaryRoot, "analysis-runtime");
const webStage = join(temporaryRoot, "web");
try {
  const icon = await buildMacOSIcon();
  await prepareProductionStage(applicationStage);
  await prepareAnalysisRuntime(runtimeStage);
  await cp(join(desktopRoot, "../workbench/web"), webStage,
    { recursive: true, filter: input => !input.endsWith(".test.js") });
  const outputPaths = await packager({
    dir: applicationStage,
    out: join(temporaryRoot, "packaged"),
    overwrite: true,
    platform: "darwin",
    arch: "arm64",
    electronVersion: "45.0.0",
    name: "ArkReverse",
    executableName: "ArkReverse",
    appBundleId: "com.arkreverse.desktop",
    appCategoryType: "public.app-category.developer-tools",
    icon,
    asar: true,
    prune: false,
    ...(process.env.ARKREVERSE_ELECTRON_ZIP_DIR === undefined ? {}
      : { electronZipDir: process.env.ARKREVERSE_ELECTRON_ZIP_DIR }),
    extraResource: [webStage, runtimeStage],
  });

  if (outputPaths.length !== 1) throw new Error(`Expected one macOS package, received ${outputPaths.length}`);
  const appPath = join(outputPaths[0], "ArkReverse.app");
  const launcher = join(appPath, "Contents", "MacOS", "arkreverse-mcp");
  await writeFile(launcher, '#!/bin/sh\nset -eu\nARKREVERSE_BIN_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexport ELECTRON_RUN_AS_NODE=1\nexec "$ARKREVERSE_BIN_DIR/ArkReverse" "$ARKREVERSE_BIN_DIR/../Resources/analysis-runtime/desktop/headless/main.js" "$@"\n', { mode: 0o755 });
  await access(join(appPath, "Contents", "MacOS", "ArkReverse"));
  await access(join(appPath, "Contents", "Resources", "web", "index.html"));
  await access(join(appPath, "Contents", "Resources", "analysis-runtime", "scripts", "workers",
    "project-analysis-stage-worker.mjs"));
  await access(join(appPath, "Contents", "Resources", "analysis-runtime", "packages", "sir", "dist", "src",
    "raw-sir-build-worker.js"));
  await access(join(appPath, "Contents", "Resources", "analysis-runtime", "native", "bin",
    "arkr-raw-inspect"), constants.X_OK);
  await promisify(execFile)("codesign", ["--force", "--deep", "--sign", "-", appPath]);
  await promisify(execFile)("codesign", ["--verify", "--deep", "--strict", appPath]);
  const destination = join(outputRoot, "ArkReverse-darwin-arm64");
  const backup = join(temporaryRoot, "previous-package"); let hadPrevious = false;
  try { await rename(destination, backup); hadPrevious = true; }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  try { await rename(outputPaths[0], destination); }
  catch (error) { if (hadPrevious) await rename(backup, destination); throw error; }
  await rm(backup, { recursive: true, force: true });
  process.stdout.write(`ArkReverse macOS application: ${join(destination, "ArkReverse.app")}\n`);
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

async function prepareProductionStage(target) {
  await mkdir(target, { recursive: true });
  const desktopManifest = JSON.parse(await readFile(join(desktopRoot, "package.json"), "utf8"));
  const workspaceDependencies = Object.keys(desktopManifest.dependencies ?? {})
    .filter((name) => name.startsWith("@arkreverse/"));
  delete desktopManifest.devDependencies;
  delete desktopManifest.scripts;
  delete desktopManifest.files;
  await writeFile(join(target, "package.json"), `${JSON.stringify(desktopManifest, null, 2)}\n`);
  await copyRuntimeDist(desktopRoot, target);

  const packages = await collectWorkspaceDependencyClosure(workspaceDependencies);
  for (const entry of packages)
    await copyRuntimePackage(entry.source, join(target, "node_modules", "@arkreverse", entry.shortName));
  await copyExternalProductionDependencies(packages, join(target, "node_modules"));
  await validateWorkspaceDependencyClosure(join(target, "node_modules"), packages);
}

async function prepareAnalysisRuntime(target) {
  const scriptNames = [
    "assemble-application-cfg-snapshot.mjs",
    "extract-module-bindings.mjs",
    "build-recovery-context.mjs",
    "render-javascript-project.mjs",
    "index-raw-shards.mjs",
    "index-source-mappings.mjs",
  ];
  await mkdir(join(target, "scripts", "workers"), { recursive: true });
  await cp(join(workspaceRoot, "scripts", "workers", "project-analysis-stage-worker.mjs"),
    join(target, "scripts", "workers", "project-analysis-stage-worker.mjs"));
  for (const name of scriptNames) await cp(join(workspaceRoot, "scripts", name), join(target, "scripts", name));

  const runtimeRoots = [
    "@arkreverse/abckit", "@arkreverse/application", "@arkreverse/index", "@arkreverse/ingest",
    "@arkreverse/printer", "@arkreverse/recover", "@arkreverse/result", "@arkreverse/sir", "@arkreverse/storage",
    "@arkreverse/mcp-server",
  ];
  const packages = await collectWorkspaceDependencyClosure(runtimeRoots);
  for (const entry of packages) {
    await copyRuntimePackage(entry.source, join(target, "packages", entry.directory));
    await copyRuntimePackage(entry.source, join(target, "node_modules", "@arkreverse", entry.shortName));
  }
  await copyExternalProductionDependencies(packages, join(target, "node_modules"));
  await validateWorkspaceDependencyClosure(join(target, "node_modules"), packages);
  await cp(join(desktopRoot, "dist", "src", "headless"), join(target, "desktop", "headless"), { recursive: true });
  await cp(join(desktopRoot, "dist", "src", "shared"), join(target, "desktop", "shared"), { recursive: true });

  // The profile is the source of truth for the rule bundle shipped with the runtime.
  const registry = JSON.parse(await readFile(join(workspaceRoot, "profiles", "registry.json"), "utf8"));
  const recoverySources = new Set();
  for (const profilePath of registry.profiles) {
    const profile = JSON.parse(await readFile(join(workspaceRoot, "profiles", profilePath), "utf8"));
    for (const relative of profile.components.recoveryRules.paths) recoverySources.add(relative);
  }
  for (const relative of recoverySources) {
    const destination = join(target, relative);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(workspaceRoot, relative), destination);
  }
  await cp(join(workspaceRoot, "profiles"), join(target, "profiles"), { recursive: true });
  await mkdir(join(target, "toolchains"), { recursive: true });
  await cp(join(workspaceRoot, "toolchains", "manifest.lock.xml"), join(target, "toolchains", "manifest.lock.xml"));

  const bin = join(target, "native", "bin");
  const lib = join(target, "native", "lib");
  await mkdir(bin, { recursive: true });
  await cp(await findNativeBackend("arkr-raw-inspect"), join(bin, "arkr-raw-inspect"));
  await cp(await findNativeBackend("arkr-abckit-inspect"), join(bin, "arkr-abckit-inspect"));
  await cp(join(workspaceRoot, "artifacts", "sdk", "openharmony-7.0-release-p0", "darwin-arm64", "lib"),
    lib, { recursive: true });
  await cp(await findDisassembler(), join(bin, "ark_disasm"));
}

async function findNativeBackend(name) {
  const candidates = [
    join(workspaceRoot, "build", "release", "native", name),
    join(workspaceRoot, "build", "dev", "native", name),
    join(workspaceRoot, "artifacts", "sdk", "openharmony-7.0-release-p0", "darwin-arm64", "bin", name),
  ];
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; }
    catch (error) { if (error?.code !== "ENOENT" && error?.code !== "EACCES") throw error; }
  }
  throw new Error(`${name} is required to package the macOS analysis runtime`);
}

async function copyRuntimePackage(source, destination) {
  await mkdir(destination, { recursive: true });
  await cp(join(source, "package.json"), join(destination, "package.json"));
  await copyRuntimeDist(source, destination);
}

async function copyRuntimeDist(source, destination) {
  const tests = join(source, "dist", "test");
  await cp(join(source, "dist"), join(destination, "dist"), { recursive: true, filter: input => input !== tests });
}

async function collectWorkspaceDependencyClosure(rootNames) {
  const catalog = await readWorkspacePackageCatalog();
  const selected = new Map();
  const visit = (name) => {
    if (selected.has(name)) return;
    const entry = catalog.get(name);
    if (entry === undefined) throw new Error(`Workspace package required for desktop runtime was not found: ${name}`);
    selected.set(name, entry);
    for (const dependency of Object.keys(entry.manifest.dependencies ?? {})) {
      if (dependency.startsWith("@arkreverse/")) visit(dependency);
    }
  };
  for (const name of rootNames) visit(name);
  return [...selected.values()].sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
}

async function readWorkspacePackageCatalog() {
  const packagesRoot = join(workspaceRoot, "packages");
  const catalog = new Map();
  for (const entry of await readdir(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const source = join(packagesRoot, entry.name);
    let manifest;
    try { manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8")); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    if (typeof manifest.name !== "string" || !manifest.name.startsWith("@arkreverse/")) continue;
    catalog.set(manifest.name, {
      directory: entry.name,
      manifest,
      shortName: manifest.name.slice("@arkreverse/".length),
      source,
    });
  }
  return catalog;
}

async function validateWorkspaceDependencyClosure(nodeModulesRoot, packages) {
  const packagedNames = new Set(packages.map((entry) => entry.manifest.name));
  for (const entry of packages) {
    for (const dependency of Object.keys(entry.manifest.dependencies ?? {})) {
      if (dependency.startsWith("@arkreverse/") && !packagedNames.has(dependency))
        throw new Error(`Packaged runtime dependency is incomplete: ${entry.manifest.name} -> ${dependency}`);
      await access(join(nodeModulesRoot, ...dependency.split("/"), "package.json"));
    }
  }
}

/** Collect production dependencies from their installed manifests, without development-directory symlinks. */
async function copyExternalProductionDependencies(packages, nodeModulesRoot) {
  const versions = new Map();
  const visit = async (manifest, source) => {
    const require = createRequire(join(source, "package.json"));
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      if (name.startsWith("@arkreverse/")) continue;
      // SDK packages may deliberately hide package.json behind exports. Packaging needs the
      // installed manifest, not a public JS subpath; follow Node's dependency search directories.
      let manifestPath;
      for (const directory of require.resolve.paths(name) ?? []) {
        const candidate = join(directory, ...name.split("/"), "package.json");
        try { await access(candidate); manifestPath = candidate; break; }
        catch (error) { if (error?.code !== "ENOENT") throw error; }
      }
      if (manifestPath === undefined) throw new Error(`Cannot locate production dependency manifest: ${name}`);
      const dependency = JSON.parse(await readFile(manifestPath, "utf8"));
      const prior = versions.get(name);
      if (prior !== undefined) {
        if (prior !== dependency.version) throw new Error(`Conflicting packaged dependency versions: ${name}`);
        continue;
      }
      versions.set(name, dependency.version);
      const destination = join(nodeModulesRoot, ...name.split("/"));
      await cp(dirname(manifestPath), destination, { recursive: true, dereference: true,
        filter: path => path === dirname(manifestPath) || !path.slice(dirname(manifestPath).length + 1).split("/").includes("node_modules") });
      await visit(dependency, dirname(manifestPath));
    }
  };
  for (const entry of packages) await visit(entry.manifest, entry.source);
}

async function findDisassembler() {
  const candidates = [
    join(workspaceRoot, "artifacts", "sdk", "openharmony-7.0-release-p0", "darwin-arm64", "bin", "ark_disasm"),
    join(workspaceRoot, "artifacts", "toolchains", "openharmony-7.0-release-p0", "src", "out", "mac_arm64.release",
      "arkcompiler", "runtime_core", "ark_disasm"),
    "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/ark_disasm",
  ];
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; }
    catch (error) { if (error?.code !== "ENOENT" && error?.code !== "EACCES") throw error; }
  }
  throw new Error("ark_disasm is required to package the macOS analysis runtime");
}
