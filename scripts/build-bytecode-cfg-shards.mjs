import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { analyzeBytecodeCfgShardSet } from "../packages/abckit/dist/src/index.js";

const { rawDirectory, outputDirectory, concurrency } = parseArgs(process.argv.slice(2));
const rawManifestPath = resolve(rawDirectory, "manifest.json");
const raw = JSON.parse(await readFile(rawManifestPath, "utf8"));
if (raw?.schemaVersion !== 1 || raw?.kind !== "raw-snapshot-shard-set") {
  throw new Error(`Input is not a Raw shard set v1: ${rawManifestPath}`);
}

let nextProgress = 0;
const started = performance.now();
const cfg = await analyzeBytecodeCfgShardSet(rawDirectory, outputDirectory, raw, {
  concurrency,
  onProgress({ completed, total }) {
    if (completed < nextProgress && completed !== total) return;
    const elapsedSeconds = Math.max(0.001, (performance.now() - started) / 1000);
    process.stderr.write(`CFG ${completed}/${total} functions (${(completed / elapsedSeconds).toFixed(1)}/s)\n`);
    nextProgress = completed + 5000;
  },
});

process.stdout.write(`${JSON.stringify({
  output: resolve(outputDirectory),
  snapshotId: cfg.snapshotId,
  status: cfg.status,
  coverage: cfg.coverage,
}, null, 2)}\n`);

function parseArgs(args) {
  let rawDirectory; let outputDirectory; let concurrency = 8;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--output") outputDirectory = args[++index];
    else if (value === "--concurrency") concurrency = positiveInteger(args[++index], value);
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}`);
    else if (rawDirectory === undefined) rawDirectory = value;
    else throw new Error(`Unexpected argument ${value}`);
  }
  if (rawDirectory === undefined || outputDirectory === undefined) {
    throw new Error("usage: node scripts/build-bytecode-cfg-shards.mjs <raw-shard-dir> --output <cfg-shard-dir> [--concurrency N]");
  }
  return { rawDirectory: resolve(rawDirectory), outputDirectory: resolve(outputDirectory), concurrency };
}

function positiveInteger(value, option) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result <= 0 || result > 64) {
    throw new Error(`${option} must be an integer from 1 to 64`);
  }
  return result;
}
