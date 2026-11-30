import { access, cp, lstat, mkdir, readFile, readdir, readlink, symlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { createRequire } from "node:module";

/** Preserve each installed dependency version and its resolution context, including hidden package.json exports. */
export async function copyExternalProductionDependencies(packages, nodeModulesRoot) {
  if (process.platform === "win32") {
    await copyExternalProductionDependenciesWindows(packages, nodeModulesRoot);
    return;
  }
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
          filter: path => path === packageRoot || relative(packageRoot, path).split(sep)[0] !== "node_modules" });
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

/**
 * Windows cannot rely on unprivileged directory symlinks, and NTFS junctions embed absolute paths
 * that break when the packaged folder is moved or zipped. Materialize real directories instead:
 * hoist one version per package name into nodeModulesRoot and nest only conflicting versions.
 */
async function copyExternalProductionDependenciesWindows(packages, nodeModulesRoot) {
  const nodes = new Map();
  const rootDeps = new Map();

  async function resolveDeps(manifest, source) {
    const require = createRequire(join(source, "package.json"));
    const dependencies = { ...manifest.peerDependencies, ...manifest.optionalDependencies, ...manifest.dependencies };
    const resolved = new Map();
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
      resolved.set(name, key);
      if (!nodes.has(key)) {
        const packageRoot = dirname(manifestPath);
        const record = { key, name, version: dependency.version, packageRoot, deps: new Map() };
        nodes.set(key, record);
        record.deps = await resolveDeps(dependency, packageRoot);
      }
    }
    return resolved;
  }

  for (const entry of packages) {
    const resolved = await resolveDeps(entry.manifest, entry.source);
    rootDeps.set(entry.manifest.name, resolved);
  }

  // Hoist the first discovered version of each package name into nodeModulesRoot,
  // and track package names that have multiple distinct versions across the graph.
  const hoisted = new Map();
  const versionsByName = new Map();
  for (const record of nodes.values()) {
    if (!hoisted.has(record.name)) hoisted.set(record.name, record.key);
    let versions = versionsByName.get(record.name);
    if (!versions) { versions = new Set(); versionsByName.set(record.name, versions); }
    versions.add(record.version);
  }
  const multiVersionNames = new Set(
    [...versionsByName.entries()].filter(([, versions]) => versions.size > 1).map(([name]) => name),
  );

  async function copyPackageFiles(packageRoot, destination) {
    await mkdir(dirname(destination), { recursive: true });
    await cp(packageRoot, destination, {
      recursive: true,
      dereference: true,
      filter: (path) => path === packageRoot || relative(packageRoot, path).split(sep)[0] !== "node_modules",
    });
  }

  function visibleKey(scopeStack, name) {
    for (let index = scopeStack.length - 1; index >= 0; index -= 1) {
      const found = scopeStack[index].get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  async function ensureNestedDeps(ownerDir, deps, scopeStack, activeKeys, forceMultiVersion = false) {
    const localScope = new Map();
    const nextStack = [...scopeStack, localScope];
    // Pre-register any version we must nest inside ownerDir/node_modules so sibling lookups see it.
    const toMaterialize = [];
    for (const [name, key] of deps) {
      if (visibleKey(scopeStack, name) === key && !(forceMultiVersion && multiVersionNames.has(name))) continue;
      if (activeKeys.has(key)) continue;
      localScope.set(name, key);
      toMaterialize.push([name, key]);
    }
    for (const [name, key] of toMaterialize) {
      const record = nodes.get(key);
      const destination = join(ownerDir, "node_modules", ...name.split("/"));
      await copyPackageFiles(record.packageRoot, destination);
      const nextActive = new Set(activeKeys);
      nextActive.add(key);
      await ensureNestedDeps(destination, record.deps, nextStack, nextActive, false);
    }
  }

  // 1. Copy every hoisted package to nodeModulesRoot/<name>.
  for (const [name, key] of hoisted) {
    const record = nodes.get(key);
    await copyPackageFiles(record.packageRoot, join(nodeModulesRoot, ...name.split("/")));
  }

  // 2. For every hoisted package, nest any transitive dependency whose required version differs from hoisted.
  for (const [name, key] of hoisted) {
    const record = nodes.get(key);
    const ownerDir = join(nodeModulesRoot, ...name.split("/"));
    await ensureNestedDeps(ownerDir, record.deps, [hoisted], new Set([key]));
  }

  // 3. For every workspace package (both under node_modules/@arkreverse/* and standalone packages/*),
  //    nest any direct dependency whose version differs from hoisted or participates in a multi-version split.
  for (const entry of packages) {
    const deps = rootDeps.get(entry.manifest.name) ?? new Map();
    const installedDir = join(nodeModulesRoot, "@arkreverse", entry.shortName);
    await ensureNestedDeps(installedDir, deps, [hoisted], new Set(), true);
    const standaloneDir = join(dirname(nodeModulesRoot), "packages", entry.directory);
    try { await access(join(standaloneDir, "package.json")); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    await ensureNestedDeps(standaloneDir, deps, [hoisted], new Set(), true);
  }
}
