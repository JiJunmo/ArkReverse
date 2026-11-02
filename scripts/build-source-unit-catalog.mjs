#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { buildSourceUnitCatalog } from "../packages/source/dist/src/index.js";

const options = parseArguments(process.argv.slice(2));
const rawPath = resolve(options.rawManifest);
const contextPath = resolve(options.context);
const outputPath = resolve(options.output);
const [raw, context] = await Promise.all([readJson(rawPath), readJson(contextPath)]);
validateInputs(raw, context, rawPath, contextPath);

const catalog = buildSourceUnitCatalog({
  artifactId: raw.artifact.artifactId,
  rawSnapshotId: raw.snapshotId,
  recoveryContextId: context.contextId,
  classes: raw.classes,
  functions: raw.functions,
  context,
});
await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
await writeFile(outputPath, `${JSON.stringify(catalog)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({
  output: relative(process.cwd(), outputPath),
  catalogId: catalog.catalogId,
  status: catalog.status,
  enumerationComplete: catalog.enumerationComplete,
  counts: catalog.counts,
})}\n`);

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function validateInputs(raw, context, rawPath, contextPath) {
  if (raw?.schemaVersion !== 1 || raw?.kind !== "raw-snapshot-shard-set" ||
      typeof raw?.snapshotId !== "string" || typeof raw?.artifact?.artifactId !== "string" ||
      !Array.isArray(raw?.classes) || !Array.isArray(raw?.functions)) {
    throw new Error(`Expected a raw-snapshot-shard-set v1 manifest: ${rawPath}`);
  }
  if (context?.schemaVersion !== 1 || context?.kind !== "recovery-context" ||
      typeof context?.contextId !== "string" || !Array.isArray(context?.functions) ||
      !Array.isArray(context?.classBuffers) || !Array.isArray(context?.modules)) {
    throw new Error(`Expected a recovery-context v1 document: ${contextPath}`);
  }
  if (context.artifactId !== raw.artifact.artifactId) {
    throw new Error("Raw snapshot and recovery context describe different ABC artifacts");
  }
}

function parseArguments(args) {
  let rawManifest; let context; let output;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--context") context = args[++index];
    else if (value === "--output") output = args[++index];
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}`);
    else if (rawManifest === undefined) rawManifest = value;
    else throw new Error(`Unexpected argument ${value}`);
  }
  if (rawManifest === undefined || context === undefined || output === undefined) {
    throw new Error("usage: build-source-unit-catalog.mjs <raw-manifest.json> --context <recovery-context.json> --output <source-units.json>");
  }
  return { rawManifest, context, output };
}
