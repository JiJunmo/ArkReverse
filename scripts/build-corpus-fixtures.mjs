#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestDirectory = resolve(workspace, "fixtures/corpus");
const outputDirectory = resolve(workspace, "artifacts/fixtures/corpus");
const recipePath = resolve(manifestDirectory, "recipes/es2abc-merge-esm-beta3-v1.json");
const recipe = JSON.parse(await readFile(recipePath, "utf8"));
const compiler = await controlledPath(recipe.executable);

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error(`The controlled corpus profile requires macOS arm64; received ${process.platform}-${process.arch}`);
}

await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
const names = (await readdir(manifestDirectory)).filter((name) => /^\d{2}-[a-z0-9-]+\.json$/.test(name)).sort();
if (names.length !== 12) throw new Error(`Expected exactly 12 controlled feature manifests, found ${names.length}.`);

const fixtures = [];
for (const name of names) {
  const manifestPath = resolve(manifestDirectory, name);
  const manifestBytes = await readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  validateManifest(manifest, basename(name, ".json"));
  const sources = Array.isArray(manifest.sources) ? manifest.sources : [{
    path: manifest.source,
    recordName: manifest.fixtureId,
    pinnedAbc: manifest.pinnedAbc,
    entry: true,
  }];
  const compiled = [];
  for (const source of sources) {
    const sourcePath = await controlledPath(source.path);
    const outputPath = resolveContained(workspace, source.pinnedAbc);
    await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
    const mergePath = resolve(outputDirectory, `${manifest.fixtureId}-${safeName(source.recordName)}.merge.txt`);
    const mergeLine = `${sourcePath};${source.recordName};esm;${basename(sourcePath)};entry;false;js\n`;
    await writeFile(mergePath, mergeLine, "utf8");
    const temporaryOutput = `${outputPath}.tmp-${process.pid}`;
    const argv = ["--module", "--merge-abc", "--target-api-sub-version=beta3",
      `--output=${temporaryOutput}`, `@${mergePath}`];
    const result = spawnSync(compiler, argv, {
      cwd: workspace,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" },
    });
    if (result.error !== undefined || result.status !== 0) {
      await rm(temporaryOutput, { force: true });
      throw new Error(`es2abc failed for ${manifest.fixtureId}/${source.recordName}: ${result.error?.message ??
        (result.stderr || result.stdout).trim()}`);
    }
    await rename(temporaryOutput, outputPath);
    const [sourceBytes, abcBytes] = await Promise.all([readFile(sourcePath), readFile(outputPath)]);
    compiled.push({
      recordName: source.recordName,
      entry: source.entry === true,
      source: relative(workspace, sourcePath),
      sourceSha256: sha256(sourceBytes),
      abc: relative(workspace, outputPath),
      abcSha256: sha256(abcBytes),
      mergeInput: relative(workspace, mergePath),
      argv: argv.map((value) => value === `--output=${temporaryOutput}` ? `--output=${relative(workspace, outputPath)}` :
        value === `@${mergePath}` ? `@${relative(workspace, mergePath)}` : value),
    });
  }
  fixtures.push({
    fixtureId: manifest.fixtureId,
    category: manifest.category,
    requiredCapabilities: manifest.requiredCapabilities,
    expectedRecovery: manifest.expectedRecovery,
    manifest: relative(workspace, manifestPath),
    manifestSha256: sha256(manifestBytes),
    sources: compiled,
  });
  process.stdout.write(`${manifest.fixtureId}: ${compiled.length} source module(s)\n`);
}

const compilerBytes = await readFile(compiler);
const unsigned = {
  schemaVersion: 1,
  kind: "controlled-corpus-build",
  canonicalization: "canonical-json-v1",
  profileId: recipe.profileId,
  recipeId: recipe.recipeId,
  recipeSha256: sha256(await readFile(recipePath)),
  compiler: relative(workspace, compiler),
  compilerSha256: sha256(compilerBytes),
  platform: `${process.platform}-${process.arch}`,
  fixtures,
};
const buildManifest = { ...unsigned, buildId: hashCanonical(unsigned) };
await writeAtomic(resolve(outputDirectory, "build-manifest.json"), `${JSON.stringify(buildManifest, null, 2)}\n`);
process.stdout.write(`buildId: ${buildManifest.buildId}\n`);

function validateManifest(value, fixtureId) {
  const failureStages = ["decompile", "target_compile", "node_trace", "ark_trace", "multi_abc_context"];
  if (value?.schemaVersion !== 1 || value.fixtureId !== fixtureId || value.trust !== "repository-controlled" ||
      value.profileId !== recipe.profileId || value.compilerRecipe !== recipe.recipeId ||
      typeof value.category !== "string" || !Array.isArray(value.requiredCapabilities) ||
      !["pending", "verified", "known-gap"].includes(value.expectedRecovery) ||
      (value.expectedRecovery === "verified" && value.expectedFailureStage !== undefined) ||
      (value.expectedRecovery === "known-gap" && !failureStages.includes(value.expectedFailureStage)) ||
      typeof value.source !== "string" || typeof value.pinnedAbc !== "string" ||
      typeof value.expectedTrace !== "string" || !Array.isArray(value.cases) || value.cases.length === 0) {
    throw new Error(`Invalid controlled corpus manifest: ${fixtureId}`);
  }
  if (new Set(value.cases.map((item) => item.caseId)).size !== value.cases.length)
    throw new Error(`Duplicate case ID in ${fixtureId}.`);
  if (Array.isArray(value.sources)) {
    if (value.sources.length < 2 || value.sources.filter((item) => item.entry === true).length !== 1 ||
        value.sources.some((item) => typeof item.path !== "string" || typeof item.recordName !== "string" ||
          typeof item.pinnedAbc !== "string")) throw new Error(`Invalid source set in ${fixtureId}.`);
  }
}

async function controlledPath(path) {
  const candidate = await realpath(resolveContained(workspace, path));
  resolveContained(workspace, relative(workspace, candidate));
  return candidate;
}

function resolveContained(root, path) {
  const candidate = resolve(root, path);
  const rel = relative(root, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Corpus path escapes workspace: ${path}`);
  return candidate;
}

function safeName(value) { return String(value).replace(/[^A-Za-z0-9_.-]/g, "_"); }
function sha256(value) { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
function canonical(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}
function hashCanonical(value) { return sha256(Buffer.from(canonical(value))); }
async function writeAtomic(path, text) {
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, text, "utf8");
  await rename(temporary, path);
}
