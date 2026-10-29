import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { analyzeGraphAbcShardSet, analyzeRawAbcShardSet } from "../packages/abckit/dist/src/index.js";

const { input, rawOutput, graphOutput, rawTimeoutMs, graphTimeoutMs } = parseArgs(process.argv.slice(2));
const rawManifestPath = resolve(rawOutput, "manifest.json");
let raw;
try {
  await access(rawManifestPath);
  raw = JSON.parse(await readFile(rawManifestPath, "utf8"));
  if (raw?.kind !== "raw-snapshot-shard-set" || raw?.schemaVersion !== 1) {
    throw new Error(`Existing raw manifest is not a raw-snapshot-shard-set v1: ${rawManifestPath}`);
  }
  process.stderr.write(`Reusing verified raw shard manifest ${rawManifestPath}\n`);
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
  raw = await analyzeRawAbcShardSet(input, rawOutput, { timeoutMs: rawTimeoutMs });
}

const graph = await analyzeGraphAbcShardSet(input, graphOutput, raw, { timeoutMs: graphTimeoutMs });
process.stdout.write(`${JSON.stringify({
  raw: { snapshotId: raw.snapshotId, status: raw.status, coverage: raw.coverage },
  graph: { snapshotId: graph.snapshotId, status: graph.status, coverage: graph.coverage },
}, null, 2)}\n`);

function parseArgs(args) {
  let input; let rawOutput; let graphOutput; let rawTimeoutMs = 30 * 60_000; let graphTimeoutMs = 4 * 60 * 60_000;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === "--raw-output") rawOutput = args[++index];
    else if (value === "--graph-output") graphOutput = args[++index];
    else if (value === "--raw-timeout-ms") rawTimeoutMs = positiveInteger(args[++index], value);
    else if (value === "--graph-timeout-ms") graphTimeoutMs = positiveInteger(args[++index], value);
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}`);
    else if (input === undefined) input = value;
    else throw new Error(`Unexpected argument ${value}`);
  }
  if (input === undefined || rawOutput === undefined || graphOutput === undefined) {
    throw new Error("usage: node scripts/analyze-abc-shards.mjs <file.abc> --raw-output <dir> --graph-output <dir>");
  }
  return { input: resolve(input), rawOutput: resolve(rawOutput), graphOutput: resolve(graphOutput),
    rawTimeoutMs, graphTimeoutMs };
}

function positiveInteger(value, option) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`${option} must be a positive integer`);
  return number;
}
