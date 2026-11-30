import { access, cp, lstat, mkdir, readFile, readdir, readlink, symlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createRequire } from "node:module";

/** Preserve each installed dependency version and its resolution context, including hidden package.json exports. */
export async function copyExternalProductionDependencies(packages, nodeModulesRoot) {
  const copied = new Map();
  async function alias(path, destination, keepExisting = false) {
    await mkdir(dirname(path), { recursive: true });
    const target = relative(dirname(path), destination);
    try {
      const info = await lstat(path);
      if (keepExisting || info.isSymbolicLink() && await readlink(path) === target) return;
      throw new Error(`Conflicting dependency alias: ${path}`);
    } catch (error) { if (error?.code !== "ENOENT") throw error; }
    await symlink(target, path, "dir");
  }
  async function visit(manifest, source, owner) {
    const require = createRequire(join(source, "package.json"));
    const dependencies = { ...manifest.peerDependencies, ...manifest.optionalDependencies, ...manifest.dependencies };
    for (const name of Object.keys(dependencies)) {
      if (name.startsWith("@arkreverse/")) continue;
      let manifestPath;
      for (const directory of require.resolve.paths(name) ?? []) {
        const candidate = join(directory, ...name.split("/"), "package.json");
        try { await access(candidate); manifestPath = candidate; break; }
        catch (error) { if (error?.code !== "ENOENT") throw error; }
      }
      if (!manifestPath) {
        if (manifest.optionalDependencies?.[name] || manifest.peerDependenciesMeta?.[name]?.optional) continue;
        throw new Error(`Cannot locate production dependency: ${manifest.name} -> ${name}`);
      }
      const dependency = JSON.parse(await readFile(manifestPath, "utf8"));
      const key = `${name}@${dependency.version}`;
      let destination = copied.get(key);
      if (!destination) {
        destination = join(nodeModulesRoot, ".arkreverse-external", key.replaceAll("/", "+"), "node_modules", ...name.split("/"));
        copied.set(key, destination);
        await mkdir(dirname(destination), { recursive: true });
        const packageRoot = dirname(manifestPath);
        await cp(packageRoot, destination, { recursive: true, dereference: true,
          // Published bundles can contain dist/node_modules chunks referenced by relative imports.
          // Exclude only the installer's top-level dependency directory.
          filter: path => path === packageRoot || path.slice(packageRoot.length + 1).split("/")[0] !== "node_modules" });
        await visit(dependency, packageRoot, destination);
      }
      await alias(join(owner, "node_modules", ...name.split("/")), destination);
      // Standalone runtime entry points can resolve direct dependencies from the runtime root.
      await alias(join(nodeModulesRoot, ...name.split("/")), destination, true);
    }
  }
  for (const entry of packages) {
    const destination = join(nodeModulesRoot, "@arkreverse", entry.shortName);
    await visit(entry.manifest, entry.source, destination);
    const standalone = join(dirname(nodeModulesRoot), "packages", entry.directory);
    try { await access(join(standalone, "package.json")); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    await visit(entry.manifest, entry.source, standalone);
  }
}

export async function collectWorkspaceDependencyClosure(workspaceRoot, rootNames) {
  const catalog = await readWorkspacePackageCatalog(workspaceRoot);
  const selected = new Map();
  const visit = (name) => {
    if (selected.has(name)) return;
    const entry = catalog.get(name);
    if (entry === undefined) throw new Error(`Workspace package required for packaging was not found: ${name}`);
    selected.set(name, entry);
    for (const dependency of Object.keys(entry.manifest.dependencies ?? {})) {
      if (dependency.startsWith("@arkreverse/")) visit(dependency);
    }
  };
  for (const name of rootNames) visit(name);
  return [...selected.values()].sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
}

async function readWorkspacePackageCatalog(workspaceRoot) {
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

export async function validateWorkspaceDependencyClosure(nodeModulesRoot, packages) {
  const packagedNames = new Set(packages.map((entry) => entry.manifest.name));
  for (const entry of packages) {
    for (const dependency of Object.keys(entry.manifest.dependencies ?? {})) {
      if (dependency.startsWith("@arkreverse/") && !packagedNames.has(dependency))
        throw new Error(`Packaged runtime dependency is incomplete: ${entry.manifest.name} -> ${dependency}`);
      await access(join(nodeModulesRoot, ...dependency.split("/"), "package.json"));
    }
  }
}
