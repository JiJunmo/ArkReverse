import { access, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";
import { buildWindowsIcon } from "./build-windows-icon.mjs";
import { copyExternalProductionDependencies } from "./production-dependencies.mjs";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));
await mkdir(join(desktopRoot, "out"), { recursive: true });
const temporaryRoot = await mkdtemp(join(desktopRoot, "out", ".package-win32-"));
const applicationStage = join(temporaryRoot, "application");
const runtimeStage = join(temporaryRoot, "analysis-runtime");
const webStage = join(temporaryRoot, "web");
try {
  const icon = await buildWindowsIcon();
  await prepareProductionStage(applicationStage);
  await prepareAnalysisRuntime(runtimeStage);
  await cp(join(desktopRoot, "../workbench/web"), webStage,
    { recursive: true, filter: input => !input.endsWith(".test.js") });
  const outputPaths = await packager({
    dir: applicationStage,
    out: join(temporaryRoot, "packaged"),
    overwrite: true,
    platform: "win32",
    arch: "x64",
    electronVersion: "45.0.0",
    name: "ArkReverse",
    executableName: "ArkReverse",
    icon,
    asar: true,
    prune: false,
    ...(process.env.ARKREVERSE_ELECTRON_ZIP_DIR === undefined ? {}
      : { electronZipDir: process.env.ARKREVERSE_ELECTRON_ZIP_DIR }),
    extraResource: [webStage, runtimeStage],
  });

  if (outputPaths.length !== 1) throw new Error(`Expected one Windows package, received ${outputPaths.length}`);
  const appDir = outputPaths[0];
  const cmdLauncher = join(appDir, "arkreverse-mcp.cmd");
  await writeFile(
    cmdLauncher,
    '@echo off\r\nsetlocal\r\nset "ARKREVERSE_BIN_DIR=%~dp0"\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"%ARKREVERSE_BIN_DIR%ArkReverse.exe" "%ARKREVERSE_BIN_DIR%resources\\analysis-runtime\\desktop\\headless\\main.js" %*\r\nexit /b %ERRORLEVEL%\r\n',
  );
  await access(join(appDir, "ArkReverse.exe"), constants.F_OK);
  await access(join(appDir, "resources", "web", "index.html"), constants.F_OK);
  await access(join(appDir, "resources", "analysis-runtime", "scripts", "workers",
    "project-analysis-stage-worker.mjs"), constants.F_OK);
  await access(join(appDir, "resources", "analysis-runtime", "packages", "sir", "dist", "src",
    "raw-sir-build-worker.js"), constants.F_OK);
  await access(join(appDir, "resources", "analysis-runtime", "native", "bin",
    "arkr-raw-inspect.exe"), constants.F_OK);
  await access(join(appDir, "resources", "analysis-runtime", "packages", "security-agent",
    "plugin.json"), constants.F_OK);
  await access(join(appDir, "resources", "analysis-runtime", "packages", "security-agent",
    "dist", "src", "entry", "plugin-main.js"), constants.F_OK);
  await access(join(appDir, "resources", "analysis-runtime", "packages", "security-agent",
    "prompts", "system.md"), constants.F_OK);
  await access(join(appDir, "resources", "analysis-runtime", "packages", "security-agent",
    "web", "entry.js"), constants.F_OK);
  await access(join(appDir, "resources", "analysis-runtime", "packages", "security-agent",
    "web", "styles.css"), constants.F_OK);

  const destination = join(desktopRoot, "out", "ArkReverse-win32-x64");
  const backup = join(temporaryRoot, "previous-package");
  let hadPrevious = false;
  try { await rename(destination, backup); hadPrevious = true; }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  try { await rename(appDir, destination); }
  catch (error) { if (hadPrevious) await rename(backup, destination); throw error; }
  await rm(backup, { recursive: true, force: true });
  process.stdout.write(`ArkReverse Windows application: ${join(destination, "ArkReverse.exe")}\n`);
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
    "@arkreverse/abckit", "@arkreverse/api-assets", "@arkreverse/application", "@arkreverse/index", "@arkreverse/ingest",
    "@arkreverse/printer", "@arkreverse/recover", "@arkreverse/result", "@arkreverse/sir", "@arkreverse/storage",
    "@arkreverse/mcp-server", "@arkreverse/plugin-sdk", "@arkreverse/security-agent",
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
  for (const [plugin, assets] of [
    ["security-agent", ["plugin.json", "rules", "web"]],
    ["api-assets", ["plugin.json", "web"]],
  ]) {
    for (const asset of assets) {
      await cp(join(workspaceRoot, "packages", plugin, asset),
        join(target, "packages", plugin, asset), { recursive: true });
    }
  }
  await mkdir(join(target, "toolchains"), { recursive: true });
  await cp(join(workspaceRoot, "toolchains", "manifest.lock.xml"), join(target, "toolchains", "manifest.lock.xml"));

  const bin = join(target, "native", "bin");
  await mkdir(bin, { recursive: true });
  const rawWorker = await findNativeBackend("arkr-raw-inspect.exe");
  await cp(rawWorker, join(bin, "arkr-raw-inspect.exe"));
  await cp(rawWorker, join(bin, "arkr-raw-inspect"));
  const abckitWorker = await findOptionalNativeBackend("arkr-abckit-inspect.exe");
  if (abckitWorker !== undefined) {
    await cp(abckitWorker, join(bin, "arkr-abckit-inspect.exe"));
  }
  const disasm = await findOptionalNativeBackend("ark_disasm.exe");
  if (disasm !== undefined) {
    await cp(disasm, join(bin, "ark_disasm.exe"));
  }
}

async function findNativeBackend(name) {
  const found = await findOptionalNativeBackend(name);
  if (found !== undefined) return found;
  throw new Error(`${name} is required to package the Windows analysis runtime`);
}

async function findOptionalNativeBackend(name) {
  const candidates = [
    join(workspaceRoot, "build", "release", "native", name),
    join(workspaceRoot, "build", "dev", "native", name),
    join(workspaceRoot, "artifacts", "sdk", "openharmony-7.0-release-p0", "win32-x64", "bin", name),
  ];
  for (const candidate of candidates) {
    try { await access(candidate, constants.F_OK); return candidate; }
    catch (error) { if (error?.code !== "ENOENT" && error?.code !== "EACCES") throw error; }
  }
  return undefined;
}

async function copyRuntimePackage(source, destination) {
  await mkdir(destination, { recursive: true });
  await cp(join(source, "package.json"), join(destination, "package.json"));
  await copyRuntimeDist(source, destination);
  try { await cp(join(source, "prompts"), join(destination, "prompts"), { recursive: true }); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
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
