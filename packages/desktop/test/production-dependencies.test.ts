import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import test from "node:test";

test("production packaging preserves conflicting dependency versions and hidden manifests", async () => {
  const root = await mkdtemp(join(tmpdir(), "ark-production-deps-"));
  try {
    const module = await import(new URL("../../scripts/production-dependencies.mjs", import.meta.url).href);
    const nodeModules = join(root, "staged", "node_modules");
    const entries = [];
    for (const version of ["1.0.0", "2.0.0"]) {
      const shortName = `owner-${version[0]}`, source = join(root, shortName), destination = join(nodeModules, "@arkreverse", shortName);
      const dep = join(source, "node_modules", "fixture-queue");
      await mkdir(dep, { recursive: true }); await mkdir(destination, { recursive: true });
      const manifest = { name: `@arkreverse/${shortName}`, type: "module", dependencies: { "fixture-queue": version } };
      for (const owner of [source, destination]) await writeFile(join(owner, "package.json"), JSON.stringify(manifest));
      await writeFile(join(dep, "package.json"), JSON.stringify({ name: "fixture-queue", version, type: "module", exports: "./index.js" }));
      const bundled = join(dep, "dist", "node_modules", "bundled");
      await mkdir(bundled, { recursive: true });
      await writeFile(join(bundled, "package.json"), '{"type":"module"}');
      await writeFile(join(bundled, "index.js"), `export default ${JSON.stringify(version)};`);
      await writeFile(join(dep, "index.js"), 'export { default } from "./dist/node_modules/bundled/index.js";');
      await writeFile(join(destination, "index.js"), 'export { default } from "fixture-queue";');
      entries.push({ shortName, directory: shortName, source, manifest });
    }
    await module.copyExternalProductionDependencies(entries, nodeModules);
    for (const [index, version] of ["1.0.0", "2.0.0"].entries()) {
      const file = join(nodeModules, "@arkreverse", `owner-${index + 1}`, "index.js");
      assert.equal((await import(pathToFileURL(file).href)).default, version);
      const manifest = JSON.parse(await readFile(join(nodeModules, "@arkreverse", `owner-${index + 1}`, "node_modules", "fixture-queue", "package.json"), "utf8"));
      assert.equal(manifest.version, version);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
