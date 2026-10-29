#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildRawSirShardSet, validateRawSirShardFiles } from "../packages/sir/dist/src/index.js";

const { rawArgument, cfgArgument, outputArgument, resume, concurrency } = parseArguments(process.argv.slice(2));
if (rawArgument === undefined || cfgArgument === undefined || outputArgument === undefined) {
  console.error("usage: build-raw-sir-shards.mjs <raw-shard-directory> <cfg-shard-directory> <output-directory> [--resume] [--concurrency <1-64>]");
  process.exitCode = 2;
} else {
  const rawDirectory = resolve(rawArgument);
  const cfgDirectory = resolve(cfgArgument);
  const outputDirectory = resolve(outputArgument);
  const [raw, cfg] = await Promise.all([
    readFile(resolve(rawDirectory, "manifest.json"), "utf8").then(JSON.parse),
    readFile(resolve(cfgDirectory, "manifest.json"), "utf8").then(JSON.parse),
  ]);
  const progress = (label) => ({ completed, total }) => {
    if (completed === total || completed % 1000 === 0) console.error(`${label}: ${completed}/${total}`);
  };
  const manifest = await buildRawSirShardSet(rawDirectory, cfgDirectory, outputDirectory, raw, cfg,
    { resume, concurrency, onProgress: progress("SIR") });
  const errors = await validateRawSirShardFiles(outputDirectory, manifest,
    { concurrency, onProgress: progress("verify") });
  if (errors.length > 0) throw new Error(errors.join("\n"));
  console.log(JSON.stringify({ snapshotId: manifest.snapshotId, status: manifest.status,
    coverage: manifest.coverage }, null, 2));
}

function parseArguments(args) {
  const positional = []; let resume = false; let concurrency;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === "--resume") resume = true;
    else if (value === "--concurrency") {
      const text = args[++index]; concurrency = Number(text);
      if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64)
        throw new Error("--concurrency must be an integer from 1 to 64");
    } else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}.`);
    else positional.push(value);
  }
  if (positional.length > 3) throw new Error(`Unexpected argument ${positional[3]}.`);
  return { rawArgument: positional[0], cfgArgument: positional[1], outputArgument: positional[2], resume, concurrency };
}
